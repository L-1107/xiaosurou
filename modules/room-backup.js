// ============================================================================
// room-backup.js — 花园小屋 · 状态进备份 (2026-12-18)
//
// 【这一侧干什么】
//   备份/恢复模块 (modules/backup-import-export.js) 只扫主库 GeminiChatDB 的表,
//   扫不到小屋那几份数据 —— 它们在三个地方:
//     ① localStorage: room-mcp-kit*  (角色位置/家具摆位/槽位)
//     ② IndexedDB RoomCharacterDB 的 meta 表 (名字/装扮表/在屋里调好的大小位置)
//     ③ IndexedDB RoomCharacterDB 的 frames 表 (用户上传的贴图, blob)
//   本模块负责把 ①② 打包/还原, ③ 【不带】(用户 2026-12-18 拍板: 备份先做不带图的)。
//
// 【为什么单独一个文件, 不塞进 room-character-store.js】
//   modules/room-character-store.js 在 SW 预缓存清单里 (sw.js:4383) —— 改它得
//   bump CACHE_VERSION 且整份重新预缓存; 而备份这条线跟它没关系, 拆开更好维护。
//   本文件【不进 URLS_TO_CACHE】, 跟 chat-file-*.js 一样走网络 (带 ?v= → network-first)。
//
// 【为什么不带贴图 —— 有项目内先例】
//   贴图是二进制, 进 JSON 必须转 base64 → 体积膨胀 4/3。
//   影院「影片本体」不进备份, backup-import-export.js:304-306 的原话:
//     "一部 24MB 的片子进 JSON 就是 32MB, 手机上导出会直接把内存打爆"。
//   人物贴图单张 0.8~1.3MB (owner/poses、companion/poses 实测), 换装系统一叠加更夸张。
//   → 用户 2026-12-18: 「备份先做不带图的」。
//
// 【贴图没了会不会炸 —— 不会】
//   沙盒 room-character-store.js 的 cloneOutfitFrames() 是这么判的:
//     var rec = frames[synth]; if (rec && rec.blob) out = synth;   // 有记录才用用户那张
//   → 备份里没有 frames 记录 → 那一格自动回落用【原装那张】。
//   装扮表还在 (名字还在), 只是图变回原样, 想用再上传一次即可。
//
// 【还原是【合并】不是【清空】—— 这里有个坑必须绕开】
//   ⚠️ 绝不能把 'room-mcp-kit' 加进 backup-import-export.js 的 EXTRA_LOCALSTORAGE_PREFIXES。
//      那个数组是「导出 + 清理 + 恢复」三合一用的, 导入时 clearExtraLocalStorage()
//      会【无条件先清】再恢复 —— 一旦加进去, 导入任何一份【旧备份】(里面没有小屋数据)
//      都会把小屋状态清空, 而恢复阶段又没有东西可写回去 = 白丢。
//      → 所以小屋走这里单独一套: 只覆盖备份里有的键, 备份里没有的键【一个都不动】。
//
// 【DB 版本】
//   RoomCharacterDB 版本号是 1, 跟 modules/room-character-store.js 一致 ——
//   同版本再开一次不会触发 onupgradeneeded, 两边不会抢版本号 (cinema-sandbox 那次踩过)。
//   这里照样写了 onupgradeneeded 建表, 纯粹是为了「万一这个模块先加载」也能建出同样的表。
// ============================================================================

(function (global) {
  'use strict';

  var DB_NAME = 'RoomCharacterDB';
  var DB_VERSION = 1;
  var STORE_FRAMES = 'frames';
  var STORE_META = 'meta';

  // 小屋在 localStorage 里的键前缀:
  //   room-mcp-kit:characters:v1        角色位置/房间/动作/坐哪件家具
  //   room-mcp-kit:layout:<roomId>:v1   家具摆位
  //   room-mcp-kit:edit:<roomId>:v1     家具槽位 + 建造模式新增的实例
  var LS_PREFIX = 'room-mcp-kit';

  var dbPromise = null;

  // ---------------------------------------------------------------- IndexedDB

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      if (!global.indexedDB) { reject(new Error('这个浏览器不支持 IndexedDB')); return; }
      var req = global.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = function () {
        var db = req.result;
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
        t.onerror = function () { reject(t.error || new Error('本地库读写失败')); };
        t.onabort = function () { reject(t.error || new Error('本地库读写被中断')); };
      });
    });
  }

  // ---------------------------------------------------------------- 读

  /** meta 表全是纯 JSON (identity / outfits / slotlayout:*), 很小, 整表读走。 */
  function readAllMeta() {
    return tx(STORE_META, 'readonly', function (os) { return os.getAll(); })
      .then(function (rows) { return rows || []; })
      .catch(function () { return []; });
  }

  /**
   * 只数个数, 不把 blob 拉进内存 —— 贴图动辄几十 MB, 拉进来就炸手机。
   */
  function countFrames() {
    return tx(STORE_FRAMES, 'readonly', function (os) { return os.count(); })
      .then(function (n) { return Number(n) || 0; })
      .catch(function () { return 0; });
  }

  function collectLocalStorage() {
    var out = {};
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var key = localStorage.key(i);
        if (!key || key.indexOf(LS_PREFIX) !== 0) continue;
        try { out[key] = localStorage.getItem(key); } catch (e) { /* ignore */ }
      }
    } catch (e) { /* ignore */ }
    return out;
  }

  // ---------------------------------------------------------------- 写

  function writeMeta(rows) {
    return tx(STORE_META, 'readwrite', function (os) {
      (rows || []).forEach(function (rec) {
        if (!rec || !rec.id) return;
        os.put(rec);
      });
    });
  }

  /**
   * 只覆盖备份里有的键 —— 备份里没有的键一个都不动 (合并, 不是清空重建)。
   */
  function applyLocalStorage(data) {
    var count = 0;
    if (!data || typeof data !== 'object') return 0;
    for (var key in data) {
      if (!Object.prototype.hasOwnProperty.call(data, key)) continue;
      if (key.indexOf(LS_PREFIX) !== 0) continue;   // 只认小屋自己的键
      try {
        localStorage.setItem(key, data[key]);
        count += 1;
      } catch (e) {
        console.warn('[小屋备份] 无法恢复 localStorage 键:', key, e);
      }
    }
    return count;
  }

  // ---------------------------------------------------------------- 对外

  /**
   * 打包小屋数据 (给备份用)。
   * @returns {Promise<Object>} { version, exportedAt, localStorage, meta, framesSkipped }
   */
  async function exportBackupData() {
    var meta = await readAllMeta();
    var framesCount = await countFrames();
    var ls = collectLocalStorage();
    var lsKeys = Object.keys(ls);
    console.log('[小屋备份] 已打包: ' + lsKeys.length + ' 个 localStorage 键, ' +
      meta.length + ' 条元数据; 贴图 ' + framesCount + ' 张【不带】');
    return {
      version: 1,
      exportedAt: Date.now(),
      localStorage: ls,
      meta: meta,
      // 贴图没带走 —— 告诉还原方「人物图会变回原装」, 免得以为数据丢了
      framesSkipped: framesCount,
      note: '人物贴图没有包含在这次备份里 (二进制转 base64 会让备份胀 4/3, 手机上容易爆内存)。' +
        '还原后人物图会变回原装那张, 需要的话重新上传即可。'
    };
  }

  /**
   * 还原小屋数据 (给导入用)。
   * @param {Object} section 备份里的 room 那一节
   * @returns {Promise<Object>} { ok, localStorage, meta, framesSkipped }
   */
  async function importBackupData(section) {
    if (!section || typeof section !== 'object') {
      console.log('[小屋备份] 备份里没有小屋数据 (可能是旧版备份), 已跳过');
      return { ok: false, localStorage: 0, meta: 0, framesSkipped: 0 };
    }
    var lsCount = applyLocalStorage(section.localStorage);
    var rows = Array.isArray(section.meta) ? section.meta : [];
    var metaCount = 0;
    if (rows.length) {
      try {
        await writeMeta(rows);
        metaCount = rows.length;
      } catch (e) {
        console.warn('[小屋备份] 元数据还原失败', e);
      }
    }
    console.log('[小屋备份] 已还原: ' + lsCount + ' 个 localStorage 键, ' + metaCount + ' 条元数据');
    return {
      ok: true,
      localStorage: lsCount,
      meta: metaCount,
      framesSkipped: Number(section.framesSkipped) || 0
    };
  }

  global.RoomBackup = {
    DB_NAME: DB_NAME,
    DB_VERSION: DB_VERSION,
    LS_PREFIX: LS_PREFIX,
    exportBackupData: exportBackupData,
    importBackupData: importBackupData
  };
})(typeof window !== 'undefined' ? window : globalThis);
