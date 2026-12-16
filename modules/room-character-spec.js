// ============================================================================
// room-character-spec.js — 花园小屋 · 人物素材规格表 (2026-12-07)
// ============================================================================
//
// 【这个文件干什么】
//   把「用户到底要上传哪几张图」变成一张**看得见的清单**, 并且这张清单是
//   【从房间自己的角色包里推导出来的】, 不是手写死的 —— 房间改一次, 清单自动跟着变。
//
// 【为什么不能让用户自己打包 + 自己起文件名】
//   房间的贴图不是随便什么图都能塞进去:
//     · 站立/走路  → 统一画布 192×304, 脚底锚点 (96,296)
//     · 坐/坐地    → 统一画布 192×280, 臀锚点 (96,152)
//     · 躺/睡      → 统一画布 224×336, 枕锚点 (112,62)
//     · 坐吧台     → 原图尺寸直接画 (引擎 free 模式)
//   画布尺寸和锚点是引擎算站位的依据, 比例不一致角色就会变形/陷进地板。
//   → 所以上传时【自动缩放到规定画布】, 用户只需要挑对是哪一张, 不用管尺寸、命名、打包。
//
// 【清单从哪来】
//   room-sandbox/room/assets/room-v2/config/character-pack.json
//     · roles.<role>.outfits.default.frames.idle.<dir>      → 站立 4 张
//     · roles.<role>.outfits.default.frames.walk.<dir>.<帧> → 走路 4 方向 × 3 帧 = 12 张
//     · roles.<role>.outfits.default.frames.actions.<动作>  → 坐/坐地/歇/睡/坐吧台 = 5 张
//   canvases.<name>.size → 那张图该缩到多大
//   actionCanvases.<动作> → 这个动作用哪块画布 ("free" = 原图尺寸)
//
// 【为什么跳过 read / work】
//   角色包里 actions.read 和 actions.work 指向的就是 actions.sit 那张图 (占位用的)。
//   我们按【贴图路径】存用户上传的图, 所以用户换了「坐」, 看书/工作会跟着一起换 ——
//   清单里就不必再列一遍, 免得让人以为要传两次同一张。
// ============================================================================

(function (global) {
  'use strict';

  // 角色包在 330 里的位置 (?v=2 → 走 network-first, 改了立刻生效; 断网回落到预缓存那份)
  var PACK_URL = 'room-sandbox/room/assets/room-v2/config/character-pack.json?v=3';

  // 双人效果图清单 (2026-12-11)。?v= 必须跟 room-sandbox/room/main.js 的 actionPack 一致。
  var ACTION_PACK_URL = 'room-sandbox/room/assets/room-v2/config/action-pack.json?v=pose33';

  // 角色包里的贴图路径是【相对沙盒根】的 (room/assets/...), 宿主页要用它当缩略图地址
  // 就得先补上沙盒这一层 —— 否则 404, 格子里全是裂图。
  var SANDBOX_ROOT = 'room-sandbox/';

  var ROLE_LABELS = { owner: '我', companion: 'AI 角色', pet: '宠物' };
  var GROUP_LABELS = { idle: '站立', walk: '走路', action: '动作' };
  var DIR_LABELS = { down: '正面', up: '背面', left: '左', right: '右' };
  var ACTION_LABELS = {
    sit: '坐',
    sit_floor: '坐地上',
    rest: '歇着',
    sleep: '睡觉',
    sit_bar: '坐吧台',
    read: '看书',
    work: '工作',
    scrub: '搓泡泡',
    cook: '做饭',
  };

  // 动作 → 画布。跟引擎 RoomScene.js 的 ACTION_POSES 一一对应。
  // 这里是【兜底】, 权威在 character-pack.json 的 actionCanvases (新加的字段)。
  var FALLBACK_ACTION_CANVASES = {
    sit: 'seated',
    sit_floor: 'seated',
    read: 'seated',
    work: 'seated',
    rest: 'lying',
    sleep: 'lying',
    sit_bar: 'free',
    cook: 'free',
  };

  // 这些动作在角色包里是【别名】(指向 sit 那张图), 清单里跳过
  var ALIAS_ACTIONS = { read: true, work: true };

  // ---- 锚点模式 (2026-12-14) ----
  //   foot   : 内容【底边】贴锚点 y (脚底踩在地上)
  //   hip    : 内容【顶端 + HIP_RATIO×内容高】贴锚点 y (髋关节落在锚点上)
  //   pillow : 内容【顶端】贴锚点 y - PILLOW_HEAD_OFFSET (脑袋落在枕头上)
  // 数值都是量内置素材反推的, 注释在文件头。
  var ANCHOR_MODES = {
    footAnchor: 'foot',
    hipAnchor: 'hip',
    pillowAnchor: 'pillow',
  };
  var HIP_RATIO = 0.6;          // 坐姿: 髋关节在人物高度里的位置
  var PILLOW_HEAD_OFFSET = 23;  // 躺姿: 头顶比枕锚点高多少

  // ---- 双人效果图 (2026-12-11) ----
  // 两个人同时用一件家具时换的那张图, 数据在 action-pack.json 的 duoActions 里,
  // 不在角色包里 —— 所以以前这份清单里根本没有它们。
  var DUO_FURNITURE_LABELS = {
    carpet: '地毯',
    'pink-european-bed': '床',
    sofa: '沙发',
    'cinema-sofa': '影院沙发',
    bathtub: '浴缸',
  };
  var DUO_INTERACTION_LABELS = { sit: '坐', sleep: '睡觉', bathe: '泡澡', rest: '歇着' };

  function stripQuery(p) {
    return String(p || '').split('?')[0];
  }

  /**
   * 双人效果图清单。按【物理文件】去重 —— 客厅沙发和书房影院沙发用的就是同一张
   * sofa-sit.png (只是 ?v= 不同), 列两遍会让人以为要传两次同一张。
   * target 恒为 null: 双人图【不按统一画布】, 但也不是「原样存」——
   * 2026-12-12 起改成【自动归一化到屋里内置那张的像素尺寸】
   * (action-pack.json 里的 transform.scale / 帧尺寸都是按内置图像素算的,
   *  归一化之后 transform 不用动, 显示多大由屋里定)。
   * align: 'bottom' —— 双人图的 transform 是照着「内容贴着图片底边」反推的。
   */
  function buildDuoSlots(actionPack) {
    var list = (actionPack && actionPack.duoActions) || [];
    var byPath = {};
    var order = [];
    list.forEach(function (item) {
      if (!item || !item.path) return;
      var phys = stripQuery(item.path);
      var furn = DUO_FURNITURE_LABELS[item.furniture] || item.furniture;
      var act = DUO_INTERACTION_LABELS[item.id] || item.id;
      var name = furn + ' · ' + act;
      var existing = byPath[phys];
      if (existing) {
        if (existing.usedBy.indexOf(name) < 0) existing.usedBy.push(name);
        return;
      }
      var slot = {
        role: 'duo',
        group: 'duo',
        dir: '',
        frame: 0,
        path: phys,
        target: null,
        align: 'bottom',
        raw: true,
        label: name,
        usedBy: [name],
        sprite: item.sprite || null,
        // 2026-12-14: 双人图每一张自己一组 (画布 = 屋里内置那张的像素, 自由画布)
        groupKey: 'duo:' + phys,
        anchor: null,
      };
      byPath[phys] = slot;
      order.push(slot);
    });
    return order;
  }

  /**
   * 这个角色在这个画布里的【身体框】(没有就返回 null = 缩进整张画布)。
   *
   * 只有「画在画布里的小图」才需要它 —— 目前是宠物「渺渺」:
   * 同一张 192×304 画布, 人占 240px 高, 猫只占 90px。
   * 按整张画布缩, 传进来的猫会被撑成人大。
   *
   * ⚠️ 走路帧要再除以 WALK_DISPLAY_SCALE (1.09):
   *   引擎播走路时会把贴图放大 1.09 倍 (走路帧原本就画小 1/1.09), 框不除就会走起来大 9%。
   *   这个 1.09 跟 RoomScene.js 里那个常量必须一致 (有探针守着)。
   */
  var WALK_DISPLAY_SCALE = 1.09;

  function contentBoxOf(role, canvasName, isWalk) {
    if (!role || !canvasName || canvasName === 'free') return null;
    var boxes = role.contentBox;
    var box = boxes && boxes[canvasName];
    if (!box || !(box.width > 0) || !(box.height > 0)) return null;
    var k = isWalk ? WALK_DISPLAY_SCALE : 1;
    return {
      width: Math.max(1, Math.round(box.width / k)),
      height: Math.max(1, Math.round(box.height / k)),
      bottom: Number(box.bottom) || 0,
    };
  }

  function canvasSize(canvases, name) {
    if (!name || name === 'free') return null;
    var c = canvases && canvases[name];
    if (!c || !Array.isArray(c.size)) return null;
    return [c.size[0], c.size[1]];
  }

  /**
   * 内容在画布里该贴哪边 —— 直接从【锚点位置】推出来, 不写死。
   *
   * 为什么要有这个: 引擎是按「画布尺寸 + 锚点」算角色站位的
   * (脚底锚点 footAnchor 在 304 高的画布的第 296 行 = 贴底;
   *  臀锚点 hipAnchor 在 280 高的画布的第 152 行 = 居中;
   *  枕锚点 pillowAnchor 在 336 高的画布的第 62 行 = 贴顶)。
   * 用户传的图比例跟画布不一样时, 缩进来会留一条透明边 ——
   * 留在上边, 人就悬空; 留在下边, 人就陷进地板。所以边要贴对。
   */
  function canvasAlign(canvases, anchors, name) {
    if (!name || name === 'free') return 'bottom';
    var c = canvases && canvases[name];
    if (!c || !Array.isArray(c.size)) return 'center';
    var anchor = anchors && anchors[c.anchor];
    if (!anchor || !c.size[1]) return 'center';
    var ratio = anchor.y / c.size[1];
    if (ratio < 0.34) return 'top';
    if (ratio > 0.66) return 'bottom';
    return 'center';
  }


  /**
   * 这张画布的锚点 (角色包 canvases.<name>.anchor → anchors.<name>)。
   * 拿不到就返回 null —— 自由画布 (free) 和双人图走的是【按整张图贴边】的老路。
   */
  function canvasAnchor(canvases, anchors, name) {
    if (!name || name === 'free') return null;
    var c = canvases && canvases[name];
    if (!c || !Array.isArray(c.size)) return null;
    var a = anchors && anchors[c.anchor];
    if (!a) return null;
    return {
      x: Number(a.x) || 0,
      y: Number(a.y) || 0,
      mode: ANCHOR_MODES[c.anchor] || 'foot',
    };
  }

  // ---- 装扮 (2026-12-16) ----
  //   「装扮」= 一整套图 (站立/走路/动作), 同一角色可以有多套 (原装 / 睡衣 / 夏装…)。
  //   没传图的格子【自动回落】到原装同名那张 —— 回落是【每格独立】的:
  //   装扮的 idle/down 传了 → 用这套的; walk 没传 → 用原装那张。
  //   怎么落到引擎里: 装扮格的【专属路径】= outfitSlotPath(role, outfit, 原装路径)
  //   (沙盒 room-character-store.js 的 apply 用同一个模板拼, 两边必须一致);
  //   角色包里的帧路径在运行时按这个模板拼好: 有上传就用专属路径, 没有就用原装路径。
  var OUTFIT_SLOT_PREFIX = 'outfit-slot/';

  function outfitSlotPath(roleId, outfitId, defaultPath) {
    return OUTFIT_SLOT_PREFIX + roleId + '/' + outfitId + '/' + defaultPath;
  }

  function slotOf(roleId, group, dir, frameIndex, path, target, label, align, box, groupKey, anchor) {
    return {
      role: roleId,
      group: group,
      dir: dir || '',
      frame: frameIndex || 0,
      path: path,
      target: target,               // [w,h] 或 null (free = 按屋里内置那张的像素)
      align: align || 'center',     // 内容在画布里贴哪边 (脚底/枕锚点要贴边)
      box: box || null,             // 画布里的身体框 (宠物用: 缩进框而不是整张画布)
      // 2026-12-14: 这一格属于哪一组 —— 「组内统一缩放」按组算。
      //   move = 站立 + 走路 (走路帧是画布里画小 1/1.09 的, 必须跟站立一起归一化,
      //         否则角色一走起来就忽大忽小)
      //   action:<名字> = 单张动作, 自己一组
      //   duo:<路径> = 双人图, 自己一组
      groupKey: groupKey || (group + ':' + (dir || frameIndex || '')),
      // 2026-12-14: 这张画布的锚点 —— 内容按它对齐 (foot/hip/pillow)
      anchor: anchor || null,
      label: label,
    };
  }

  /**
   * 从角色包推出每个角色的上传清单。
   * @returns {{roles: Array<{id,label,displayName,slots:Array}>}}
   */
  function buildSlots(pack, actionPack, options) {
    options = options || {};
    // 2026-12-16: 装扮 ——
    //   options.outfits  = 装扮表 { <role>: { list: [{id,name}], active } } (存 IndexedDB meta)
    //   options.selected = 每角色当前选中的装扮 { <role>: <outfitId> } (可缺, 缺了用 meta.active)
    var outfitMeta = options.outfits || {};
    var selected = options.selected || {};
    var roles = [];
    if (!pack || !pack.roles) return { roles: roles };
    var canvases = pack.canvases || {};
    var anchors = pack.anchors || {};
    var actionCanvases = pack.actionCanvases || FALLBACK_ACTION_CANVASES;

    Object.keys(pack.roles).forEach(function (roleId) {
      var role = pack.roles[roleId];
      // 2026-12-12: uploadHidden 的角色不出现在上传页。
      //   ⚠️ 宠物「渺渺」已经开了页签 —— 靠的是 contentBox (缩进框, 不缩进整张画布),
      //   所以这里不再有角色被藏起来。这个开关留着: 以后有别的「画在画布里的小图」
      //   角色又没配 contentBox 时, 可以用它先藏起来。
      if (role.uploadHidden === true) return;
      var defaultOutfitName = role.defaultOutfit || 'default';
      var meta = outfitMeta[roleId] || null;
      var list = (meta && Array.isArray(meta.list) && meta.list.length)
        ? meta.list.slice() : [{ id: defaultOutfitName, name: '原装' }];
      if (!list.some(function (o) { return o && o.id === defaultOutfitName; })) {
        list.unshift({ id: defaultOutfitName, name: '原装' });
      }
      var want = selected[roleId] || (meta && meta.active) || defaultOutfitName;
      // 2026-12-16: 自己建的装扮不在 character-pack.json 里 (包 json 只有默认那套) ——
      //   合法性按【装扮表 list】校验; 帧结构用默认那套的克隆 (每格换成专属路径, 见 addSlot)。
      var outfitName = list.some(function (o) { return o && o.id === want; }) ? want : defaultOutfitName;
      var outfit = (role.outfits || {})[outfitName] || (role.outfits || {})[defaultOutfitName] || {};
      var frames = outfit.frames || {};
      var isAltOutfit = outfitName !== defaultOutfitName;
      var slots = [];
      // 这一格进清单: 装扮格一律用【专属路径】(传没传都记在专属路径名下, 靠 fallbackPath 回落)。
      function addSlot(group, dir, frameIndex, rawPath, target, label, align, box, groupKey, anchor) {
        var slot = slotOf(roleId, group, dir, frameIndex, rawPath, target, label, align, box, groupKey, anchor);
        slot.outfit = outfitName;
        slot.fallbackPath = rawPath;
        if (isAltOutfit) slot.path = outfitSlotPath(roleId, outfitName, rawPath);
        slots.push(slot);
      }

      // ---- 站立: 4 个方向
      Object.keys(frames.idle || {}).forEach(function (dir) {
        addSlot(
          'idle', dir, 0, frames.idle[dir],
          canvasSize(canvases, 'locomotion'),
          '站立 · ' + (DIR_LABELS[dir] || dir),
          canvasAlign(canvases, anchors, 'locomotion'),
          contentBoxOf(role, 'locomotion', false),
          'move',
          canvasAnchor(canvases, anchors, 'locomotion'),
        );
      });

      // ---- 走路: 4 个方向 × 3 帧 (帧号按数字排, 展示成「第1/2/3帧」)
      Object.keys(frames.walk || {}).forEach(function (dir) {
        var byFrame = frames.walk[dir] || {};
        var keys = Object.keys(byFrame).sort(function (a, b) {
          var na = parseInt(a, 10);
          var nb = parseInt(b, 10);
          if (isNaN(na) && isNaN(nb)) return String(a).localeCompare(String(b));
          if (isNaN(na)) return 1;
          if (isNaN(nb)) return -1;
          return na - nb;
        });
        keys.forEach(function (key, index) {
          addSlot(
            'walk', dir, index + 1, byFrame[key],
            canvasSize(canvases, 'locomotion'),
            '走路 · ' + (DIR_LABELS[dir] || dir) + ' 第' + (index + 1) + '帧',
            canvasAlign(canvases, anchors, 'locomotion'),
            contentBoxOf(role, 'locomotion', true),
            'move',
            canvasAnchor(canvases, anchors, 'locomotion'),
          );
        });
      });

      // ---- 动作: 坐 / 坐地 / 歇 / 睡 / 坐吧台 (read、work 是别名, 跳过)
      Object.keys(frames.actions || {}).forEach(function (action) {
        if (ALIAS_ACTIONS[action]) return;
        var value = frames.actions[action];
        if (typeof value !== 'string') return;   // work 是 {0:path,1:path}, 已跳过
        var canvasName = actionCanvases[action];
        addSlot(
          'action', action, 0, value,
          canvasName === 'free' ? null : canvasSize(canvases, canvasName),
          ACTION_LABELS[action] || action,
          canvasName === 'free' ? 'bottom' : canvasAlign(canvases, anchors, canvasName),
          contentBoxOf(role, canvasName, false),
          'action:' + action,
          canvasAnchor(canvases, anchors, canvasName),
        );
      });

      roles.push({
        id: roleId,
        label: ROLE_LABELS[roleId] || roleId,
        displayName: role.displayName || roleId,
        slots: slots,
        // 2026-12-16: 这个角色的装扮表 + 当前选中的那套
        outfits: list,
        outfit: outfitName,
        defaultOutfit: defaultOutfitName,
      });
    });

    // ---- 双人效果图: 单独一个页签 (它不属于任何一个角色) ----
    var duoSlots = buildDuoSlots(actionPack);
    if (duoSlots.length) {
      roles.push({
        id: 'duo',
        label: '双人',
        displayName: '双人效果图',
        slots: duoSlots,
      });
    }

    return { roles: roles };
  }

  /** 拉角色包 (带 ?v= → network-first, 断网自动回落预缓存那份)。 */
  async function loadPack() {
    var response = await fetch(PACK_URL, { cache: 'no-store' });
    if (!response.ok) throw new Error('角色包读取失败: ' + response.status);
    return await response.json();
  }

  /** 拉双人效果图清单 (action-pack.json, ?v= 跟沙盒 main.js 里那个保持一致)。 */
  async function loadActionPack() {
    var response = await fetch(ACTION_PACK_URL, { cache: 'no-store' });
    if (!response.ok) throw new Error('双人图清单读取失败: ' + response.status);
    return await response.json();
  }

  global.RoomCharacterSpec = {
    PACK_URL: PACK_URL,
    SANDBOX_ROOT: SANDBOX_ROOT,
    ROLE_LABELS: ROLE_LABELS,
    GROUP_LABELS: GROUP_LABELS,
    DIR_LABELS: DIR_LABELS,
    ACTION_LABELS: ACTION_LABELS,
    buildSlots: buildSlots,
    buildDuoSlots: buildDuoSlots,
    outfitSlotPath: outfitSlotPath,
    OUTFIT_SLOT_PREFIX: OUTFIT_SLOT_PREFIX,
    canvasAlign: canvasAlign,
    canvasAnchor: canvasAnchor,
    contentBoxOf: contentBoxOf,
    ANCHOR_MODES: ANCHOR_MODES,
    HIP_RATIO: HIP_RATIO,
    PILLOW_HEAD_OFFSET: PILLOW_HEAD_OFFSET,
    WALK_DISPLAY_SCALE: WALK_DISPLAY_SCALE,
    loadPack: loadPack,
    loadActionPack: loadActionPack,
    ACTION_PACK_URL: ACTION_PACK_URL,
  };
})(window);
