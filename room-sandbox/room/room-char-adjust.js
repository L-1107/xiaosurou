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
 * ========================================================================== */

(function (global) {
  'use strict';

  // 缩放上下限 (存进 layout 的 scale 就是这个倍数)
  var MIN_SCALE = 0.1;
  var MAX_SCALE = 4;

  // 当前这次调整 (null = 没在调整)
  var state = null;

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
    bar.innerHTML =
      '<div class="room-char-adjust-row">' +
      '  <span class="room-char-adjust-title" id="room-char-adjust-title"></span>' +
      '  <input id="room-char-adjust-scale" class="room-char-adjust-range" type="range"' +
      '         min="10" max="400" value="100" aria-label="大小" />' +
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

  /** 还原: 回到刚进调整模式时的样子。 */
  function reset() {
    if (!state) return;
    state.absScale = state.baseAbsScale;
    state.anchorX = state.baseAnchorX;
    state.anchorY = state.baseAnchorY;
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
      state.anchorX = state.pinchBaseX + (s.cx - state.pinch.cx);
      state.anchorY = state.pinchBaseY + (s.cy - state.pinch.cy);
      render();
    }, { passive: false });

    node.addEventListener('touchend', function (e) {
      if (!state) return;
      if (e.touches.length === 0) state.pinch = null;
    }, { passive: false });

    // ---- 单指拖动走 pointer ----
    node.addEventListener('pointerdown', function (e) {
      if (!state) return;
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
    render();
  }

  function updateHint() {
    if (!state) return;
    var title = document.getElementById('room-char-adjust-title');
    if (title) title.textContent = state.label || '这张图';
  }

  // ---------------------------------------------------------------- 开始 / 结束

  function imageSize(url) {
    return new Promise(function (resolve) {
      var img = new Image();
      img.onload = function () { resolve({ width: img.naturalWidth, height: img.naturalHeight }); };
      img.onerror = function () { resolve({ width: 0, height: 0 }); };
      img.src = url;
    });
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

    var layer = ensureLayer();
    var bar = ensureBar();
    if (!layer || !bar) return { ok: false, error: 'no_canvas' };

    // ① 拿图 —— 用户上传的那张 (IndexedDB 的 frames 库), 跟屋里贴图在不在无关。
    //    没有上传过就用屋里内置那张 (角色包里的路径, 相对 room-sandbox/)。
    var src = { url: '', revoke: false, naturalW: 0, naturalH: 0 };
    var store = global.RoomCharacterStore;
    var rec = null;
    if (store && typeof store.readFrame === 'function') {
      try { rec = await store.readFrame(req && req.path); } catch (e) { rec = null; }
    }
    if (rec && rec.blob) {
      src.url = URL.createObjectURL(rec.blob);
      src.revoke = true;
      var dim = await imageSize(src.url);
      src.naturalW = dim.width;
      src.naturalH = dim.height;
    } else if (req && req.path) {
      src.url = req.path;
    }
    if (!src.url) return { ok: false, error: 'image_not_found' };

    // ② 基准 —— 这张图现在在屋里该多大、贴在哪。
    var probe = {
      role: req && req.role,
      path: req && req.path,
      pose: (req && req.pose) || null,
      naturalW: src.naturalW,
      naturalH: src.naturalH,
    };
    var base = scene.charAdjustBaseline ? scene.charAdjustBaseline(probe) : null;
    if (!base) {
      if (src.revoke) { try { URL.revokeObjectURL(src.url); } catch (e) { /* ignore */ } }
      return { ok: false, error: 'no_baseline' };
    }

    // ③ 摆出来
    var img = document.createElement('img');
    img.className = 'room-char-adjust-img';
    img.alt = '';
    img.draggable = false;
    img.decoding = 'async';
    img.src = src.url;

    layer.innerHTML = '';
    layer.appendChild(img);
    layer.hidden = false;

    var ws = worldScale(scene);
    var anchor = worldToCss(scene, base.worldX, base.worldY);
    // unitW/unitH = 每 1.0 倍时多大 (当前基准里已经含了旧的 scale)
    // ws = 1 个世界像素等于几个 CSS 像素 → 世界尺寸 × ws = 屏幕尺寸
    var unitW = base.worldW * ws / (base.scale || 1);
    var unitH = base.worldH * ws / (base.scale || 1);

    state = {
      scene: scene,
      path: req && req.path,
      role: req && req.role,
      label: (req && req.label) || '',
      layer: layer,
      img: img,
      bar: bar,
      range: document.getElementById('room-char-adjust-scale'),
      pct: document.getElementById('room-char-adjust-pct'),
      title: document.getElementById('room-char-adjust-title'),
      unitW: unitW,
      unitH: unitH,
      absScale: base.scale || 1,
      baseAbsScale: base.scale || 1,
      anchorX: anchor.x,
      anchorY: anchor.y,
      baseAnchorX: anchor.x,
      baseAnchorY: anchor.y,
      oldScale: base.scale || 1,
      oldDx: base.dx || 0,
      oldDy: base.dy || 0,
      pointers: new Map(),
      pinch: null,
      src: src,
    };

    bindGestures(img);
    // 相机别动 (手指是给这张图用的)
    if (typeof scene.charAdjustBegin === 'function') scene.charAdjustBegin(probe);
    updateHint();
    bar.hidden = false;
    render();

    return await new Promise(function (resolve) {
      state.resolve = resolve;
    });
  }

  /** 结束调整。commit=true = 保留调好的结果。 */
  function finish(commit) {
    if (!state) return;
    var s = state;
    state = null;

    var layout = null;
    if (commit) {
      var ws = worldScale(s.scene);
      layout = {
        scale: s.absScale,
        dx: s.oldDx + (s.anchorX - s.baseAnchorX) / ws,
        dy: s.oldDy + (s.anchorY - s.baseAnchorY) / ws,
      };
      // 套回小屋 (角色正在用这张图的话, 立刻见效)
      if (typeof s.scene.charAdjustApply === 'function') s.scene.charAdjustApply(s.path, layout);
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
        setTimeout(function () { if (!state && s.bar) s.bar.hidden = true; }, 2000);
      } else {
        s.bar.hidden = true;
      }
    }
    if (s.src && s.src.revoke) {
      try { URL.revokeObjectURL(s.src.url); } catch (e) { /* ignore */ }
    }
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
      };
    },
  };
})(window);
