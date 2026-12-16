/**
 * 花园小屋 → 330 的宿主桥接 (2026-12-07)
 * ============================================================================
 *
 * ⚠️ 这个文件**只存在于 room-sandbox/** 里, room-mcp-kit 仓库本体不带它。
 *    这样小屋既能独立跑 (room-mcp-kit/web/), 又能被 330 用 iframe 挂进去。
 *
 * 干两件事:
 *
 *   1. 左上角那个 ⌂ HOME 变成「退出回 330 首页」——
 *      独立跑的时候它本来是没用的死元素, 嵌进 330 之后才有意义。
 *
 *   2. 宿主发来的命令 → 直接调房间自己的前端接口 `__roomServiceClient`。
 *      这就是取代以前那套 MCP 工具的路子:
 *      330 的 AI 说「去沙发上坐着」→ 宿主转成一条命令 → 房间调
 *      `moveCompanion` / `useCompanionFurniture` 执行。
 *      (AI 怎么把一句话变成命令, 是 330 聊天层的事, 不归这个文件管。)
 * ============================================================================
 */
(function () {
  'use strict';

  function postToHost(payload) {
    try { parent.postMessage(payload, '*'); } catch (e) { /* noop */ }
  }

  // ---------------------------------------------------------------- 返回按钮

  function wireBackButton() {
    var back = document.querySelector('.room-back');
    if (!back || back.dataset.embedWired === '1') return;
    back.dataset.embedWired = '1';
    back.removeAttribute('aria-hidden');
    back.setAttribute('role', 'button');
    back.setAttribute('tabindex', '0');
    back.setAttribute('aria-label', '返回');
    back.style.cursor = 'pointer';
    back.title = '返回';
    var go = function () { postToHost({ type: 'room:closed' }); };
    back.addEventListener('click', go);
    back.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); }
    });
  }

  // ---------------------------------------------------------------- 我的人物入口

  /**
   * 画面右上角的齿轮 → 宿主的「我的人物」设置页 (2026-12-09)。
   *
   * 【为什么要点一下才知道】
   *   「我的人物」那页 (上传人物图 + 改角色名) 在**宿主**的 index.html 里,
   *   小屋是全屏 iframe, 自己画不出那一页 —— 所以 postMessage 让宿主显示它。
   *
   * 【为什么放画面上】
   *   原来这个入口藏在宿主的「外观设置」页里, 谁都找不到 (用户原话:
   *   「这个保存页弄到外观设置页里谁找得到」)。现在从画面右上角直接点得着。
   */
  function wireCharacterGear() {
    var gear = document.getElementById('room-character-gear');
    if (!gear || gear.dataset.embedWired === '1') return;
    gear.dataset.embedWired = '1';
    gear.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      postToHost({ type: 'room:open-character-settings' });
    });
  }

  // ---------------------------------------------------------------- 跳转类家具

  /**
   * 小屋里点了「跳转类」家具 (2026-12-12: 书房墙上那台大电视) → 告诉宿主。
   *
   * 【为什么不自己开】
   *   影院沙盒是宿主那边的页面 (cinema-sandbox/index.html), 聊天数据 /
   *   API 预设 / 影院设置全在宿主手里 —— 小屋自己开只能开一个空壳。
   */
  function wireOpenTarget() {
    globalThis.addEventListener('room:open-target', function (event) {
      var target = String((event && event.detail && event.detail.target) || '');
      if (!target) return;
      postToHost({ type: 'room:open-target', target: target });
    });
  }

  // ---------------------------------------------------------------- 衣柜弹窗「管理素材」

  /**
   * 衣柜弹窗里的「管理素材 →」(2026-12-16) → 让宿主打开「我的人物」页,
   * 并预选到那个角色的那套装扮 (宿主那边 RoomCharacterUI.preselect)。
   */
  function wireWardrobeManage() {
    globalThis.addEventListener('room:request-character-settings', function (event) {
      var detail = (event && event.detail) || {};
      postToHost({
        type: 'room:open-character-settings',
        role: String(detail.role || ''),
        outfit: String(detail.outfit || ''),
      });
    });
  }

  // ---------------------------------------------------------------- 命令执行

  /**
   * 命令形状 (跟宿主侧 window.gardenRoomCommand 对齐):
   *   { kind: 'move',      target: { kind: 'tile'|'furniture'|'character', ... } }
   *   { kind: 'use',       furnitureId, interaction }
   *   { kind: 'stop' }
   *   { kind: 'enterDoor', doorId, roomId }
   *   { kind: 'say',       text, who? }
   *     ↑ 2026-12-07: companion 头顶冒一个气泡 (粉白相间)。
   *     ↑ 2026-12-08: who:'owner' → 用户自己头顶冒泡 (小屋输入框打的字)。
   *     ↑ 2026-12-12: who:'pet' → 宠物头顶冒【宠物名气泡】(奶油白药丸, 跟主聊天框桌宠气泡一个造型)。
   *   { kind: 'petWander' }
   *     ↑ 2026-12-12: 让猫在屋里自己动一动 (找件能趴的家具, 或者自己溜达一格)。
   *   { kind: 'state' }
   *   { kind: 'identity',  owner: { name }, companion: { name } }
   *     ↑ 2026-12-07: 宿主改了「我的人物」名字 → 立刻改小屋里的头顶显示。
   *       (名字的权威存在 IndexedDB, 这条只是让已经在跑的房间马上跟上)
   *   { kind: 'houseMap' }
   *     ↑ 2026-12-10: 全屋地图 —— 每间房 + 那间房里能交互的家具。
   *       宿主靠它给 AI 拼「你可以选哪个房间的哪件东西」。
   *   { kind: 'travel', roomId }
   *     ↑ 2026-12-10: 把 companion 送到某间房 (并且把画面切过去)。
   *       小屋一次只装一间房, 不切画面就用不了别间房的家具。
   */
  function runCommand(cmd) {
    var client = globalThis.__roomServiceClient;
    var kind = String((cmd && cmd.kind) || '');
    var promise;
    try {
      if (kind === 'identity') {
        var store = globalThis.RoomCharacterStore;
        promise = (store && typeof store.applyIdentity === 'function')
          ? store.applyIdentity(cmd)
          : Promise.resolve(cmd);
      } else {
        if (!client) return { ok: false, error: 'room_store_not_ready' };
        if (kind === 'move') {
          promise = client.moveCompanion(cmd.target || { kind: 'tile' });
        } else if (kind === 'use') {
          promise = client.useCompanionFurniture(cmd.furnitureId, cmd.interaction);
        } else if (kind === 'stop') {
          promise = client.stopCompanion();
        } else if (kind === 'companionTravel') {
          promise = client.travelCompanion(cmd.roomId);
        } else if (kind === 'enterDoor') {
          // 2026-12-14: roomId 现在是【目标房间】; doorId 可以为空 (沙盒那边自己反查)。
          promise = client.enterDoor(cmd.doorId || "", cmd.roomId || "", cmd.fromRoom || "");
        } else if (kind === 'say') {
          // who=owner → 用户自己头顶冒泡; 不带 who (或 companion) → AI 头顶冒泡;
          // who=pet (2026-12-12) → 宠物 (渺渺) 头顶冒【宠物名气泡】。
          var who = String((cmd && cmd.who) || 'companion');
          if (who === 'owner') {
            promise = client.sayOwner(cmd.text, cmd.options || {});
          } else if (who === 'pet') {
            var petOpts = Object.assign({}, cmd.options || {});
            if (cmd.name) petOpts.name = cmd.name;
            promise = client.sayPet(cmd.text, petOpts);
          } else if (who === 'petChat') {
            // 2026-12-12: 你点它跟它说话、它回你的那一句 —— 淡黄白气泡 (小人同款配色)
            promise = client.sayPetChat(cmd.text, Object.assign({}, cmd.options || {}));
          } else {
            promise = client.sayCompanion(cmd.text, cmd.options || {});
          }
        } else if (kind === 'petWander') {
          // 2026-12-12: 让猫在屋里自己动一动 (纯前端, 不调 API)
          promise = client.wanderPet({
            furnitureId: cmd.furnitureId || '',
            interaction: cmd.interaction || '',
          });
        } else if (kind === 'petTravel') {
          // 2026-12-12: 猫自己溜去别的房间 (不动用户视野)
          promise = client.travelPet(cmd.roomId);
        } else if (kind === 'petCome') {
          // 2026-12-14: 猫走到用户身边 (「让它到我这里来」)
          promise = client.comeToOwner();
        } else if (kind === 'charAdjust') {
          // 2026-12-14: 「在屋里调」—— 宿主让小屋把某个角色摆出来,
          //   等用户在【屋里实际画面】上拖完点【完成】才回包 (可能要等好几分钟)。
          var adjust = globalThis.__roomCharAdjust;
          promise = Promise.resolve(typeof adjust === 'function'
            ? adjust(cmd)
            : { ok: false, error: 'char_adjust_unsupported' });
        } else if (kind === 'charApply') {
          // 2026-12-15: 整组同步 —— 宿主把几张图的新大小一次性发过来, 小屋立刻套上。
          //   (素材页「按调过的那张」用; 「在屋里调」一次只能改一张。)
          var applyMany = globalThis.__roomCharApply;
          promise = Promise.resolve(typeof applyMany === 'function'
            ? applyMany(cmd)
            : { ok: false, error: 'char_apply_unsupported' });
        } else if (kind === 'capture') {
          // 🔴 2026-12-11: 抓一帧屋里的画面 (给主 API 真的看到, 不是文字描述)
          var capture = globalThis.__roomCaptureFrame;
          promise = Promise.resolve(typeof capture === 'function'
            ? capture({ maxSize: cmd.maxSize, quality: cmd.quality })
            : { ok: false, error: 'capture_unsupported' });
        } else if (kind === 'describe') {
          promise = client.describeRoom();
        } else if (kind === 'houseMap') {
          promise = Promise.resolve(client.houseMap());
        } else if (kind === 'travel') {
          promise = client.travelCompanion(cmd.roomId);
        } else if (kind === 'state') {
          promise = Promise.resolve(client.getState());
        } else {
          return { ok: false, error: 'unknown_command:' + kind };
        }
      }
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) };
    }
    return Promise.resolve(promise).then(function (state) {
      return { ok: true, state: state || null };
    }).catch(function (error) {
      return { ok: false, error: String((error && error.message) || error) };
    });
  }

  globalThis.addEventListener('message', function (event) {
    var data = event.data || {};
    if (data.type !== 'room:command') return;
    var result = runCommand(data.cmd);
    if (result && typeof result.then === 'function') {
      result.then(function (r) {
        postToHost({ type: 'room:commandResult', id: data.id, result: r });
      });
    } else {
      postToHost({ type: 'room:commandResult', id: data.id, result: result });
    }
  });

  // ---------------------------------------------------------------- 生命周期

  globalThis.addEventListener('room:ready', function () {
    wireBackButton();
    wireCharacterGear();
    postToHost({ type: 'room:ready' });
  });

  // 房间是单页应用, 返回键的 DOM 要等 Phaser 建完才有 —— 多兜两次。
  document.addEventListener('DOMContentLoaded', wireBackButton);
  setTimeout(wireBackButton, 300);
  setTimeout(wireBackButton, 1200);
  // 齿轮按钮是静态 DOM, DOMContentLoaded 就有 —— 但也兜两次, 免得脚本顺序不对。
  document.addEventListener('DOMContentLoaded', wireCharacterGear);
  setTimeout(wireCharacterGear, 300);
  wireOpenTarget();
  wireWardrobeManage();
})();
