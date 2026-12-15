/* ============================================================================
 * room-char-adjust.js — 「在屋里调」· 照抄家庭影院那套拖动/缩放
 * ============================================================================
 * (2026-12-14 重做。上一版是 RoomScene.charAdjustStart + Phaser 全局 input,
 *  用户真机实测不行, 原话见下面。)
 *
 * 【上一版被否掉的三个原因】用户原话:
 *   「点图片下方的在屋里调整, 又不临时把图贴出来」
 *   「还要调API让AI去做个动作」
 *   「必须两个手指才能拖动, 缩放就异常困难」
 *   「我有一个图试了一晚上也没缩放动」
 *   「那个家庭影院的拖动缩放那么灵活的, 你照那个抄不行吗」
 *
 *   ① 图没贴出来
 *      上一版拿【屋里那个角色】当参照, 而屋里启动时只从 IndexedDB 读一次图 ——
 *      用户刚上传的那张压根还没进屋 → 贴图 key 反查不到 → 屏幕上什么都没有。
 *      这一版直接把【用户上传的那张图】从 IndexedDB 读出来, 贴成一层浮在
 *      画面上的 DOM 图层, 跟屋里贴图在不在完全无关。
 *   ② 还要 AI 去做个动作
 *      上一版得「把角色摆到能摆这个姿势的家具上」才看得到图。
 *      这一版不碰家具、不调 API、不等动作 —— 图直接浮在画面上。
 *   ③ 缩放太难
 *      上一版只有双指捏合, 手大一点就捏不动。
 *      这一版照抄影院: 单指拖动 (pointer) + 双指捏合 (touch) 两路并存,
 *      **再加一条缩放滑条** —— 单手也能精调。
 *
 * 【交互抄哪里】modules/cinema-room.js 的 bindCharGestures() (约 1917-2050 行)
 *   - 双指捏合走 touch 事件: iOS Safari 上第二根手指的 pointerdown 经常落到
 *     父容器 (系统派给它的), pointers 里永远只有一个, 捏合没反应;
 *     touch 的 touches 数组是【整屏级别】的, 不管落在哪个元素上都能收到。
 *   - 单指拖动走 pointer 事件: touch 在某些 WebView 里会被浏览器自己滚走抢走。
 *   - pointerdown 里 setPointerCapture。
 *   - 从双指回到单指要【重新锚定】, 否则会跳一下。
 *   - 位置夹在画面范围内 (影院夹 [-15%, 115%]) —— 别让图被拖出房间。
 *   - 缩放有上下限 (影院 0.35~2.6; 这里 0.3~3) —— 别缩到看不见/放到出屋。
 *
 * 【2026-12-15 真机翻车后的修复】用户原话:
 *   「一点在屋里调整, 不是弹出旧的那个拖动条, 然后什么也调不了, 缩放复原保存
 *     都没用, 也关不到, 卡死, 必须退出软件才能退出调整, 要不就是偶尔弄出来一个
 *     带框的图片, 调整好大小点保存以后, 那张图直接消失了」
 *   ① 不弹图 / 关不掉 / 卡死:
 *      从齿轮进「我的人物」时小屋 iframe 被藏成 1×1 → canvas 是 0 高;
 *      showGardenRoom() 同步改完样式, 布局要下一帧才更新。以前 start() 立刻
 *      canvasBox() → null → 返回 no_canvas; 可 ensureBar() 已经把提示条挂出来
 *      且没设 hidden → 一根看得见、按钮全失灵 (state 是 null, finish 第一行就
 *      return) 的条子糊在屏幕上 → 只能退出软件。
 *      → start() 先等 canvas 有尺寸 (rAF 轮询, 最多 3 秒); 提示条默认 hidden,
 *        只有真正进入调整才显示; 任何失败路径都 hideUI() 收干净; finish()
 *        在 state 为空时也能把残条收掉。
 *   ② 保存后图「消失」:
 *      以前保存只改「角色当前正显示的那张图」—— 调的要是别的朝向 / 走路帧,
 *      预览一收, 屋里什么都不会变 → 看着就像图没了。现在 scene.charAdjustApply
 *      会把角色切到刚调的那张站立图上。
 *      图还能被拖出画面 / 缩到 10% (手机上一二十像素高) → 存下去也像没了;
 *      现在照影院把位置夹在画面 ±15% 内、缩放收窄到 30%~300%。
 *      图解不开也不再贴一个空框出来, 直接失败收场。
 *   ③ 「还原」救不回来:
 *      以前还原 = 回到刚进来时的样子, 而那里面含着上次存进去的偏移 → 再点完成
 *      又把旧偏移原样写回去。现在还原 = 回到原样 (1 倍、不偏移), 点完成就把这张
 *      的 layout 清成 {1,0,0}; 再进来的基准要是已被旧偏移甩出画面, 也会先拉回
 *      画面边上, 看得到才调得动。
 * ========================================================================== */

(function (global) {
  'use strict';

  // 缩放上下限 (存进 layout 的 scale 就是这个倍数)
  // 2026-12-15: 照影院 (0.35~2.6) 收窄 —— 以前 0.1~4 太极端:
  //   缩到 10% 那张图只有十几像素高, 放到 4 倍直接出屋, 存下去就像「图没了」。
  var MIN_SCALE = 0.3;
  var MAX_SCALE = 3;

  // 等画面 (canvas) 有真实尺寸的上限
  var CANVAS_WAIT_MS = 3000;
  // 「调好了」在提示条上留多久
  var HIDE_AFTER_MS = 2000;

  // 当前这次调整 (null = 没在调整)
  var state = null;
  // 每次 start 递增; 异步等待回来发现不是最新一次 → 自己收摊, 不碰界面
  var startSeq = 0;
  // 收「调好了」提示条的定时器
  var hideBarTimer = null;

  function clamp(v, a, b) { return Math.min(b, Math.max(a, v)); }

  // ---------------------------------------------------------------- 坐标换算
  //
  // 【为什么不能直接用 Phaser 的 pointer 坐标】
  //   小屋用 Phaser.Scale.EXPAND (见 room/main.js): canvas 的 backing 是
  //   【父容器 CSS × dpr】, 而 canvas.style 是【父容器 CSS】。
  //   → 画布坐标 (game units) 和 DOM 的 CSS 像素差一个 dpr。
  //   而且 canvas 在 #room-game 里是 margin:auto, 不一定贴在 (0,0)。
  //   所以这里自己换算, 不猜。
  //
  // 【camera.width 是什么】
  //   相机的宽 = scale.width = 画布 backing 宽 (game units)。
  //   getWorldPoint(x, y) 的 x/y 就是这个单位 → 跟它同一套, 换算自洽。

  /** 画面那块 canvas 的位置 (相对 #room-game)。 */
  function canvasBox() {
    var game = document.getElementById('room-game');
    if (!game) return null;
    var canvas = game.querySelector('canvas');
    if (!canvas) return null;
    var gameRect = game.getBoundingClientRect();
    var canvasRect = canvas.getBoundingClientRect();
    if (!canvasRect.width || !canvasRect.height) return null;
    return {
      game: game,
      canvas: canvas,
      offsetX: canvasRect.left - gameRect.left,
      offsetY: canvasRect.top - gameRect.top,
      cssW: canvasRect.width,
      cssH: canvasRect.height,
    };
  }

  /** 等一帧 (rAF 优先; rAF 被停掉也有 setTimeout 兜底, 不会卡死)。 */
  function nextFrame() {
    return new Promise(function (resolve) {
      var done = false;
      function fin() {
        if (done) return;
        done = true;
        resolve();
      }
      if (typeof global.requestAnimationFrame === 'function') {
        try {
          global.requestAnimationFrame(function () { setTimeout(fin, 0); });
        } catch (e) { /* ignore */ }
      }
      setTimeout(fin, 60);
    });
  }

  /**
   * 等画面 (canvas) 有真实尺寸。
   * 2026-12-15: 从齿轮进来时小屋 iframe 刚被拉出来, canvas 有一小会儿是 0 高
   *   (布局下一帧才更新) —— 以前这里直接判 no_canvas, 提示条却已经挂出来了。
   */
  async function waitForCanvas(timeoutMs) {
    var until = Date.now() + (timeoutMs || CANVAS_WAIT_MS);
    while (true) {
      if (canvasBox()) return true;
      if (Date.now() >= until) return false;
      await nextFrame();
    }
  }

  /** 1 个【世界像素】等于几个画面 CSS 像素。 */
  function worldScale(scene) {
    var cam = scene && scene.cameras && scene.cameras.main;
    var box = canvasBox();
    if (!cam || !box || !cam.width) return 1;
    return cam.zoom * (box.cssW / cam.width);
  }

  /** 世界坐标 → 画面 CSS 像素 (相对 canvas 左上角)。 */
  function worldToCss(scene, wx, wy) {
    var cam = scene && scene.cameras && scene.cameras.main;
    var box = canvasBox();
    if (!cam || !box) return { x: 0, y: 0 };
    var gx = (wx - cam.midPoint.x) * cam.zoom + cam.width / 2;
    var gy = (wy - cam.midPoint.y) * cam.zoom + cam.height / 2;
    return {
      x: gx * (box.cssW / cam.width),
      y: gy * (box.cssH / cam.height),
    };
  }

  /**
   * 别让那张图被拖到画面外面去 (照影院: 位置夹在房间范围内)。
   * 以前能拖出画面 → 存下去的 dx/dy 把屋里角色带到屋外 → 「保存后图没了」。
   *
   * 夹的判据是【至少 25% 看得见】, 不是整张图都得在画面里:
   *   锚点是图的【底边中点】(跟屋里精灵的 origin 0.5,1 一致);
   *   要求整张图都在画面里的话, 放大到 2 倍时图会被推一把 ——
   *   用户只想缩放, 不想它乱动。留 25% 看得见就够 (不会整张跑掉)。
   * 坐标是【相对 canvas 左上角】的 (worldToCss 给的就是这一套)。
   */
  function clampAnchor() {
    if (!state) return;
    var box = canvasBox();
    if (!box) return;
    var w = state.unitW * state.absScale;
    var h = state.unitH * state.absScale;
    // 至少 25% 看得见 (锚点是底边中点 → 竖直方向按底边算)
    var minX = -w * 0.25;
    var maxX = box.cssW + w * 0.25;
    var minY = h * 0.25;
    var maxY = box.cssH + h * 0.75;
    state.anchorX = clamp(state.anchorX, minX, maxX);
    state.anchorY = clamp(state.anchorY, minY, maxY);
  }

  // ---------------------------------------------------------------- 手势小工具

  /** 双指快照: 中点 + 距离。 */
  function pinchSnapshot(touches) {
    if (!touches || touches.length < 2) return { cx: 0, cy: 0, dist: 0 };
    var a = touches[0];
    var b = touches[1];
    return {
      cx: (a.clientX + b.clientX) / 2,
      cy: (a.clientY + b.clientY) / 2,
      dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
    };
  }

  function pointerCenter() {
    var pts = Array.from(state.pointers.values());
    return {
      cx: pts.reduce(function (s, p) { return s + p.x; }, 0) / pts.length,
      cy: pts.reduce(function (s, p) { return s + p.y; }, 0) / pts.length,
    };
  }

  function pointerDist() {
    var pts = Array.from(state.pointers.values());
    if (pts.length < 2) return 0;
    return Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
  }

  // ---------------------------------------------------------------- DOM

  /** 浮在画面上的那层 (图 + 提示条)。 */
  function ensureLayer() {
    var box = canvasBox();
    if (!box) return null;
    var layer = document.getElementById('room-char-adjust-layer');
    if (!layer) {
      layer = document.createElement('div');
      layer.id = 'room-char-adjust-layer';
      layer.className = 'room-char-adjust-layer';
      layer.hidden = true;
      box.game.appendChild(layer);
    }
    return layer;
  }

  /** 底部提示条 (名字 + 缩放滑条 + 还原/取消/完成)。 */
  function ensureBar() {
    var bar = document.getElementById('room-char-adjust-bar');
    if (bar) return bar;
    bar = document.createElement('div');
    bar.id = 'room-char-adjust-bar';
    bar.className = 'room-char-adjust-bar';
    // 2026-12-15: 建出来默认是藏着的! 以前一建就可见 —— start() 中途失败
    //   (state 还是 null) 就会在屏幕上留一根按钮全失灵的条子, 关都关不掉。
    bar.hidden = true;
    bar.innerHTML =
      '<div class="room-char-adjust-row">' +
      '  <span class="room-char-adjust-title" id="room-char-adjust-title"></span>' +
      '  <input id="room-char-adjust-scale" class="room-char-adjust-range" type="range"' +
      '         min="30" max="300" value="100" aria-label="大小" />' +
      '  <span class="room-char-adjust-pct" id="room-char-adjust-pct">100%</span>' +
      '</div>' +
      '<div class="room-char-adjust-actions">' +
      '  <button type="button" class="room-char-adjust-btn" data-act="reset">还原</button>' +
      '  <button type="button" class="room-char-adjust-btn" data-act="cancel">取消</button>' +
      '  <button type="button" class="room-char-adjust-btn primary" data-act="save">完成</button>' +
      '</div>';
    document.body.appendChild(bar);

    bar.addEventListener('click', function (event) {
      var button = event.target && event.target.closest && event.target.closest('[data-act]');
      if (!button) return;
      event.preventDefault();
      event.stopPropagation();
      var act = button.getAttribute('data-act');
      // 残留的条子 (没进调整模式) → 点哪个按钮都先把它收掉, 别再关不掉
      if (!state) { hideUI(); return; }
      if (act === 'save') finish(true);
      else if (act === 'cancel') finish(false);
      else if (act === 'reset') reset();
    });

    // 滑条: 单手也能调大小 (上一版只有双指捏合, 用户说「缩放就异常困难」)
    var range = document.getElementById('room-char-adjust-scale');
    range.addEventListener('input', function () {
      if (!state) return;
      setAbsScale(Number(range.value) / 100);
      render();
    });
    // 滑条上拖动别让屋里的相机跟着动
    range.addEventListener('pointerdown', function (e) { e.stopPropagation(); });
    range.addEventListener('touchstart', function (e) { e.stopPropagation(); }, { passive: true });

    return bar;
  }

  /** 把浮层和提示条都收干净 (不碰 state —— 调用方负责)。 */
  function hideUI() {
    if (hideBarTimer) { clearTimeout(hideBarTimer); hideBarTimer = null; }
    var layer = document.getElementById('room-char-adjust-layer');
    if (layer) {
      layer.innerHTML = '';
      layer.hidden = true;
    }
    var bar = document.getElementById('room-char-adjust-bar');
    if (bar) bar.hidden = true;
  }

  // ---------------------------------------------------------------- 渲染

  /** 把当前状态画到那层图上。 */
  function render() {
    if (!state) return;
    var box = canvasBox();
    if (!box) return;
    var w = state.unitW * state.absScale;
    var h = state.unitH * state.absScale;
    var img = state.img;
    img.style.width = w + 'px';
    img.style.height = h + 'px';
    // 锚点是【底边中点】(跟屋里精灵的 origin 0.5,1 一致) → 缩放时脚不动
    img.style.left = (box.offsetX + state.anchorX - w / 2) + 'px';
    img.style.top = (box.offsetY + state.anchorY - h) + 'px';
    var pct = Math.round(state.absScale * 100);
    if (state.range) state.range.value = String(pct);
    if (state.pct) state.pct.textContent = pct + '%';
  }

  function setAbsScale(v) {
    if (!state) return;
    state.absScale = clamp(v, MIN_SCALE, MAX_SCALE);
  }

  /**
   * 还原: 回到【原样】—— 1 倍大、不偏移 (连之前存过的偏移一起清掉)。
   *
   * 2026-12-15: 以前是「回到刚进来时的样子」, 而那里面含着上次存进去的偏移 ——
   *   用户点还原再完成, 又把旧的错偏移原样写回去了, 根本救不回来。
   *   现在直接问场景要「不带 layout 的基准」(ignoreLayout), 点完成就会把这张的
   *   layout 写成 {1, 0, 0}。
   */
  function reset() {
    if (!state) return;
    var probe = {
      role: state.role,
      path: state.path,
      pose: state.pose || null,
      naturalW: state.naturalW,
      naturalH: state.naturalH,
      ignoreLayout: true,
    };
    var def = state.scene && typeof state.scene.charAdjustBaseline === 'function'
      ? state.scene.charAdjustBaseline(probe)
      : null;
    if (def) {
      var anchor = worldToCss(state.scene, def.worldX, def.worldY);
      state.absScale = 1;
      state.anchorX = anchor.x;
      state.anchorY = anchor.y;
    } else {
      // 万一场景没给 → 按「进来时的锚点减去旧偏移」算
      state.absScale = 1;
      state.anchorX = state.baseAnchorX - state.oldDx * (state.ws || 1);
      state.anchorY = state.baseAnchorY - state.oldDy * (state.ws || 1);
    }
    render();
  }

  // ---------------------------------------------------------------- 手势 (抄影院)

  function bindGestures(node) {
    // 每次调整都是一张新的 img, 监听器挂在它身上, 旧 img 移除时一起没了 ——
    //   所以这里不用「绑过没有」的守卫 (绑两遍会双倍缩放)。
    // ---- 双指捏合走 touch ----
    node.addEventListener('touchstart', function (e) {
      if (!state) return;
      if (e.touches.length < 2) return;    // 单指交给 pointer 那条路
      e.preventDefault();
      state.pinch = pinchSnapshot(e.touches);
      state.pinchBaseScale = state.absScale;
      state.pinchBaseX = state.anchorX;
      state.pinchBaseY = state.anchorY;
      updateHint();
    }, { passive: false });

    node.addEventListener('touchmove', function (e) {
      if (!state || e.touches.length < 2 || !state.pinch) return;
      e.preventDefault();
      var s = pinchSnapshot(e.touches);
      if (state.pinch.dist > 8) {
        setAbsScale(state.pinchBaseScale * (s.dist / state.pinch.dist));
      }
      // 捏合同时允许整体平移 (双指中点移动)
      //   位置不由人定的时候 (动作图) 只缩放, 不挪 ——
      //   挪了也是白挪 (那张图出现的位置是床/沙发定的)。
      if (state.offsetAllowed !== false) {
        state.anchorX = state.pinchBaseX + (s.cx - state.pinch.cx);
        state.anchorY = state.pinchBaseY + (s.cy - state.pinch.cy);
        clampAnchor();
      }
      render();
    }, { passive: false });

    node.addEventListener('touchend', function (e) {
      if (!state) return;
      if (e.touches.length === 0) state.pinch = null;
    }, { passive: false });

    // ---- 单指拖动走 pointer ----
    node.addEventListener('pointerdown', function (e) {
      if (!state) return;
      if (state.offsetAllowed === false) return;   // 位置由家具决定 → 不让拖
      e.preventDefault();
      try { node.setPointerCapture(e.pointerId); } catch (err) { /* 某些环境不支持 */ }
      node.classList.add('is-dragging');
      state.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      var c = pointerCenter();
      state.startCx = c.cx;
      state.startCy = c.cy;
      state.startDist = pointerDist();
      state.dragBaseX = state.anchorX;
      state.dragBaseY = state.anchorY;
      state.dragBaseScale = state.absScale;
      updateHint();
    });

    node.addEventListener('pointermove', function (e) {
      if (!state) return;
      if (state.offsetAllowed === false) return;
      // 只认已经 down 过的 pointer —— Safari 会把没按下的移动也派发过来
      if (!state.pointers.has(e.pointerId)) return;
      e.preventDefault();
      state.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      applyDrag();
    });

    function endPointer(e) {
      if (!state) return;
      state.pointers.delete(e.pointerId);
      if (state.pointers.size === 0) {
        node.classList.remove('is-dragging');
      } else {
        // 从双指回到单指: 重新锚定, 否则会跳一下
        var c = pointerCenter();
        state.startCx = c.cx;
        state.startCy = c.cy;
        state.startDist = 0;
        state.dragBaseX = state.anchorX;
        state.dragBaseY = state.anchorY;
        state.dragBaseScale = state.absScale;
      }
    }
    node.addEventListener('pointerup', endPointer);
    node.addEventListener('pointercancel', endPointer);
    // 别让浏览器拿这张图去做原生拖拽
    node.addEventListener('dragstart', function (e) { e.preventDefault(); });
  }

  function applyDrag() {
    if (!state) return;
    var c = pointerCenter();
    state.anchorX = state.dragBaseX + (c.cx - state.startCx);
    state.anchorY = state.dragBaseY + (c.cy - state.startCy);
    var dist = pointerDist();
    if (state.pointers.size >= 2 && state.startDist > 6 && dist > 0) {
      setAbsScale(state.dragBaseScale * (dist / state.startDist));
    }
    clampAnchor();
    render();
  }

  function updateHint() {
    if (!state) return;
    var title = document.getElementById('room-char-adjust-title');
    if (!title) return;
    if (state.offsetAllowed === false) {
      // 2026-12-15: 动作图的位置由家具决定 → 说清楚, 别让人以为拖不动是坏了
      title.textContent = (state.label || '这张图') + ' · 位置由床/沙发决定';
    } else {
      title.textContent = state.label || '这张图';
    }
  }

  // ---------------------------------------------------------------- 开始 / 结束

  /** 等图片真的解开 (解不开就别贴一个空框出来)。 */
  function waitImage(img, timeoutMs) {
    return new Promise(function (resolve) {
      if (img.complete && img.naturalWidth > 0) { resolve(true); return; }
      var done = false;
      function fin(ok) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(ok);
      }
      var timer = setTimeout(function () { fin(img.naturalWidth > 0); }, timeoutMs || 2500);
      img.addEventListener('load', function () { fin(true); }, { once: true });
      img.addEventListener('error', function () { fin(false); }, { once: true });
    });
  }

  function releaseSrc(src) {
    if (src && src.revoke && src.url) {
      try { URL.revokeObjectURL(src.url); } catch (e) { /* ignore */ }
    }
  }

  /**
   * 开始调整。
   * @param {{role:string, path:string, pose?:string|null, label?:string}} req
   * @returns {Promise<{ok:boolean, layout?:object, error?:string}>}
   */
  async function start(req) {
    var scene = global.__roomScene;
    if (!scene) return { ok: false, error: 'room_scene_not_ready' };
    if (state) finish(false);
    var token = ++startSeq;
    // 上一轮残留的「调好了」条 / 图层先收掉 —— 这是同步的, 不会闪
    hideUI();

    // ① 等画面有尺寸。
    //    从齿轮进「我的人物」时, 小屋 iframe 刚被 showGardenRoom 拉回全屏,
    //    布局要下一帧才更新 → canvas 高度有一小会儿是 0。
    //    以前这里直接返回 no_canvas, 提示条却已经挂出来了 → 卡死。
    var ready = await waitForCanvas(CANVAS_WAIT_MS);
    if (token !== startSeq) return { ok: false, error: 'superseded' };
    if (!ready) return { ok: false, error: 'no_canvas' };

    // ② 拿图 —— 用户上传的那张 (IndexedDB 的 frames 库), 跟屋里贴图在不在无关。
    //    没有上传过就用屋里内置那张 (角色包里的路径, 相对 room-sandbox/)。
    var src = { url: '', revoke: false, naturalW: 0, naturalH: 0 };
    var store = global.RoomCharacterStore;
    var rec = null;
    if (store && typeof store.readFrame === 'function') {
      try { rec = await store.readFrame(req && req.path); } catch (e) { rec = null; }
    }
    if (token !== startSeq) return { ok: false, error: 'superseded' };
    if (rec && rec.blob) {
      src.url = URL.createObjectURL(rec.blob);
      src.revoke = true;
    } else if (req && req.path) {
      src.url = req.path;
    }
    if (!src.url) return { ok: false, error: 'image_not_found' };

    // 先把图真解开 (拿像素尺寸 + 解不开就失败, 别贴个空框)
    var img = document.createElement('img');
    img.className = 'room-char-adjust-img';
    img.alt = '';
    img.draggable = false;
    img.decoding = 'async';
    img.src = src.url;
    var loaded = await waitImage(img, 2500);
    if (token !== startSeq) { releaseSrc(src); return { ok: false, error: 'superseded' }; }
    if (!loaded) { releaseSrc(src); hideUI(); return { ok: false, error: 'image_not_found' }; }
    src.naturalW = img.naturalWidth || 0;
    src.naturalH = img.naturalHeight || 0;

    // ③ 基准 —— 这张图现在在屋里该多大、贴在哪。
    var probe = {
      role: req && req.role,
      path: req && req.path,
      pose: (req && req.pose) || null,
      naturalW: src.naturalW,
      naturalH: src.naturalH,
    };
    var base = scene.charAdjustBaseline ? scene.charAdjustBaseline(probe) : null;
    if (!base) {
      releaseSrc(src);
      hideUI();
      return { ok: false, error: 'no_baseline' };
    }

    // 图解码 / 算基准也要时间 —— 再确认一次画面还在、还是最新那一次
    if (token !== startSeq) { releaseSrc(src); return { ok: false, error: 'superseded' }; }
    if (!(await waitForCanvas(1000))) { releaseSrc(src); hideUI(); return { ok: false, error: 'no_canvas' }; }
    if (token !== startSeq) { releaseSrc(src); return { ok: false, error: 'superseded' }; }

    var layer = ensureLayer();
    var bar = ensureBar();
    if (!layer || !bar) {
      releaseSrc(src);
      hideUI();
      return { ok: false, error: 'no_canvas' };
    }

    // ④ 摆出来
    layer.innerHTML = '';
    layer.appendChild(img);
    layer.hidden = false;

    var ws = worldScale(scene);
    if (!(ws > 0)) ws = 1;
    var anchor = worldToCss(scene, base.worldX, base.worldY);
    // unitW/unitH = 每 1.0 倍时多大 (当前基准里已经含了旧的 scale)
    // ws = 1 个世界像素等于几个 CSS 像素 → 世界尺寸 × ws = 屏幕尺寸
    var baseScale = base.scale || 1;
    var unitW = base.worldW * ws / baseScale;
    var unitH = base.worldH * ws / baseScale;
    var startScale = clamp(baseScale, MIN_SCALE, MAX_SCALE);
    // 2026-12-15: 动作图 (上床休息…) 摆位定不下来时, 位置由床/沙发决定, 只能改大小
    var offsetAllowed = base.offsetAllowed !== false;

    state = {
      token: token,
      scene: scene,
      path: req && req.path,
      role: req && req.role,
      pose: (req && req.pose) || null,
      label: (req && req.label) || '',
      naturalW: src.naturalW,
      naturalH: src.naturalH,
      layer: layer,
      img: img,
      bar: bar,
      range: document.getElementById('room-char-adjust-scale'),
      pct: document.getElementById('room-char-adjust-pct'),
      title: document.getElementById('room-char-adjust-title'),
      ws: ws,
      unitW: unitW,
      unitH: unitH,
      absScale: startScale,
      baseAbsScale: startScale,
      anchorX: anchor.x,
      anchorY: anchor.y,
      baseAnchorX: anchor.x,
      baseAnchorY: anchor.y,
      oldScale: baseScale,
      oldDx: base.dx || 0,
      oldDy: base.dy || 0,
      baseWorldX: base.worldX,
      baseWorldY: base.worldY,
      offsetAllowed: offsetAllowed,
      pointers: new Map(),
      pinch: null,
      src: src,
    };

    bindGestures(img);
    // 相机别动 (手指是给这张图用的)
    if (typeof scene.charAdjustBegin === 'function') scene.charAdjustBegin(probe);
    updateHint();
    // 基准位置已经由场景夹进【看得见的范围】了 (见 RoomScene.charAdjustBaseline),
    // 这里不再夹锚点 —— 夹了就等于「进来不动也存进一点偏差」。
    render();
    bar.hidden = false;

    return await new Promise(function (resolve) {
      state.resolve = resolve;
    });
  }

  /** 结束调整。commit=true = 保留调好的结果。 */
  function finish(commit) {
    if (!state) {
      // 没在调 (或是残留的条子): 也把界面收干净 —— 以前这里直接 return,
      //   提示条就永远留在屏幕上关不掉。
      hideUI();
      return;
    }
    var s = state;
    state = null;

    var layout = null;
    if (commit) {
      var ws = s.ws || worldScale(s.scene) || 1;
      if (!(ws > 0)) ws = 1;
      // 位置不由人定 (动作图摆位定不下来) → 偏移清零:
      //   以前存的是【相对站着的脚边】拖出来的偏移, 等 AI 上床就把床上那张图挪走了。
      var dx = s.offsetAllowed === false ? 0 : s.oldDx + (s.anchorX - s.baseAnchorX) / ws;
      var dy = s.offsetAllowed === false ? 0 : s.oldDy + (s.anchorY - s.baseAnchorY) / ws;
      // 清掉浮点尾巴 (点还原之后应该正好是 0)
      if (Math.abs(dx) < 0.01) dx = 0;
      if (Math.abs(dy) < 0.01) dy = 0;
      layout = {
        scale: clamp(s.absScale, MIN_SCALE, MAX_SCALE),
        dx: dx,
        dy: dy,
      };
      // 套回小屋 (角色正在用这张图的话, 立刻见效; 不是当前朝向的那张也会把
      //   角色切到它上面, 不然预览一收就「什么都没了」)
      if (typeof s.scene.charAdjustApply === 'function') {
        s.scene.charAdjustApply(s.path, layout, { role: s.role, pose: s.pose || null });
      }
    }

    if (s.layer) {
      s.layer.innerHTML = '';
      s.layer.hidden = true;
    }
    if (s.bar) {
      if (commit && layout) {
        // 小屋是盖在设置页上面的一整块 iframe, 宿主那个 toast 用户根本看不见 ——
        //   调完在提示条上留一句「调好了」, 再自己消失。
        var pct = document.getElementById('room-char-adjust-pct');
        var title = document.getElementById('room-char-adjust-title');
        if (pct) pct.textContent = Math.round(layout.scale * 100) + '%';
        if (title) title.textContent = '调好了';
        s.bar.hidden = false;
        if (hideBarTimer) clearTimeout(hideBarTimer);
        hideBarTimer = setTimeout(function () {
          hideBarTimer = null;
          if (!state) {
            var b = document.getElementById('room-char-adjust-bar');
            if (b) b.hidden = true;
          }
        }, HIDE_AFTER_MS);
      } else {
        s.bar.hidden = true;
      }
    }
    releaseSrc(s.src);
    if (typeof s.scene.charAdjustEnd === 'function') s.scene.charAdjustEnd();

    if (s.resolve) {
      if (commit && layout) s.resolve({ ok: true, layout: layout });
      else s.resolve({ ok: false, error: 'cancelled' });
    }
  }

  global.RoomCharAdjust = {
    start: start,
    cancel: function () { finish(false); },
    isActive: function () { return !!state; },
    // 调试/探针用
    debug: function () {
      if (!state) return null;
      return {
        path: state.path,
        absScale: state.absScale,
        baseAbsScale: state.baseAbsScale,
        anchorX: state.anchorX,
        anchorY: state.anchorY,
        baseAnchorX: state.baseAnchorX,
        baseAnchorY: state.baseAnchorY,
        unitW: state.unitW,
        unitH: state.unitH,
        ws: state.ws,
        baseWorldX: state.baseWorldX,
        baseWorldY: state.baseWorldY,
        offsetAllowed: state.offsetAllowed,
      };
    },
  };
})(window);
