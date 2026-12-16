// ============================================================================
// room-character-store.js — 花园小屋 · 人物素材存储 + 自动压缩 (2026-12-07)
// ============================================================================
//
// 【存在哪】独立 IndexedDB (RoomCharacterDB), 不碰宿主的 GeminiChatDB。
//   理由跟 CoveWalkDB 一个: 沙盒跟宿主同源, 让两边去抢同一个 Dexie 库的版本号
//   是这个项目踩过的坑 (cinema-sandbox 那次)。自己开一个库, 版本只有自己说了算。
//   表:
//     frames  { path: 角色包里那张图的路径, blob: 压缩后的图, updatedAt }
//     meta    { id:'identity', ownerName, companionName }
//
//   为什么用【角色包里的路径】当主键, 而不是我自己编的槽位号:
//     路径是引擎唯一认的东西。小屋那边只要遍历角色包, 看到哪个路径有用户上传的图,
//     就换成用户那张 —— 不用两边约定一套编号, 也不会对不上。
//     (actions.read / actions.work 指向的就是 actions.sit 那个路径,
//      所以用户换了「坐」, 看书和工作会跟着一起换, 不用传两遍。)
//
// 【压缩成什么样】
//   站立/走路 → 192×304    坐/坐地 → 192×280    躺/睡 → 224×336
//   坐吧台/泡澡/搓泡泡 → 屋里内置那张的原始像素 (free 模式, 引擎按原图像素画)
//   做法: 等比缩放 + 放进目标画布 + 保留透明 → WebP (支持 alpha, 比 PNG 小 5~8 倍)
//   绝不做的事: 拉伸变形 (角色会变胖变瘦) / 裁掉多余部分 (会切掉手脚)
//
// 【2026-12-12: 不再要求「一像素不差」】
//   用户原话: 「昨天我试着上传图片, 发现要求大小和原图一模一样, 差一个像素都不行,
//   这也太苛刻了, 你规定个不超过多少就行了啊, 都是透明图, 我拿去编辑完像素回来又成了
//   不透明的, 再扣也和原图不一样, 至于显示大小在屋里规定一个大小不就行了」
//   → 改成两条:
//     ① 长边超过 MAX_UPLOAD_EDGE (2048) 才拒收并把实际尺寸告诉他
//        (手机 4000px 的照片解码成 RGBA 要 48MB, 真解开会闪退)
//     ② 别的尺寸一律【自动归一化】到屋里规定的大小:
//        · 有统一画布的 (站立/走路/坐/躺) → 等比缩放进那张画布, 按锚点方向对齐
//          (脚底锚点=贴底, 臀锚点=居中, 枕锚点=贴顶)
//          —— 引擎是按「画布 + 锚点」算站位的, 内容没贴对, 角色就会陷进地板或者悬空
//        · free 姿势 (坐吧台/泡澡/搓泡泡) 和双人图 → 归一化到【屋里内置那张】的像素尺寸
//          (显示多大由屋里定, 跟你传多大无关)
//   → 透明通道: 永远 WebP (支持 alpha), 绝不退 JPEG; 图里没透明会提示一句。
//
// 【为什么不用 JPEG】
//   JPEG 没有 alpha, 透明背景会变成一块黑/白方块贴在地板上。WebP 支持 alpha。
//   极老的浏览器不认 WebP → 退回 PNG (保住透明), 绝不退 JPEG。
// ============================================================================

(function (global) {
  'use strict';

  var DB_NAME = 'RoomCharacterDB';
  var DB_VERSION = 1;
  var STORE_FRAMES = 'frames';
  var STORE_META = 'meta';
  var META_ID = 'identity';

  var WEBP_QUALITY = 0.86;
  var FREE_MAX_EDGE = 768;   // free 模式 (老接口 compress(file, null)) 的长边上限
  // 2026-12-12: 用户上传原图的长边上限 —— 超了才拒收, 并把实际尺寸告诉他。
  var MAX_UPLOAD_EDGE = 2048;

  // ---- 锚点对齐 (2026-12-14) ----
  //   foot   : 内容【底边】贴锚点 y (脚底踩在地上)
  //   hip    : 内容【顶端 + HIP_RATIO×内容高】贴锚点 y (髋关节落在锚点上)
  //   pillow : 内容【顶端】贴锚点 y - PILLOW_HEAD_OFFSET (脑袋落在枕头上)
  // 数值是量内置素材的 alpha 包围盒反推的 (脚本 _reports/measure_builtin_bbox.py):
  //   站立/走路: 内容底边 = 296 (owner idle/walk、pet idle/walk 四张分毫不差)
  //   坐:       内容顶端 + 0.6×内容高 = 152 (owner 20+132、pet 102+50, 都精确命中)
  //   躺:       内容顶端 = 62-23 (owner 40、pet 38)
  var HIP_RATIO = 0.6;
  var PILLOW_HEAD_OFFSET = 23;
  // 引擎播走路时会把贴图放大 1.09 倍 (RoomScene.js 的 WALK_DISPLAY_SCALE),
  // 所以走路帧本来就该画小 1/1.09。实测内置: 站立内容高 240 / 走路 220 = 240/1.09 ✓
  var WALK_DISPLAY_SCALE = 1.09;

  // ---------------------------------------------------------------- IndexedDB

  var dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      if (!global.indexedDB) { reject(new Error('这个浏览器不支持 IndexedDB')); return; }
      var req = global.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = function (e) {
        var db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_FRAMES)) {
          db.createObjectStore(STORE_FRAMES, { keyPath: 'path' });
        }
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META, { keyPath: 'id' });
        }
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error('打不开本地库')); };
      req.onblocked = function () { reject(new Error('本地库被别的标签页占着，关掉其它页面再试')); };
    });
    return dbPromise;
  }

  function tx(store, mode, fn) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(store, mode);
        var os = t.objectStore(store);
        var out;
        try { out = fn(os); } catch (e) { reject(e); return; }
        t.oncomplete = function () { resolve(out && out.result !== undefined ? out.result : out); };
        t.onerror = function () { reject(t.error || new Error('本地库写入失败')); };
        t.onabort = function () { reject(t.error || new Error('本地库写入被中断')); };
      });
    });
  }


  // ==========================================================================
  // 【原图库】RoomCharacterSourceDB (2026-12-14)
  //
  // 为什么单独开一个库:
  //   用户要能「上传完再自己缩放移动」→ 得留一份原图, 每次调整都从原图重新渲染,
  //   而不是在一张已经压过一次的图上再压一次 (那样反复调会糊, 放大还会被裁)。
  //   但小屋那边 (room-sandbox/room/room-character-store.js) 读的是同一个
  //   RoomCharacterDB 的 frames 表, 用的是 getAll() —— 整条记录一次性拉进内存。
  //   原图跟着进去就是几十 MB, 手机上容易炸。
  //   → 原图单独放一个库, 小屋压根不碰它。
  // ==========================================================================
  var SRC_DB_NAME = 'RoomCharacterSourceDB';
  var SRC_DB_VERSION = 1;
  var SRC_STORE = 'sources';

  var srcDbPromise = null;

  function openSrcDb() {
    if (srcDbPromise) return srcDbPromise;
    srcDbPromise = new Promise(function (resolve, reject) {
      if (!global.indexedDB) { reject(new Error('这个浏览器不支持 IndexedDB')); return; }
      var req = global.indexedDB.open(SRC_DB_NAME, SRC_DB_VERSION);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(SRC_STORE)) {
          db.createObjectStore(SRC_STORE, { keyPath: 'path' });
        }
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error('打不开原图库')); };
    });
    return srcDbPromise;
  }

  function srcTx(mode, fn) {
    return openSrcDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(SRC_STORE, mode);
        var os = t.objectStore(SRC_STORE);
        var out;
        try { out = fn(os); } catch (e) { reject(e); return; }
        t.oncomplete = function () { resolve(out && out.result !== undefined ? out.result : out); };
        t.onerror = function () { reject(t.error || new Error('原图库写入失败')); };
        t.onabort = function () { reject(t.error || new Error('原图库写入被中断')); };
      });
    });
  }

  function saveSource(path, blob, extra) {
    var rec = { path: path, blob: blob, updatedAt: Date.now() };
    if (extra) {
      for (var k in extra) {
        if (Object.prototype.hasOwnProperty.call(extra, k)) rec[k] = extra[k];
      }
    }
    return srcTx('readwrite', function (os) { os.put(rec); })
      .then(function () { return rec; });
  }

  function getSource(path) {
    return srcTx('readonly', function (os) { return os.get(path); })
      .then(function (rec) { return rec || null; })
      .catch(function () { return null; });
  }

  function deleteSource(path) {
    return srcTx('readwrite', function (os) { os.delete(path); })
      .then(function () { return true; })
      .catch(function () { return false; });
  }

  function deleteSources(paths) {
    var list = Array.prototype.slice.call(paths || []);
    if (!list.length) return Promise.resolve(0);
    return srcTx('readwrite', function (os) {
      list.forEach(function (p) { os.delete(p); });
      return list.length;
    }).catch(function () { return 0; });
  }

  // ---------------------------------------------------------------- 图片处理

  /**
   * 解码成 HTMLImageElement。
   * ⚠️ 判图不能只看 file.type / 扩展名 —— iOS 上 file.type 经常是空串,
   *    file.name 也可能没有扩展名, 那样会把正常图片全拒掉。只能真解码。
   */
  function loadImage(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject(new Error('图片解不开（可能格式浏览器不支持）'));
      };
      img.src = url;
    });
  }

  function canvasToBlob(canvas, type, quality) {
    return new Promise(function (resolve, reject) {
      try {
        canvas.toBlob(function (b) {
          if (b) resolve(b); else reject(new Error('toBlob 返回空'));
        }, type, quality);
      } catch (e) { reject(e); }
    });
  }

  /**
   * 把一张用户选的图压成【规定画布】。
   *
   * @param {File|Blob} file
   * @param {number[]|null} target [宽,高]; null = free 模式 (原图比例, 长边 ≤ 768)
   * @param {{align?:string, maxEdge?:number, box?:{width:number,height:number,bottom:number}}} [opts]
   *   align: 'center' (默认) / 'top' / 'bottom' —— 内容在画布里贴哪边。
   *     画布的锚点在哪边, 内容就贴哪边 (脚底锚点=贴底, 枕锚点=贴顶)。
   *   maxEdge: 源图长边上限, 超过直接抛错 (别硬解一张 4000px 的照片)。
   *   box: 【画布里的身体框】(2026-12-12, 宠物用)。给了就缩进这个框 ——
   *     宽度不超过 box.width、高度不超过 box.height、底边落在 box.bottom,
   *     水平居中。不给就是老行为 (缩进整张画布)。
   * @returns {Promise<{blob, width, height, srcW, srcH, format, savedKB, hasAlpha}>}
   */
  async function compress(file, target, opts) {
    opts = opts || {};
    var img = await loadImage(file);
    var srcW = img.naturalWidth || img.width;
    var srcH = img.naturalHeight || img.height;
    if (!srcW || !srcH) throw new Error('图片尺寸读不出来');
    var maxEdge = Number(opts.maxEdge) || 0;
    if (maxEdge && Math.max(srcW, srcH) > maxEdge) {
      throw new Error('图太大了 (' + srcW + '×' + srcH + '): 长边不能超过 ' + maxEdge
        + ' 像素, 先缩小再传');
    }

    var canvas = document.createElement('canvas');
    var ctx;
    var drawW, drawH, dx, dy;

    var box = opts.box && opts.box.width > 0 && opts.box.height > 0 ? opts.box : null;
    if (target && target[0] > 0 && target[1] > 0) {
      canvas.width = target[0];
      canvas.height = target[1];
      if (box) {
        // 【画在画布里的小图】(宠物): 缩进身体框, 底边对齐框底, 水平居中。
        //   以前按整张画布缩 -> 猫被撑成人大。
        var sBox = Math.min(box.width / srcW, box.height / srcH);
        drawW = Math.max(1, Math.round(srcW * sBox));
        drawH = Math.max(1, Math.round(srcH * sBox));
        dx = Math.round((target[0] - drawW) / 2);
        var bottom = Number(box.bottom);
        if (!Number.isFinite(bottom) || bottom <= 0) bottom = target[1];
        dy = Math.round(bottom - drawH);
        if (dy > target[1] - drawH) dy = target[1] - drawH;
        if (dy < 0) dy = 0;
      } else {
        // 固定画布: 等比缩放到能放下的最大尺寸。绝不拉伸, 绝不裁切。
        var scale = Math.min(target[0] / srcW, target[1] / srcH);
        drawW = Math.max(1, Math.round(srcW * scale));
        drawH = Math.max(1, Math.round(srcH * scale));
        dx = Math.round((target[0] - drawW) / 2);
        dy = alignOffset(opts.align, target[1], drawH);
      }
    } else {
      // free 模式: 保持原图比例, 只压到长边上限 (引擎按原图像素画)
      var s2 = Math.min(1, FREE_MAX_EDGE / Math.max(srcW, srcH));
      drawW = Math.max(1, Math.round(srcW * s2));
      drawH = Math.max(1, Math.round(srcH * s2));
      canvas.width = drawW;
      canvas.height = drawH;
      dx = 0;
      dy = 0;
    }

    ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.clearRect(0, 0, canvas.width, canvas.height);   // 透明底
    ctx.drawImage(img, dx, dy, drawW, drawH);

    var out = null;
    var format = 'image/webp';
    // opts.format === 'png' → 直接出无损 PNG (双人图走这条: 用户画的双人图不能掉画质)
    if (opts.format !== 'png') {
      try { out = await canvasToBlob(canvas, 'image/webp', WEBP_QUALITY); } catch (e) { out = null; }
      if (out && out.type.indexOf('webp') === -1) out = null;
    }
    if (!out) {
      out = await canvasToBlob(canvas, 'image/png');
      format = 'image/png';
    }

    return {
      blob: out,
      width: canvas.width,
      height: canvas.height,
      srcW: srcW,
      srcH: srcH,
      format: format,
      savedKB: Math.max(0, Math.round((file.size - out.size) / 1024)),
      hasAlpha: detectAlpha(img),
    };
  }

  /**
   * 九宫格 (spritesheet) 归一化 —— 泡澡双人图是 3×3 (每格 512×341)。
   *
   * 用户传进来的图【不需要跟内置那张一样大】: 按同样的格子数切开,
   * 每格等比缩放进屋里那一格, 底下对齐 → 帧格线跟内置那张完全一致,
   * 引擎的 frameWidth/frameHeight 一个字都不用改。
   */
  async function fitToSheet(file, cols, rows, cellW, cellH, opts) {
    opts = opts || {};
    var img = await loadImage(file);
    var srcW = img.naturalWidth || img.width;
    var srcH = img.naturalHeight || img.height;
    if (!srcW || !srcH) throw new Error('图片尺寸读不出来');
    var maxEdge = Number(opts.maxEdge) || 0;
    if (maxEdge && Math.max(srcW, srcH) > maxEdge) {
      throw new Error('图太大了 (' + srcW + '×' + srcH + '): 长边不能超过 ' + maxEdge
        + ' 像素, 先缩小再传');
    }
    cols = Math.max(1, Math.round(cols));
    rows = Math.max(1, Math.round(rows));
    var canvas = document.createElement('canvas');
    canvas.width = cols * cellW;
    canvas.height = rows * cellH;
    var ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    var sw = srcW / cols;
    var sh = srcH / rows;
    for (var r = 0; r < rows; r++) {
      for (var c = 0; c < cols; c++) {
        var scale = Math.min(cellW / sw, cellH / sh);
        var dw = Math.max(1, Math.round(sw * scale));
        var dh = Math.max(1, Math.round(sh * scale));
        var dx = c * cellW + Math.round((cellW - dw) / 2);
        var dy = r * cellH + alignOffset(opts.align || 'bottom', cellH, dh);
        ctx.drawImage(img, c * sw, r * sh, sw, sh, dx, dy, dw, dh);
      }
    }
    var out = null;
    var format = 'image/webp';
    if (opts.format !== 'png') {
      try { out = await canvasToBlob(canvas, 'image/webp', WEBP_QUALITY); } catch (e) { out = null; }
      if (out && out.type.indexOf('webp') === -1) out = null;
    }
    if (!out) {
      out = await canvasToBlob(canvas, 'image/png');
      format = 'image/png';
    }
    return {
      blob: out,
      width: canvas.width,
      height: canvas.height,
      srcW: srcW,
      srcH: srcH,
      format: format,
      savedKB: Math.max(0, Math.round((file.size - out.size) / 1024)),
      hasAlpha: detectAlpha(img),
    };
  }

  /**
   * 九宫格 (spritesheet) —— 【静态图模式】(2026-12-16)。
   *
   * 【为什么要有这个】
   *   浴缸那双人泡澡图是 3x3 的动图 (每格 512x341)。以前上传这一格时,
   *   fitToSheet 会把用户传的【普通图】切成九块, 每块塞进一帧 ——
   *   播起来就是「用户那张图的九块碎片在闪」= 乱七八糟。
   *   (用户原话: 「随便传什么图上去都显示的乱七八糟的」)
   *
   *   这个函数反过来: 整张图等比缩进【一格】, 再把这一格复制到所有格 ——
   *   帧格线跟内置那张完全一致 (引擎一个字都不用改), 播起来是一张不动的图。
   *   用户想换静态图时, 就该得到这个结果。
   *
   * @param {Blob|File} file 用户传的那张
   * @returns {Promise<{blob,width,height,srcW,srcH,format,savedKB,hasAlpha}>}
   */
  async function fitToSheetStatic(file, cols, rows, cellW, cellH, opts) {
    opts = opts || {};
    var img = await loadImage(file);
    var srcW = img.naturalWidth || img.width;
    var srcH = img.naturalHeight || img.height;
    if (!srcW || !srcH) throw new Error('图片尺寸读不出来');
    var maxEdge = Number(opts.maxEdge) || 0;
    if (maxEdge && Math.max(srcW, srcH) > maxEdge) {
      throw new Error('图太大了 (' + srcW + '×' + srcH + '): 长边不能超过 ' + maxEdge
        + ' 像素, 先缩小再传');
    }
    cols = Math.max(1, Math.round(cols));
    rows = Math.max(1, Math.round(rows));
    var canvas = document.createElement('canvas');
    canvas.width = cols * cellW;
    canvas.height = rows * cellH;
    var ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    // 整张图等比缩放进【一格】
    var scale = Math.min(cellW / srcW, cellH / srcH);
    var dw = Math.max(1, Math.round(srcW * scale));
    var dh = Math.max(1, Math.round(srcH * scale));
    var dx = Math.round((cellW - dw) / 2);
    var dy = alignOffset(opts.align || 'bottom', cellH, dh);
    // 每一格都画同一张 → 9 帧内容一样 → 播起来是一张图
    for (var r = 0; r < rows; r++) {
      for (var c = 0; c < cols; c++) {
        ctx.drawImage(img, c * cellW + dx, r * cellH + dy, dw, dh);
      }
    }
    var out = null;
    var format = 'image/webp';
    if (opts.format !== 'png') {
      try { out = await canvasToBlob(canvas, 'image/webp', WEBP_QUALITY); } catch (e) { out = null; }
      if (out && out.type.indexOf('webp') === -1) out = null;
    }
    if (!out) {
      out = await canvasToBlob(canvas, 'image/png');
      format = 'image/png';
    }
    return {
      blob: out,
      width: canvas.width,
      height: canvas.height,
      srcW: srcW,
      srcH: srcH,
      format: format,
      savedKB: Math.max(0, Math.round((file.size - out.size) / 1024)),
      hasAlpha: detectAlpha(img),
    };
  }

  /**
   * 把【被切成九宫格的那张】拼回原图 (2026-12-16) —— 用来修老数据。
   *
   * fitToSheet 的逆运算: 每格存的是「原图对应块的缩放版」(等比缩放 + 水平居中 + 底对齐),
   * 所以按 srcW/srcH 反算, 就能把九块原样拼回去。
   *
   * @param {Blob} blob 存库那张 sheet (cols*cellW x rows*cellH)
   * @returns {Promise<{blob,width,height}>} 原图
   */
  async function unshardSheet(blob, cols, rows, cellW, cellH, srcW, srcH, opts) {
    opts = opts || {};
    var img = await loadImage(blob);
    cols = Math.max(1, Math.round(cols));
    rows = Math.max(1, Math.round(rows));
    srcW = Math.max(1, Math.round(srcW));
    srcH = Math.max(1, Math.round(srcH));
    var sw = srcW / cols;
    var sh = srcH / rows;
    var scale = Math.min(cellW / sw, cellH / sh);
    var dw = Math.max(1, Math.round(sw * scale));
    var dh = Math.max(1, Math.round(sh * scale));
    var dx = Math.round((cellW - dw) / 2);
    var dy = alignOffset(opts.align || 'bottom', cellH, dh);
    var canvas = document.createElement('canvas');
    canvas.width = srcW;
    canvas.height = srcH;
    var ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.clearRect(0, 0, srcW, srcH);
    for (var r = 0; r < rows; r++) {
      for (var c = 0; c < cols; c++) {
        ctx.drawImage(img, c * cellW + dx, r * cellH + dy, dw, dh,
          c * sw, r * sh, sw, sh);
      }
    }
    var out = await canvasToBlob(canvas, 'image/png');
    return { blob: out, width: srcW, height: srcH };
  }

  /**
   * 内容在画布里贴哪边。画布的锚点在哪边, 内容就该贴哪边 ——
   * 引擎是按【画布 + 锚点】算站位的, 内容没贴对, 角色就会陷进地板或者悬空。
   */
  function alignOffset(align, box, size) {
    if (align === 'top') return 0;
    if (align === 'bottom') return box - size;
    return Math.round((box - size) / 2);
  }

  /**
   * 这张图有没有透明通道。
   * 判据: 缩到 32×32 之后扫 alpha, 只要有一个像素 < 250 就算有。
   * (用户 2026-12-12: 「我拿去编辑完像素回来又成了不透明的」—— 这种要提醒一句。)
   */
  function detectAlpha(img) {
    try {
      var c = document.createElement('canvas');
      c.width = 32;
      c.height = 32;
      var ctx = c.getContext('2d');
      ctx.clearRect(0, 0, 32, 32);
      ctx.drawImage(img, 0, 0, 32, 32);
      var data = ctx.getImageData(0, 0, 32, 32).data;
      for (var i = 3; i < data.length; i += 4) {
        if (data[i] < 250) return true;
      }
      return false;
    } catch (e) {
      return true;   // 读不到就当有 (别误报)
    }
  }

  /**
   * 只读尺寸, 【不改图】—— 给界面显示「屋里内置那张多大」用。
   */
  async function readImageSize(file) {
    var img = await loadImage(file);
    var w = img.naturalWidth || img.width;
    var h = img.naturalHeight || img.height;
    if (!w || !h) throw new Error('图片尺寸读不出来');
    return { width: w, height: h };
  }


  // ==========================================================================
  // 【内容测量 + 锚点对齐渲染】(2026-12-14)
  // ==========================================================================

  /**
   * 量一张图里【不透明内容】的包围盒 (源像素)。
   *
   * 为什么要有它:
   *   自动归一化要按【内容】算, 不是按整张图 —— 用户传的图四周常有一圈透明留白,
   *   按整张图缩会把角色缩得比该有的还小; 按整张图贴边, 脚底还会离锚点差一截 (人悬空)。
   *
   * 全透明 / 读不到像素 → 退化成整张图 (宁可少优化, 不能画错)。
   */
  async function measureContent(file) {
    var img = await loadImage(file);
    var sw = img.naturalWidth || img.width;
    var sh = img.naturalHeight || img.height;
    var full = {
      left: 0, top: 0, right: sw - 1, bottom: sh - 1,
      w: sw, h: sh, sw: sw, sh: sh, hasAlpha: false,
    };
    if (!sw || !sh) return full;

    // ---- 第一遍: 小探针粗定位 ----
    //   原图可能 2048px, 扫全图会卡 (手机上一次 getImageData 就是几十 MB)。
    var k = Math.min(1, 128 / Math.max(sw, sh));
    var pw = Math.max(1, Math.round(sw * k));
    var ph = Math.max(1, Math.round(sh * k));
    var c = document.createElement('canvas');
    c.width = pw;
    c.height = ph;
    var ctx = c.getContext('2d');
    if (!ctx) return full;
    ctx.clearRect(0, 0, pw, ph);
    ctx.drawImage(img, 0, 0, pw, ph);
    var data;
    try { data = ctx.getImageData(0, 0, pw, ph).data; } catch (e) { return full; }
    var minX = pw, minY = ph, maxX = -1, maxY = -1, transparent = 0;
    for (var i = 0, p = 0; i < data.length; i += 4, p++) {
      var alpha = data[i + 3];
      if (alpha > 8) {
        var x = p % pw;
        var y = (p - x) / pw;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      // 「有没有透明通道」按老口径 (alpha < 250 就算), 包围盒按 alpha > 8 —— 两个阈值各管各的
      if (alpha < 250) transparent++;
    }
    if (maxX < 0) return full;   // 全透明 → 当整张图

    // 粗定位换算回源像素, 往外多留几像素 (探针本身的误差)
    var pad = Math.ceil(Math.max(sw / pw, sh / ph)) + 2;
    var rx0 = Math.max(0, Math.floor(minX * sw / pw) - pad);
    var ry0 = Math.max(0, Math.floor(minY * sh / ph) - pad);
    var rx1 = Math.min(sw, Math.ceil((maxX + 1) * sw / pw) + pad);
    var ry1 = Math.min(sh, Math.ceil((maxY + 1) * sh / ph) + pad);

    // ---- 第二遍: 这一块按 1:1 画出来, 精确扫 ----
    var rw = rx1 - rx0;
    var rh = ry1 - ry0;
    if (rw <= 0 || rh <= 0) return full;
    // 太大了就缩一档 (2000px 的照片没必要按原尺寸开一张 RGBA 画布)
    var shrink = Math.min(1, 1400 / Math.max(rw, rh));
    var dw = Math.max(1, Math.round(rw * shrink));
    var dh = Math.max(1, Math.round(rh * shrink));
    var c2 = document.createElement('canvas');
    c2.width = dw;
    c2.height = dh;
    var ctx2 = c2.getContext('2d');
    if (!ctx2) return full;
    ctx2.clearRect(0, 0, dw, dh);
    ctx2.drawImage(img, rx0, ry0, rw, rh, 0, 0, dw, dh);
    var d2;
    try { d2 = ctx2.getImageData(0, 0, dw, dh).data; } catch (e) { return full; }
    var bMinX = dw, bMinY = dh, bMaxX = -1, bMaxY = -1;
    for (var j = 0, q = 0; j < d2.length; j += 4, q++) {
      if (d2[j + 3] > 8) {
        var qx = q % dw;
        var qy = (q - qx) / dw;
        if (qx < bMinX) bMinX = qx;
        if (qx > bMaxX) bMaxX = qx;
        if (qy < bMinY) bMinY = qy;
        if (qy > bMaxY) bMaxY = qy;
      }
    }
    if (bMaxX < 0) return full;
    // 第二遍的坐标 → 源像素
    var back = 1 / shrink;
    var left = Math.max(0, Math.round(rx0 + bMinX * back));
    var top = Math.max(0, Math.round(ry0 + bMinY * back));
    var right = Math.min(sw - 1, Math.round(rx0 + (bMaxX + 1) * back) - 1);
    var bottom = Math.min(sh - 1, Math.round(ry0 + (bMaxY + 1) * back) - 1);
    if (right < left) right = left;
    if (bottom < top) bottom = top;
    return {
      left: left, top: top, right: right, bottom: bottom,
      w: right - left + 1, h: bottom - top + 1,
      sw: sw, sh: sh,
      hasAlpha: transparent > 0,
    };
  }

  /**
   * 这张内容按【锚点】应该怎么摆。
   *
   * @param {object} content measureContent() 的结果
   * @param {object} opts
   *   target [w,h]      目标画布
   *   anchor {x,y,mode} 锚点 (mode: foot/hip/pillow)
   *   box {width,height,bottom} 身体框 (宠物这种「画在画布里的小图」)
   *   align             没有锚点时按整张图贴哪边 (free / 双人图走这条)
   *   scale             用户缩放倍数
   *   dx, dy            用户位移 (画布像素)
   *   groupHeight       组内统一后的【内容高】(画布像素) —— 给了就按它缩
   */

  /**
   * 内容在画布里最多能占多大 (不出画布)。
   *
   * 【为什么不是整个画布】引擎是按锚点算站位的:
   *   脚底锚点 296 → 内容底边踩在 296, 顶上只能到 0 → 最高 296 (不是 304!)
   *   臀锚点 152   → 内容顶端 + 0.6×内容高 = 152 → 最高 152/0.6 = 253.3
   *   枕锚点 39    → 内容顶端在 39 → 最高 336-39 = 297
   * 超过这个高度, 头就会被画布切掉 —— 那比角色小一点难看多了。
   */
  function anchorLimits(content, opts) {
    opts = opts || {};
    var target = opts.target || null;
    var box = (opts.box && opts.box.width > 0 && opts.box.height > 0) ? opts.box : null;
    var anchor = opts.anchor || null;
    var mode = anchor && anchor.mode ? anchor.mode : null;
    if (box) return { maxW: box.width, maxH: box.height, mode: null, whole: false };
    if (!target) return { maxW: Infinity, maxH: Infinity, mode: mode, whole: !mode };
    if (!mode) return { maxW: target[0], maxH: target[1], mode: null, whole: true };
    var maxW = 2 * Math.min(anchor.x, target[0] - anchor.x);
    var maxH;
    if (mode === 'hip') {
      maxH = Math.min(anchor.y / HIP_RATIO, (target[1] - anchor.y) / (1 - HIP_RATIO));
    } else if (mode === 'pillow') {
      maxH = target[1] - (anchor.y - PILLOW_HEAD_OFFSET);
    } else {
      maxH = anchor.y;   // foot
    }
    return { maxW: maxW, maxH: maxH, mode: mode, whole: false };
  }

  /**
   * 内容在【锚点空间】里能缩到的最大系数 (再大就出画布了)。
   */
  function contentLimit(content, opts) {
    var lim = anchorLimits(content, opts);
    if (!isFinite(lim.maxW) || !isFinite(lim.maxH)) return Infinity;
    if (!content || !content.w || !content.h) return Infinity;
    return Math.min(lim.maxW / content.w, lim.maxH / content.h);
  }

  /**
   * 这张内容按【锚点】应该怎么摆。
   *
   * @param {object} content measureContent() 的结果
   * @param {object} opts
   *   target [w,h]      目标画布
   *   anchor {x,y,mode} 锚点 (mode: foot/hip/pillow)
   *   box {width,height,bottom} 身体框 (宠物这种「画在画布里的小图」)
   *   align             没有锚点时按整张图贴哪边 (free / 双人图走这条)
   *   scale             用户缩放倍数
   *   dx, dy            用户位移 (画布像素)
   *   groupHeight       组内统一后的【内容高】(画布像素) —— 给了就按它缩
   */
  function planDraw(content, opts) {
    opts = opts || {};
    var target = opts.target || null;
    var box = (opts.box && opts.box.width > 0 && opts.box.height > 0) ? opts.box : null;
    var anchor = opts.anchor || null;
    var mode = anchor && anchor.mode ? anchor.mode : null;
    var lim = anchorLimits(content, opts);
    // 没有锚点也没有身体框 → 自由画布 / 双人图: 按【整张图】贴边 (老行为, 一行不改)
    var whole = lim.whole;

    var srcX = whole ? 0 : content.left;
    var srcY = whole ? 0 : content.top;
    var srcW = whole ? content.sw : content.w;
    var srcH = whole ? content.sh : content.h;

    // ---- 缩放系数 ----
    //   f_image: 整张图等比映射到画布 (老行为; 原生尺寸的图 → 1, 构图原样保留)
    //   f_limit: 内容在锚点空间里最多能占多大 (再大就出画布)
    //   基础缩放 = 两者取小
    var fImage = target ? Math.min(target[0] / srcW, target[1] / srcH) : 1;
    var fLimit = whole ? fImage : contentLimit(content, opts);
    var f;
    if (opts.groupHeight > 0 && !whole) {
      // 组内统一: 全组同一个内容高 → 角色在动画里不会忽大忽小
      f = opts.groupHeight / content.h;
    } else {
      f = Math.min(fImage, fLimit);
    }
    f *= (Number(opts.scale) || 1);
    if (!whole) f = Math.min(f, fLimit);   // 用户拉到多大都不能出画布
    if (!(f > 0) || !isFinite(f)) f = 1;

    var dw = srcW * f;
    var dh = srcH * f;

    // ---- 落点 ----
    var dx, dy;
    if (whole) {
      // 老行为: 整张图贴边 (free / 双人图)
      if (target) {
        dy = alignOffset(opts.align || 'center', target[1], dh);
        dx = (target[0] - dw) / 2;
      } else {
        dy = 0;
        dx = 0;
      }
    } else {
      // 按【内容】对齐到锚点 (2026-12-14)
      if (mode === 'hip') {
        dy = anchor.y - HIP_RATIO * dh;            // 髋关节落在锚点上
      } else if (mode === 'pillow') {
        dy = anchor.y - PILLOW_HEAD_OFFSET;        // 头顶落在枕头上
      } else {
        dy = anchor.y - dh;                       // foot: 脚底踩在锚点上
      }
      dx = (target ? target[0] / 2 : dw / 2) - dw / 2;
      // 画在画布里的小图 (宠物): 底边落在身体框的底边
      if (box && Number.isFinite(box.bottom)) dy = box.bottom - dh;
    }

    // ---- 用户自己的位移 ----
    dx += Number(opts.dx) || 0;
    dy += Number(opts.dy) || 0;

    return {
      sx: srcX, sy: srcY, sw: srcW, sh: srcH,
      dx: dx, dy: dy, dw: dw, dh: dh,
      scale: f,
    };
  }

  /**
   * 这张内容在【没有组内统一】时会缩到多大 (用来算组内统一的目标高度)。
   */
  function fitScale(content, opts) {
    opts = opts || {};
    var target = opts.target || null;
    var lim = anchorLimits(content, opts);
    if (lim.whole) {
      var srcW = content.sw, srcH = content.sh;
      return target ? Math.min(target[0] / srcW, target[1] / srcH) : 1;
    }
    var fImage = target ? Math.min(target[0] / content.sw, target[1] / content.sh) : 1;
    return Math.min(fImage, contentLimit(content, opts));
  }

  /**
   * 把原图【渲染】进目标画布 (烘焙) —— 引擎那边不用改一行。
   *
   * @param {File|Blob} source 原图
   * @param {object} opts  见 planDraw()
   * @returns {Promise<{blob,width,height,srcW,srcH,format,hasAlpha,plan,content}>}
   */
  async function renderFrame(source, opts) {
    opts = opts || {};
    var img = await loadImage(source);
    var content = (opts.content && opts.content.w > 0 && opts.content.h > 0)
      ? opts.content
      : await measureContent(source);
    var plan = planDraw(content, opts);
    var target = opts.target && opts.target[0] > 0 && opts.target[1] > 0
      ? opts.target
      : [content.sw, content.sh];
    var canvas = document.createElement('canvas');
    canvas.width = target[0];
    canvas.height = target[1];
    var ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('这个浏览器画不了画布');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.clearRect(0, 0, canvas.width, canvas.height);   // 透明底
    ctx.drawImage(img, plan.sx, plan.sy, plan.sw, plan.sh, plan.dx, plan.dy, plan.dw, plan.dh);

    var out = null;
    var format = 'image/webp';
    if (opts.format !== 'png') {
      try { out = await canvasToBlob(canvas, 'image/webp', WEBP_QUALITY); } catch (e) { out = null; }
      if (out && out.type.indexOf('webp') === -1) out = null;
    }
    if (!out) {
      out = await canvasToBlob(canvas, 'image/png');
      format = 'image/png';
    }
    return {
      blob: out,
      width: canvas.width,
      height: canvas.height,
      srcW: content.sw,
      srcH: content.sh,
      format: format,
      savedKB: Math.max(0, Math.round((Number(source.size || 0) - out.size) / 1024)),
      hasAlpha: content.hasAlpha !== false,
      plan: plan,
      content: content,
    };
  }

  // ---------------------------------------------------------------- 读写

  function saveFrame(path, blob, extra) {
    var record = {
      path: path,
      blob: blob,
      updatedAt: Date.now(),
    };
    if (extra) {
      for (var k in extra) {
        if (Object.prototype.hasOwnProperty.call(extra, k)) record[k] = extra[k];
      }
    }
    return tx(STORE_FRAMES, 'readwrite', function (os) { os.put(record); })
      .then(function () { return record; });
  }

  function deleteFrame(path) {
    return tx(STORE_FRAMES, 'readwrite', function (os) { os.delete(path); })
      .then(function () { return true; });
  }

  function deleteFrames(paths) {
    var list = Array.prototype.slice.call(paths || []);
    if (!list.length) return Promise.resolve(0);
    return tx(STORE_FRAMES, 'readwrite', function (os) {
      list.forEach(function (p) { os.delete(p); });
      return list.length;
    });
  }

  /** 已经被用户换掉图的路径集合。 */
  function listFramePaths() {
    return tx(STORE_FRAMES, 'readonly', function (os) { return os.getAllKeys(); })
      .then(function (keys) { return new Set(keys || []); })
      .catch(function () { return new Set(); });
  }

  function getFrame(path) {
    return tx(STORE_FRAMES, 'readonly', function (os) { return os.get(path); })
      .then(function (rec) { return rec || null; })
      .catch(function () { return null; });
  }

  function getIdentity() {
    return tx(STORE_META, 'readonly', function (os) { return os.get(META_ID); })
      .then(function (rec) {
        return {
          ownerName: (rec && rec.ownerName) || '',
          companionName: (rec && rec.companionName) || '',
          // 2026-12-13: 宠物有自己【独立】的名字。
          //   以前上传页的「宠物」页签读写的是 companionName —— 改一个两个都变
          //   (用户原话: 「AI角色名和宠物角色名是绑定的, 改一个两个都会变」)。
          //   → 现在 petName 单独存, 单独读写。
          petName: (rec && rec.petName) || '',
        };
      })
      .catch(function () { return { ownerName: '', companionName: '', petName: '' }; });
  }

  function setIdentity(identity) {
    var record = {
      id: META_ID,
      ownerName: (identity && identity.ownerName) || '',
      companionName: (identity && identity.companionName) || '',
      petName: (identity && identity.petName) || '',
      updatedAt: Date.now(),
    };
    return tx(STORE_META, 'readwrite', function (os) { os.put(record); })
      .then(function () { return record; });
  }

  // ---------------------------------------------------------------- 单张图的 layout (2026-12-14)
  //
  // 【按【单张图】存, 不按角色 —— 用户 2026-12-14 纠正】
  //   用户原话:「怎么可能整个角色一起调, 不同位置大小地方都不一样, 必须单张调,
  //             至于解决走路忽大忽小的是统一大小, 要加了一组的才统一一起调整」
  //   → key 是【那一格的贴图路径】(slot.path), 每张图各有自己的 {scale, dx, dy}。
  //   → 走路忽大忽小靠「统一选中的」(勾一组) 去统一。
  //
  // 【存在哪】
  //   跟角色名放同一个库 (RoomCharacterDB/meta), id = "slotlayout:<贴图路径>"。
  //   小屋启动时读出来直接套上 (见 room-sandbox/room/room-character-store.js)。
  var SLOT_LAYOUT_PREFIX = 'slotlayout:';

  /** 这张图调过的大小/位置 (没调过 = 原样)。 */
  async function getSlotLayout(path) {
    if (!path) return { scale: 1, dx: 0, dy: 0 };
    var rec = await tx(STORE_META, 'readonly', function (os) { return os.get(SLOT_LAYOUT_PREFIX + path); });
    var l = rec && rec.layout;
    return {
      scale: (l && Number(l.scale)) || 1,
      dx: (l && Number(l.dx)) || 0,
      dy: (l && Number(l.dy)) || 0,
    };
  }

  /** 存这张图调过的大小/位置。 */
  async function setSlotLayout(path, layout) {
    if (!path) return null;
    var record = {
      id: SLOT_LAYOUT_PREFIX + path,
      layout: {
        scale: (layout && Number(layout.scale)) || 1,
        dx: (layout && Number(layout.dx)) || 0,
        dy: (layout && Number(layout.dy)) || 0,
      },
      updatedAt: Date.now(),
    };
    await tx(STORE_META, 'readwrite', function (os) { os.put(record); });
    return record.layout;
  }

  /**
   * 删掉这张图调过的大小/位置 (2026-12-15)。
   *
   * 什么时候要删:
   *   ① 用户重新上传了这张图 —— 新图构图跟旧图不一样, 旧的倍数/偏移没意义;
   *      不清的话旧偏移会继续套在新图上, 看着就像这张图被甩到画面外。
   *   ② 「恢复内置素材」—— 不然内置那张也带着旧的倍数/偏移。
   */
  async function deleteSlotLayout(path) {
    if (!path) return false;
    await tx(STORE_META, 'readwrite', function (os) { os.delete(SLOT_LAYOUT_PREFIX + path); });
    return true;
  }

  /** 一次删掉多张的 layout。 */
  async function deleteSlotLayouts(paths) {
    var list = Array.isArray(paths) ? paths : (paths ? [paths] : []);
    for (var i = 0; i < list.length; i++) {
      try { await deleteSlotLayout(list[i]); } catch (e) { /* ignore */ }
    }
    return true;
  }

  /** 所有调过的图: { [贴图路径]: {scale, dx, dy} }。 */
  async function listSlotLayouts() {
    var rows = await tx(STORE_META, 'readonly', function (os) { return os.getAll(); });
    var out = {};
    (rows || []).forEach(function (rec) {
      if (!rec || typeof rec.id !== 'string') return;
      if (rec.id.indexOf(SLOT_LAYOUT_PREFIX) !== 0) return;
      var path = rec.id.slice(SLOT_LAYOUT_PREFIX.length);
      var l = rec.layout || {};
      out[path] = {
        scale: Number(l.scale) || 1,
        dx: Number(l.dx) || 0,
        dy: Number(l.dy) || 0,
        // 2026-12-15: 记下更新时间 —— 「按调过的那张」要挑【最后改的那张】当基准。
        updatedAt: rec.updatedAt || 0,
      };
    });
    return out;
  }

  // ---------------------------------------------------------------- 装扮 (2026-12-16)
  //
  // 【这是什么】
  //   同一角色可以有好几套装扮 (原装 / 睡衣 / 夏装…), 每套是一整套图。
  //   装扮表存在 RoomCharacterDB/meta (id = 'outfits'):
  //     { id:'outfits', roles: { owner: { list:[{id,name}], active:'default' }, ... } }
  //   每套里【上传过的格子】存在 frames 表, 路径 = 专属路径
  //     outfit-slot/<roleId>/<outfitId>/<原装那张图的路径>
  //   (跟 modules/room-character-spec.js 的 outfitSlotPath / 沙盒 room-character-store.js
  //    同一个模板, 三处必须一致)。没传过的格子不存记录 → 屋里自动回落用原装那张。
  //
  // ⚠️ 默认那套 (id = 'default') 永远在 list 里、不能删 —— 回落要用它。
  var OUTFITS_META_ID = 'outfits';
  var OUTFIT_SLOT_PREFIX = 'outfit-slot/';

  function outfitPrefixOf(roleId, outfitId) {
    return OUTFIT_SLOT_PREFIX + roleId + '/' + outfitId + '/';
  }

  function newOutfitId() {
    return 'o' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  function cloneOutfits(value) {
    return JSON.parse(JSON.stringify(value || {}));
  }

  function getOutfits() {
    return tx(STORE_META, 'readonly', function (os) { return os.get(OUTFITS_META_ID); })
      .then(function (rec) {
        var roles = (rec && rec.roles && typeof rec.roles === 'object') ? rec.roles : {};
        return { roles: cloneOutfits(roles) };
      })
      .catch(function () { return { roles: {} }; });
  }

  function setOutfits(outfits) {
    var record = {
      id: OUTFITS_META_ID,
      roles: cloneOutfits((outfits && outfits.roles) || {}),
      updatedAt: Date.now(),
    };
    return tx(STORE_META, 'readwrite', function (os) { os.put(record); })
      .then(function () { return record; });
  }

  function ensureRoleEntry(outfits, roleId, defaultId) {
    var def = defaultId || 'default';
    if (!outfits.roles || typeof outfits.roles !== 'object') outfits.roles = {};
    var entry = outfits.roles[roleId];
    if (!entry || typeof entry !== 'object') entry = { list: [], active: def };
    if (!Array.isArray(entry.list)) entry.list = [];
    if (!entry.list.some(function (o) { return o && o.id === def; })) {
      entry.list.unshift({ id: def, name: '原装' });
    }
    if (!entry.active || !entry.list.some(function (o) { return o && o.id === entry.active; })) {
      entry.active = def;
    }
    outfits.roles[roleId] = entry;
    return entry;
  }

  async function createOutfit(roleId, name, defaultId) {
    var outfits = await getOutfits();
    var entry = ensureRoleEntry(outfits, roleId, defaultId);
    var clean = String(name == null ? '' : name).trim().slice(0, 16) || '新装扮';
    var item = { id: newOutfitId(), name: clean };
    entry.list.push(item);
    await setOutfits(outfits);
    return { outfit: item, outfits: outfits };
  }

  async function renameOutfit(roleId, outfitId, name, defaultId) {
    var outfits = await getOutfits();
    var entry = ensureRoleEntry(outfits, roleId, defaultId);
    var clean = String(name == null ? '' : name).trim().slice(0, 16);
    if (!clean) return { outfits: outfits, changed: false };
    var item = entry.list.find(function (o) { return o && o.id === outfitId; });
    if (!item) return { outfits: outfits, changed: false };
    item.name = clean;
    await setOutfits(outfits);
    return { outfits: outfits, changed: true };
  }

  async function setActiveOutfit(roleId, outfitId, defaultId) {
    var outfits = await getOutfits();
    var entry = ensureRoleEntry(outfits, roleId, defaultId);
    if (!entry.list.some(function (o) { return o && o.id === outfitId; })) {
      return { outfits: outfits, changed: false };
    }
    entry.active = outfitId;
    await setOutfits(outfits);
    return { outfits: outfits, changed: true };
  }

  function deleteFramesByPrefix(prefix) {
    return tx(STORE_FRAMES, 'readwrite', function (os) {
      var req = os.getAllKeys();
      req.onsuccess = function () {
        var keys = req.result || [];
        keys.forEach(function (k) {
          if (typeof k === 'string' && k.indexOf(prefix) === 0) os.delete(k);
        });
      };
    }).then(function () { return true; }).catch(function () { return false; });
  }

  function deleteSourcesByPrefix(prefix) {
    return srcTx('readwrite', function (os) {
      var req = os.getAllKeys();
      req.onsuccess = function () {
        var keys = req.result || [];
        keys.forEach(function (k) {
          if (typeof k === 'string' && k.indexOf(prefix) === 0) os.delete(k);
        });
      };
    }).then(function () { return true; }).catch(function () { return false; });
  }

  function deleteSlotLayoutsByPrefix(prefix) {
    return tx(STORE_META, 'readwrite', function (os) {
      var req = os.getAllKeys();
      req.onsuccess = function () {
        var keys = req.result || [];
        keys.forEach(function (k) {
          if (typeof k === 'string' && k.indexOf(SLOT_LAYOUT_PREFIX + prefix) === 0) os.delete(k);
        });
      };
    }).then(function () { return true; }).catch(function () { return false; });
  }

  async function deleteOutfit(roleId, outfitId, defaultId) {
    var def = defaultId || 'default';
    var outfits = await getOutfits();
    var entry = ensureRoleEntry(outfits, roleId, def);
    if (outfitId === def) return { outfits: outfits, deleted: false };
    var before = entry.list.length;
    entry.list = entry.list.filter(function (o) { return !o || o.id !== outfitId; });
    if (entry.list.length === before) return { outfits: outfits, deleted: false };
    if (entry.active === outfitId) entry.active = def;
    await setOutfits(outfits);
    var prefix = outfitPrefixOf(roleId, outfitId);
    try { await deleteFramesByPrefix(prefix); } catch (e) { /* ignore */ }
    try { await deleteSourcesByPrefix(prefix); } catch (e) { /* ignore */ }
    try { await deleteSlotLayoutsByPrefix(prefix); } catch (e) { /* ignore */ }
    return { outfits: outfits, deleted: true };
  }

  global.RoomCharacterStore = {
    DB_NAME: DB_NAME,
    DB_VERSION: DB_VERSION,
    STORE_FRAMES: STORE_FRAMES,
    STORE_META: STORE_META,
    META_ID: META_ID,
    FREE_MAX_EDGE: FREE_MAX_EDGE,
    MAX_UPLOAD_EDGE: MAX_UPLOAD_EDGE,
    WEBP_QUALITY: WEBP_QUALITY,
    compress: compress,
    fitToSheet: fitToSheet,
    fitToSheetStatic: fitToSheetStatic,
    unshardSheet: unshardSheet,
    readImageSize: readImageSize,
    saveFrame: saveFrame,
    deleteFrame: deleteFrame,
    deleteFrames: deleteFrames,
    listFramePaths: listFramePaths,
    getFrame: getFrame,
    getIdentity: getIdentity,
    setIdentity: setIdentity,
    // 2026-12-14: 角色级 layout (在屋里调好的大小/位置)
    // 2026-12-14: 单张图的 layout (在屋里调好的大小/位置)
    getSlotLayout: getSlotLayout,
    setSlotLayout: setSlotLayout,
    // 2026-12-15: 删掉某张调过的大小/位置 (换图 / 恢复内置 时用)
    deleteSlotLayout: deleteSlotLayout,
    deleteSlotLayouts: deleteSlotLayouts,
    listSlotLayouts: listSlotLayouts,
    // 2026-12-16: 装扮
    OUTFITS_META_ID: OUTFITS_META_ID,
    OUTFIT_SLOT_PREFIX: OUTFIT_SLOT_PREFIX,
    outfitPrefixOf: outfitPrefixOf,
    newOutfitId: newOutfitId,
    getOutfits: getOutfits,
    setOutfits: setOutfits,
    createOutfit: createOutfit,
    renameOutfit: renameOutfit,
    setActiveOutfit: setActiveOutfit,
    deleteOutfit: deleteOutfit,
    SRC_DB_NAME: SRC_DB_NAME,
    SRC_DB_VERSION: SRC_DB_VERSION,
    SRC_STORE: SRC_STORE,
    saveSource: saveSource,
    getSource: getSource,
    deleteSource: deleteSource,
    deleteSources: deleteSources,
    measureContent: measureContent,
    planDraw: planDraw,
    fitScale: fitScale,
    contentLimit: contentLimit,
    anchorLimits: anchorLimits,
    renderFrame: renderFrame,
    HIP_RATIO: HIP_RATIO,
    PILLOW_HEAD_OFFSET: PILLOW_HEAD_OFFSET,
    WALK_DISPLAY_SCALE: WALK_DISPLAY_SCALE,
  };
})(window);
