/**
 * 花园小屋 → 330 的宿主桥接 (2026-12-07)
 * ============================================================================
 *
 * ⚠️ 这个文件**只存在于 room-sandbox/** 之外的 330 主线里,
 *    room-mcp-kit 仓库本体不带它。
 *    这样小屋既能独立跑 (room-mcp-kit/web/), 又能被 330 用 iframe 挂进去。
 *
 * 干四件事:
 *
 *   1. 全屏 iframe 打开房间 (再点一次图标 = 退出)
 *   2. 沙盒里点左上角 ⌂ HOME → 通知宿主关掉 iframe
 *   3. 把「让 companion 去哪 / 说什么话」的命令转给沙盒, 沙盒直接调它自己的
 *      __roomServiceClient 前端接口 —— 这就是取代以前那套 MCP 工具的路子。
 *   4. 【2026-12-07】退出小屋**不再销毁 iframe**, 只是隐藏。
 *      AI 要能在"用户不在小屋里"的时候继续自己生活 (用户原话:
 *      「我希望PWA活着的时候AI能自己在里面生活」) —— iframe 一销毁,
 *      小屋就没了, AI 无处可去, 所以改成隐藏。
 *
 * 参照 modules/cove-walk-host.js 的写法。
 */
(function (global) {
  'use strict';

  var SANDBOX_URL = 'room-sandbox/index.html?v=0.1.1';
  var frame = null;
  var ready = false;
  var visible = false;
  /** 用户开过一次花园小屋 —— 之后才允许 AI 在后台自主生活。 */
  var everOpened = false;

  // 命令序号: 同一个 id 用来把 room:commandResult 对回发起的那条命令。
  var commandSeq = 0;
  var pending = new Map();

  /** 提示词上下文缓存 (跟宠物屋 getCachedContext 一个套路)。 */
  var cachedContext = '';
  var cachedContextAt = 0;
  /** 只有小屋开着时才把「行动指令」那段给 AI —— 没住进屋就别教它发号施令。 */
  var cachedRulesEnabled = false;
  /**
   * 上下文缓存多久算过期 (毫秒)。
   *
   * 🔴 2026-12-11: 以前这个缓存【只在 room:ready 和动作执行后刷新】——
   *   小屋一直开着的时候, AI 换了房间 / 用户换了位置, 主聊天喂给模型的
   *   还是几十分钟前的旧数据 → 模型「不知道自己住哪」, 还会说「你没收到房间信息吗?」
   *   (用户 2026-12-11 实测截图)。
   *   → 现在改成【过期就重拉】, 主聊天取上下文时顺手刷一下。
   */
  var CONTEXT_TTL_MS = 20000;
  /** 拉上下文时的并发锁 (别同时发一堆 describe/state 过去)。 */
  var contextRefreshing = null;
  /** 场景签名 (画面变了没) —— refreshContext 时一起算好。 */
  var cachedSceneSignature = '';
  /** 屋里那只宠物的名字 (2026-12-12: @渺渺 路由用, 缓存一次) */
  var cachedPetName = '';

  /**
   * 房间 id -> 中文名。
   *
   * ⚠️ 房间清单的权威是沙盒里的 initial-state.json (5 间房),
   *    这里只负责「id 翻译成中文名」—— 名字给 AI 看, 免得它只看到英文 id
   *    不知道「bedroom」是卧室。
   */
  var ROOM_LABELS = {
    home: '客厅',
    bedroom: '卧室',
    study: '书房',
    bathroom: '卫生间',
    garden: '花园'
  };

  /**
   * 角色活动名 -> 中文。
   *
   * 🔴 2026-12-11 用户原话: 「还有再给AI一个用户娃在做什么的提示, 比如睡觉, 比如休息什么的」
   *   词表跟沙盒 main.js 的 ACTIVITY_LABELS 对齐 (源: RoomServiceClient 的 ACTIVITY_BY_ACTION:
   *   idle / moving / sit / sleep / rest / work / read / watch_tv)。
   *   以前这些词沙盒早就报上来了, 只是没喂给模型。
   */
  var ACTIVITY_LABELS = {
    idle: '闲着',
    moving: '走动',
    sit: '坐着',
    sleep: '睡觉',
    rest: '休息',
    work: '干活',
    read: '看书',
    watch_tv: '看电视',
    scrubbing: '搓泡泡',
    cook: '做饭',
    scrub: '搓泡泡',
    sleep_together: '一起睡觉',
    rest_together: '一起休息',
    sit_together: '一起坐着',
    work_together: '一起干活',
    read_together: '一起看书'
  };

  /** 交互动作 -> 中文 (跟沙盒 main.js 的 INTERACTION_LABELS 同一套词)。 */
  var INTERACTION_LABELS = {
    sleep: '睡觉',
    rest: '休息',
    sit: '坐下',
    sit_bar: '坐下',
    work: '工作',
    read: '看书',
    toggle_tv: '开关电视',
    bathe: '泡澡',
    scrub: '搓泡泡',
    cook: '做饭',
  };

  /**
   * 家具 id -> {label, roomId}。
   *
   * 用来把 characters[].active_furniture_id 翻成「粉色欧式大床」这种中文 ——
   * 不然模型只看到 home-bed-1 这种 id, 不知道那是床还是柜子。
   * 当前这间的家具 (describe) 优先于全屋清单 (houseMap)。
   */
  function furnitureIndex(describe, houseMap) {
    var index = {};
    var add = function (list, roomId) {
      if (!list || !list.length) return;
      for (var i = 0; i < list.length; i++) {
        var f = list[i];
        if (f && f.id && !index[f.id]) {
          index[f.id] = { label: f.label || f.id, roomId: roomId, interactions: f.interactions || [] };
        }
      }
    };
    if (describe) add(describe.furniture, describe.room);
    if (houseMap && houseMap.length) {
      for (var r = 0; r < houseMap.length; r++) {
        if (houseMap[r]) add(houseMap[r].furniture, houseMap[r].roomId);
      }
    }
    return index;
  }

  /**
   * 用户那个小人现在在干什么 -> 给模型看的一句中文。
   *
   * 2026-12-11 用户: 「再给AI一个用户娃在做什么的提示, 比如睡觉, 比如休息什么的」
   * @returns {string} 空 = 没在做什么 (闲着)
   */
  function describeOwnerDoing(owner, furnIndex) {
    if (!owner) return '';
    var activity = String(owner.activity || '');
    if (!activity || activity === 'idle') return '';
    var label = ACTIVITY_LABELS[activity] || '';
    if (!label) label = INTERACTION_LABELS[String(owner.interaction || '')] || '';
    if (!label) return '';
    var furnId = String(owner.active_furniture_id || '');
    var furn = furnId && furnIndex ? furnIndex[furnId] : null;
    var text = '**' + label + '**';
    if (furn) text += '（在「' + furn.label + '」上）';
    return text;
  }

  /** 全屋地图缓存 (每间房 + 能交互的家具) —— 自主生活提示词要靠它。 */
  var cachedHouseMap = null;
  var cachedHouseMapAt = 0;

  // ---------------------------------------------------------------- 宿主静默

  function pauseHostTimers() {
    try {
      if (typeof global.pauseHostBackgroundTasks === 'function') global.pauseHostBackgroundTasks();
    } catch (e) { /* noop */ }
    try {
      var pn = global.PetNest;
      if (pn && typeof pn.pauseDesktopPet === 'function') pn.pauseDesktopPet();
    } catch (e) { /* noop */ }
  }

  function resumeHostTimers() {
    try {
      if (typeof global.resumeHostBackgroundTasks === 'function') global.resumeHostBackgroundTasks();
    } catch (e) { /* noop */ }
    try {
      var pn = global.PetNest;
      if (pn && typeof pn.resumeDesktopPet === 'function') pn.resumeDesktopPet();
    } catch (e) { /* noop */ }
  }

  // ---------------------------------------------------------------- 可见性

  /**
   * 显示 / 隐藏 iframe。
   *
   * ⚠️ 隐藏【不能用 display:none】: 不可见的 iframe 会被浏览器停掉 rAF,
   *    Phaser 的 update 循环一停, "走过去"这种逐帧动作永远走不完 → 命令卡死。
   *    所以缩到 1×1 挪到屏幕外: 浏览器仍认为它可见, 循环照跑, 用户看不见。
   */
  function applyFrameVisibility(show) {
    if (!frame) return;
    if (show) {
      frame.style.width = '100%';
      frame.style.height = '100%';
      frame.style.left = '0';
      frame.style.top = '0';
      frame.style.opacity = '1';
      frame.style.pointerEvents = 'auto';
    } else {
      frame.style.width = '1px';
      frame.style.height = '1px';
      frame.style.left = '-9999px';
      frame.style.top = '0';
      frame.style.opacity = '0';
      frame.style.pointerEvents = 'none';
    }
    visible = !!show;
  }

  // ---------------------------------------------------------------- 开 / 关

  function createFrame() {
    if (document.body) document.body.classList.add('garden-room-active');
    pauseHostTimers();

    frame = document.createElement('iframe');
    frame.id = 'garden-room-frame';
    frame.src = SANDBOX_URL;
    frame.setAttribute('allow', 'autoplay; encrypted-media; fullscreen; microphone');
    frame.style.cssText =
      'position:fixed;left:0;top:0;width:100%;height:100%;border:0;z-index:2147483647;' +
      'background:#eadfce;';
    document.body.appendChild(frame);
    applyFrameVisibility(true);
  }

  /** 退出小屋 = 隐藏 (不销毁)。AI 继续在里面生活。 */
  function closeGardenRoom() {
    if (!frame) return;
    everOpened = true;
    applyFrameVisibility(false);
    if (document.body) document.body.classList.remove('garden-room-active');
    resumeHostTimers();
  }

  /** 重新显示小屋 (之前隐藏过)。 */
  function showGardenRoom() {
    if (!frame) return false;
    applyFrameVisibility(true);
    if (document.body) document.body.classList.add('garden-room-active');
    pauseHostTimers();
    return true;
  }

  function openGardenRoom() {
    if (frame) {
      if (visible) { closeGardenRoom(); return; }   // 再点一次 = 退出
      showGardenRoom();
      return;
    }
    everOpened = true;
    // 2026-12-16: 开小屋之前先修「被切碎的动图格」(老数据) ——
    //   小屋一启动就把 IndexedDB 里的图读进角色包, 修晚了它会读到还没修的坏数据,
    //   播起来就是九块碎片乱闪 (用户原话「随便传什么图上去都显示的乱七八糟的」)。
    var repair = (global.RoomCharacterUI && typeof global.RoomCharacterUI.repairSheetFrames === 'function')
      ? global.RoomCharacterUI.repairSheetFrames()
      : Promise.resolve(0);
    Promise.resolve(repair).catch(function () { /* ignore */ }).then(function () {
      createFrame();
    });
  }

  /**
   * 懒加载一个小屋 (隐藏状态), 供 AI 在后台自主生活用。
   * 用户从没开过花园小屋时不调用 —— 免得白跑一个 Phaser 耗电。
   */
  function ensureGardenRoom() {
    if (frame) {
      if (!ready) return false;
      return true;
    }
    everOpened = true;
    createFrame();
    applyFrameVisibility(false);
    return true;
  }

  // ---------------------------------------------------------------- 影院沙盒

  /**
   * 开影院沙盒 —— 小屋里点那台大电视过来的 (2026-12-12)。
   *
   * 【为什么不自己建 iframe】
   *   影院沙盒那个 iframe 是 cinema-room.js 建的, 它还管着三件事:
   *   iOS 键盘的视口转发、聊天数据下发、退出时的回收兜底。
   *   在这儿重建一份必然漏掉其中几件 → 直接复现「退出影院后外面点不动」那个老事故。
   *   所以复用宿主现成的入口: 那个「影院」按钮的 click 走的是同一条路。
   */
  function openCinemaSandbox() {
    var btn = document.getElementById('open-cinema-sandbox-btn');
    if (!btn) return false;
    try {
      btn.click();
    } catch (e) {
      return false;
    }
    return true;
  }

  // ---------------------------------------------------------------- 我的人物

  /** 「我的人物」页是不是从小屋的齿轮进来的 —— 是的话返回键回小屋, 不是回外观设置。 */
  var characterSettingsFromRoom = false;
  /** 从小屋进来之前宿主停在哪一页 (返回时原样回去, 别把人丢在设置页里)。 */
  var characterSettingsReturnScreen = '';

  function currentScreenId() {
    try {
      var active = document.querySelector('.screen.active');
      return active ? active.id : '';
    } catch (e) { return ''; }
  }

  /**
   * 小屋里点右上角那个齿轮 → 打开宿主的「我的人物」设置页 (2026-12-09)。
   *
   * 【为什么要先藏小屋】
   *   小屋是盖住整屏的 iframe (z-index 顶满), 不先把它藏起来, 设置页根本看不见。
   *   藏的方式还是老规矩: 缩到 1×1 挪到屏幕外, iframe 不销毁 —— AI 继续在屋里过日子。
   *
   * 【为什么入口挪到画面上】
   *   原来这个入口在宿主的「外观设置」页里, 谁都找不到 (用户原话:
   *   「这个保存页弄到外观设置页里谁找得到」)。
   */
  function openRoomCharacterSettings(opts) {
    characterSettingsFromRoom = true;
    characterSettingsReturnScreen = currentScreenId();
    if (frame) closeGardenRoom();
    // 2026-12-16: 衣柜弹窗里的「管理素材 →」会带 { role, outfit } 过来 ——
    //   先把「我的人物」页预选到那个角色的那套装扮, 再切页。
    var o = opts || {};
    if (o.role && global.RoomCharacterUI && typeof global.RoomCharacterUI.preselect === 'function') {
      try { global.RoomCharacterUI.preselect(o.role, o.outfit || ''); } catch (e) { /* ignore */ }
    }
    if (typeof global.showScreen === 'function') global.showScreen('room-character-screen');
  }

  /**
   * 「我的人物」页的返回键。
   *   从小屋的齿轮进来的 → 回小屋 (iframe 重新盖回整屏)
   *   别的来路            → 回外观设置 (老行为)
   */
  function backFromRoomCharacterSettings() {
    var backToRoom = characterSettingsFromRoom;
    characterSettingsFromRoom = false;
    if (backToRoom) {
      var previous = characterSettingsReturnScreen;
      characterSettingsReturnScreen = '';
      // 先把宿主页面切回去, 再让小屋盖上来 (顺序反了会闪一下空屏)
      if (previous && typeof global.showScreen === 'function') global.showScreen(previous);
      if (frame) {
        // 2026-12-16: 在「我的人物」里上传的图 / 新建的装扮 → 小屋得重新读一遍才生效。
        //   iframe 一直是活的 (只是藏成 1×1, 见 applyFrameVisibility) —— 角色包只在启动时
        //   读一次 IndexedDB, 不重载的话回到小屋看到的还是老贴图 (换装/新素材都不生效)。
        try {
          ready = false;
          frame.src = SANDBOX_URL;
        } catch (e) { /* ignore */ }
      }
      if (showGardenRoom()) return true;
    }
    if (typeof global.showScreen === 'function') global.showScreen('wallpaper-screen');
    return true;
  }

  function postToFrame(payload) {
    if (!frame || !frame.contentWindow) return false;
    try { frame.contentWindow.postMessage(payload, '*'); return true; } catch (e) { return false; }
  }

  // ---------------------------------------------------------------- 会话兜底

  /**
   * 找一个能说话的对象。
   *
   * 【为什么需要这一段】
   *   小屋是【从桌面图标】进的, 而桌面那一屏是"聊天列表"。
   *   点聊天框的"返回列表" (init-event-bindingsA.js 的 forceGlobalCleanup)
   *   会把 state.activeChatId 置空 —— 所以从桌面进小屋时, 十有八九
   *   【没有当前会话】。以前这里直接报「屋里现在没有聊天对象。」,
   *   用户在小屋里一句话也说不出去, 跟 AI 彻底交流不起来。
   *
   * 【跟读书屋一个路子】
   *   modules/reading-room.js 的 pickLatestChat(): 没当前会话就拿
   *   "最近聊过的那条"顶上。小屋沿用同一套, 两边行为一致。
   */
  function pickLatestChat(chats) {
    var map = chats || (global.state && global.state.chats);
    if (!map) return null;
    var best = null;
    var bestTs = -1;
    Object.keys(map).forEach(function (k) {
      var c = map[k];
      if (!c || !c.id) return;
      var ts = Number(c.lastMessageTimestamp || c.updatedAt || 0) || 0;
      if (ts > bestTs) { bestTs = ts; best = c; }
    });
    if (!best) {
      // 一条都没有时间戳 (老数据) → 至少给一条, 别因为字段缺失就开不了口
      Object.keys(map).forEach(function (k) {
        if (!best && map[k] && map[k].id) best = map[k];
      });
    }
    return best;
  }

  /**
   * 小屋这次该跟谁说话。
   *   ① 有当前会话 → 用当前会话 (用户在 330 里正跟谁聊, 屋里就跟谁聊)
   *   ② 没有 → 用最近聊过的那条
   *   ③ 一条会话都没有 → null (真的没人)
   */
  function resolveRoomChat() {
    var st = null;
    try { st = global.state || null; } catch (e) { st = null; }
    if (!st || !st.chats) return null;
    var active = st.activeChatId ? st.chats[st.activeChatId] : null;
    if (active) return active;
    return pickLatestChat(st.chats);
  }

  // ---------------------------------------------------------------- 身份

  /**
   * 小屋里三个角色头顶显示的名字 = PWA 上的角色名。
   *
   * 「我」    → 这个会话里你用的昵称
   * 「AI 角色」→ 当前会话的角色名 (chat.name)
   * 「宠物」  → 角色包里 roles.pet.displayName (渺渺)
   *
   * 但用户在「我的人物」设置页里改过名字的话, 以那边存的为准 (权威在 IndexedDB)。
   */
  function currentIdentity() {
    var st = null;
    try { st = global.state || null; } catch (e) { st = null; }
    // ⚠️ 用 resolveRoomChat() 而不是只认 state.activeChatId ——
    //    桌面进小屋时 activeChatId 是空的, 只认它 → 屋里两个角色都没名字。
    var chat = resolveRoomChat();
    var ownerName = '';
    var companionName = '';
    if (chat && chat.settings && chat.settings.myNickname) ownerName = String(chat.settings.myNickname);
    else if (st && st.qzoneSettings && st.qzoneSettings.nickname) {
      // ⚠️ qzoneSettings.nickname 的【默认值】就是 '{{user}}' 这个模板占位符
      //    (用户没设过昵称时它不会被替换)。直接拿去当名字 → 小屋头顶显示 "{{user}}"。
      //    ai-group.js 里也有同一道防护。
      var nick = String(st.qzoneSettings.nickname);
      ownerName = (nick && nick !== '{{user}}') ? nick : '用户';
    }
    if (chat && chat.name) companionName = String(chat.name);
    // 2026-12-13: 宠物也有名字 —— 权威在「我的人物」设置页 (IndexedDB),
    //   那边没存过就空着 (resolveIdentity 会用角色包里的默认名补上)。
    return { owner: { name: ownerName }, companion: { name: companionName }, pet: { name: '' } };
  }

  /** 角色包里宠物那一行的默认名 (渺渺)。 */
  async function defaultPetName() {
    try {
      if (global.RoomCharacterSpec && typeof global.RoomCharacterSpec.loadPack === 'function') {
        var pk = await global.RoomCharacterSpec.loadPack();
        var role = pk && pk.roles && pk.roles.pet;
        if (role && role.displayName) return String(role.displayName);
      }
    } catch (e) { /* ignore */ }
    return '';
  }

  async function resolveIdentity() {
    var identity = currentIdentity();
    try {
      if (global.RoomCharacterStore && typeof global.RoomCharacterStore.getIdentity === 'function') {
        var saved = await global.RoomCharacterStore.getIdentity();
        if (saved && saved.ownerName) identity.owner.name = saved.ownerName;
        if (saved && saved.companionName) identity.companion.name = saved.companionName;
        // 2026-12-13: 宠物名字独立 (以前没有这一项, 宠物蹭的是 AI 角色的名字)
        if (saved && saved.petName) identity.pet.name = saved.petName;
      }
    } catch (e) { /* ignore */ }
    // 2026-12-13: 宠物名字还没存过 → 用角色包里的默认名 (渺渺)。
    //   ⚠️ 别让它空着发出去 —— 沙盒那边 applyNames 会把 displayName 覆盖成空/默认值,
    //   宠物头顶就会显示成 "宠物" 而不是 "渺渺"。
    if (!identity.pet.name) {
      var fallback = await defaultPetName();
      if (fallback) identity.pet.name = fallback;
    }
    return identity;
  }

  function pushIdentity() {
    if (!frame) return;
    // 2026-12-13: 名字可能刚被改过 (宠物改名 / AI 角色改名)
    //   → 把缓存的宠物名扔掉, 下次 roomPetName() 重新问沙盒, 别拿旧的。
    cachedPetName = '';
    resolveIdentity().then(function (identity) {
      postToFrame({
        type: 'room:command', id: 'room-identity',
        cmd: {
          kind: 'identity',
          owner: identity.owner,
          companion: identity.companion,
          pet: identity.pet,
        },
      });
    }).catch(function () { /* ignore */ });
  }

  // ---------------------------------------------------------------- 命令

  /**
   * 发一条命令给小屋, 等它的回包。
   *
   * @param {object} cmd
   * @param {number} timeoutMs
   * @returns {Promise<{ok:boolean, state?:any, error?:string}>}
   */
  function requestCommand(cmd, timeoutMs) {
    if (!frame || !frame.contentWindow) {
      return Promise.resolve({ ok: false, error: 'room_not_open' });
    }
    var id = 'room-cmd-' + (++commandSeq);
    var limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : 15000;
    return new Promise(function (resolve) {
      var timer = setTimeout(function () {
        pending.delete(id);
        resolve({ ok: false, error: 'timeout' });
      }, limit);
      pending.set(id, { resolve: resolve, timer: timer });
      var sent = postToFrame({ type: 'room:command', id: id, cmd: cmd || {} });
      if (!sent) {
        clearTimeout(timer);
        pending.delete(id);
        resolve({ ok: false, error: 'post_failed' });
      }
    });
  }

  // ---------------------------------------------------------------- 消息

  global.addEventListener('message', function (e) {
    if (d_isForeign(e, frame)) return;
    var d = e.data || {};
    if (d.type === 'room:ready') {
      ready = true;
      pushIdentity();          // 名字同步: 房间一就绪就把最新的角色名推过去
      refreshContext();        // 顺手拉一次房间状态, 提示词里就能说清"屋里有啥"
      // 告诉小屋「屋里的人是谁」—— 聊天面板顶上那一行
      resolveIdentity().then(function (identity) {
        postToFrame({ type: 'room:chat', session: identity.companion.name || '屋里的人' });
      });
    } else if (d.type === 'room:closed') {
      closeGardenRoom();
    } else if (d.type === 'room:open-character-settings') {
      // 小屋里点右上角的齿轮 / 衣柜弹窗「管理素材」→ 打开宿主的「我的人物」页
      openRoomCharacterSettings({ role: d.role, outfit: d.outfit });
    } else if (d.type === 'room:open-target') {
      // 小屋里点了「跳转类」家具 → 开对应的沙盒
      //   'cinema'  → 家庭影院沙盒 (书房墙上那台大电视)
      //   'library' → 图书馆沙盒 (书房沙发前面的书桌)
      var openTarget = String(d.target || '');
      if (openTarget === 'library') openReadingSandbox();
      else openCinemaSandbox();
    } else if (d.type === 'room:commandResult') {
      var entry = pending.get(d.id);
      if (entry) {
        clearTimeout(entry.timer);
        pending.delete(d.id);
        entry.resolve(d.result || { ok: false, error: 'no_result' });
      }
    } else if (d.type === 'room:chat') {
      // 小屋里用户说的话 → 写进主聊天框的同一个会话
      handleRoomChat(d.text);
    } else if (d.type === 'room:notice') {
      // 小屋问宿主要东西 (目前只有状态条)
      // noop: 预留
    }
  });

  /**
   * 影院关掉之后, 如果花园小屋还开着 → 把宿主后台任务重新停掉。
   *
   * 【为什么要补这一刀】
   *   影院那边退出时会无条件 resumeHostTimers() (它只知道「影院关了, 恢复」),
   *   但这时小屋可能正开着 —— 小屋开着的时候宿主后台任务本来就该是停着的
   *   (不然 AI 会在你盯着屋子的时候另外去找主聊天 API 说话)。
   */
  global.addEventListener('message', function (e) {
    var d = e.data || {};
    if (!d || d.type !== 'cinema:closed') return;
    if (frame && visible) pauseHostTimers();
  });

  function d_isForeign(e, target) {
    if (!target) return true;
    return e.source !== target.contentWindow;
  }

  // 沙盒整页被换掉 / 刷新 → 宿主这边只剩一个盖住整屏的 iframe, 外面点不动
  global.addEventListener('pagehide', function () {
    if (frame) closeGardenRoom();
  });

  // ---------------------------------------------------------------- 提示词上下文

  /**
   * 「给 AI 看画面」的策略 —— 主 API 能不能真的看到屋里的画面。
   *
   * 🔴 2026-12-11 用户原话:
   *   「主聊天那套通过别的模型识图的方式也不会好, 主API还是只能看到文字描述,
   *     我其实是想让他自己看到图」
   *   「目前主聊谷歌API, 倒是按次计算, 发图不发图都是一样的价,
   *     但怕其他API句句都发图贵」
   *
   * → 所以规则是【省着发】, 不是每句都发:
   *   ① 只在【小屋那轮】发 (普通 330 聊天不发 —— 那是另一回事)
   *   ② 画面没变就不发 (变没变看场景签名)
   *   ③ 兜底: 每 ROOM_FRAME_EVERY_TURN 轮发一张 (免得他太久没"看")
   *   ④ 开关 gardenRoomVisionEnabled 关掉 = 一张都不发
   */
  var ROOM_FRAME_EVERY_TURN = 6;
  var ROOM_FRAME_MAX_SIZE = 512;
  var ROOM_FRAME_QUALITY = 0.55;

  /** 「给 AI 看画面」开关开着没 (全局设置, 默认开)。 */
  function visionEnabled() {
    var gs = (global.state && global.state.globalSettings) || {};
    return gs.gardenRoomVisionEnabled !== false;
  }

  /**
   * 「AI 自主生活」开关开着没。
   *
   * 【用户 2026-12-11 原话】
   *   「设置里不是有个开关吗, 开关没关他就住在小屋里, 关了就没这回事」
   *   → 开关 = 「他是不是住在这间屋子里」的总开关。
   *   → 关了 = 小屋对他不存在 (提示词里一个字都不提)。
   *   → 开了 = 他就住在这儿, 哪怕小屋这会儿没开着。
   *
   * 【为什么不能只看「小屋开没开」】
   *   小屋没开 ≠ 他不住这儿 —— 他只是这会儿不在家 (后台巡视照样在屋里生活)。
   *   以前用「小屋开着没」当条件 → 他没打开小屋时, 主聊天里小屋那段整个是空的
   *   → 模型压根不知道自己有家。
   */
  function autonomyEnabled() {
    var gs = (global.state && global.state.globalSettings) || {};
    return gs.gardenRoomAutonomyEnabled !== false;
  }

  /**
   * 拼一段给 AI 看的「花园小屋现状」。
   *
   * 跟宠物屋的 getCachedContext 一个套路: 聊天拼提示词时是同步取值的,
   * 不能 await → 所以缓存一份, 轮询时刷新。
   *
   * 拆成两段:
   *   gardenRoomContext     → 情景 (Part 2): 我住哪、屋里有啥
   *   gardenRoomActionRules → 能力 (Part 3): 我能下什么指令、怎么写
   */
  function buildSceneContext(describe, state, identity, roomOpen, houseMap, userPresent) {
    var lines = [];
    lines.push('');
    lines.push('# 花园小屋');
    lines.push('你住在这间屋子里 —— 你的人叫「' + (identity.companion.name || 'AI') + '」，');
    lines.push('住在屋里的是「' + (identity.owner.name || '用户') + '」。');

    if (!describe) {
      if (!roomOpen) {
        lines.push('- 小屋现在是关着的 (用户没进屋)。你不能真的走过去。');
      } else {
        lines.push('- 小屋开着, 但暂时读不到屋里的家具 (你只知道自己住这儿)。');
      }
      return lines.join('\n');
    }

    var roomLabel = ROOM_LABELS[describe.room] || describe.room;
    lines.push('- 你现在在**' + roomLabel + '**。');

    // ---- ① 你自己的坐标 + 在干什么 ----
    //   用户 2026-12-11: 「不知道自己在哪个房间哪个位置」
    var me = null;
    var owner = null;
    var pet = null;
    if (state && state.characters && state.characters.length) {
      for (var i = 0; i < state.characters.length; i++) {
        var c = state.characters[i];
        if (c.id === 'companion') {
          me = c;
          if (c.display_name) {
            lines.push('- 你的名字在小屋里显示为「' + c.display_name + '」。');
          }
        } else if (c.id === 'owner') {
          owner = c;
        } else if (c.id === 'pet') {
          pet = c;
        }
      }
    }
    if (me) {
      var mePos = me.position || null;
      lines.push('- 你现在站的位置：格子 (x=' + (mePos && mePos.x != null ? mePos.x : '?')
        + ', y=' + (mePos && mePos.y != null ? mePos.y : '?') + ')。');
      if (me.active_furniture_id) {
        lines.push('- 你正用着「' + (me.active_furniture_id) + '」'
          + (me.interaction ? '（' + me.interaction + '）' : '') + '。');
      } else if (me.activity && me.activity !== 'idle') {
        lines.push('- 你现在的状态：' + me.activity + '。');
      }
    }

    // ---- ② 用户(糖糖)在哪 + 在干什么 ----
    //   用户 2026-12-11: 「以及我(用户角色)在哪个位置是一概不知」
    //   同日又加: 「再给AI一个用户娃在做什么的提示, 比如睡觉, 比如休息什么的」
    var furnIndex = furnitureIndex(describe, houseMap);
    if (owner) {
      var ownerRoom = ROOM_LABELS[owner.current_room] || owner.current_room || '';
      var ownerPos = owner.position || null;
      var ownerDoing = describeOwnerDoing(owner, furnIndex);
      // 2026-12-17: 用户不在小屋里时【不报坐标】——
      //   退出小屋只是把 iframe 藏到屏幕外 (沙盒照跑), 你的小人还停在原地 →
      //   不管的话他一直以为你人还站在客厅 (主 API + 后台副API 都被骗)。
      //   实测见 _reports/probe_owner_away.mjs。
      if (userPresent === false) {
        lines.push('- 「' + (identity.owner.name || '用户') + '」这会儿不在屋里（在 330 的聊天框里跟你说话）。');
      } else if (ownerRoom) {
        lines.push('- 「' + (identity.owner.name || '用户') + '」现在在**' + ownerRoom + '**'
          + (ownerPos && ownerPos.x != null
            ? '，格子 (x=' + ownerPos.x + ', y=' + ownerPos.y + ')'
            : '')
          + (ownerDoing ? '，正在' + ownerDoing : '')
          + '。');
      } else {
        lines.push('- 「' + (identity.owner.name || '用户') + '」这会儿不在屋里。');
      }
    }

    // ---- ②.5 渺渺 (宠物) 在哪 ----
    //   【用户 2026-12-12】「男娃现在的坐标也要加上渺渺的位置」
    //   猫会自己巡视全屋 (包括大花园), 所以它跟你们不在同一间房是正常的 ——
    //   这里明说, 免得男娃以为"猫应该一直在我脚边"。
    if (pet) {
      var petLabel = pet.display_name || '渺渺';
      var petRoomId = pet.current_room || '';
      var petRoom = ROOM_LABELS[petRoomId] || petRoomId || '';
      var petPos = pet.position || null;
      var petDoing = describeOwnerDoing(pet, furnIndex);
      if (petRoom) {
        lines.push('- 「' + petLabel + '」（你们的猫）现在在**' + petRoom + '**'
          + (petPos && petPos.x != null ? '，格子 (x=' + petPos.x + ', y=' + petPos.y + ')' : '')
          + (petDoing ? '，正在' + petDoing : '')
          + (petRoomId && describe.room && petRoomId !== describe.room ? ' —— 它不在你这间房。' : '。'));
      } else {
        lines.push('- 「' + petLabel + '」（你们的猫）这会儿不在屋里。');
      }
    }

    // ---- ③ 当前房间的家具 (带坐标) ----
    if (describe.furniture && describe.furniture.length) {
      lines.push('- 这屋里有这些可以用的东西：');
      for (var f = 0; f < describe.furniture.length; f++) {
        var item = describe.furniture[f];
        var acts = (item.interactions && item.interactions.length) ? item.interactions.join(' / ') : '';
        var pos = (item.x != null && item.y != null) ? '，位置：格子 (x=' + item.x + ', y=' + item.y + ')' : '';
        lines.push('  · ' + item.label + '（' + item.id + '）' + pos
          + (acts ? ' —— 可以：' + acts : ''));
      }
    }

    // ---- ④ 当前房间的门 ----
    if (describe.doors && describe.doors.length) {
      lines.push('- 能走的门：');
      for (var dd = 0; dd < describe.doors.length; dd++) {
        var door = describe.doors[dd];
        lines.push('  · ' + (door.label || (ROOM_LABELS[door.targetRoom] || door.targetRoom) || '门')
          + '（' + door.id + '）→ ' + (ROOM_LABELS[door.targetRoom] || door.targetRoom || ''));
      }
    }

    // ---- ⑤ 【全屋】清单 (别的房间有什么 + 全屋门) ----
    //   🔴 2026-12-11 用户实测: 主 API 只会「从客厅去卧室」(同房间家具),
    //     跨房间就卡住 → 然后开始猛调 MCP 工具找路。
    //     根因: 它只有【当前这间房】的家具和门, 根本不知道卧室有床。
    //     副 API 知道 (room-proactive.js 走 gardenRoomHouseMap 全屋清单),
    //     主聊天这条线没接 → 现在接上。
    if (houseMap && houseMap.length) {
      lines.push('');
      lines.push('- **这间屋子一共有这些房间**（你现在在' + roomLabel + '）：');
      for (var hr = 0; hr < houseMap.length; hr++) {
        var hroom = houseMap[hr];
        var hLabel = ROOM_LABELS[hroom.roomId] || hroom.roomId;
        var hIsHere = hroom.roomId === describe.room;
        var hFurn = hroom.furniture || [];
        if (!hFurn.length) {
          lines.push('  · ' + hLabel + (hIsHere ? '（你现在就在这儿）' : '（空的，没有能交互的东西）'));
        } else {
          var hLines = [];
          for (var hf = 0; hf < hFurn.length; hf++) {
            var hItem = hFurn[hf];
            var hActs = (hItem.interactions && hItem.interactions.length) ? hItem.interactions.join(' / ') : '';
            hLines.push(hItem.label + (hActs ? '（可以：' + hActs + '）' : ''));
          }
          lines.push('  · ' + hLabel + (hIsHere ? '（你现在就在这儿）' : '') + '：' + hLines.join('、'));
        }
      }
      // 全屋的门 —— 跨房间就靠它 (enter 要 door_id)
      var allDoors = [];
      for (var ar = 0; ar < houseMap.length; ar++) {
        var aroom = houseMap[ar];
        var aDoors = aroom.doors || [];
        for (var ad = 0; ad < aDoors.length; ad++) {
          var aDoor = aDoors[ad];
          allDoors.push({
            from: aroom.roomId,
            id: aDoor.id,
            target: aDoor.targetRoom
          });
        }
      }
      if (allDoors.length) {
        lines.push('');
        lines.push('- **这间屋子所有的门**（从哪扇门能走到哪）：');
        for (var ad2 = 0; ad2 < allDoors.length; ad2++) {
          var dr = allDoors[ad2];
          lines.push('  · 在' + (ROOM_LABELS[dr.from] || dr.from) + '用门「' + dr.id + '」→ 走到'
            + (ROOM_LABELS[dr.target] || dr.target || ''));
        }
      }
    }
    lines.push('');
    return lines.join('\n');
  }

  /** 花园小屋的指令语法 (固定文案, 跟宠物屋「照顾小窝的规则」一个位置)。 */
  function buildActionRules() {
    var lines = [];
    lines.push('');
    lines.push('## 花园小屋的行动指令');
    lines.push('- 你要控制自己在屋里走动/坐下/说话时，用 `room_action` 指令。');
    lines.push('  ⚠️ 这条指令必须【单独作为一个 JSON 数组元素】发出，不能把指令文字写进 content 里。');
    lines.push('  对: `[{"type":"text","content":"我去沙发那边坐会儿。"},{"type":"room_action","action":"use","furniture_id":"sofa","interaction":"sit"}]`');
    lines.push('  错: [{"type":"text","content":"我去沙发那边坐会儿。(room_action, action=\'use\', furniture_id=\'sofa\')"}]');
    lines.push('- 可用的 action：');
    lines.push('  · `move`  —— 走过去。`{"type":"room_action","action":"move","target":{"kind":"furniture","furniture_id":"sofa"}}`');
    lines.push('    也可以走到格子：`{"type":"room_action","action":"move","target":{"kind":"tile","x":50,"y":70}}`');
    lines.push('  · `use`   —— 用家具（坐下/躺下/休息）。`{"type":"room_action","action":"use","furniture_id":"sofa","interaction":"sit"}`');
    lines.push('  · `enter` —— 进别的房间。`{"type":"room_action","action":"enter","door_id":"bedroom-home-door"}`');
    lines.push('    ⚠️ 跨房间: `enter` 的 `door_id` **必须用上面「这间屋子所有的门」里列出来的那个 id**,');
    lines.push('       不要自己编, 也不要拿家具 id 冒充。门在哪间房, 就先走到那间房再用那扇门。');
    lines.push('    ⚠️ 别用别间房的家具直接 `use` —— 跨房间要先 `enter` 过去, 再 `use`。');
    lines.push('  · `say`  —— 说一句话（会冒在你头顶的气泡里）。`{"type":"room_action","action":"say","text":"我坐这儿歇会儿"}`');
    lines.push('  · `stop` —— 停下当前动作。`{"type":"room_action","action":"stop"}`');
    lines.push('- 用户【明确让你去某间房】的时候 (比如「去客厅」「回卧室睡觉」), 一定要发一条 `enter` 指令:');
    lines.push('  `{"type":"room_action","action":"enter","door_id":"门id","room_id":"目标房间"}`');
    lines.push('  ⚠️ `room_id` 也要写 (home/bedroom/study/bathroom/garden) —— 屋里是星形结构,');
    lines.push('     从浴室直接回不了卧室, 系统会自己绕客厅走过去, 你只要把目标房间说清楚。');
    lines.push('  ⚠️ 光说「我这就过去」却不发 `enter` 指令 = 他只会嘴上说, 人在原地不动。');
    lines.push('- 用 `room_action` 之后，请在同一条 text 里顺带提一句这件小事，让它像是真的发生在你们之间。');
    lines.push('- 不要每轮都发指令 —— 你在小屋里本来就是自己在过日子，按你当天的想法来。');
    lines.push('');
    return lines.join('\n');
  }

  /**
   * 「画面变了没」的判据 —— 场景签名。
   *
   * 组成: 当前房间 + 每件家具的格子位置 + 每个角色的房间/坐标/动作/在用哪件家具。
   * 签名一样 = 画面跟上次给他看的一样 → 没必要再发一张图 (省钱)。
   */
  function sceneSignature(describe, state) {
    var parts = [];
    parts.push('r:' + ((describe && describe.room) || ''));
    if (describe && describe.furniture) {
      for (var i = 0; i < describe.furniture.length; i++) {
        var f = describe.furniture[i];
        parts.push('f:' + f.id + '@' + f.x + ',' + f.y);
      }
    }
    if (state && state.characters) {
      for (var j = 0; j < state.characters.length; j++) {
        var c = state.characters[j];
        var p = c.position || {};
        parts.push('c:' + c.id + '@' + (c.current_room || '') + ',' + p.x + ',' + p.y
          + ',' + (c.activity || '') + ',' + (c.active_furniture_id || ''));
      }
    }
    return parts.join('|');
  }

  /** 拉一次房间状态, 刷新提示词上下文缓存。 */
  async function refreshContext() {
    try {
      var describe = null;
      var state = null;
      var identity = await resolveIdentity();
      if (frame && ready) {
        var d = await requestCommand({ kind: 'describe' }, 6000);
        if (d && d.ok) describe = d.state;
        var s = await requestCommand({ kind: 'state' }, 6000);
        if (s && s.ok) state = s.state;
      }
      var open = !!(frame && ready);
      // 全屋清单 (别的房间有什么 + 全屋的门) —— 主聊天跨房间就靠它
      var houseMap = null;
      if (open) {
        try {
          var hm = await requestCommand({ kind: 'houseMap' }, 8000);
          if (hm && hm.ok && hm.state && Array.isArray(hm.state.rooms)) houseMap = hm.state.rooms;
        } catch (e) { /* ignore */ }
      }
      cachedContext = buildSceneContext(describe, state, identity, open, houseMap, visible);
      cachedRulesEnabled = open;
      cachedContextAt = Date.now();
      cachedSceneSignature = sceneSignature(describe, state);
    } catch (e) {
      console.warn('[花园小屋] 上下文刷新失败', e);
    }
    return cachedContext;
  }

  /**
   * 主聊天拿小屋上下文。
   *
   * 🔴 2026-12-11 用户原话:
   *   「我通过小屋沙盒跟他说话, 他既不知道自己就存在于屋里, 也不知道自己在哪个房间哪个位置」
   *   「你不是在客厅里站着呢嘛? 你没收到房间信息吗?」  ← 模型在反问
   *   → 根因: 这个缓存以前【只在 room:ready 刷新一次】, 小屋一直开着的时候
   *     喂给模型的一直是旧数据。
   *   → 现在: 缓存超过 CONTEXT_TTL_MS 就重新拉一遍。
   *
   * 【开关为准】(用户 2026-12-11)
   *   「开关没关他就住在小屋里, 关了就没这回事」
   *   → 自主生活开关关着 = 小屋对他不存在 → 这段留空。
   *   → 开着 = 他就住在这儿, 小屋没开着也照样说 (他只是这会儿不在家)。
   */
  function getCachedContext() {
    // 自主生活关了 → 小屋对他不存在, 一个字都不提
    if (!autonomyEnabled()) return '';
    // 缓存过期 → 重新拉 (不 await, 这里必须同步返回 —— 提示词是同步拼的)
    if (frame && ready && cachedContextAt && (Date.now() - cachedContextAt) > CONTEXT_TTL_MS) {
      if (!contextRefreshing) {
        contextRefreshing = refreshContext().catch(function () { /* ignore */ })
          .then(function () { contextRefreshing = null; });
      }
    }
    return cachedContext;
  }

  /**
   * 主聊天拿「行动指令」那段。
   *
   * 【开关为准】同 getCachedContext —— 自主生活关了, 就不教他发号施令。
   * 【小屋关着也给】(用户 2026-12-11)
   *   以前是「小屋开着才给」→ 但他不住在这儿的时候反而该知道怎么操作,
   *   因为他会自己在屋里生活 (后台巡视走的就是这条路)。
   */
  function getCachedActionRules() {
    if (!autonomyEnabled()) return '';
    return buildActionRules();
  }

  // ---------------------------------------------------------------- 小屋聊天

  /**
   * 小屋里用户发的话 → 写进【主聊天框的同一个会话】。
   *
   * 【为什么绕这一圈】
   *   在小屋里另起一套 LLM 调用, 人设/预置提示词/记忆/世界书就会跟主聊天框对不上
   *   (用户原话:「这里面男娃的API记得带上和主聊天框一样的内容, 人设, 预置提示词,
   *   记忆, 世界书」)。
   *   所以这里只做一件事 —— 把它变成主聊天框的一条用户消息, 然后走
   *   triggerAiResponse() 那条完整链路: API 配置、预置提示词模板、人设、
   *   长期记忆、世界书、多层总结、关联记忆、工具循环, 全在里面。
   *   回复会落进同一段历史 (退出小屋回 330 聊天能接着看), 同时在小屋里冒气泡。
   */
  /**
   * 屋里那只宠物叫什么 (角色包 roles.pet.displayName; 权威在沙盒的 state 里)。
   *
   * 2026-12-12: 输入框自动带的那个 @名字 用的是角色包里的值,
   *   这里必须用【同一个来源】解析, 否则名字对不上就路由不到猫。
   */
  async function roomPetName() {
    // ⚠️ 缓存一次就好: 每说一句话都问一次沙盒 = 每次一个 postMessage 往返。
    //    名字要是换了 (改角色包), 下次开小屋时这个缓存会跟着重建。
    if (cachedPetName) return cachedPetName;
    if (frame && ready) {
      try {
        var s = await requestCommand({ kind: 'state' }, 6000);
        var st = s && s.ok ? s.state : null;
        if (st && st.characters) {
          for (var j = 0; j < st.characters.length; j++) {
            var pc = st.characters[j];
            if (pc && pc.id === 'pet' && pc.display_name) {
              cachedPetName = String(pc.display_name);
              return cachedPetName;
            }
          }
        }
      } catch (e) { /* ignore */ }
    }
    return cachedPetName;
  }

  /**
   * 把「@渺渺 你在干嘛」拆成 { petName, body }。
   *
   * 用户 2026-12-12: 「点它一下弹个跟渺渺聊，输入框就自动加一个@渺渺
   *   （自动替换别的用户宠物名）然后再打字就是给渺渺的」
   * → @ 后面的名字不写死, 用屋里那只宠物真正的名字; 不认识的 @ 就照常给男娃。
   */
  async function splitPetMention(text) {
    var body = String(text == null ? '' : text).trim();
    if (body.charAt(0) !== '@') return null;
    var name = await roomPetName();
    if (!name) return null;
    var prefix = '@' + name;
    if (body.indexOf(prefix) !== 0) return null;
    return { petName: name, body: body.slice(prefix.length).trim() };
  }

  async function handleRoomChat(text) {
    var body = String(text == null ? '' : text).trim();
    if (!body) return;

    // 2026-12-12: 开头点名的是宠物 -> 转给渺渺, 不惊动主聊天那边的男娃。
    var mention = await splitPetMention(body);
    if (mention) {
      if (!mention.body) {
        notifyRoom('在 @' + mention.petName + ' 后面说点什么吧。');
        return;
      }
      await handlePetChat(mention, body);
      return;
    }

    var chat = resolveRoomChat();
    if (!chat) {
      // 一条会话都没有 —— 这才真的是"没对象", 跟"没当前会话"是两回事
      notifyRoom('你还没有聊天对象 —— 先在 330 里跟他聊一句, 再进小屋。');
      return;
    }

    // 主聊天框的标准用户消息格式 (照 init-event-bindingsA.js 的 send-btn)
    var msg = { role: 'user', content: body, timestamp: Date.now() };
    chat.history.push(msg);
    try {
      if (global.db && global.db.chats && global.db.chats.put) await global.db.chats.put(chat);
    } catch (e) {
      console.warn('[花园小屋] 消息落库失败:', e.message);
    }

    // 主聊天框那边也显示这一条 (退出小屋回 330 能看到完整对话)
    try {
      if (typeof global.appendMessage === 'function') global.appendMessage(msg, chat);
      if (typeof global.renderChatList === 'function') global.renderChatList();
    } catch (e) { /* noop */ }

    // 2026-12-08: 用户自己打的字 → 从【owner (女娃)】头顶冒泡。
    // 屋里没有消息面板了, 气泡就是唯一的即时反馈。
    requestCommand({ kind: 'say', who: 'owner', text: body }, 8000).catch(function () { /* ignore */ });

    // 告诉小屋"正在输入"
    postToFrame({ type: 'room:chat', state: 'typing' });

    // 主聊天框那边正在生成的话, 等它完, 别抢同一个通道
    if (global.isGenerating) {
      await new Promise(function (resolve) { setTimeout(resolve, 1500); });
    }

    // ⚠️ triggerAiResponse() 硬依赖 state.activeChatId
    //    (ai-response.js 第 2610 行: 没当前会话它第一行就 return, 什么都不做)。
    //    桌面进小屋时 activeChatId 是空的 → 这里临时把指针【借】给这次用的会话,
    //    等 AI 回完再还回去 —— 桌面的"当前聊天"不被小屋污染
    //    (跟读书屋一个原则: 别让桌面被某个聊天绑住)。
    var borrowed = !!(global.state && !global.state.activeChatId);
    if (borrowed) global.state.activeChatId = chat.id;

    // 🖼 2026-12-11: 标记「这一轮是从小屋里发出来的」——
    //   主聊天那边看到这个标记才会给 AI 附一张屋里的画面 (普通 330 聊天不带)。
    global.gardenRoomChatTurn = true;
    try {
      if (typeof global.triggerAiResponse === 'function') {
        await global.triggerAiResponse();
      } else {
        notifyRoom('聊天功能没加载好, 回 330 聊天试试。');
      }
    } catch (e) {
      console.warn('[花园小屋] AI 回复失败:', e.message);
      notifyRoom('他这会儿没回上话。');
    } finally {
      // 还指针: 只有当它【还是】我们借出去的那个时才还 ——
      // 期间用户自己去开了别的聊天, 那个不能被我们抹掉。
      if (borrowed && global.state && global.state.activeChatId === chat.id) {
        global.state.activeChatId = null;
      }
    }
  }

  /**
   * 你点渺渺跟它说话 -> 它回你一句 (2026-12-12)。
   *
   * 【跟 handleRoomChat 的关系】
   *   上面那条走主聊天 (男娃, 全套上下文 + 主 API)。
   *   这条【不走主聊天】—— 猫不是那个角色, 它有自己的性格提示词 (pet-speech)。
   *   但你的话和它的回复照样落进同一个会话 (退出小屋回 330 能接着看)。
   *
   * 【屋子快照】用户原话: 「给它说话以后，也像男娃一样，新房间发一张屋子快照，都抄男娃的」
   *   → 抄男娃那套判据: 画面变了 (含换房间) 或每 N 轮兜底一张。
   *   → 图只挂在这一轮请求里 (阅后即焚), 不进历史。
   */
  async function handlePetChat(mention, rawBody) {
    var chat = resolveRoomChat();
    if (!chat) {
      notifyRoom('你还没有聊天对象 —— 先在 330 里跟他聊一句, 再进小屋。');
      return;
    }

    // 你的话: 落库 + 主聊天框显示 + 从你自己头顶冒泡
    var msg = { role: 'user', content: rawBody, timestamp: Date.now() };
    chat.history.push(msg);
    try {
      if (global.db && global.db.chats && global.db.chats.put) await global.db.chats.put(chat);
    } catch (e) { /* ignore */ }
    try {
      if (typeof global.appendMessage === 'function') global.appendMessage(msg, chat);
      if (typeof global.renderChatList === 'function') global.renderChatList();
    } catch (e) { /* noop */ }
    requestCommand({ kind: 'say', who: 'owner', text: mention.body }, 8000).catch(function () { /* ignore */ });
    postToFrame({ type: 'room:chat', state: 'typing' });

    // 屋子快照 (抄男娃的判据)
    var image = '';
    try {
      if (visionEnabled() && typeof global.gardenRoomCaptureFrame === 'function') {
        var policy = global.gardenRoomFramePolicy || {};
        var sig = cachedSceneSignature || '';
        var seenSig = global.__roomFrameSeenSig || '';
        global.__roomFrameTurn = (global.__roomFrameTurn || 0) + 1;
        var everyTurn = Number(policy.everyTurn) > 0 ? Number(policy.everyTurn) : 6;
        var changed = !!sig && sig !== seenSig;
        var due = (global.__roomFrameTurn % everyTurn) === 0;
        if (changed || due) {
          var shot = await global.gardenRoomCaptureFrame({
            maxSize: policy.maxSize,
            quality: policy.quality,
          });
          if (shot && shot.ok && shot.url) {
            image = shot.url;
            if (sig) global.__roomFrameSeenSig = sig;
          }
        }
      }
    } catch (e) { image = ''; }

    var reply = '';
    try {
      if (global.RoomPetProactive && typeof global.RoomPetProactive.replyToUser === 'function') {
        reply = await global.RoomPetProactive.replyToUser({
          text: mention.body,
          name: mention.petName,
          chat: chat,
          image: image,
        });
      }
    } catch (e) {
      console.warn('[花园小屋] 渺渺没回上话:', (e && e.message) || e);
    }

    postToFrame({ type: 'room:chat', state: 'idle' });
    if (!reply) {
      notifyRoom(mention.petName + '这会儿没吭声。');
      return;
    }

    // 2026-12-13: 用户让它去哪 → 它通过命令去 (走宠物 API, 不靠模型自由发挥)。
    //   用户原话: 「或者用户在的时候让它去哪它通过命令去」
    //   ⚠️ 气泡【先冒】, 命令【后走】 —— 反过来的话它先换房, 气泡就冒在空气里了。
    var cmd = null;
    try {
      if (global.RoomPetProactive && typeof global.RoomPetProactive.parsePetCommand === 'function') {
        var st2 = await requestCommand({ kind: 'state' }, 6000);
        var hm2 = null;
        try {
          if (typeof global.gardenRoomHouseMap === 'function') hm2 = await global.gardenRoomHouseMap();
        } catch (e) { hm2 = null; }
        cmd = global.RoomPetProactive.parsePetCommand(
          mention.body,
          (st2 && st2.ok) ? st2.state : null,
          hm2
        );
      }
    } catch (e) { cmd = null; }

    // 它要是正在别的房间巡视, 这句话就没法冒在它头上 —— 说清楚, 免得你以为坏了
    var inOtherRoom = false;
    try {
      var now = await requestCommand({ kind: 'state' }, 6000);
      var nowState = now && now.ok ? now.state : null;
      var petNow = null;
      var sceneNow = (nowState && nowState.scene && nowState.scene.id) || '';
      var charsNow = (nowState && nowState.characters) || [];
      for (var ci = 0; ci < charsNow.length; ci++) {
        if (charsNow[ci] && charsNow[ci].id === 'pet') { petNow = charsNow[ci]; break; }
      }
      if (petNow && sceneNow && (petNow.current_room || sceneNow) !== sceneNow) inOtherRoom = true;
    } catch (e) { /* ignore */ }
    if (inOtherRoom) {
      notifyRoom(mention.petName + '正在别的房间溜达，话写到聊天框里了。');
    } else {
      // 它的话: 淡黄白气泡 (沙盒里画) —— 不用再走 speakInRoom (那是男娃的粉白气泡)
      requestCommand({ kind: 'say', who: 'petChat', text: reply }, 8000).catch(function () { /* ignore */ });
    }

    // 命令照走 —— 哪怕它这会儿在别的房间 (用户让它去哪儿它就去哪儿)
    if (cmd) {
      try {
        await global.RoomPetProactive.runPetCommand(cmd);
      } catch (e) { /* ignore */ }
    }
  }

  /** 往小屋里喊一句话 (状态条)。 */
  function notifyRoom(text) {
    postToFrame({ type: 'room:notice', text: String(text || '') });
  }

  // ---------------------------------------------------------------- 用户命令 (规则认, 不等模型)

  /**
   * 房间关键词 → 房间 id (用户说的中文 → 屋里的房间)。
   *
   * 【为什么要这一套】2026-12-14 用户原话:
   *   「AI男娃卡浴室里了……跟他对话让他去客厅, 就死活去不了, 一直在说自己出去了出去了」
   *   根因: 男娃只有「指望模型自己输出 room_action」这一条路 ——
   *   模型这次没配合 (或者输出的形式解析器认不出), 就只剩一张嘴。
   *   宠物 (猫) 早就有这条路 (RoomPetProactive.parsePetCommand), 男娃没有。
   *   → 这里照抄宠物那套: 【规则认 → 直接调命令】, 不等模型。
   */
  var COMPANION_ROOM_WORDS = [
    { id: 'garden', words: ['花园', '院子', '阳台'] },
    { id: 'bedroom', words: ['卧室', '次卧'] },
    { id: 'study', words: ['书房', '工作室'] },
    { id: 'bathroom', words: ['浴室', '卫生间', '洗手间', '厕所'] },
    { id: 'home', words: ['客厅', '大厅', '起居室'] }
  ];

  /** 「让他过去」的动词。 */
  var COMPANION_GO_WORDS = /(去|到|回|过来|过去|走进|出来|出去|溜|跑|钻|回屋)/;

  /**
   * 「出来 / 出去 / 离开 / 走出」—— 【出口】语义。
   *
   * ⚠️ 房名跟着它出现时, 房名是【他现在的位置】(来源), 不是要去的地方:
   *   「从浴室出来」= 离开浴室; 「你在浴室干嘛呢, 出来一下」= 从浴室出来。
   *   2026-12-17 用户报「我在客厅喊他从浴室出来, 他出不来」—— 就是这里判反了。
   */
  var COMPANION_EXIT_WORDS = /(出来|出去|离开|走出)/;

  /** 房名【前面】这些字 -> 那个房是【来源】(他现在待在那儿)。 */
  var COMPANION_SOURCE_PREFIX = /(从|在|离开|走出|待在|窝在|蹲在)\s*$/;

  /** 房名【后面】这些字 -> 那个房是【来源】(他在那房里)。 */
  var COMPANION_SOURCE_SUFFIX = /^(里|中|内|当中|里面|内面)/;

  /** 房名【前面】这些字 -> 那个房是【目的地】。 */
  var COMPANION_DEST_PREFIX = /(去|到|回|进)\s*$/;

  /**
   * 看用户这句话里有没有「让他去哪」。
   *
   * @param {string} text 用户原话
   * @param {object} state 屋子状态 (用来找用户现在在哪间房)
   * @returns {object|null} { kind:'enter', roomId, label }
   */
  /**
   * 把句子里出现的所有房名找出来 (带位置), 按在句子里出现的先后排。
   *
   * 【为什么不能只抓一个】老逻辑只抓第一个命中的房名, 而且抓的是
   * 「COMPANION_ROOM_WORDS 表里的顺序」, 不是句子里出现的顺序 ——
   * 「从浴室出来到客厅」里 浴室 排在 客厅 前面, 于是先抓到浴室, 客厅 根本没机会。
   *
   * @param {string} body 用户原话
   * @returns {Array<{id:string, word:string, index:number, length:number}>}
   */
  function findCompanionRoomWords(body) {
    var hits = [];
    for (var r = 0; r < COMPANION_ROOM_WORDS.length; r++) {
      var entry = COMPANION_ROOM_WORDS[r];
      for (var w = 0; w < entry.words.length; w++) {
        var word = entry.words[w];
        var idx = body.indexOf(word);
        while (idx >= 0) {
          hits.push({ id: entry.id, word: word, index: idx, length: word.length });
          idx = body.indexOf(word, idx + 1);
        }
      }
    }
    hits.sort(function (a, b) { return a.index - b.index; });
    return hits;
  }

  /**
   * 认出「让他去哪」—— 【同步】, 不需要屋子状态。
   *
   * 「过来 / 到我这儿」这种要看用户在哪间房的, 这里先返回 toOwner 标记,
   * 由 parseCompanionCommand 补上 roomId。
   *
   * @param {string} text 用户原话
   * @returns {object|null} { kind:'enter', roomId?, toOwner?, label }
   */
  function recognizeCompanionCommand(text) {
    var body = String(text == null ? '' : text);
    if (!body) return null;

    // 征询语气不是命令 —— 「我们去花园玩吧好不好?」这种该由 AI 自己回话决定
    if (/(好不好|行不行|行吗|可以吗|好吗|可不可以)\s*[?？]?\s*$/.test(body)) return null;
    // 陈述不是命令 —— 「你回卧室了」是在说他去过哪, 不是让他去
    if (/^你.{0,12}了\s*[?？]?\s*$/.test(body)) return null;
    // 问句不是命令 —— 「你回卧室了吗?」不该把他赶回卧室
    if (/吗\s*[?？]?\s*$/.test(body)) return null;

    // ① 「过来 / 到我这儿」→ 去用户现在所在的那间房
    if (/(到我(这|那)儿|到我这里|到我身边|过来|回来|回我这|来我|到我旁)/.test(body)) {
      return { kind: 'enter', toOwner: true, label: '到你那儿' };
    }

    // ② 【出口】语义: 出来 / 出去 / 离开 / 走出
    //
    //   🔴 2026-12-17 用户报: 「我在客厅喊他从浴室出来, 他出不来」。
    //      老逻辑是「先抓房名, 再看动词」→ 命中「浴室」+ 动词里有「出来」
    //      → 判成【去浴室】→ 他本来就在浴室 → 原地不动。
    //      用户看到的现象就是「他不能从浴室出来」。
    //      房名在出口词【前面】时, 那个房是【他现在待的地方】(来源), 不是目的地。
    //
    //   判定:
    //     · 带【从/在/离开/走出】前缀, 或后缀是【里/中/内】的房名 = 来源
    //     · 出口词【后面】、或带【去/到/回/进】前缀的房名 = 目的地
    //     · 「从浴室出来」        → 出来找我 (用户现在所在的那间房)
    //     · 「从浴室出来到客厅」  → 去客厅 (目的地优先)
    //     · 「出来」「出去一下」  → 回客厅 (老规矩, 没点名房间)
    var exitMatch = body.match(COMPANION_EXIT_WORDS);
    if (exitMatch) {
      var exitAt = exitMatch.index;
      var exitHits = findCompanionRoomWords(body);
      var sourceRoom = null;
      var destRoom = null;
      for (var eh = 0; eh < exitHits.length; eh++) {
        var hit = exitHits[eh];
        var prefix = body.slice(Math.max(0, hit.index - 4), hit.index);
        var suffix = body.slice(hit.index + hit.length, hit.index + hit.length + 2);
        var isSource = COMPANION_SOURCE_PREFIX.test(prefix)
          || COMPANION_SOURCE_SUFFIX.test(suffix);
        if (isSource) {
          if (!sourceRoom) sourceRoom = hit;
          continue;
        }
        if (!destRoom && (COMPANION_DEST_PREFIX.test(prefix) || hit.index > exitAt)) {
          destRoom = hit;
        }
      }
      // 出口词【后面】又点了另一间房 → 「从浴室出来到客厅」= 去客厅
      if (destRoom) {
        return {
          kind: 'enter',
          roomId: destRoom.id,
          label: '去' + (ROOM_LABELS[destRoom.id] || destRoom.id)
        };
      }
      // 「从浴室出来」→ 出来找我 (用户现在所在的那间房; 不知道在哪就回客厅)
      if (sourceRoom) {
        return { kind: 'enter', toOwner: true, fallbackRoomId: 'home', label: '出来找你' };
      }
      // 句子里没点名房间 → 老规矩: 「出来 / 出去」= 回客厅
      return { kind: 'enter', roomId: 'home', label: '回客厅' };
    }

    // ③ 有没有点名某间房
    var hitEntry = null;
    for (var r = 0; r < COMPANION_ROOM_WORDS.length; r++) {
      var entry = COMPANION_ROOM_WORDS[r];
      for (var w = 0; w < entry.words.length; w++) {
        if (body.indexOf(entry.words[w]) >= 0) { hitEntry = entry; break; }
      }
      if (hitEntry) break;
    }

    // ④ 「回屋 / 回主屋」→ 回客厅 (反向房的主出口都是客厅)
    if (!hitEntry && /(回屋|回主屋)/.test(body)) {
      return { kind: 'enter', roomId: 'home', label: '回客厅' };
    }

    // ⑤ 「去花园 / 回卧室 / 到书房」→ 去那间房
    if (hitEntry && COMPANION_GO_WORDS.test(body)) {
      return {
        kind: 'enter',
        roomId: hitEntry.id,
        label: '去' + (ROOM_LABELS[hitEntry.id] || hitEntry.id)
      };
    }
    return null;
  }

  /**
   * 认出「让他去哪」并补上目标房间 (要屋子状态时用)。
   * @param {string} text 用户原话
   * @param {object} state 屋子状态
   * @returns {object|null} { kind:'enter', roomId, label }
   */
  function parseCompanionCommand(text, state) {
    var cmd = recognizeCompanionCommand(text);
    if (!cmd) return null;
    if (!cmd.toOwner) return cmd;
    var chars = (state && state.characters) || [];
    for (var i = 0; i < chars.length; i++) {
      if (chars[i] && chars[i].id === 'owner' && chars[i].current_room) {
        return { kind: 'enter', roomId: chars[i].current_room, label: cmd.label };
      }
    }
    // 不知道用户在哪间房 → 退到兜底房间, 别把整条命令丢掉。
    //   2026-12-17: 「从浴室出来」在【用户不在小屋、只在小屋里喊过】时也得能动 ——
    //     不知道他在哪间房, 但「出来」总有地方可去 (客厅是所有房间的出口)。
    var fallbackRoom = cmd.fallbackRoomId || '';
    if (fallbackRoom) {
      return { kind: 'enter', roomId: fallbackRoom, label: cmd.label };
    }
    return null;   // 不知道用户在哪间房 → 不乱动
  }

  /**
   * 房间寻路 (BFS) —— 从 from 走到 to 要依次经过哪几间房。
   *
   * 【为什么要寻路】2026-12-14 用户原话:
   *   「晚上我们在浴室泡了澡, 说要回卧室睡觉了…… 他一定回不了卧室,
   *     他只能先去客厅, 下一句话再发指令去卧室, 这种跨两个房间的,
   *     就不能一气呵成直接让他自己去客厅再去卧室吗」
   *   → 屋子是【星形拓扑】: 所有门都挂在客厅, 浴室跟卧室之间没有直达的门。
   *   → 所以必须算路径, 一条指令走到底 (浴室 → 客厅 → 卧室), 中间不停。
   *
   * @returns {Array<string>|null} 要依次经过的房间 id (不含起点); null = 走不到
   */
  function findRoomPath(houseMap, from, to) {
    if (!from || !to || from === to) return [];
    var adj = {};
    function link(a, b) {
      if (!a || !b) return;
      if (!adj[a]) adj[a] = [];
      if (adj[a].indexOf(b) < 0) adj[a].push(b);
      if (!adj[b]) adj[b] = [];
      if (adj[b].indexOf(a) < 0) adj[b].push(a);
    }
    var list = houseMap || [];
    for (var i = 0; i < list.length; i++) {
      var room = list[i];
      if (!room || !room.roomId) continue;
      var doors = room.doors || [];
      for (var d = 0; d < doors.length; d++) {
        var door = doors[d];
        if (!door) continue;
        link(room.roomId, door.targetRoom || door.to || '');
      }
    }
    if (!adj[from] || !adj[to]) return null;
    var prev = {};
    var seen = {};
    var queue = [from];
    seen[from] = true;
    while (queue.length) {
      var cur = queue.shift();
      if (cur === to) break;
      var nexts = adj[cur] || [];
      for (var n = 0; n < nexts.length; n++) {
        if (seen[nexts[n]]) continue;
        seen[nexts[n]] = true;
        prev[nexts[n]] = cur;
        queue.push(nexts[n]);
      }
    }
    if (!seen[to]) return null;
    var path = [];
    var cursor = to;
    var guard = 0;
    while (cursor !== from && guard < 50) {
      guard++;
      path.unshift(cursor);
      cursor = prev[cursor];
      if (!cursor) return null;
    }
    return cursor === from ? path : null;
  }

  /**
   * 让 companion 走到另一间房 —— 【支持多跳】。
   *
   * @param {string} targetRoomId 目标房间 id (home/bedroom/study/bathroom/garden)
   * @param {{doorId?:string, label?:string}} opts
   * @returns {Promise<object>} { ok, from, to, path, steps }
   */
  async function travelCompanionTo(targetRoomId, opts) {
    var o = opts || {};
    var target = String(targetRoomId || '').trim();
    if (!frame || !ready) return { ok: false, error: 'room_not_open' };

    // 当前房间 —— 【读 companion 自己的 current_room, 不是场景房间】
    //   场景房间 = 用户正在看哪间房; companion 可能不在那儿 (他在浴室, 用户在客厅看)。
    //   2026-12-14 用户实测「卡在浴室里出不来」—— 这里读错就找不到出路。
    var curRoom = '';
    var sceneRoom = '';
    try {
      var s = await requestCommand({ kind: 'state' }, 6000);
      if (s && s.ok && s.state) {
        if (s.state.scene) sceneRoom = String(s.state.scene.id || '');
        var cs = s.state.characters || [];
        for (var ci = 0; ci < cs.length; ci++) {
          if (cs[ci] && cs[ci].id === 'companion') {
            curRoom = String(cs[ci].current_room || cs[ci].room || '');
            break;
          }
        }
      }
    } catch (e) { /* ignore */ }
    if (!curRoom) curRoom = sceneRoom;

    // 全屋地图 (算路径用)
    var houseMap = null;
    try {
      if (typeof global.gardenRoomHouseMap === 'function') houseMap = await global.gardenRoomHouseMap();
    } catch (e) { houseMap = null; }

    // 只有门 id 没有房间名 → 从全屋地图反查它通往哪
    if (!target && o.doorId && houseMap) {
      for (var hi = 0; hi < houseMap.length && !target; hi++) {
        var hdoors = houseMap[hi].doors || [];
        for (var hj = 0; hj < hdoors.length; hj++) {
          if (hdoors[hj] && hdoors[hj].id === o.doorId) {
            target = String(hdoors[hj].targetRoom || hdoors[hj].to || '');
            break;
          }
        }
      }
    }
    if (!target) return { ok: false, error: 'unknown_target' };
    if (curRoom && target === curRoom) {
      return { ok: true, moved: false, from: curRoom, to: target, steps: [] };
    }

    // companion 不在用户正在看的这间房 → 沙盒一次只装一间房, 他不在画面里,
    //   走不到门口 (用户也看不见动画) → 直接改记录瞬移过去 (跟宠物 travelPet 一个路子)。
    if (curRoom && sceneRoom && curRoom !== sceneRoom) {
      var inst = null;
      try {
        inst = await requestCommand({ kind: 'companionTravel', roomId: target }, 15000);
      } catch (e) {
        inst = { ok: false, error: String((e && e.message) || e) };
      }
      if (!inst || !inst.ok) {
        return { ok: false, error: (inst && inst.error) || 'travel_failed', from: curRoom, to: target, steps: [] };
      }
      return {
        ok: true, moved: true, instant: true, from: curRoom, to: target, path: [],
        steps: [{ to: target, ok: true, instant: true }]
      };
    }

    var startRoom = curRoom;   // 起点 (循环里 curRoom 会被更新成终点)
    // 算路径 —— 走不到就试一步 (houseMap 还没好的时候也不至于直接放弃)
    var path = findRoomPath(houseMap, curRoom, target);
    if (!path || !path.length) path = [target];

    var steps = [];
    for (var pi = 0; pi < path.length; pi++) {
      var next = path[pi];
      var r = null;
      try {
        // 🔴 2026-12-14: 他不在用户正在看的这间房 → 沙盒一次只装一间房,
        //   画面里没有他的 actor, 走不到门口 → 只能瞬移 (用户也看不见动画)。
        //   同场景时走正常流程: 走到门口 → 跨房 (用户看得见他走出去)。
        var sameScene = !sceneRoom || curRoom === sceneRoom;
        if (sameScene) {
          r = await requestCommand({ kind: 'enterDoor', doorId: '', roomId: next }, 25000);
        } else {
          r = await requestCommand({ kind: 'companionTravel', roomId: next }, 15000);
        }
      } catch (e) {
        r = { ok: false, error: String((e && e.message) || e) };
      }
      var stepOk = !!(r && r.ok);
      // ⚠️ embed-bridge 的回包是 { ok:true, state:<命令返回值> } ——
      //   walked / teleported 藏在 state 里, 直接读 r.walked 永远是 undefined。
      var st = r && (r.state || r);
      steps.push({
        to: next,
        ok: stepOk,
        walked: !!(st && st.walked),
        teleported: !!(st && st.teleported),
        error: (r && r.error) || (st && st.error) || null
      });
      curRoom = next;   // 下一跳的起点 (他现在已经在这间房了)
      if (!stepOk) {
        return {
          ok: false, error: (r && r.error) || 'travel_failed',
          from: startRoom, to: target, steps: steps
        };
      }
    }
    return { ok: true, moved: true, from: startRoom, to: target, path: path, steps: steps };
  }

  /**
   * 执行一条用户直接下的「让他去哪」命令 (规则认出来的)。
   * @param {object} cmd { kind:'enter', roomId, label }
   */
  async function runCompanionCommand(cmd) {
    if (!cmd || cmd.kind !== 'enter' || !cmd.roomId) return null;
    try {
      var r = await travelCompanionTo(cmd.roomId, { label: cmd.label });
      if (r && r.ok) {
        console.log('[花园小屋] 用户让他' + (cmd.label || '去别处') + ':', JSON.stringify(r));
      } else {
        console.warn('[花园小屋] 命令没执行成:', JSON.stringify(r));
        notifyRoom('他没能走到' + (cmd.label || '那间房') + '。');
      }
      return r;
    } catch (e) {
      console.warn('[花园小屋] 命令出错:', (e && e.message) || e);
      notifyRoom('他这会儿走不过去。');
      return null;
    }
  }

  /** 当前会话里用户最后说的那句话 (同步取, 给规则层用)。 */
  function lastUserText() {
    try {
      var chatId = (global.state && global.state.activeChatId) || '';
      if (!chatId) return '';
      var chat = (global.state && global.state.chats && global.state.chats[chatId]) || null;
      if (!chat || !Array.isArray(chat.history)) return '';
      for (var i = chat.history.length - 1; i >= 0; i--) {
        var m = chat.history[i];
        if (m && m.role === 'user' && typeof m.content === 'string' && m.content.trim()) {
          return m.content;
        }
      }
    } catch (e) { /* ignore */ }
    return '';
  }

  /**
   * 规则层入口: 读用户最后那句话 → 认出「让他去哪」→ 直接执行。
   *
   * ⚠️ 不等模型 —— 模型只负责回话, 走路这件事规则说了算。
   */
  async function runCompanionRule() {
    var text = lastUserText();
    if (!text) return null;
    var cmd = null;
    try {
      var st = await requestCommand({ kind: 'state' }, 6000);
      cmd = parseCompanionCommand(text, (st && st.ok) ? st.state : null);
    } catch (e) { cmd = null; }
    if (!cmd) return null;
    return runCompanionCommand(cmd);
  }

  // ---------------------------------------------------------------- 对外接口

  /**
   * 规范动作 → 小屋命令。
   * @returns {object|null}
   */
  function actionToCommand(action) {
    if (!action) return null;
    switch (action.action) {
      case 'move': return { kind: 'move', target: action.target };
      case 'use': return { kind: 'use', furnitureId: action.furnitureId, interaction: action.interaction || undefined };
      case 'say': return { kind: 'say', text: action.text };
      case 'enter': return { kind: 'enterDoor', doorId: action.doorId || '', roomId: action.roomId || '' };
      case 'stop': return { kind: 'stop' };
      default: return null;
    }
  }

  /**
   * 执行一批解析出来的动作 (来自 AI 回复里的 room_action 指令)。
   *
   * 小屋没开过 → 直接跳过 (AI 还没住进屋, 没地方可去)。
   *
   * @param {Array} actions
   * @returns {Promise<Array>} 每条动作的执行结果
   */
  async function runActions(actions) {
    if (!Array.isArray(actions) || !actions.length) return [];
    if (!frame) return [];
    var results = [];
    for (var i = 0; i < actions.length; i++) {
      var action = actions[i];
      var r;
      // 🔴 2026-12-14: enter 走【多跳】—— 浴室 → 客厅 → 卧室, 一条指令走到底。
      if (action && action.action === 'enter') {
        try {
          r = await travelCompanionTo(action.roomId || '', { doorId: action.doorId || '' });
        } catch (e) {
          r = { ok: false, error: String((e && e.message) || e) };
        }
        results.push(r);
        if (!r || !r.ok) console.warn('[花园小屋] 换房没成:', JSON.stringify(r));
        refreshContext();
        continue;
      }
      var cmd = actionToCommand(action);
      if (!cmd) { results.push({ ok: false, error: 'unknown_action' }); continue; }
      try {
        r = await requestCommand(cmd, 20000);
      } catch (e) {
        r = { ok: false, error: String((e && e.message) || e) };
      }
      results.push(r);
      // 动作跑完, 顺手刷新一下上下文 (位置/家具状态变了)
      if (cmd.kind !== 'describe' && cmd.kind !== 'state') {
        refreshContext();
      }
      results.push(r);
      // 动作跑完, 顺手刷新一下上下文 (位置/家具状态变了)
      if (cmd.kind !== 'describe' && cmd.kind !== 'state') {
        refreshContext();
      }
    }
    return results;
  }

  /**
   * 把 AI 在 330 聊天里说的话同步到小屋里。
   *
   * 2026-12-08 起屋里没有消息面板了, 只剩头顶气泡:
   *   ① companion (男娃) 头顶的粉白气泡 —— 放得下的那部分
   *      (长回复会自动缩字号 + 多停一会儿, 见 RoomScene.showSpeechBubble)
   *   ② 全文留在 330 主聊天框里 (退出小屋回 330 能接着看)
   *
   * 只在【用户正在小屋里】时同步 —— 用户不在屋里时冒了也看不见,
   * 那种情况下的话会写进 330 聊天历史 (见 room-proactive.js)。
   */
  function speakInRoom(text) {
    var body = String(text == null ? '' : text).trim();
    if (!body || !frame || !visible) return Promise.resolve({ ok: false, error: 'room_not_visible' });
    // 全文回传一份, 让小屋里那条输入框把「对方正在输入…」的提示收掉
    postToFrame({ type: 'room:chat', role: 'ai', text: body });
    // 头顶气泡: 屋里唯一能看到的内容, 上限放宽到 80 字 (气泡会自动缩字号)
    var brief = body.length > 80 ? body.slice(0, 80) + '…' : body;
    return requestCommand({ kind: 'say', who: 'companion', text: brief }, 8000);
  }

  /**
   * 让房间里的 companion 动起来 —— **330 的 AI 调这个**。
   *
   * 命令形状 (跟房间前端接口一致):
   *   { kind: 'move',      target: { kind: 'tile'|'furniture'|'character', ... } }
   *   { kind: 'use',       furnitureId, interaction }
   *   { kind: 'stop' }
   *   { kind: 'enterDoor', doorId, roomId }
   *   { kind: 'say',       text }
   *   { kind: 'describe' }
   *   { kind: 'state' }
   *   { kind: 'identity',  owner: { name }, companion: { name } }
   *     ↑ 2026-12-07: 改了角色名之后推给房间, 头顶立刻换成新名字。
   *
   * 返回 { ok: true } 表示命令已经送进沙盒 (沙盒执行结果走
   * 'room:commandResult' 消息回来)。
   */
  global.gardenRoomCommand = function (cmd) {
    if (!frame) return { ok: false, error: 'room_not_open' };
    var sent = postToFrame({ type: 'room:command', id: Date.now(), cmd: cmd || {} });
    return sent ? { ok: true } : { ok: false, error: 'post_failed' };
  };

  /** 同上, 但等小屋里真的执行完 (拿到结果)。 */
  global.gardenRoomRequest = function (cmd, timeoutMs) {
    return requestCommand(cmd, timeoutMs);
  };

  /** 执行一批解析出来的动作 (AI 回复里的 room_action)。 */
  global.gardenRoomRunActions = function (actions) {
    return runActions(actions);
  };


  /**
   * 规则层入口 (给 ai-response.js 调): 认用户最后那句话里的「让他去哪」并执行。
   *
   * ⚠️ 调用时机必须在【气泡冒完之后】—— 气泡先冒, 命令后走 (跟宠物那条一样)。
   */
  global.gardenRoomRunCompanionRule = function () {
    return runCompanionRule();
  };
  /** 当前会话里用户最后说的那句话 (同步)。 */
  global.gardenRoomLastUserText = function () {
    return lastUserText();
  };
  /** 同步认出「让他去哪」(不需要屋子状态) —— 给 ai-response.js 判断「要不要让模型那条 enter 靠边」。 */
  global.gardenRoomRecognizeCompanionCommand = function (text) {
    return recognizeCompanionCommand(text);
  };
  /** 只认不执行 (给测试/调试用)。 */
  global.gardenRoomParseCompanionCommand = function (text, state) {
    return parseCompanionCommand(text, state);
  };
  /** 房间寻路 (给测试用)。 */
  global.gardenRoomFindRoomPath = function (houseMap, from, to) {
    return findRoomPath(houseMap, from, to);
  };

  /**
   * 抓一帧屋里的画面 (给主 API 真的看到)。
   *
   * 🔴 2026-12-11: 走的是沙盒里的 Phaser canvas (同源 iframe, 直接拿得到),
   *   沙盒那边已经缩到 512px 的 jpeg —— 主 API 按 token 收费, 不能再大。
   *
   * @param {{maxSize?:number, quality?:number}} options
   * @returns {Promise<{ok:boolean, url?:string, width?:number, height?:number, error?:string}>}
   */
  global.gardenRoomCaptureFrame = async function (options) {
    if (!frame || !ready) return { ok: false, error: 'room_not_ready' };
    var opts = options || {};
    var r = await requestCommand({
      kind: 'capture',
      maxSize: opts.maxSize || ROOM_FRAME_MAX_SIZE,
      quality: typeof opts.quality === 'number' ? opts.quality : ROOM_FRAME_QUALITY
    }, 8000);
    if (r && r.ok && r.state) return r.state;
    return { ok: false, error: (r && r.error) || 'capture_failed' };
  };

  /** 场景签名 (画面变了没) —— 给主聊天判断要不要再发一张图。 */
  global.gardenRoomSceneSignature = function () {

    return cachedSceneSignature;
  };
  /**
   * 等小屋就绪 (2026-12-14: 「在屋里调」得先把小屋拉出来)。
   */
  function waitRoomReady(timeoutMs) {
    if (ready) return Promise.resolve(true);
    return new Promise(function (resolve) {
      var timer = setTimeout(function () { cleanup(); resolve(false); }, timeoutMs || 25000);
      function onMessage(event) {
        if (d_isForeign(event, frame)) return;
        if ((event.data || {}).type !== 'room:ready') return;
        cleanup();
        resolve(true);
      }
      function cleanup() {
        clearTimeout(timer);
        global.removeEventListener('message', onMessage);
      }
      global.addEventListener('message', onMessage);
    });
  }

  /**
   * 「在屋里调」(2026-12-14)。
   *
   * 【为什么走这里】
   *   用户原话: 「在设置里缩放, 完了又看不到效果, 还要返回小屋去让AI坐沙发上去看看,
   *              不对又去设置里盲猜, 好难啊, 能做成家庭影院里的那种吗?」
   *   → 把小屋拉出来, 让用户在里面【实际画面】上直接拖动/捏合角色, 调完点【完成】。
   *
   * 【等很久是正常的】
   *   用户可能要拖半天才点完成 —— 所以超时给得很长 (30 分钟)。
   *
   * @param {{role:string, path:string, pose?:string|null, label?:string}} req
   * @returns {Promise<{ok:boolean, error?:string, layout?:object}>}
   */
  global.gardenRoomCharAdjust = async function (req) {
    // 2026-12-15: 记下进来之前小屋是开着还是藏着的 ——
    //   从齿轮进来的 (我的人物) 小屋是藏着的 → 调完要藏回去, 回到「我的人物」页;
    //   以前调完把用户留在屋里 (设置页被 iframe 盖着), 看着就是「保存后图没了」。
    var wasVisible = visible;
    if (!frame) {
      everOpened = true;
      createFrame();
    }
    var ok = await waitRoomReady(30000);
    if (!ok) {
      if (!wasVisible) closeGardenRoom();
      return { ok: false, error: 'room_not_ready' };
    }
    showGardenRoom();
    // 2026-12-15: showGardenRoom 同步改完样式, 布局要下一帧才更新 → 立刻发命令时
    //   小屋里的 start() 会撞上 canvas 高度 0 的窗口 (返回 no_canvas)。
    //   这里先等两帧 (rAF 不跑也有 160ms 兜底); 小屋那边 start() 自己也会等 (双保险)。
    await new Promise(function (resolve) {
      var done = false;
      function fin() { if (done) return; done = true; resolve(); }
      try {
        global.requestAnimationFrame(function () {
          global.requestAnimationFrame(fin);
        });
      } catch (e) { /* ignore */ }
      setTimeout(fin, 160);
    });
    var r;
    try {
      r = await requestCommand({
        kind: 'charAdjust',
        role: req && req.role,
        path: req && req.path,
        pose: (req && req.pose) || null,
        label: (req && req.label) || '',
      }, 30 * 60 * 1000);
    } finally {
      // 调完 (完成 / 取消 / 失败) 都回到用户进来前的样子
      if (!wasVisible) closeGardenRoom();
    }
    // ⚠️ requestCommand 外面那层是 { ok, state }, 真正结果在 state 里
    //   (embed-bridge 的 runCommand 统一包了一层)。这里拆开, 调用方只看一层。
    if (r && r.ok && r.state && typeof r.state === 'object') r = r.state;
    if (!r || !r.ok || !r.layout) return r || { ok: false, error: 'char_adjust_failed' };
    // 调好的结果直接落库 (调用方不用记得存) —— 下次进小屋自动套上。
    try {
      var store = global.RoomCharacterStore;
      if (store && typeof store.setSlotLayout === 'function') {
        await store.setSlotLayout(req && req.path, r.layout);
      }
    } catch (error) {
      console.warn('[room-host] 存调整结果失败', error);
    }
    return r;
  };

  /**
   * 图书馆沙盒 (读书屋)。
   *
   * 【为什么不能直接调 openReadingRoomFromHome 就完事】
   *   那个函数是桌面「图书馆」图标用的 —— 它是个【开关】: 开着再点一次会【退出】。
   *   小屋里点书桌是「跳过去」, 不是「切换」, 所以先看开着没, 开着了就别动它。
   *
   * 【为什么用 openReadingRoomFromHome 而不是 openReadingRoom】
   *   open() 要求有【当前会话】; 没有就用最近聊过的那条顶上 —— 那套兜底在
   *   openFromHome 里。小屋这边没有当前会话是常事 → 走 openFromHome 那条路更稳。
   */
  function openReadingSandbox() {
    try {
      var rr = global.ReadingRoom;
      if (rr && typeof rr.isOpen === 'function' && rr.isOpen()) return true;
    } catch (e) { /* ignore */ }
    var fn = global.openReadingRoomFromHome || global.openReadingRoom;
    if (typeof fn !== 'function') return false;
    try { fn(); } catch (e) { return false; }
    return true;
  }

  /** 「给 AI 看画面」开关 + 帧策略 (给主聊天那边读)。 */
  global.gardenRoomVisionEnabled = visionEnabled;
  global.gardenRoomFramePolicy = {
    everyTurn: ROOM_FRAME_EVERY_TURN,
    maxSize: ROOM_FRAME_MAX_SIZE,
    quality: ROOM_FRAME_QUALITY
  };

  /**
   * 全屋地图: 每间房 + 那间房里【能交互】的家具。
   *
   * 【为什么必须有】
   *   gardenRoomContext() 只有**当前这间房**的家具 (小屋一次只装一间房)。
   *   AI 要「自己挑一个房间做点什么」, 就得先知道别的房间里有什么。
   *
   * @param {{force?:boolean}} options force=true 时忽略缓存重新拉
   * @returns {Promise<Array|null>} [{roomId, furniture:[{id,label,interactions}], doors:[...]}]
   */
  global.gardenRoomHouseMap = async function (options) {
    var force = !!(options && options.force);
    var fresh = cachedHouseMap && (Date.now() - cachedHouseMapAt) < 5 * 60 * 1000;
    if (!force && fresh) return cachedHouseMap;
    if (!frame || !ready) return cachedHouseMap;
    var r = await requestCommand({ kind: 'houseMap' }, 8000);
    if (r && r.ok && r.state && Array.isArray(r.state.rooms)) {
      cachedHouseMap = r.state.rooms;
      cachedHouseMapAt = Date.now();
    }
    return cachedHouseMap;
  };

  /**
   * 把 AI (companion) 送到某间房, **并把画面切到那间房**。
   *
   * ⚠️ 只有「用户不在小屋里」时才可以调 —— 画面一切, 用户正在看的房间就变了,
   *    糖糖也会跟着瞬移过去 (owner 的房间恒等于用户视野)。
   *    调用方 (room-proactive.js) 负责判断用户在不在这屋里。
   */
  global.gardenRoomTravel = async function (roomId) {
    if (!frame || !ready) return { ok: false, error: 'room_not_ready' };
    var r = await requestCommand({ kind: 'travel', roomId: roomId }, 20000);
    if (r && r.ok) refreshContext();
    return r;
  };

  /**
   * 房间 id -> 中文名 (给 AI 看的那份清单用)。
   */
  global.gardenRoomRoomLabel = function (roomId) {
    return ROOM_LABELS[roomId] || String(roomId || '');
  };

  /**
   * 屋里两个人现在的名字 (「我的人物」里改过的名字优先)。
   * 自主生活播报要用角色名 —— 播报长这样: 「（沈清越）走到卧室, 躺到床上」。
   */
  global.gardenRoomIdentity = function () {
    return resolveIdentity();
  };

  /**
   * AI (companion) 现在的状态: 在哪间房 / 在干什么 / 正用哪件家具。
   * 「在不在睡觉」就是靠它判断的 (activity === 'sleep')。
   */
  global.gardenRoomCompanionState = async function () {
    if (!frame || !ready) return null;
    var r = await requestCommand({ kind: 'state' }, 8000);
    if (!r || !r.ok || !r.state) return null;
    var chars = r.state.characters || [];
    for (var i = 0; i < chars.length; i++) {
      if (chars[i] && chars[i].id === 'companion') return chars[i];
    }
    return null;
  };

  /** 把 AI 说的话同步到小屋头顶气泡 (仅用户正在小屋里时)。 */
  global.gardenRoomSpeak = function (text) {
    return speakInRoom(text);
  };

  /** 让 AI 在小屋里说一句话 (头顶冒粉白气泡)。 */
  global.gardenRoomSay = function (text, options) {
    return requestCommand({ kind: 'say', text: text, options: options || {} });
  };

  global.openGardenRoom = openGardenRoom;
  global.closeGardenRoom = closeGardenRoom;
  global.showGardenRoom = showGardenRoom;
  global.ensureGardenRoom = ensureGardenRoom;
  /** 小屋里点齿轮 → 打开「我的人物」页; 返回键再调 backFromRoomCharacterSettings() 回小屋。 */
  global.openRoomCharacterSettings = openRoomCharacterSettings;
  global.backFromRoomCharacterSettings = backFromRoomCharacterSettings;
  /** 小屋这次该跟谁说话 (当前会话 → 最近聊过的那条)。room-proactive.js 也用。 */
  global.gardenRoomResolveChat = resolveRoomChat;
  global.isGardenRoomOpen = function () { return !!frame; };
  global.isGardenRoomVisible = function () { return !!frame && visible; };
  global.isGardenRoomReady = function () { return ready; };
  /** 屋里那只宠物叫什么 (2026-12-12: @渺渺 路由要用)。 */
  global.gardenRoomPetName = roomPetName;
  global.hasUsedGardenRoom = function () { return everOpened; };
  global.gardenRoomRefreshContext = refreshContext;
  global.gardenRoomContext = getCachedContext;
  global.gardenRoomActionRules = getCachedActionRules;
  // 2026-12-11: 「AI 自主生活」开关开着没 —— 主聊天和小屋都以它为准
  global.gardenRoomAutonomyEnabled = autonomyEnabled;
})(window);
