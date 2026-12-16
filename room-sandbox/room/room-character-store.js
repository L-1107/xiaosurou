// ============================================================================
// room-character-store.js — 花园小屋 · 读用户上传的人物素材 (2026-12-07)
// ============================================================================
//
// 【这一侧干什么】
//   宿主 (330) 那边的「我的人物」设置页把用户选好的图压缩好、存进 IndexedDB
//   (RoomCharacterDB)。小屋里这个文件负责:
//     1. 读那份库
//     2. 遍历角色包, 凡是【同一个贴图路径】用户换过的 → 换成用户那张 (blob URL)
//     3. 把角色名 (owner / companion) 也换成用户设的
//
// 【为什么不靠宿主把图片传过来】
//   小屋跟宿主同源 (都在 330 这个域下), IndexedDB 是共享的 —— 直接读最省事,
//   不用在 postMessage 里传 blob / 数组 / URL, 也不用管谁先谁后。
//
// 【为什么按【贴图路径】替换】
//   路径是引擎唯一认的东西。角色包里 actions.read / actions.work 指向的就是
//   actions.sit 那个路径, 所以用户换了「坐」, 看书和工作会跟着一起换 ——
//   不用两边约定一套编号, 也不会对不上。
//
// 【Phaser 认 blob: URL 吗】
//   认。Phaser.Loader.File 构造时对 `blob:` / `data:` 开头的 URL 原样保留,
//   不会去拼 basePath。所以直接把 blob: URL 塞进 characterPack 就行。
//
// 【RoleScene.js 一个字都不用改】
//   它只是 `this.load.image(key, path)` —— path 换成 blob: URL 它照常加载。
// ============================================================================

(function (global) {
  'use strict';

  // ⚠️ 这三个常量必须跟宿主 modules/room-character-store.js 完全一致。
  //    (有探针 _reports/probe_room_char_spec.mjs 守着, 不一致会直接报出来。)
  var DB_NAME = 'RoomCharacterDB';
  var DB_VERSION = 1;
  var STORE_FRAMES = 'frames';
  var STORE_META = 'meta';
  var META_ID = 'identity';

  // 2026-12-16: 装扮 —— 装扮表存在 meta (id = 'outfits'):
  //   { id:'outfits', roles: { owner: { list:[{id,name}], active }, ... } }
  // 每套里【上传过的格子】的帧存在 frames 表, 路径 = 专属路径:
  //   outfit-slot/<roleId>/<outfitId>/<原装那张图的路径>
  // (跟 modules/room-character-spec.js 的 outfitSlotPath / 宿主 room-character-store.js 同一模板)
  // 没传过的格子不存记录 → 这里拼 pack 时那一格还是原装路径 → 自动回落用原装那张。
  var OUTFITS_META_ID = 'outfits';
  var OUTFIT_SLOT_PREFIX = 'outfit-slot/';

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

  function readAllFrames() {
    return tx(STORE_FRAMES, 'readonly', function (os) { return os.getAll(); })
      .then(function (rows) { return rows || []; })
      .catch(function () { return []; });
  }

  /**
   * 读【某一张】用户换过的图 (2026-12-14: 「在屋里调」要用)。
   *
   * 【为什么单独加这个】
   *   「在屋里调」要临时把【那张图】贴出来给用户拖 —— 但屋里启动时只把
   *   IndexedDB 里的图换进角色包一次, 用户后来才传的那张屋里根本还没有。
   *   所以调整的时候直接回库来拿, 不依赖屋里加载过什么。
   *
   * @param {string} path 贴图路径 (角色包里的那个)
   * @returns {Promise<{path:string, blob:Blob}|null>}
   */
  function readFrame(path) {
    if (!path) return Promise.resolve(null);
    return tx(STORE_FRAMES, 'readonly', function (os) { return os.get(path); })
      .then(function (rec) { return rec && rec.blob ? rec : null; })
      .catch(function () { return null; });
  }

  function readIdentity() {
    return tx(STORE_META, 'readonly', function (os) { return os.get(META_ID); })
      .then(function (rec) {
        return {
          ownerName: (rec && rec.ownerName) || '',
          companionName: (rec && rec.companionName) || '',
          // 2026-12-13: 宠物有自己独立的名字 (以前蹭的是 companionName)
          petName: (rec && rec.petName) || '',
        };
      })
      .catch(function () { return { ownerName: '', companionName: '', petName: '' }; });
  }

  // ---------------------------------------------------------------- 装扮 (2026-12-16)

  var currentOutfits = {};
  var currentPackRef = null;

  function outfitSlotPath(roleId, outfitId, defaultPath) {
    return OUTFIT_SLOT_PREFIX + roleId + '/' + outfitId + '/' + defaultPath;
  }

  function newOutfitId() {
    return 'o' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  function readOutfitsMap() {
    return tx(STORE_META, 'readonly', function (os) { return os.get(OUTFITS_META_ID); })
      .then(function (rec) {
        return (rec && rec.roles && typeof rec.roles === 'object') ? rec.roles : {};
      })
      .catch(function () { return {}; });
  }

  function writeOutfitsMap(map) {
    var rec = {
      id: OUTFITS_META_ID,
      roles: JSON.parse(JSON.stringify(map || {})),
      updatedAt: Date.now(),
    };
    return tx(STORE_META, 'readwrite', function (os) { os.put(rec); });
  }

  /** 把读出来的装扮表补齐: 每个角色都要有原装那套, active 必须合法。 */
  function normalizeOutfits(pack, raw) {
    var roles = (raw && raw.roles && typeof raw.roles === 'object') ? raw.roles : (raw || {});
    var out = {};
    Object.keys((pack && pack.roles) || {}).forEach(function (roleId) {
      var role = pack.roles[roleId];
      if (!role || !role.outfits) return;
      var defId = role.defaultOutfit || Object.keys(role.outfits)[0] || 'default';
      var entry = roles[roleId] || {};
      var list = [];
      if (Array.isArray(entry.list)) {
        entry.list.forEach(function (o) {
          if (!o || !o.id) return;
          if (list.some(function (x) { return x.id === o.id; })) return;
          list.push({ id: String(o.id), name: String(o.name || '装扮') });
        });
      }
      if (!list.some(function (o) { return o.id === defId; })) {
        list.unshift({ id: defId, name: '原装' });
      }
      var active = entry.active && list.some(function (o) { return o.id === entry.active; })
        ? entry.active : defId;
      out[roleId] = { list: list, active: active };
    });
    return out;
  }

  /**
   * 一套装扮的帧表 = 原装那套的克隆; 每一格:
   *   这个装扮格【传过图】(frames 里有专属路径的记录) → 用专属路径
   *   没传过 → 用原装路径 (自动回落)
   * 同一个原装路径 (别名, 例: read/work 指的就是 sit 那张) 映射到同一个目标 ——
   * 装扮里传了「坐」, 看书/工作跟着一起换。
   * frames 传 null = 不做替换 (运行时新建的装扮: 直接克隆当前 pack 里的路径)。
   */
  function cloneOutfitFrames(roleId, outfitId, defFrames, frames) {
    var map = {};
    function target(path) {
      if (typeof path !== 'string' || !path) return path;
      if (Object.prototype.hasOwnProperty.call(map, path)) return map[path];
      var out = path;
      if (frames) {
        var synth = outfitSlotPath(roleId, outfitId, path);
        var rec = frames[synth];
        if (rec && rec.blob) out = synth;
      }
      map[path] = out;
      return out;
    }
    function walk(value) {
      if (typeof value === 'string') return target(value);
      if (value && typeof value === 'object') {
        var out = {};
        Object.keys(value).forEach(function (k) { out[k] = walk(value[k]); });
        return out;
      }
      return value;
    }
    return walk(defFrames || {});
  }

  /** 把装扮表里的新装扮注入角色包 (只加不删; 删由场景的 syncOutfitsFromMeta 管)。 */
  function applyOutfits(pack, frames, meta) {
    var count = 0;
    Object.keys(pack.roles || {}).forEach(function (roleId) {
      var role = pack.roles[roleId];
      if (!role || !role.outfits) return;
      var defId = role.defaultOutfit || Object.keys(role.outfits)[0] || 'default';
      var defOutfit = role.outfits[defId];
      if (!defOutfit) return;
      var entry = meta && meta[roleId];
      var list = (entry && Array.isArray(entry.list)) ? entry.list : [];
      list.forEach(function (item) {
        if (!item || !item.id || item.id === defId) return;
        if (role.outfits[item.id]) return;
        role.outfits[item.id] = {
          frames: cloneOutfitFrames(roleId, item.id, defOutfit.frames, frames),
        };
        count += 1;
      });
    });
    return count;
  }

  function activeOutfit(roleId) {
    var entry = currentOutfits && currentOutfits[roleId];
    return (entry && entry.active) || '';
  }

  function outfitMeta() {
    return currentOutfits;
  }

  function outfitList(roleId) {
    var entry = currentOutfits && currentOutfits[roleId];
    return (entry && entry.list) || [];
  }

  async function setActiveOutfit(roleId, outfitId) {
    var entry = currentOutfits[roleId];
    if (!entry) return false;
    if (!entry.list.some(function (o) { return o.id === outfitId; })) return false;
    entry.active = outfitId;
    await writeOutfitsMap(currentOutfits);
    return true;
  }

  async function createOutfit(roleId, name) {
    var entry = currentOutfits[roleId];
    if (!entry) return null;
    var clean = String(name == null ? '' : name).trim().slice(0, 16) || '新装扮';
    var item = { id: newOutfitId(), name: clean };
    entry.list.push(item);
    await writeOutfitsMap(currentOutfits);
    return item;
  }

  async function renameOutfit(roleId, outfitId, name) {
    var entry = currentOutfits[roleId];
    if (!entry) return null;
    var item = entry.list.filter(function (o) { return o.id === outfitId; })[0];
    if (!item) return null;
    var clean = String(name == null ? '' : name).trim().slice(0, 16);
    if (!clean) return null;
    item.name = clean;
    await writeOutfitsMap(currentOutfits);
    return item;
  }

  function deleteKeysByPrefix(store, prefix) {
    return tx(store, 'readwrite', function (os) {
      var req = os.getAllKeys();
      req.onsuccess = function () {
        var keys = req.result || [];
        keys.forEach(function (k) {
          if (typeof k === 'string' && k.indexOf(prefix) === 0) os.delete(k);
        });
      };
    }).then(function () { return true; }).catch(function () { return false; });
  }

  async function deleteOutfit(roleId, outfitId) {
    var entry = currentOutfits[roleId];
    if (!entry) return false;
    var pack = currentPackRef || (global.ROOM_MCP_KIT_RUNTIME && global.ROOM_MCP_KIT_RUNTIME.characterPack);
    var role = pack && pack.roles && pack.roles[roleId];
    var defId = (role && role.defaultOutfit) || 'default';
    if (outfitId === defId) return false;
    var before = entry.list.length;
    entry.list = entry.list.filter(function (o) { return o.id !== outfitId; });
    if (entry.list.length === before) return false;
    if (entry.active === outfitId) entry.active = defId;
    await writeOutfitsMap(currentOutfits);
    var prefix = outfitSlotPath(roleId, outfitId, '');
    try { await deleteKeysByPrefix(STORE_FRAMES, prefix); } catch (e) { /* ignore */ }
    try { await deleteKeysByPrefix(STORE_META, 'slotlayout:' + prefix); } catch (e) { /* ignore */ }
    return true;
  }

  // ---------------------------------------------------------------- 覆盖贴图

  /**
   * 把角色包里所有「用户换过的贴图」换成 blob URL。
   * 直接就地改 pack 对象 —— RoomScene 后面拿到的就是改过的。
   */
  function overrideFrames(pack, frames, actionPack) {
    var urls = [];
    // 2026-12-14: blob URL → 原始路径。宿主给的是【原始路径】,
    //   小屋这边的贴图已经换成 blob URL 了, 要反查回来才知道是哪张图。
    var pathMap = {};
    var replaced = 0;

    function replace(path) {
      if (typeof path !== 'string') return path;
      var rec = frames[path];
      if (!rec || !rec.blob) return path;
      var url = URL.createObjectURL(rec.blob);
      pathMap[url] = path;
      urls.push(url);
      replaced += 1;
      return url;
    }

    Object.keys(pack.roles || {}).forEach(function (roleId) {
      var role = pack.roles[roleId];
      var outfits = role.outfits || {};
      Object.keys(outfits).forEach(function (outfitName) {
        var framesMap = (outfits[outfitName] || {}).frames || {};
        // idle: { dir: path }
        Object.keys(framesMap.idle || {}).forEach(function (dir) {
          framesMap.idle[dir] = replace(framesMap.idle[dir]);
        });
        // walk: { dir: { 帧号: path } }
        Object.keys(framesMap.walk || {}).forEach(function (dir) {
          var byFrame = framesMap.walk[dir] || {};
          Object.keys(byFrame).forEach(function (key) {
            byFrame[key] = replace(byFrame[key]);
          });
        });
        // actions: { 动作: path } 或 { 动作: { 帧号: path } }
        Object.keys(framesMap.actions || {}).forEach(function (action) {
          var value = framesMap.actions[action];
          if (typeof value === 'string') {
            framesMap.actions[action] = replace(value);
          } else if (value && typeof value === 'object') {
            Object.keys(value).forEach(function (key) {
              value[key] = replace(value[key]);
            });
          }
        });
      });
    });

    // ---- 双人效果图 (2026-12-11) ----
    //   action-pack.json 的 duoActions[].path。宿主那边按【物理路径】(去掉 ?v=) 存,
    //   所以这里也归一化后再查 —— 客厅沙发和书房影院沙发共用同一张 sofa-sit.png,
    //   用户传一次两条 entry 都会换掉。
    //   RoomScene 拿的 this.actionPack 就是 runtime.actionPack (同一个对象),
    //   preload 里 this.load.image(duoKey, item.path) 读的就是这里改过的值。
    var byPhys = {};
    Object.keys(frames).forEach(function (p) {
      byPhys[String(p).split('?')[0]] = frames[p];
    });
    ((actionPack && actionPack.duoActions) || []).forEach(function (item) {
      if (!item || typeof item.path !== 'string') return;
      var rec = byPhys[item.path.split('?')[0]];
      if (!rec || !rec.blob) return;
      var duoUrl = URL.createObjectURL(rec.blob);
      urls.push(duoUrl);
      replaced += 1;
      // 2026-12-16: 双人图的 blob URL 也要记进 pathMap (以前只记角色贴图的) ——
      //   场景那边靠它反查「这张双人图是哪一张」, 才找得到用户调好的大小/位置。
      //   (用户原话「双人睡觉图放大了, 还是小小的一张, 改了的状态没被用上」)
      pathMap[duoUrl] = item.path;
      item.path = duoUrl;
    });

    return { urls: urls, replaced: replaced, pathMap: pathMap };
  }

  // ---------------------------------------------------------------- 角色名

  // 房间里两个角色头顶显示的名字 = PWA 上的角色名。
  // 权威存在 IndexedDB (RoomCharacterDB/meta), 宿主也会在改完名字时推一条
  // identity 命令过来 (比库里新) —— 两种来源都归一到这个形状。
  var currentIdentity = { ownerName: '', companionName: '', petName: '' };

  function normalizeIdentity(raw) {
    if (!raw) return { ownerName: '', companionName: '', petName: '' };
    return {
      ownerName: String(raw.ownerName || (raw.owner && raw.owner.name) || '').trim(),
      companionName: String(raw.companionName || (raw.companion && raw.companion.name) || '').trim(),
      // 2026-12-13: 宠物名字独立 —— 以前它跟 companionName 共用一个字段,
      //   改一个两个都变 (用户原话: 「AI角色名和宠物角色名是绑定的」)。
      petName: String(raw.petName || (raw.pet && raw.pet.name) || '').trim(),
    };
  }

  function applyNames(pack, identity) {
    var names = normalizeIdentity(identity);
    // ⚠️ 角色 id 是 owner / companion / pet, 名字字段叫 ownerName / companionName / petName ——
    //    这几个别搞混 (我第一版就是拿 ownerName 当角色 id 传给引擎, 结果名字没换上)。
    var byRole = { owner: names.ownerName, companion: names.companionName, pet: names.petName };
    Object.keys(byRole).forEach(function (roleId) {
      var name = byRole[roleId];
      if (!name) return;
      var role = pack.roles && pack.roles[roleId];
      if (role) role.displayName = name;
    });
  }

  /**
   * 名字落地到三个地方:
   *   1. 角色包 (displayName)      —— 新建角色时的兜底
   *   2. 本地仓库的角色记录       —— 头顶标签优先读它
   *   3. 已经在场景里的角色标签   —— 运行时改名字也能立刻看到
   */
  function applyNamesToScene(identity) {
    var names = normalizeIdentity(identity);
    var client = global.__roomServiceClient;
    var scene = global.__roomScene;
    var changed = false;

    // ⚠️ 角色 id 是 owner / companion / pet, 名字字段叫 ownerName / companionName / petName。
    var byRole = { owner: names.ownerName, companion: names.companionName, pet: names.petName };
    Object.keys(byRole).forEach(function (roleId) {
      var name = byRole[roleId];
      if (!name) return;
      try {
        if (client && typeof client.ensureCharacterRecord === 'function') {
          var record = client.ensureCharacterRecord(roleId);
          if (record && record.display_name !== name) {
            record.display_name = name;
            changed = true;
          }
        }
      } catch (e) { /* ignore */ }
      try {
        if (scene && scene.actors && typeof scene.actors.get === 'function') {
          var actor = scene.actors.get(roleId);
          // actor.state 也要改 —— 不然 publishState 会把种子里的旧名字又写回仓库
          if (actor && actor.state) actor.state.displayName = name;
          if (actor && actor.label && typeof actor.label.setText === 'function') {
            actor.label.setText(name);
          }
        }
      } catch (e) { /* ignore */ }
    });

    if (changed && client && typeof client.scheduleSave === 'function') {
      try { client.scheduleSave(); } catch (e) { /* ignore */ }
    }

    // 通知界面层: 名字变了 → 卡片上那两栏要跟着重画。
    // ⚠️ 为什么必须单独派一个事件: 权威快照 (room:authority-state) 只在小屋启动时
    //    来一次, 之后 main.js 就不重画卡片了 —— 卡片会一直停在种子名
    //    ("Companion" / "糖糖") 上, 哪怕头顶早就是用户自己的名字了。
    try {
      global.dispatchEvent(new CustomEvent('room:identity-change', {
        detail: {
          ownerName: names.ownerName,
          companionName: names.companionName,
          petName: names.petName,
        },
      }));
    } catch (e) { /* ignore */ }
  }

  /**
   * 包一层 createActor —— 建角色【之前】把用户设的名字塞进 state。
   *
   * 【为什么不能改种子文件】
   *   角色的 displayName 来自 room/data/rooms/<房>/initial-state.json,
   *   那是所有用户共用的静态文件, 不可能按用户改。而 createActor 收到的
   *   state 就是种子里的那份 —— 在这里改一次, 头顶标签和仓库记录就都是用户的名字了。
   *   (RoomScene.js 一个字都不用改。)
   */
  function installNameHook(SceneClass) {
    if (!SceneClass || !SceneClass.prototype) return false;
    if (SceneClass.prototype.createActor._roomCharHooked) return true;
    var orig = SceneClass.prototype.createActor;
    var wrapped = function (state) {
      try {
        if (state && state.id) {
          // state.id 是 owner / companion / pet;
          // currentIdentity 里叫 ownerName / companionName / petName
          var name = state.id === 'owner' ? currentIdentity.ownerName
            : state.id === 'companion' ? currentIdentity.companionName
              : state.id === 'pet' ? currentIdentity.petName
                : '';
          if (name) state.displayName = name;
          // 2026-12-16: 装扮 —— 种子里的 clothes 都是 "default",
          //   这里改成用户【当前穿着的那套】(存在装扮表 meta.active)。
          var pack = currentPackRef
            || (global.ROOM_MCP_KIT_RUNTIME && global.ROOM_MCP_KIT_RUNTIME.characterPack);
          var role = pack && pack.roles && pack.roles[state.id];
          if (role && role.outfits) {
            var active = activeOutfit(state.id);
            if (active && role.outfits[active]) state.clothes = active;
          }
        }
      } catch (e) { /* ignore */ }
      return orig.call(this, state);
    };
    wrapped._roomCharHooked = true;
    SceneClass.prototype.createActor = wrapped;
    return true;
  }

  // ---------------------------------------------------------------- 单张图的 layout (2026-12-14)
  //
  // 【这是什么】
  //   用户在「我的人物」页点【在屋里调】→ 在屋里实际画面上把【那一张图】拖大/拖小/挪位置,
  //   调好的 {scale, dx, dy} 存在 RoomCharacterDB/meta (id = "slotlayout:<贴图路径>")。
  //   每张图各有自己的一份 (站立/走路/躺着 互不影响)。
  var SLOT_LAYOUT_PREFIX = 'slotlayout:';
  var currentPathMap = {};

  function readAllMeta() {
    return tx(STORE_META, 'readonly', function (os) { return os.getAll(); })
      .then(function (rows) { return rows || []; })
      .catch(function () { return []; });
  }

  /** 每张图调过的大小/位置: { [原始贴图路径]: {scale, dx, dy} }。 */
  async function readSlotLayouts() {
    var rows = await readAllMeta();
    var out = {};
    rows.forEach(function (rec) {
      if (!rec || typeof rec.id !== 'string') return;
      if (rec.id.indexOf(SLOT_LAYOUT_PREFIX) !== 0) return;
      var path = rec.id.slice(SLOT_LAYOUT_PREFIX.length);
      var l = rec.layout || {};
      out[path] = {
        scale: Number(l.scale) || 1,
        dx: Number(l.dx) || 0,
        dy: Number(l.dy) || 0,
      };
    });
    return out;
  }

  /** blob URL → 原始路径 (给场景反查贴图 key 用)。 */
  function pathMap() {
    return currentPathMap;
  }

  // ---------------------------------------------------------------- 对外

  /**
   * 小屋启动时调一次: 把用户上传的人物素材套到角色包上。
   * @param {Object} runtime main.js 的 loadRuntimeConfig() 结果 (含 characterPack)
   * @returns {Promise<{replaced:number, ownerName:string, companionName:string}>}
   */
  async function apply(runtime) {
    var pack = runtime && runtime.characterPack;
    if (!pack) return { replaced: 0, ownerName: '', companionName: '' };
    var resultOutfitCount = 0;

    var frames = {};
    var rows = await readAllFrames();
    rows.forEach(function (rec) {
      if (rec && rec.path && rec.blob) frames[rec.path] = rec;
    });

    // 2026-12-16: 装扮 —— 先把用户自己建的几套装扮注入角色包 (帧 = 原装克隆,
    //   传过图的格子换成专属路径), 之后 overrideFrames 会把专属路径换成 blob URL。
    currentPackRef = pack;
    var outfitRaw = await readOutfitsMap();
    currentOutfits = normalizeOutfits(pack, outfitRaw);
    resultOutfitCount = applyOutfits(pack, frames, currentOutfits);

    // 2026-12-14: 用户调过的每张图大小/位置 (单张级)
    var layouts = await readSlotLayouts();
    globalThis.__roomSlotLayouts = layouts;
    var identity = await readIdentity();
    currentIdentity = normalizeIdentity(identity);

    var result = {
      replaced: 0, urls: [],
      ownerName: currentIdentity.ownerName,
      companionName: currentIdentity.companionName,
      petName: currentIdentity.petName,
    };
    if (Object.keys(frames).length) {
      var overridden = overrideFrames(pack, frames, runtime.actionPack);
      currentPathMap = overridden.pathMap || {};
      result.replaced = overridden.replaced;
      result.urls = overridden.urls;
    }
    applyNames(pack, currentIdentity);
    applyNamesToScene(currentIdentity);

    if (result.replaced || currentIdentity.ownerName || currentIdentity.companionName || currentIdentity.petName) {
      console.log('[room-char] 已套用用户人物素材: 换掉 ' + result.replaced + ' 张,'
        + '「' + (currentIdentity.ownerName || '我') + '」/「' + (currentIdentity.companionName || 'AI') + '」'
        + '/「' + (currentIdentity.petName || '宠物') + '」');
    }
    return result;
  }

  /** 宿主在 postMessage 里发来的最新名字 (比库里新)。 */
  async function applyIdentity(identity) {
    if (!identity) return null;
    currentIdentity = normalizeIdentity(identity);
    var runtime = global.ROOM_MCP_KIT_RUNTIME;
    if (runtime && runtime.characterPack) applyNames(runtime.characterPack, currentIdentity);
    applyNamesToScene(currentIdentity);
    return currentIdentity;
  }

  global.RoomCharacterStore = {
    DB_NAME: DB_NAME,
    DB_VERSION: DB_VERSION,
    STORE_FRAMES: STORE_FRAMES,
    STORE_META: STORE_META,
    META_ID: META_ID,
    apply: apply,
    applyIdentity: applyIdentity,
    installNameHook: installNameHook,
    overrideFrames: overrideFrames,
    readIdentity: readIdentity,
    // 2026-12-14: 单张图的 layout
    readSlotLayouts: readSlotLayouts,
    // 2026-12-14: 「在屋里调」要临时贴出用户上传的那张图
    readFrame: readFrame,
    pathMap: pathMap,
    normalizeIdentity: normalizeIdentity,
    // 2026-12-16: 装扮
    OUTFITS_META_ID: OUTFITS_META_ID,
    OUTFIT_SLOT_PREFIX: OUTFIT_SLOT_PREFIX,
    outfitSlotPath: outfitSlotPath,
    outfitMeta: outfitMeta,
    outfitList: outfitList,
    activeOutfit: activeOutfit,
    setActiveOutfit: setActiveOutfit,
    createOutfit: createOutfit,
    renameOutfit: renameOutfit,
    deleteOutfit: deleteOutfit,
    cloneOutfitFrames: cloneOutfitFrames,
    normalizeOutfits: normalizeOutfits,
  };
})(window);
