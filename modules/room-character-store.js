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
    readImageSize: readImageSize,
    saveFrame: saveFrame,
    deleteFrame: deleteFrame,
    deleteFrames: deleteFrames,
    listFramePaths: listFramePaths,
    getFrame: getFrame,
    getIdentity: getIdentity,
    setIdentity: setIdentity,
  };
})(window);
