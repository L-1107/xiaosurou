// ============================================================================
// room-character-ui.js — 「我的人物」设置页 (2026-12-07)
// ============================================================================
//
// 【这一页干什么】
//   让别的玩家 (以及你自己) 上传自己的人物图, 不用打包、不用起文件名:
//     · 清单是现成的 —— 21 个格子, 每个格子写清楚「这是哪张、要多大」
//     · 点一个格子 → 选图 → 自动缩放到规定画布 + 压缩 → 立刻看到缩略图
//     · 不想一张张点 → 「批量填充空位」: 一次多选, 按选中的顺序填进还没上传的格子
//     · 角色名填在这里, 小屋里头顶显示的就是它 (AI 端称呼同步走这条)
//
// 【存哪】
//   独立 IndexedDB RoomCharacterDB (见 room-character-store.js)。
//   小屋跟宿主同源, 所以小屋能直接读到这些图 —— 不用传 blob、不用传 URL。
//
// 【角色名从哪来】
//   默认值取 330 现有的东西:
//     · 「我」    → 这个会话里你用的昵称 (chat.settings.myNickname)
//     · 「AI 角色」→ 当前会话的角色名 (chat.name)
//   所以你在设置页改完名字, 小屋里头顶显示的、还有 AI 那边叫你的, 是同一个名字。
// ============================================================================

(function (global) {
  'use strict';

  var Spec = global.RoomCharacterSpec;
  var Store = global.RoomCharacterStore;

  var S = {
    pack: null,
    slots: null,          // { roles: [...] }
    role: 'owner',
    custom: new Set(),    // 用户换过的贴图路径
    picked: new Set(),     // 2026-12-14: 用户勾选的贴图路径 (统一大小只动这些)
    pendingPath: '',      // 单张上传: 当前要填的格子
    thumbs: [],           // 缩略图 objectURL, 换页时统一 revoke
    identity: { ownerName: '', companionName: '', petName: '' },  // IndexedDB 里存着的三个名字
    editor: null,          // 「调整」浮层的状态 (2026-12-14)
    // 2026-12-16: 装扮 ——
    //   outfitMeta: { <role>: { list:[{id,name}], active } } (IndexedDB meta 'outfits' 那一份)
    //   outfitOf  : 每个角色【当前在编辑】哪一套 (默认 = meta.active)
    //   outfitEdit: 装扮条上的行内编辑 (改名 / 删除确认) —— 不用 prompt/confirm
    //     (iOS PWA standalone 下 confirm 会静默返回 false, live2d 那边踩过)
    outfitMeta: {},
    outfitOf: {},
    outfitEdit: null,
    pendingSelect: null,
  };

  // ---------------------------------------------------------------- 宿主取名

  function hostState() {
    try { return global.state || null; } catch (e) { return null; }
  }

  function activeChat() {
    var st = hostState();
    if (!st || !st.chats) return null;
    return st.chats[st.activeChatId] || null;
  }

  function defaultOwnerName() {
    var chat = activeChat();
    if (chat && chat.settings && chat.settings.myNickname) return String(chat.settings.myNickname);
    var st = hostState();
    if (st && st.qzoneSettings && st.qzoneSettings.nickname) return String(st.qzoneSettings.nickname);
    return '我';
  }

  function defaultCompanionName() {
    var chat = activeChat();
    if (chat && chat.name) return String(chat.name);
    return 'AI';
  }

  // ---------------------------------------------------------------- 小工具

  function el(id) { return document.getElementById(id); }

  function revokeThumbs() {
    S.thumbs.forEach(function (u) { try { URL.revokeObjectURL(u); } catch (e) { /* ignore */ } });
    S.thumbs = [];
  }

  function toast(text, isError) {
    var box = el('room-char-toast');
    if (!box) return;
    box.textContent = text;
    box.className = 'room-char-toast visible' + (isError ? ' error' : '');
    clearTimeout(box._timer);
    box._timer = setTimeout(function () { box.className = 'room-char-toast'; }, 2600);
  }

  function roleOf(id) {
    var roles = (S.slots && S.slots.roles) || [];
    for (var i = 0; i < roles.length; i++) {
      if (roles[i].id === id) return roles[i];
    }
    return null;
  }

  // ---------------------------------------------------------------- 装扮 (2026-12-16)

  /** 把 IndexedDB 读出来的装扮表补齐: 每个角色都要有原装那套、active 必须合法。 */
  function normalizeOutfitMeta(pack, meta) {
    var roles = (meta && meta.roles) ? meta.roles : {};
    var out = {};
    Object.keys((pack && pack.roles) || {}).forEach(function (roleId) {
      var role = pack.roles[roleId];
      if (!role || !role.outfits) return;
      var defId = role.defaultOutfit || 'default';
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

  function defaultOutfitIdOf(roleId) {
    var role = S.pack && S.pack.roles && S.pack.roles[roleId];
    return (role && role.defaultOutfit) || 'default';
  }

  /** 按当前装扮表 + 选择重新生成清单 (buildSlots 的装扮参数)。 */
  function rebuildSlots() {
    if (!S.pack) return;
    S.slots = Spec.buildSlots(S.pack, S.actionPack, {
      outfits: S.outfitMeta,
      selected: S.outfitOf,
    });
  }

  function currentOutfitEntry(roleId) {
    var meta = S.outfitMeta && S.outfitMeta[roleId];
    if (!meta) return null;
    var cur = S.outfitOf[roleId] || meta.active;
    var hit = null;
    meta.list.forEach(function (o) { if (o.id === cur) hit = o; });
    return hit || meta.list[0] || null;
  }

  function selectOutfit(outfitId) {
    if (S.role === 'duo') return;
    if (!outfitId) return;
    if (S.outfitOf[S.role] === outfitId) return;
    S.outfitOf[S.role] = outfitId;
    S.picked = new Set();
    S.outfitEdit = null;
    rebuildSlots();
    render();
  }

  async function handleAddOutfit() {
    if (S.role === 'duo' || !S.outfitMeta[S.role]) return;
    var list = S.outfitMeta[S.role].list || [];
    var used = {};
    list.forEach(function (o) { used[o.name] = true; });
    var n = 1;
    var name = '新装扮';
    while (used[name + (n > 1 ? n : '')]) n += 1;
    if (n > 1) name = name + n;
    try {
      var res = await Store.createOutfit(S.role, name, defaultOutfitIdOf(S.role));
      S.outfitMeta = normalizeOutfitMeta(S.pack, res.outfits);
      S.outfitOf[S.role] = res.outfit.id;
      S.picked = new Set();
      // 建完直接把名字输入框亮出来 —— 用户自己起名 (点保存就改, 不点就先用默认名)
      S.outfitEdit = { mode: 'rename', outfitId: res.outfit.id };
      rebuildSlots();
      render();
      toast('新建了装扮「' + res.outfit.name + '」· 直接给它起个名字吧');
    } catch (error) {
      console.error('[room-char] 新建装扮失败', error);
      toast('新建装扮失败: ' + (error.message || error), true);
    }
  }

  function openOutfitEdit(mode) {
    var cur = currentOutfitEntry(S.role);
    if (!cur || cur.id === defaultOutfitIdOf(S.role)) return;
    if (mode === 'delete' && S.outfitEdit && S.outfitEdit.mode === 'delete' && S.outfitEdit.outfitId === cur.id) {
      handleDeleteOutfit(cur);
      return;
    }
    S.outfitEdit = { mode: mode, outfitId: cur.id };
    renderOutfitBar(true);
  }

  async function saveOutfitRename() {
    var edit = S.outfitEdit;
    if (!edit || edit.mode !== 'rename') return;
    var input = el('room-char-outfit-input');
    var value = String((input && input.value) || '').trim();
    if (!value) { toast('名字不能为空', true); return; }
    try {
      var res = await Store.renameOutfit(S.role, edit.outfitId, value, defaultOutfitIdOf(S.role));
      S.outfitMeta = normalizeOutfitMeta(S.pack, res.outfits);
      S.outfitEdit = null;
      rebuildSlots();
      render();
      toast(res.changed ? '装扮改名为「' + value + '」' : '没改名');
    } catch (error) {
      console.error('[room-char] 装扮改名失败', error);
      toast('改名失败: ' + (error.message || error), true);
    }
  }

  async function handleDeleteOutfit(entry) {
    if (!entry) return;
    try {
      var res = await Store.deleteOutfit(S.role, entry.id, defaultOutfitIdOf(S.role));
      S.outfitMeta = normalizeOutfitMeta(S.pack, res.outfits);
      if (S.outfitOf[S.role] === entry.id) S.outfitOf[S.role] = S.outfitMeta[S.role].active;
      S.outfitEdit = null;
      S.picked = new Set();
      rebuildSlots();
      render();
      toast(res.deleted ? '已删除装扮「' + entry.name + '」' : '原装那套不能删');
    } catch (error) {
      console.error('[room-char] 删除装扮失败', error);
      toast('删除失败: ' + (error.message || error), true);
    }
  }

  /** 装扮条 (在角色页签下面那一排)。 */
  function renderOutfitBar(focusInput) {
    var wrap = el('room-char-outfits');
    if (!wrap) return;
    wrap.innerHTML = '';
    if (S.role === 'duo' || !S.outfitMeta[S.role]) {
      wrap.style.display = 'none';
      return;
    }
    wrap.style.display = '';
    var meta = S.outfitMeta[S.role];
    var cur = currentOutfitEntry(S.role);
    var curId = cur ? cur.id : defaultOutfitIdOf(S.role);
    var defId = defaultOutfitIdOf(S.role);

    var head = document.createElement('div');
    head.className = 'room-char-outfits-row';
    var label = document.createElement('span');
    label.className = 'room-char-outfits-label';
    label.textContent = '装扮';
    head.appendChild(label);

    meta.list.forEach(function (item) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'room-char-outfit-pill' + (item.id === curId ? ' active' : '');
      btn.dataset.outfit = item.id;
      btn.textContent = item.name;
      btn.addEventListener('click', function () { selectOutfit(item.id); });
      head.appendChild(btn);
    });

    var add = document.createElement('button');
    add.type = 'button';
    add.className = 'room-char-outfit-pill room-char-outfit-add';
    add.id = 'room-char-outfit-add';
    add.textContent = '＋ 新建装扮';
    add.addEventListener('click', handleAddOutfit);
    head.appendChild(add);

    if (curId !== defId) {
      var ren = document.createElement('button');
      ren.type = 'button';
      ren.className = 'room-char-outfit-op';
      ren.id = 'room-char-outfit-rename';
      ren.textContent = '改名';
      ren.addEventListener('click', function () { openOutfitEdit('rename'); });
      head.appendChild(ren);

      var del = document.createElement('button');
      del.type = 'button';
      del.className = 'room-char-outfit-op danger';
      del.id = 'room-char-outfit-delete';
      del.textContent = (S.outfitEdit && S.outfitEdit.mode === 'delete' && S.outfitEdit.outfitId === curId)
        ? '确认删除' : '删除';
      del.addEventListener('click', function () { openOutfitEdit('delete'); });
      head.appendChild(del);
    }
    wrap.appendChild(head);

    if (S.outfitEdit && S.outfitEdit.outfitId === curId) {
      var row = document.createElement('div');
      row.className = 'room-char-outfits-edit';
      if (S.outfitEdit.mode === 'rename') {
        var input = document.createElement('input');
        input.type = 'text';
        input.id = 'room-char-outfit-input';
        input.className = 'room-char-outfit-input';
        input.maxLength = 16;
        input.value = cur ? cur.name : '';
        input.placeholder = '装扮名字';
        var save = document.createElement('button');
        save.type = 'button';
        save.id = 'room-char-outfit-save';
        save.className = 'settings-mini-btn';
        save.textContent = '保存名字';
        save.addEventListener('click', saveOutfitRename);
        var cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'settings-mini-btn';
        cancel.textContent = '取消';
        cancel.addEventListener('click', function () { S.outfitEdit = null; renderOutfitBar(); });
        row.appendChild(input);
        row.appendChild(save);
        row.appendChild(cancel);
      } else if (S.outfitEdit.mode === 'delete') {
        var tip = document.createElement('span');
        tip.className = 'room-char-outfits-tip';
        tip.textContent = '删除「' + (cur ? cur.name : '') + '」？这套里传过的图会一起删掉。';
        var ok = document.createElement('button');
        ok.type = 'button';
        ok.id = 'room-char-outfit-delete-confirm';
        ok.className = 'settings-mini-btn danger';
        ok.textContent = '确定删除';
        ok.addEventListener('click', function () { handleDeleteOutfit(cur); });
        var no = document.createElement('button');
        no.type = 'button';
        no.className = 'settings-mini-btn';
        no.textContent = '取消';
        no.addEventListener('click', function () { S.outfitEdit = null; renderOutfitBar(); });
        row.appendChild(tip);
        row.appendChild(ok);
        row.appendChild(no);
      }
      wrap.appendChild(row);
      if (S.outfitEdit.mode === 'rename' && (focusInput || true)) {
        var inp = row.querySelector('input');
        if (inp) {
          try { inp.focus(); inp.select(); } catch (e) { /* ignore */ }
        }
      }
    }
  }

  // ---------------------------------------------------------------- 渲染

  function renderTabs() {
    var roles = (S.slots && S.slots.roles) || [];
    var wrap = el('room-char-tabs');
    if (!wrap) return;
    wrap.innerHTML = '';
    roles.forEach(function (role) {
      var btn = document.createElement('button');
      btn.className = 'settings-mini-btn room-char-tab' + (role.id === S.role ? ' active' : '');
      btn.textContent = role.label;
      btn.setAttribute('data-role', role.id);
      btn.addEventListener('click', function () {
        if (S.role === role.id) return;
        S.role = role.id;
        render();
      });
      wrap.appendChild(btn);
    });
    renderOutfitBar();
  }

  /** 已存的那个角色的名字 (IndexedDB 里那份)。 */
  function savedName() {
    var identity = S.identity || {};
    // 🔴 2026-12-13: 三个角色各有各的名字。
    //   以前这里只分 owner / 其他 → 宠物页签读写的是 companionName
    //   → 改宠物的名字会顺手把 AI 角色的名字也改了 (用户原话:
    //     「AI角色名和宠物角色名是绑定的, 改一个两个都会变」)。
    if (S.role === 'owner') return identity.ownerName || '';
    if (S.role === 'pet') return identity.petName || '';
    return identity.companionName || '';
  }

  /** 宠物默认叫什么 —— 角色包里 roles.pet.displayName (渺渺)。 */
  function defaultPetName() {
    var role = S.pack && S.pack.roles && S.pack.roles.pet;
    return String((role && role.displayName) || '宠物');
  }

  function renderName() {
    var role = roleOf(S.role);
    var input = el('room-char-name-input');
    if (!role || !input) return;
    // 「双人」页签没有名字可填 —— 整块 (label + 输入框 + 保存) 藏起来
    var block = input.closest ? input.closest('.settings-item') : null;
    if (block) block.style.display = S.role === 'duo' ? 'none' : '';
    if (S.role === 'duo') return;
    if (document.activeElement !== input) {
      // ⚠️ 填的是【存过的名字】, 不是角色包里的种子名。
      //    以前这里填 role.displayName —— 那是角色包的种子值 ("Companion" / "糖糖")。
      //    用户改完名字切到另一个页签, 输入框又被种子值盖回去, 看着就像"存不住"。
      input.value = savedName();
      input.placeholder = S.role === 'owner' ? defaultOwnerName()
        : S.role === 'pet' ? defaultPetName()
          : defaultCompanionName();
    }
  }

  function renderGrid() {
    var role = roleOf(S.role);
    var grid = el('room-char-grid');
    if (!role || !grid) return;
    grid.innerHTML = '';

    role.slots.forEach(function (slot) {
      // 2026-12-14: 原来是个 <button>, 现在里面要塞一个「调整」按钮 ——
      //   按钮套按钮是无效 HTML, 事件也会打架。改成 div + role=button。
      var cell = document.createElement('div');
      cell.className = 'room-char-cell' + (S.custom.has(slot.path) ? ' custom' : '');
      // 2026-12-14: 记一下这张是哪个格子 (探针/调试要按路径找)
      cell.dataset.path = slot.path;
      cell.setAttribute('role', 'button');
      cell.tabIndex = 0;

      var thumb = document.createElement('div');
      thumb.className = 'room-char-thumb';
      var img = document.createElement('img');
      img.alt = slot.label;
      if (S.custom.has(slot.path)) {
        // 自定义图: 从本地库拿 blob → objectURL
        Store.getFrame(slot.path).then(function (rec) {
          if (!rec || !rec.blob) return;
          var url = URL.createObjectURL(rec.blob);
          S.thumbs.push(url);
          img.src = url;
          img.dataset.custom = '1';
        });
      } else if (slot.fallbackPath && slot.fallbackPath !== slot.path && S.custom.has(slot.fallbackPath)) {
        // 2026-12-16: 装扮里这一格没传 → 回落用原装那张; 原装那边用户传过图就用它那张
        Store.getFrame(slot.fallbackPath).then(function (rec) {
          if (!rec || !rec.blob) return;
          var url = URL.createObjectURL(rec.blob);
          S.thumbs.push(url);
          img.src = url;
          img.dataset.fallback = '1';
        });
      } else {
        // 内置那张图: 角色包里的路径是相对沙盒根的, 宿主页要补上 room-sandbox/ 这一层
        img.src = (Spec.SANDBOX_ROOT || 'room-sandbox/') + (slot.fallbackPath || slot.path);
        img.loading = 'lazy';
      }
      thumb.appendChild(img);

      var name = document.createElement('div');
      name.className = 'room-char-name';
      name.textContent = slot.label;

      var meta = document.createElement('div');
      meta.className = 'room-char-meta';
      if (slot.target) {
        // 有统一画布的: 目标尺寸写在角色包里, 不用问浏览器
        // 宠物这种「画在画布里的小图」要额外说清: 缩的是框, 不是整张画布
        meta.textContent = slot.box
          ? ('画布里 ' + slot.box.width + '×' + slot.box.height)
          : ('缩到 ' + slot.target[0] + '×' + slot.target[1]);
      } else {
        // free 姿势 / 双人图: 画布 = 屋里内置那张的像素尺寸, 读一次写在这儿
        meta.textContent = '量尺寸…';
        ensureBuiltinSize(slot).then(function (size) {
          if (!size) { meta.textContent = '尺寸读不到'; return; }
          meta.textContent = '缩到 ' + size.width + '×' + size.height
            + (slot.sprite ? (' · ' + slot.sprite.frameCount + ' 帧, 每帧 '
              + slot.sprite.frameWidth + '×' + slot.sprite.frameHeight) : '');
        });
      }

      cell.appendChild(thumb);
      cell.appendChild(name);
      cell.appendChild(meta);
      // 2026-12-14: 「选」—— 用户自己决定哪些图算一组。
      //   用户原话: 「那个一组统一大小的, 最好能选择哪些图是一组的,
      //              不可能走路帧和躺床图一样大小啊」。
      var isPicked = S.picked.has(slot.path);
      var pickBtn = document.createElement('button');
      pickBtn.className = 'room-char-cell-pick' + (isPicked ? ' on' : '');
      pickBtn.type = 'button';
      pickBtn.textContent = isPicked ? '已选' : '选';
      pickBtn.setAttribute('aria-pressed', isPicked ? 'true' : 'false');
      pickBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        e.preventDefault();
        togglePicked(slot.path);
      });
      cell.appendChild(pickBtn);
      if (isPicked) cell.classList.add('picked');
      cell.addEventListener('click', function (e) {
        // 点的是「调整」按钮就别弹文件选择框
        if (e.target && e.target.closest && e.target.closest('.room-char-cell-adjust')) return;
        S.pendingPath = slot.path;
        el('room-char-file-input').click();
      });
      cell.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          cell.click();
        }
      });
      // 「调整」按钮 (2026-12-14): 换完图还能自己再缩放移动。
      // 九宫格 (泡澡那张 3×3) 不给 —— 它的格子线必须跟屋里那张一模一样,
      // 一旦缩放, 动画就会错帧。
      if (S.custom.has(slot.path) && canAdjust(slot)) {
        var adjBtn = document.createElement('button');
        adjBtn.className = 'room-char-cell-adjust';
        adjBtn.type = 'button';
      adjBtn.textContent = '在屋里调';
        adjBtn.addEventListener('click', function (e) {
          e.stopPropagation();
          e.preventDefault();
        adjustInRoom(slot);
        });
        cell.appendChild(adjBtn);
      }
      grid.appendChild(cell);
    });
  }

  function renderSummary() {
    var role = roleOf(S.role);
    var hint = el('room-char-hint');
    if (!role || !hint) return;
    var total = role.slots.length;
    var done = role.slots.filter(function (s) { return S.custom.has(s.path); }).length;
    var cap = Store.MAX_UPLOAD_EDGE || 2048;
    // 这个角色是不是「画在画布里的小图」(有内容框) —— 提示里要多说一句
    var hasBoxRole = role.slots.some(function (s) { return !!s.box; });
    if (S.role === 'duo') {
      hint.textContent = '共 ' + total + ' 张双人图, 已替换 ' + done + ' 张。'
        + '两个人同时用一件家具时换的就是这几张。'
        + '大小随便 —— 会自动缩到屋里内置那张的大小（屋里显示多大由屋里定）。'
        + '要透明底 PNG / WebP；长边超过 ' + cap + ' 像素才拒收。';
      return;
    }
    // 站立和走路是不是一起传的 (2026-12-14)
    var idleDone = role.slots.filter(function (s) {
      return s.group === 'idle' && S.custom.has(s.path);
    }).length;
    var walkDone = role.slots.filter(function (s) {
      return s.group === 'walk' && S.custom.has(s.path);
    }).length;
    var pairHint = '';
    if (idleDone > 0 && walkDone === 0) {
      pairHint = ' ⚠ 你换了站立但没换走路: 走路帧在素材里是画小 1/1.09 的 (引擎播走路时会放大 1.09 倍), '
        + '它跟内置的站立是一对 —— 只换一边会差一截。站立和走路一起传, 系统才能把比例对好。';
    } else if (walkDone > 0 && idleDone === 0) {
      pairHint = ' ⚠ 你换了走路但没换站立: 同理会差一截。站立和走路一起传, 系统才能把比例对好。';
    }
    var outfitEntry = currentOutfitEntry(S.role);
    var outfitPrefix = (outfitEntry && outfitEntry.id !== defaultOutfitIdOf(S.role))
      ? ('装扮「' + outfitEntry.name + '」· ') : '';
    hint.textContent = outfitPrefix + '共 ' + total + ' 张, 已替换 ' + done + ' 张。没上传的用原装那套。'
      + '走路是每个方向 3 帧, 共 4 个方向。'
      + '大小随便 —— 会自动缩到屋里规定的大小（屋里显示多大由屋里定）。'
      + '要透明底 PNG / WebP；长边超过 ' + cap + ' 像素才拒收。'
      + (hasBoxRole ? '这个角色是【画在画布里的小图】, 图会缩进画布里的那一小块, 不用自己留白。' : '')
      + '换完不满意? 点格子右下角「调整」能自己再缩放移动, 走路那 12 张会统一成一样大。'
      + pairHint;
  }

  // ---------------------------------------------------------------- AI 自主生活开关 (2026-12-10)

  /**
   * 小屋「AI 自主生活」开关。
   * 【用户 2026-12-10】「这个花园小屋的后台巡视最好在设置里加个开关,
   *   万一有的时候或者有的用户不想玩这个, 得允许把自动巡视关掉」
   * 存的是全局设置 gardenRoomAutonomyEnabled —— room-proactive.js 每轮巡视都先查它。
   * 没存过 = 开 (跟 getConfig() 里 `!== false` 一致)。
   */
  function renderAutonomyToggle() {
    var box = el('garden-room-autonomy-toggle');
    if (!box) return;
    var st = hostState();
    var settings = (st && st.globalSettings) || {};
    box.checked = settings.gardenRoomAutonomyEnabled !== false;
  }

  async function handleAutonomyToggle(event) {
    var on = !!event.target.checked;
    try {
      var st = hostState();
      if (!st) throw new Error('宿主状态还没加载');
      if (!st.globalSettings) st.globalSettings = {};
      st.globalSettings.gardenRoomAutonomyEnabled = on;
      if (global.db && global.db.globalSettings) {
        await global.db.globalSettings.put(st.globalSettings);
      }
      // 立刻生效: 关掉就把定时器停掉;
      // 打开要重新 start() —— App 启动时如果是关的, room-proactive.js 压根没起定时器,
      // 光改设置的话得等下次打开 App 才会动。
      var RP = global.RoomProactive;
      if (RP) {
        if (on) { if (typeof RP.start === 'function') RP.start(); }
        else if (typeof RP.stop === 'function') RP.stop();
      }
      toast(on ? 'AI 自主生活已打开' : 'AI 自主生活已关闭');
    } catch (error) {
      console.error('[room-char] 存自主生活开关失败', error);
      toast('保存失败: ' + (error.message || error), true);
      renderAutonomyToggle();   // 存失败就把开关拨回去, 别让它看着像成功了
    }
  }

  // ---------------------------------------------------------------- 「给 AI 看画面」开关 (2026-12-11)

  /**
   * 小屋「给 AI 看画面」开关。
   * 【用户 2026-12-11】「我其实是想让他自己看到图…但怕其他API句句都发图贵」
   * 存的是全局设置 gardenRoomVisionEnabled —— room-host.js 的 visionEnabled() 读它,
   * ai-response.js 发图前先问一句。没存过 = 开。
   */
  function renderVisionToggle() {
    var box = el('garden-room-vision-toggle');
    if (!box) return;
    var st = hostState();
    var settings = (st && st.globalSettings) || {};
    box.checked = settings.gardenRoomVisionEnabled !== false;
  }

  async function handleVisionToggle(event) {
    var on = !!event.target.checked;
    try {
      var st = hostState();
      if (!st) throw new Error('宿主状态还没加载');
      if (!st.globalSettings) st.globalSettings = {};
      st.globalSettings.gardenRoomVisionEnabled = on;
      if (global.db && global.db.globalSettings) {
        await global.db.globalSettings.put(st.globalSettings);
      }
      toast(on ? 'AI 能看到屋里的画面了' : 'AI 看不到屋里的画面了');
    } catch (error) {
      console.error('[room-char] 存画面开关失败', error);
      toast('保存失败: ' + (error.message || error), true);
      renderVisionToggle();
    }
  }

  function render() {
    revokeThumbs();
    renderTabs();
    renderName();
    renderGrid();
    renderSummary();
    renderAutonomyToggle();
    renderVisionToggle();
  }

  /**
   * 读【屋里内置那张】的真实像素尺寸, 缓存进 slot。
   *
   * 谁要用它: free 姿势 (坐吧台/泡澡/搓泡泡) 和双人图 —— 这两类没有统一画布,
   * 画布就是「屋里内置那张」有多大。2026-12-12 起上传一律归一化到它,
   * 所以屋里显示多大跟用户传多大无关 (用户原话: 「显示大小在屋里规定一个大小不就行了」)。
   */
  function ensureBuiltinSize(slot) {
    if (slot.builtinSize) return Promise.resolve(slot.builtinSize);
    if (slot._sizePromise) return slot._sizePromise;
    slot._sizePromise = new Promise(function (resolve) {
      var img = new Image();
      img.onload = function () {
        slot.builtinSize = { width: img.naturalWidth, height: img.naturalHeight };
        resolve(slot.builtinSize);
      };
      img.onerror = function () { resolve(null); };
      // 2026-12-16: 装扮格的专属路径没有对应文件 —— 量尺寸/读内置图一律用回落那张 (原装)
      img.src = (Spec.SANDBOX_ROOT || 'room-sandbox/') + (slot.fallbackPath || slot.path);
    });
    return slot._sizePromise;
  }

  /**
   * 把用户选的一张图存进这个格子 —— 尺寸不对不拒, 一律【自动归一化】。
   *
   * 【2026-12-12 放宽】用户原话:
   *   「昨天我试着上传图片, 发现要求大小和原图一模一样, 差一个像素都不行,
   *     这也太苛刻了, 你规定个不超过多少就行了啊, 都是透明图, 我拿去编辑完像素回来又成了
   *     不透明的, 再扣也和原图不一样, 至于显示大小在屋里规定一个大小不就行了」
   * 现在:
   *   ① 长边超过 MAX_UPLOAD_EDGE (2048) 才拒, 并把实际尺寸告诉他;
   *   ② 别的尺寸一律归一化:
   *      · 有统一画布的 (站立/走路/坐/躺) → 缩进那张画布, 按锚点方向对齐
   *        (脚底锚点贴底 / 臀锚点居中 / 枕锚点贴顶) —— 引擎按画布算站位, 贴对了脚才落地
   *      · free 姿势 (坐吧台/泡澡/搓泡泡) 和双人图 → 缩到【屋里内置那张】的像素尺寸
   *        (显示多大由屋里定, 跟你传多大无关)
   *      · 双人图里那张九宫格 (泡澡 3×3) → 按格子切开, 每格缩进屋里那一格
   *   ③ 透明通道保住 (WebP), 实在没透明就提示一句。
   */
  async function saveSlotFrame(slot, file, opts) {
    opts = opts || {};
    if (!slot) throw new Error('找不到这个格子, 先刷新页面再试');
    var maxEdge = Store.MAX_UPLOAD_EDGE || 2048;
    // 2026-12-14: 用【这一格自己的角色】, 不是当前页签 ——
    //   界面上永远一页一个角色, 但探针会拿别的角色的槽位来调,
    //   那时组内统一的高度不能拿当前角色的组去套。
    var role = roleOfSlot(slot);

    // 2026-12-15: 换图 = 旧的大小/位置没意义了 (新图构图不同) ——
    //   不清掉的话, 以前「在屋里调」存下的倍数/偏移会继续套在新图上,
    //   看着就像这张图被甩到画面外 (用户原话「保存以后那张图直接消失了」)。
    try {
      if (typeof Store.deleteSlotLayout === 'function') await Store.deleteSlotLayout(slot.path);
    } catch (e) { /* ignore */ }

    // ---- 长边上限 (超了才拒, 并把实际尺寸告诉他) ----
    var size = await Store.readImageSize(file);
    if (Math.max(size.width, size.height) > maxEdge) {
      throw new Error('图太大了 (' + size.width + '×' + size.height + '): 长边不能超过 '
        + maxEdge + ' 像素, 先缩小再传');
    }

    var target = await slotTarget(slot);

    // ---- 九宫格 (泡澡双人图 3×3): 格子线必须跟屋里那张一致, 否则动画会错帧 ----
    if (slot.sprite && slot.sprite.frameWidth) {
      var cols = Math.max(1, Math.round(target[0] / slot.sprite.frameWidth));
      var rows = Math.max(1, Math.round(target[1] / slot.sprite.frameHeight));
      var fw = slot.sprite.frameWidth;
      var fh = slot.sprite.frameHeight;
      // 🔴 2026-12-16: 判一下用户传的是【多帧 sheet】还是【一张普通图】。
      //   以前一律当 sheet 切 —— 把普通图切成九块塞进九帧 → 播起来是碎片乱闪
      //   (用户原话「随便传什么图上去都显示的乱七八糟的」; 探针实测 9 格色差 352)。
      //   → 像 sheet (尺寸对得上) 才切帧; 否则整张图铺满所有格 = 一张不动的图。
      var sheetW = cols * fw;
      var sheetH = rows * fh;
      var tol = Math.max(3, Math.round(Math.max(sheetW, sheetH) * 0.02));
      var isSheet = Math.abs(size.width - sheetW) <= tol && Math.abs(size.height - sheetH) <= tol;
      var sheet = isSheet
        ? await Store.fitToSheet(file, cols, rows, fw, fh, {
          align: 'bottom', maxEdge: maxEdge, format: 'png',
        })
        : await Store.fitToSheetStatic(file, cols, rows, fw, fh, {
          align: 'bottom', maxEdge: maxEdge, format: 'png',
        });
      await Store.saveFrame(slot.path, sheet.blob, {
        width: sheet.width,
        height: sheet.height,
        srcW: sheet.srcW,
        srcH: sheet.srcH,
        // 2026-12-16: 标记这一格是「多帧」还是「静态图铺格」——
        //   没有这个标记的旧记录 = 旧逻辑切碎的 = 进小屋前要修 (见 repairSheetFrames)
        sheetMode: isSheet ? 'frames' : 'static',
      });
      // ⚠️ 返回值形状跟老代码一致 (blob / srcW / srcH / format / savedKB 都得给)
      sheet.sheetMode = isSheet ? 'frames' : 'static';
      sheet.sheetCols = cols;
      sheet.sheetRows = rows;
      return sheet;
    }

    // ---- 普通单图 (2026-12-14 改) ----
    //   量内容框 → 存原图 → 按【组内统一】渲染 → 存成品
    var content = await Store.measureContent(file);
    await Store.saveSource(slot.path, file, { content: content, srcW: content.sw, srcH: content.sh });
    var adjust = await getAdjust(slot.path);
    var plan = await groupPlan(role, slot.groupKey);
    var res = await renderOne(slot, file, content, adjust, groupHeightOf(plan, slot));
    if (!opts.deferGroup) {
      // 这一组全按新的统一高度重画一遍 (不然同组其它帧还是老尺寸)
      S.custom = await Store.listFramePaths();
      await rerenderGroup(role, slot.groupKey);
    }
    return res;
  }

  /**
   * 修「动图格上传普通图 → 屋里显示乱」的老数据 (2026-12-16)。
   *
   * 【为什么需要】旧逻辑 (fitToSheet) 把用户传的普通图切成 3×3 存进去了,
   *   播起来是碎片乱闪。老记录没有 sheetMode 标记, 分不出它是
   *   「用户传的就是多帧 sheet」(正常) 还是「普通图被切碎」(坏的)。
   *   判据 = 记录的 srcW/srcH: 等于整张 sheet 的尺寸 → 用户传的就是 sheet (不动);
   *   不等 → 被切碎了 → 拼回原图再按静态图铺一遍。
   *
   * @param {object} [slots] Spec.buildSlots 的结果; 不给就自己读一份
   * @returns {Promise<number>} 修了几格
   */
  async function repairSheetFrames(slots) {
    var use = slots || S.slots;
    if (!use || !use.roles) {
      // 进小屋前调用时素材页可能还没开过 → 自己读一份清单
      try {
        var pack = await Spec.loadPack();
        var actionPack = Spec.loadActionPack ? await Spec.loadActionPack() : null;
        use = Spec.buildSlots(pack, actionPack);
      } catch (e) {
        return 0;
      }
    }
    var list = [];
    var roles = use.roles || [];
    for (var i = 0; i < roles.length; i += 1) {
      var ss = roles[i].slots || [];
      for (var j = 0; j < ss.length; j += 1) {
        var s = ss[j];
        if (s && s.path && s.sprite && s.sprite.frameWidth) list.push(s);
      }
    }
    if (!list.length) return 0;
    var fixed = 0;
    for (var k = 0; k < list.length; k += 1) {
      try {
        var slot = list[k];
        var rec = await Store.getFrame(slot.path);
        if (!rec || !rec.blob) continue;
        if (rec.sheetMode === 'frames' || rec.sheetMode === 'static') continue;   // 新数据
        var fw = slot.sprite.frameWidth;
        var fh = slot.sprite.frameHeight;
        var sheetW = Number(rec.width) || 0;
        var sheetH = Number(rec.height) || 0;
        var srcW = Number(rec.srcW) || 0;
        var srcH = Number(rec.srcH) || 0;
        if (!sheetW || !sheetH || !srcW || !srcH) continue;
        var cols = Math.max(1, Math.round(sheetW / fw));
        var rows = Math.max(1, Math.round(sheetH / fh));
        // 源图尺寸就是整张 sheet → 用户传的就是多帧图, 没坏 (只补个标记)
        if (srcW === sheetW && srcH === sheetH) {
          await Store.saveFrame(slot.path, rec.blob, {
            width: rec.width, height: rec.height, srcW: srcW, srcH: srcH,
            sheetMode: 'frames',
          });
          continue;
        }
        // 被切碎了 → 拼回原图, 再按静态图铺一遍
        var orig = await Store.unshardSheet(rec.blob, cols, rows, fw, fh, srcW, srcH, { align: 'bottom' });
        var out = await Store.fitToSheetStatic(orig.blob, cols, rows, fw, fh, { align: 'bottom', format: 'png' });
        await Store.saveFrame(slot.path, out.blob, {
          width: out.width, height: out.height, srcW: out.srcW, srcH: out.srcH,
          sheetMode: 'static',
        });
        fixed += 1;
        console.warn('[room-char] 修好一格被切碎的动图: ' + slot.path);
      } catch (e) {
        console.warn('[room-char] 修动图失败:', e);
      }
    }
    return fixed;
  }

  /** 这个槽位属于哪个角色 (按路径反查); 查不到就退回当前页签。 */
  function roleOfSlot(slot) {
    if (!slot) return roleOf(S.role);
    var roles = (S.slots && S.slots.roles) || [];
    for (var i = 0; i < roles.length; i++) {
      var list = roles[i].slots || [];
      for (var j = 0; j < list.length; j++) {
        if (list[j].path === slot.path) return roles[i];
      }
    }
    return roleOf(S.role);
  }

  /**
   * 渲染一张并存进本地库。
   * @returns {Promise<{blob,width,height,srcW,srcH,format,savedKB,hasAlpha}>}
   *   ⚠️ 返回值形状跟老代码一致 —— 探针和别的地方都直接用 r.blob / r.srcW / r.format,
   *   少给一个字段就会有人拿到 undefined (2026-12-14 踩过, 三个老探针直接崩)。
   */
  async function renderOne(slot, blob, content, adjust, groupHeight) {
    var target = await slotTarget(slot);
    var res = await Store.renderFrame(blob, slotRenderOpts(slot, target, {
      content: content,
      scale: adjust.scale,
      dx: adjust.dx,
      dy: adjust.dy,
      groupHeight: groupHeight,
    }));
    await Store.saveFrame(slot.path, res.blob, {
      width: res.width,
      height: res.height,
      srcW: res.srcW,
      srcH: res.srcH,
      adjust: adjust,
      content: content,
    });
    // ⚠️ 返回值形状跟老代码一致 (blob / srcW / srcH / format / savedKB 都得给)
    return res;
  }

  /** 这张图的目标画布 (free 姿势 / 双人图 = 屋里内置那张的像素尺寸)。 */
  async function slotTarget(slot) {
    if (slot.target) return slot.target;
    var builtin = await ensureBuiltinSize(slot);
    if (!builtin) {
      throw new Error('读不到屋里内置那张的尺寸 (' + slot.label + '), 先刷新页面再试');
    }
    return [builtin.width, builtin.height];
  }

  /** 渲染参数。 */
  function slotRenderOpts(slot, target, extra) {
    var o = {
      target: target,
      align: slot.align || 'center',
      anchor: slot.anchor || null,
      box: slot.box || null,
      scale: 1,
      dx: 0,
      dy: 0,
      format: slot.raw ? 'png' : 'webp',
    };
    if (extra) {
      for (var k in extra) {
        if (Object.prototype.hasOwnProperty.call(extra, k)) o[k] = extra[k];
      }
    }
    return o;
  }

  /** 这一格存着的调整 (没存过 = 原样)。 */
  async function getAdjust(path) {
    var rec = await Store.getFrame(path);
    var a = rec && rec.adjust;
    return {
      scale: (a && Number(a.scale)) || 1,
      dx: (a && Number(a.dx)) || 0,
      dy: (a && Number(a.dy)) || 0,
    };
  }

  /** 同一个角色里属于某一组的格子。 */
  function groupSlots(role, groupKey) {
    if (!role) return [];
    return role.slots.filter(function (s) { return s.groupKey === groupKey; });
  }

  /**
   * 算这一组的【统一内容高】。
   *
   * 站立和走路要差 1/1.09: 引擎播走路时会把贴图放大 1.09 倍,
   * 走路帧本来就该画小 1/1.09 (实测内置: 站立 240 / 走路 220 = 240/1.09)。
   * 少了这一条, 用户把站立和走路一起传上去, 角色一走起来就会大 9%。
   */
  async function groupPlan(role, groupKey) {
    return planForSlots(groupSlots(role, groupKey), role);
  }

  /**
   * 内置那张图的实际内容高 (缩进画布之后的自然高)。
   *
   * 为什么要现量而不是写死数字:
   *   用户上传的走路帧要按【站立帧】的高度归一化 (走路 = 站立 ÷ 1.09),
   *   但用户常常只传走路帧 —— 那基准只能取内置站立帧的实测高度。
   *   内置素材改过一次就得重写数字, 所以这里直接量 (量一次缓存住)。
   */
  var builtinHeightCache = {};
  async function builtinContentHeight(slot) {
    if (!slot || !slot.path) return null;
    var builtinPath = slot.fallbackPath || slot.path;
    if (Object.prototype.hasOwnProperty.call(builtinHeightCache, builtinPath)) {
      return builtinHeightCache[builtinPath];
    }
    var h = null;
    try {
      var url = (Spec.SANDBOX_ROOT || 'room-sandbox/') + builtinPath;
      var res = await fetch(url, { cache: 'force-cache' });
      if (res.ok) {
        var blob = await res.blob();
        var content = await Store.measureContent(blob);
        var target = await slotTarget(slot);
        var opts = slotRenderOpts(slot, target, { content: content });
        h = content.h * Store.fitScale(content, opts);
      }
    } catch (e) {
      h = null;
    }
    builtinHeightCache[builtinPath] = h;
    return h;
  }

  /**
   * 这个角色【站立帧】的基准高度 (统一走路帧高度时用)。
   * 用户传过站立帧 → 用他传的 (平均); 没传 → 用内置站立那张的实测高度。
   */
  async function roleIdleReference(role) {
    if (!role || !role.slots) return null;
    var idleSlots = role.slots.filter(function (s) { return s.group === 'idle'; });
    var sum = 0;
    var n = 0;
    for (var i = 0; i < idleSlots.length; i++) {
      var rec = await Store.getSource(idleSlots[i].path);
      if (!rec || !rec.content || !rec.content.w) continue;
      var target = await slotTarget(idleSlots[i]);
      var opts = slotRenderOpts(idleSlots[i], target, { content: rec.content });
      sum += rec.content.h * Store.fitScale(rec.content, opts);
      n += 1;
    }
    if (n) return sum / n;
    for (var j = 0; j < idleSlots.length; j++) {
      var h = await builtinContentHeight(idleSlots[j]);
      if (h) return h;
    }
    return null;
  }

  /**
   * 算【任意一组格子】的统一内容高 (2026-12-14)。
   *
   * 以前只认系统分组 (move / action:xxx), 现在用户可以自己勾选任意几张当一组。
   */
  async function planForSlots(slots, role) {
    var idle = { sum: 0, n: 0, cap: Infinity };
    var walk = { sum: 0, n: 0, cap: Infinity };
    for (var i = 0; i < slots.length; i++) {
      var s = slots[i];
      if (s.sprite && s.sprite.frameWidth) continue;   // 九宫格不参与
      var rec = await Store.getSource(s.path);
      if (!rec || !rec.content || !rec.content.w) continue;
      var target = await slotTarget(s);
      var opts = slotRenderOpts(s, target, { content: rec.content });
      var f = Store.fitScale(rec.content, opts);
      var h = rec.content.h * f;                       // 这一帧「自然」的高度
      // 这一帧最多能长到多高 (再高就出画布了) —— 全组的目标不能超过它, 否则有一帧够不着
      var limit = Store.contentLimit(rec.content, opts);
      var cap = isFinite(limit) ? rec.content.h * limit : Infinity;
      var bucket = (s.group === 'walk') ? walk : idle;
      bucket.sum += h;
      bucket.n += 1;
      if (cap < bucket.cap) bucket.cap = cap;
    }
    // 组内统一取【平均】, 不是取最小 ——
    //   一张画坏的小图不该把整个角色拖小 (12 帧里 1 帧歪了, 不能全组跟着歪)。
    //   再用【所有帧都够得着的上限】夹一下 → 全组一样大, 这条承诺永远成立。
    var idleH = idle.n ? Math.min(idle.sum / idle.n, idle.cap) : null;
    var walkTarget;
    if (idleH !== null) {
      // 站立和走路要差 1/1.09: 引擎播走路时会把贴图放大 1.09 倍,
      // 走路帧本来就该画小 1/1.09 (实测内置: 站立内容高 240 / 走路 220 = 240/1.09)。
      walkTarget = Math.min(idleH / (Store.WALK_DISPLAY_SCALE || 1.09), walk.cap);
    } else if (walk.n) {
      // 🔴 2026-12-15 (别的用户上传走路帧 → 一点走就「原地打转」):
      //   用户常常【只传走路帧、不传站立帧】。这时基准不能拿她自己那批走路帧的平均
      //   (那样走起来比站着大一圈 —— 实测 296px vs 内置站立 241px, 走一步弹一下),
      //   要拿【站立帧】的高度: 用户传过的站立帧优先, 没传就量内置站立那张的实测内容高。
      //   内置实测: 糖糖 241 / 沈清越 253 / 猫 91 (走路 = 站立 ÷ 1.09)。
      var ref = await roleIdleReference(role);
      walkTarget = ref
        ? Math.min(ref / (Store.WALK_DISPLAY_SCALE || 1.09), walk.cap)
        : Math.min(walk.sum / walk.n, walk.cap);
    } else {
      walkTarget = null;
    }
    return { idle: idleH, walk: walkTarget };
  }

  /** 这一格该用组里的哪个高度。 */
  function groupHeightOf(plan, slot) {
    if (!plan) return null;
    return slot.group === 'walk' ? plan.walk : plan.idle;
  }

  /**
   * 把一组全按【统一高度】重画。
   * @param {object} sharedAdjust 不给就各帧用自己存着的调整
   * @returns {Promise<number>} 重画了几张
   */
  async function rerenderGroup(role, groupKey, sharedAdjust) {
    return rerenderSlots(groupSlots(role, groupKey), sharedAdjust);
  }

  /**
   * 把【任意一组格子】按统一高度重画 (2026-12-14: 用户勾选的一组)。
   * @param {Array} slots 要重画的格子
   * @param {object} sharedAdjust 不给就各帧用自己存着的调整
   * @returns {Promise<number>} 重画了几张
   */
  async function rerenderSlots(slots, sharedAdjust) {
    // role 用来算「站立帧基准高度」(见 planForSlots 里的注释)
    var plan = await planForSlots(slots, slots.length ? roleOfSlot(slots[0]) : null);
    var done = 0;
    for (var i = 0; i < slots.length; i++) {
      var s = slots[i];
      if (s.sprite && s.sprite.frameWidth) continue;
      var rec = await Store.getSource(s.path);
      if (!rec || !rec.blob || !rec.content) continue;
      var adjust = sharedAdjust || await getAdjust(s.path);
      await renderOne(s, rec.blob, rec.content, adjust, groupHeightOf(plan, s));
      done++;
    }
    return done;
  }

  /** 能不能手动调整 (九宫格不行, 它的格子线不能动)。 */
  function canAdjust(slot) {
    if (!slot) return false;
    if (slot.sprite && slot.sprite.frameWidth) return false;
    return true;
  }

  // ---------------------------------------------------------------- 动作

  async function handleSingleFile(event) {
    var file = event.target.files && event.target.files[0];
    var path = S.pendingPath;
    event.target.value = null;
    if (!file || !path) return;
    try {
      var slot = findSlot(path);
      var result = await saveSlotFrame(slot, file);
      S.custom = await Store.listFramePaths();
      render();
      toast('已替换「' + (slot ? slot.label : '这张') + '」· 缩到 '
        + result.width + '×' + result.height
        + (result.hasAlpha ? '' : ' · ⚠️ 这张没透明通道, 屋里会是个方块'));
    } catch (error) {
      console.error('[room-char] 上传失败', error);
      toast(error.message || '上传失败', true);
    }
  }

  /** 勾/不勾这一张 (2026-12-14: 「哪些图算一组」由用户自己定)。 */
  function togglePicked(path) {
    if (!path) return;
    if (S.picked.has(path)) S.picked.delete(path);
    else S.picked.add(path);
    render();
  }

  /** 当前页签这个角色里【被勾选】的格子 (按清单顺序)。 */
  function pickedSlots(role) {
    if (!role) return [];
    return role.slots.filter(function (s) { return S.picked.has(s.path); });
  }

  /** 全选 / 清空 —— 当前页签这个角色的格子。 */
  function pickAll(on) {
    var role = roleOf(S.role);
    if (!role) return;
    role.slots.forEach(function (s) {
      if (on) S.picked.add(s.path);
      else S.picked.delete(s.path);
    });
    render();
  }

  function findSlot(path) {
    var roles = (S.slots && S.slots.roles) || [];
    for (var i = 0; i < roles.length; i++) {
      var list = roles[i].slots;
      for (var j = 0; j < list.length; j++) {
        if (list[j].path === path) return list[j];
      }
    }
    return null;
  }

  async function handleBatchFiles(event) {
    var files = Array.prototype.slice.call(event.target.files || []);
    event.target.value = null;
    if (!files.length) return;
    var role = roleOf(S.role);
    if (!role) return;
    // 只填还没上传过的格子, 按清单顺序
    var empties = role.slots.filter(function (s) { return !S.custom.has(s.path); });
    var count = Math.min(empties.length, files.length);
    if (!count) { toast('这个角色的格子都满了', true); return; }
    try {
      // deferGroup: 一批传完再统一重画 —— 一张传一次重画一次太慢
      for (var i = 0; i < count; i++) {
        await saveSlotFrame(empties[i], files[i], { deferGroup: true });
      }
      S.custom = await Store.listFramePaths();
      var keys = [];
      role.slots.forEach(function (s) {
        if (keys.indexOf(s.groupKey) < 0) keys.push(s.groupKey);
      });
      for (var k = 0; k < keys.length; k++) {
        await rerenderGroup(role, keys[k]);
      }
      render();
      toast('已填 ' + count + ' 张'
        + (files.length > count ? '（还有 ' + (files.length - count) + ' 张没地方放）' : ''));
    } catch (error) {
      console.error('[room-char] 批量上传失败', error);
      toast(error.message || '批量上传失败', true);
    }
  }

  async function handleReset() {
    var role = roleOf(S.role);
    if (!role) return;
    var paths = role.slots.map(function (s) { return s.path; });
    try {
      await Store.deleteFrames(paths);
      // 原图也要删 —— 不然下次上传同名字的格子, 组内统一会拿旧原图算高度
      try { await Store.deleteSources(paths); } catch (e) { /* 原图库没了也无所谓 */ }
      // 2026-12-15: 「在屋里调」存下的大小/位置也要清 ——
      //   不然恢复成内置素材了, 内置那张还带着旧的倍数/偏移 (看着像图飞了)。
      try {
        if (typeof Store.deleteSlotLayouts === 'function') await Store.deleteSlotLayouts(paths);
      } catch (e) { /* ignore */ }
      S.custom = await Store.listFramePaths();
      render();
      toast('「' + role.label + '」已恢复内置素材');
    } catch (error) {
      console.error('[room-char] 恢复失败', error);
      toast(error.message || '恢复失败', true);
    }
  }


  // ==========================================================================
  // 【调整浮层】上传完自己再缩放移动 (2026-12-14)
  //
  // 交互抄的是「家庭影院」那套 (modules/cinema-room.js): 拖动移动 + 双指捏合缩放。
  // 这里多了一根缩放条 —— 手机上双指捏合容易误触, 有根条更稳。
  //
  // 变换最后是【烘焙】进那张画布的 (见文件头), 引擎那边一行都不用改。
  // ==========================================================================

  function clamp(v, min, max) { return Math.min(max, Math.max(min, v)); }


  /**
   * 这一组【真的能放大到几倍】(画布和身体框是硬限制, 超出就出画布了)。
   *
   * 取组里最紧的那张当上限 —— 因为「这一组一起调」会把同一个倍数套到全组,
   * 那个倍数必须每一张都做得到。
   */
  async function groupScaleLimit(role, groupKey) {
    var slots = groupSlots(role, groupKey).filter(function (s) { return canAdjust(s); });
    var plan = await groupPlan(role, groupKey);
    var min = Infinity;
    for (var i = 0; i < slots.length; i++) {
      var s = slots[i];
      var rec = await Store.getSource(s.path);
      if (!rec || !rec.content || !rec.content.w) continue;
      var target = await slotTarget(s);
      var opts = slotRenderOpts(s, target, { content: rec.content });
      var limit = Store.contentLimit(rec.content, opts);
      if (!isFinite(limit)) continue;
      var gh = groupHeightOf(plan, s);
      var base = gh > 0 ? gh / rec.content.h : Store.fitScale(rec.content, opts);
      if (!(base > 0)) continue;
      var r = limit / base;
      if (r < min) min = r;
    }
    if (!isFinite(min)) return 3;
    return Math.max(1, Math.min(3, min));
  }

  /** 编辑器浮层的 DOM (建一次, 用完留着)。 */
  function ensureEditorDom() {
    var root = el('room-char-editor');
    if (root) return root;
    root = document.createElement('div');
    root.id = 'room-char-editor';
    root.className = 'room-char-editor';
    root.hidden = true;
    root.innerHTML =
      '<div class="room-char-editor-panel">'
      + '  <div class="room-char-editor-head">'
      + '    <button type="button" class="room-char-editor-btn" data-act="cancel">取消</button>'
      + '    <div class="room-char-editor-title" id="room-char-editor-title"></div>'
      + '    <button type="button" class="room-char-editor-btn primary" data-act="save">保存</button>'
      + '  </div>'
      + '  <div class="room-char-editor-stage" id="room-char-editor-stage">'
      + '    <canvas id="room-char-editor-canvas"></canvas>'
      + '    <div class="room-char-editor-tip">拖动移动 · 双指捏合缩放 · 下面那根条也能调</div>'
      + '  </div>'
      + '  <div class="room-char-editor-controls">'
      + '    <div class="room-char-editor-row">'
      + '      <span class="room-char-editor-label">大小</span>'
      + '      <input type="range" id="room-char-editor-scale" min="30" max="300" step="1" value="100">'
      + '      <span class="room-char-editor-val" id="room-char-editor-scale-val">100%</span>'
      + '    </div>'
      + '    <div class="room-char-editor-row">'
      + '      <button type="button" class="room-char-editor-btn" data-act="reset">还原</button>'
      + '      <button type="button" class="room-char-editor-btn" data-act="apply">这一组一起调</button>'
      + '    </div>'
      + '    <div class="room-char-editor-hint" id="room-char-editor-hint"></div>'
      + '  </div>'
      + '</div>';
    document.body.appendChild(root);

    var canvas = el('room-char-editor-canvas');
    canvas.addEventListener('pointerdown', editorPointerDown);
    canvas.addEventListener('pointermove', editorPointerMove);
    canvas.addEventListener('pointerup', editorPointerEnd);
    canvas.addEventListener('pointercancel', editorPointerEnd);
    // 双指捏合走 touch —— iOS 上第二根手指的 pointerdown 常常落到父容器上,
    // 那样 pointers 里永远只有一个, 捏合没反应 (影院那边踩过, 注释在那边)。
    canvas.addEventListener('touchstart', editorTouchStart, { passive: false });
    canvas.addEventListener('touchmove', editorTouchMove, { passive: false });
    canvas.addEventListener('touchend', editorTouchEnd, { passive: false });

    var range = el('room-char-editor-scale');
    range.addEventListener('input', function () {
      var ed = S.editor;
      if (!ed) return;
      var cap = ed.maxScale || 3;
      ed.adjust.scale = Math.min(cap, Math.max(0.3, (Number(range.value) || 100) / 100));
      range.value = String(Math.round(ed.adjust.scale * 100));
      syncScaleUI();
      drawEditor();
    });

    root.addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('[data-act]') : null;
      if (!btn) return;
      var act = btn.getAttribute('data-act');
      if (act === 'cancel') closeEditor();
      else if (act === 'save') saveEditor(false);
      else if (act === 'apply') saveEditor(true);
      else if (act === 'reset') resetEditor();
    });
    return root;
  }

  function loadImageEl(blob) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(blob);
      var img = new Image();
      img.onload = function () { resolve({ img: img, url: url }); };
      img.onerror = function () {
        try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ }
        reject(new Error('图片解不开（可能格式浏览器不支持）'));
      };
      img.src = url;
    });
  }

  /** 打开编辑器。 */
  /**
   * 「在屋里调」(2026-12-14): 把小屋拉出来, 在屋里【实际画面】上直接拖动/缩放角色。
   *
   * 【为什么不再在设置里盲调】
   *   用户原话: 「在设置里缩放, 完了又看不到效果, 还要返回小屋去让AI坐沙发上去看看,
   *              不对又去设置里盲猜, 好难啊, 能做成家庭影院里的那种吗?」
   *   → 主路改成进小屋调; 小屋实在开不了才退回原来那套棋盘格编辑器。
   *
   * 【调的是【角色】不是【某一张图】】
   *   一个角色几十张图, 每张单独存大小的话角色一走动就忽大忽小 ——
   *   引擎那边按角色存一份 {scale, dx, dy}, 站着/坐着/躺着一起变。
   */
  async function adjustInRoom(slot) {
    if (!slot) return;
    var role = roleOfSlot(slot);
    var roleId = role ? role.id : S.role;
    // 动作图 (躺/坐/泡澡…): 把姿势名带上, 小屋那边好把他摆到那件家具上
    var pose = null;
    if (slot.group === 'action') {
      pose = String(slot.groupKey || '').split(':')[1] || null;
    }
    var fn = global.gardenRoomCharAdjust;
    if (typeof fn !== 'function') {
      // 小屋那边没这个能力 → 退回棋盘格编辑器 (总比没有强)
      openEditor(slot);
      return;
    }
    var r = null;
    try {
      r = await fn({ role: roleId, path: slot.path, pose: pose, label: slot.label });
    } catch (error) {
      console.error('[room-char] 进小屋调整失败', error);
      r = { ok: false, error: String((error && error.message) || error) };
    }
    if (r && r.ok && r.layout) {
      try {
        await Store.setSlotLayout(slot.path, r.layout);
      } catch (error) {
        console.error('[room-char] 存调整结果失败', error);
      }
      toast('调好了 · ' + slot.label);
    } else if (r && r.error === 'cancelled') {
      toast('取消啦, 没改');
    } else if (r && r.error === 'room_not_ready') {
      toast('小屋没打开, 先手动进一次花园小屋', true);
    } else if (r && (r.error === 'no_canvas' || r.error === 'image_not_found')) {
      // 2026-12-15: 这两个是「画面/图没准备好」, 不是用户搞错了 ——
      //   让他再点一次就行, 别只丢一串英文错误码。
      toast('小屋画面还没准备好, 再点一次「在屋里调」', true);
    } else {
      toast('没能进小屋调整 (' + (r && r.error ? r.error : '?') + ')', true);
    }
  }

  async function openEditor(slot) {
    if (!slot) return;
    if (!canAdjust(slot)) {
      toast('这张是九宫格动画, 格子线不能动', true);
      return;
    }
    var rec = await Store.getSource(slot.path);
    if (!rec || !rec.blob) {
      toast('这张没有原图了 (可能是老版本存的), 重新传一次就能调', true);
      return;
    }
    var root = ensureEditorDom();
    var loaded = await loadImageEl(rec.blob);
    var target = await slotTarget(slot);
    var role = roleOf(S.role);
    var plan = await groupPlan(role, slot.groupKey);
    var adjust = await getAdjust(slot.path);

    S.editor = {
      slot: slot,
      role: role,
      src: rec,
      content: rec.content,
      img: loaded.img,
      objUrl: loaded.url,
      target: target,
      groupHeight: groupHeightOf(plan, slot),
      adjust: adjust,
      canvas: el('room-char-editor-canvas'),
      zoom: 1,
      drag: null,
      pinch: null,
      groupCount: groupSlots(role, slot.groupKey).filter(function (s) {
        return canAdjust(s);
      }).length,
    };

    el('room-char-editor-title').textContent = slot.label;
    var hint = el('room-char-editor-hint');
    var gh = S.editor.groupHeight;
    // 缩放条的上限 = 这一组真的能放到的倍数 (超出画布的部分会被切掉, 拉了也白拉)
    var maxScale = await groupScaleLimit(role, slot.groupKey);
    S.editor.maxScale = maxScale;
    hint.textContent = '这一组共 ' + S.editor.groupCount + ' 张'
      + (gh ? ' · 已经统一成一样大' : ' · 还没上传完, 暂时各自算')
      + '。「这一组一起调」会把这次的调整套到全组。'
      + '最多能放到 ' + Math.round(maxScale * 100) + '%（再大就超出画布了）。';
    var range = el('room-char-editor-scale');
    range.min = '30';
    range.max = String(Math.round(maxScale * 100));
    range.value = String(Math.round(adjust.scale * 100));
    el('room-char-editor-scale-val').textContent = Math.round(adjust.scale * 100) + '%';

    root.hidden = false;
    root.classList.add('visible');
    layoutEditor();
    drawEditor();
  }

  function closeEditor() {
    var ed = S.editor;
    var root = el('room-char-editor');
    if (root) {
      root.hidden = true;
      root.classList.remove('visible');
    }
    if (ed) {
      if (ed.objUrl) { try { URL.revokeObjectURL(ed.objUrl); } catch (e) { /* ignore */ } }
    }
    S.editor = null;
  }

  /** 按舞台大小算预览缩放倍数 (最多 2.5 倍, 别放太大糊)。 */
  function layoutEditor() {
    var ed = S.editor;
    if (!ed) return;
    var stage = el('room-char-editor-stage');
    if (!stage) return;
    var rect = stage.getBoundingClientRect();
    var availW = Math.max(80, (rect.width || 320) - 16);
    var availH = Math.max(80, (rect.height || 320) - 40);
    var z = Math.min(availW / ed.target[0], availH / ed.target[1], 2.5);
    ed.zoom = Math.max(0.5, z);
  }

  /** 画预览 (棋盘格 + 内容 + 锚点线)。 */
  function drawEditor() {
    var ed = S.editor;
    if (!ed || !ed.canvas || !ed.img) return;
    var zoom = ed.zoom;
    var cw = Math.max(1, Math.round(ed.target[0] * zoom));
    var ch = Math.max(1, Math.round(ed.target[1] * zoom));
    var canvas = ed.canvas;
    if (canvas.width !== cw) canvas.width = cw;
    if (canvas.height !== ch) canvas.height = ch;
    canvas.style.width = cw + 'px';
    canvas.style.height = ch + 'px';
    var ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, cw, ch);

    // 棋盘格 (透明底一眼能看出来)
    var cell = Math.max(8, Math.round(14 * zoom));
    for (var y = 0; y < ch; y += cell) {
      for (var x = 0; x < cw; x += cell) {
        ctx.fillStyle = ((x / cell + y / cell) % 2 === 0) ? '#ececec' : '#fafafa';
        ctx.fillRect(x, y, cell, cell);
      }
    }

    // 内容
    var target = ed.target;
    var opts = slotRenderOpts(ed.slot, target, {
      content: ed.content,
      scale: ed.adjust.scale,
      dx: ed.adjust.dx,
      dy: ed.adjust.dy,
      groupHeight: ed.groupHeight,
    });
    var plan = Store.planDraw(ed.content, opts);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(ed.img, plan.sx, plan.sy, plan.sw, plan.sh,
      plan.dx * zoom, plan.dy * zoom, plan.dw * zoom, plan.dh * zoom);

    // 锚点线 (脚底/臀/枕就在这条线上)
    var anchor = ed.slot.anchor;
    if (anchor && Number.isFinite(anchor.y)) {
      var ay = Math.round(anchor.y * zoom) + 0.5;
      ctx.strokeStyle = 'rgba(230,60,60,.8)';
      ctx.setLineDash([5, 4]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, ay);
      ctx.lineTo(cw, ay);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  function syncScaleUI() {
    var ed = S.editor;
    if (!ed) return;
    var range = el('room-char-editor-scale');
    var val = el('room-char-editor-scale-val');
    var pct = Math.round(ed.adjust.scale * 100);
    if (range) range.value = String(pct);
    if (val) val.textContent = pct + '%';
  }

  function resetEditor() {
    var ed = S.editor;
    if (!ed) return;
    ed.adjust = { scale: 1, dx: 0, dy: 0 };
    syncScaleUI();
    drawEditor();
  }

  // ---- 手势 ----

  function editorPointerDown(e) {
    var ed = S.editor;
    if (!ed) return;
    if (ed.pinch) return;   // 正在捏合 → 拖动先让位
    e.preventDefault();
    try { ed.canvas.setPointerCapture(e.pointerId); } catch (err) { /* 某些环境不支持 */ }
    ed.drag = {
      id: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      dx: ed.adjust.dx,
      dy: ed.adjust.dy,
    };
  }

  function editorPointerMove(e) {
    var ed = S.editor;
    if (!ed || !ed.drag || ed.drag.id !== e.pointerId || ed.pinch) return;
    e.preventDefault();
    ed.adjust.dx = ed.drag.dx + (e.clientX - ed.drag.startX) / ed.zoom;
    ed.adjust.dy = ed.drag.dy + (e.clientY - ed.drag.startY) / ed.zoom;
    drawEditor();
  }

  function editorPointerEnd(e) {
    var ed = S.editor;
    if (!ed || !ed.drag || ed.drag.id !== e.pointerId) return;
    ed.drag = null;
  }

  function editorTouchStart(e) {
    var ed = S.editor;
    if (!ed || !e.touches || e.touches.length < 2) return;
    e.preventDefault();
    var a = e.touches[0], b = e.touches[1];
    ed.pinch = {
      dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
      scale: ed.adjust.scale,
    };
    ed.drag = null;
  }

  function editorTouchMove(e) {
    var ed = S.editor;
    if (!ed || !ed.pinch || !e.touches || e.touches.length < 2) return;
    e.preventDefault();
    var a = e.touches[0], b = e.touches[1];
    var d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    if (ed.pinch.dist > 8) {
      var cap = ed.maxScale || 3;
      ed.adjust.scale = clamp(ed.pinch.scale * (d / ed.pinch.dist), 0.3, cap);
      syncScaleUI();
      drawEditor();
    }
  }

  function editorTouchEnd(e) {
    var ed = S.editor;
    if (!ed) return;
    if (!e.touches || e.touches.length === 0) ed.pinch = null;
  }

  /**
   * 存。
   * @param {boolean} applyToGroup true = 把这次的调整套到整组 (用户说的「这一组一起调」)
   */
  async function saveEditor(applyToGroup) {
    var ed = S.editor;
    if (!ed) return;
    var slot = ed.slot;
    var role = ed.role;
    try {
      if (applyToGroup) {
        var n = await rerenderGroup(role, slot.groupKey, ed.adjust);
        toast('这一组 ' + n + ' 张一起调好了');
      } else {
        await renderOne(slot, ed.src.blob, ed.content, ed.adjust, ed.groupHeight);
        toast('调好了 · ' + slot.label);
      }
      S.custom = await Store.listFramePaths();
      closeEditor();
      render();
    } catch (error) {
      console.error('[room-char] 保存调整失败', error);
      toast(error.message || '保存失败', true);
    }
  }

  // ---------------------------------------------------------------- 统一大小

  /** 把当前角色所有组按【统一高度】重画一遍。 */
  /**
   * 把【勾选中的】几张按统一高度重画一遍 (2026-12-14)。
   *
   * 【为什么不再"一键全改"】
   *   用户原话: 「不小心图上传完了再点统一大小, 会所有图全部统一」
   *   而且「走路帧和躺床图一样大小」本来就不对 —— 现在由用户勾选决定谁跟谁一组。
   */
  async function handleUnify() {
    var role = roleOf(S.role);
    if (!role) return;
    var slots = pickedSlots(role).filter(function (s) { return canAdjust(s); });
    if (!slots.length) {
      toast('先勾几张要统一的图 (走路帧和躺床图不该一样大)', true);
      return;
    }
    var total = 0;
    try {
      total = await rerenderSlots(slots);
      S.custom = await Store.listFramePaths();
      render();
      toast('已把勾选的 ' + total + ' 张统一成一样大');
    } catch (error) {
      console.error('[room-char] 统一大小失败', error);
      toast(error.message || '统一失败', true);
    }
  }

  /**
   * 「按调过的那张」—— 把勾选的几张【大小】统一成【你调过的那一帧】的大小 (2026-12-15)。
   *
   * 用户原话: 「选成一组了以后, 统一大小他也只能选个平均值, 我只缩放一个图,
   *            全部图都能一起缩小吗, 还是照样在取平均值」
   * → 「统一选中的」是【重画成一样大】: 目标高度取平均值 (或站立帧的高度),
   *   缩放其中一张**不会**带动全组。这一条补上【以谁为准】。
   *
   * 【基准帧怎么找】
   *   「在屋里调」把倍数存在 Store 的 slotLayout 里 ({scale,dx,dy}) → 以它为准;
   *   scale = 1 的是【没调过】的, 不算基准; 好几张调过时取【最后改的那张】。
   *
   * 【走路帧跟站立帧是一组的】
   *   引擎播走路时会把贴图放大 1.09 倍, 所以走路帧本来就比站立帧画小 1/1.09。
   *   只缩走路帧不缩站立帧 → 角色一走起来就比站着小一截 (看着像忽大忽小)。
   *   所以勾了走路帧就把同角色的站立帧一起带上 (提示里会说明)。
   */
  async function handleSyncGroup() {
    var role = roleOf(S.role);
    if (!role) return;
    var slots = pickedSlots(role);
    if (!slots.length) {
      toast('先勾几张图 (要统一大小的那些)', true);
      return;
    }
    var layouts = {};
    try { layouts = (await Store.listSlotLayouts()) || {}; } catch (e) { layouts = {}; }
    // 基准: 勾选里【调过倍数】的那几张中, 最后改的那一张
    var ref = null;
    for (var i = 0; i < slots.length; i++) {
      var l = layouts[slots[i].path];
      if (!l) continue;
      var sc = Number(l.scale) || 1;
      if (Math.abs(sc - 1) < 0.001) continue;          // 没调过大小 → 不当基准
      if (!ref || (Number(l.updatedAt) || 0) >= (Number(ref.layout.updatedAt) || 0)) {
        ref = { slot: slots[i], layout: l };
      }
    }
    if (!ref) {
      toast('这几张还没调过大小 · 先在屋里调其中一张, 再点这个', true);
      return;
    }
    var scale = Number(ref.layout.scale) || 1;
    // 走路帧 → 站立帧一起带上 (引擎走路时 ×1.09, 两边不一起缩会忽大忽小)
    var targets = slots.slice();
    var extra = 0;
    for (var j = 0; j < slots.length; j++) {
      if (slots[j].group !== 'walk') continue;
      for (var k = 0; k < role.slots.length; k++) {
        var idle = role.slots[k];
        if (idle.group !== 'idle') continue;
        if (targets.indexOf(idle) >= 0) continue;
        targets.push(idle);
        extra++;
      }
      break;      // 站立帧加一次就够
    }
    var applied = [];
    for (var n = 0; n < targets.length; n++) {
      var s = targets[n];
      var own = layouts[s.path] || { scale: 1, dx: 0, dy: 0 };
      var next = { scale: scale, dx: Number(own.dx) || 0, dy: Number(own.dy) || 0 };
      try { await Store.setSlotLayout(s.path, next); } catch (e) { continue; }
      applied.push({ path: s.path, scale: next.scale, dx: next.dx, dy: next.dy });
    }
    // 立刻让小屋套上 (不然得退出小屋再进来才看得到)
    try {
      if (typeof global.gardenRoomRequest === 'function') {
        await global.gardenRoomRequest({ kind: 'charApply', layouts: applied }, 10000);
      }
    } catch (e) { /* 小屋没开着就算了: 存下来了, 下次进屋自动套上 */ }
    render();
    toast('已把 ' + applied.length + ' 张统一成 ' + Math.round(scale * 100) + '%'
      + (extra ? ' (含 ' + extra + ' 张站立帧)' : ''));
  }

  /**
   * 存名字: 写进 IndexedDB, 再推给开着的小屋 (头顶名立刻变)。
   *
   * @param {HTMLInputElement} input 输入框
   * @param {boolean} notify 是否弹提示 (点【保存】才弹, 失焦自动存不打扰)
   */
  async function saveName(input, notify) {
    if (!input) return;
    var value = String(input.value || '').trim();
    var identity = await Store.getIdentity();
    // 🔴 2026-12-13: 宠物写自己的字段 (petName), 不再蹭 AI 角色的 companionName。
    if (S.role === 'owner') identity.ownerName = value;
    else if (S.role === 'pet') identity.petName = value;
    else identity.companionName = value;
    await Store.setIdentity(identity);
    S.identity = identity;
    // 立刻同步到小屋 (如果开着)
    if (global.gardenRoomCommand) {
      try {
        global.gardenRoomCommand({
          kind: 'identity',
          owner: { name: identity.ownerName },
          companion: { name: identity.companionName },
          pet: { name: identity.petName },
        });
      } catch (e) { /* 小屋没开就算了 */ }
    }
    if (notify) toast('名字已保存');
  }

  /** 失焦自动存一份 (不弹提示, 免得每切一次页签都吵一下)。 */
  async function handleNameChange(event) {
    try {
      await saveName(event.target, false);
    } catch (error) {
      console.error('[room-char] 存名字失败', error);
    }
  }

  /** 点【保存】按钮 → 存 + 明确告诉用户存好了。 */
  async function handleNameSave() {
    var input = el('room-char-name-input');
    try {
      await saveName(input, true);
    } catch (error) {
      console.error('[room-char] 存名字失败', error);
      toast('存名字失败: ' + (error.message || error), true);
    }
  }

  // ---------------------------------------------------------------- 入口

  async function open() {
    try {
      if (!S.pack) {
        S.pack = await Spec.loadPack();
        var actionPack = null;
        try {
          actionPack = Spec.loadActionPack ? await Spec.loadActionPack() : null;
        } catch (e) {
          // 双人图清单读不到不该让整页崩 —— 只是这一页不显示「双人」页签
          console.warn('[room-char] 双人图清单读取失败', e);
          toast('双人图清单读取失败: ' + (e.message || e), true);
        }
        S.actionPack = actionPack;
      }
      // 2026-12-16: 装扮表 (原装 + 用户自己新建的几套) 跟角色包合在一起生成清单
      var outfitRaw = null;
      try { outfitRaw = await Store.getOutfits(); } catch (e) { outfitRaw = null; }
      S.outfitMeta = normalizeOutfitMeta(S.pack, outfitRaw);
      // 2026-12-16: 记住这次会话里【正在编辑】的那套 —— 传完一张图回到小屋、再点齿轮进来,
      //   还落在刚才那套装扮上 (不然编辑一套没穿在身上的装扮时, 每次回来都被弹回 active)。
      //   第一次进来 / 那套已经被删 → 落在 active (= 穿着的) 那套。
      var prevOf = S.outfitOf || {};
      S.outfitOf = {};
      Object.keys(S.outfitMeta).forEach(function (r) {
        var keep = prevOf[r] && S.outfitMeta[r].list.some(function (o) { return o.id === prevOf[r]; });
        S.outfitOf[r] = keep ? prevOf[r] : S.outfitMeta[r].active;
      });
      S.outfitEdit = null;
      if (S.pendingSelect) {
        var ps = S.pendingSelect;
        S.pendingSelect = null;
        if (ps.role && S.outfitMeta[ps.role]) {
          S.role = ps.role;
          if (ps.outfit && S.outfitMeta[ps.role].list.some(function (o) { return o.id === ps.outfit; })) {
            S.outfitOf[ps.role] = ps.outfit;
          }
        }
      }
      rebuildSlots();
      // 2026-12-16: 打开素材页先修一遍【被切碎的动图格】——
      //   旧逻辑把用户传的普通图切成 3×3, 屋里播起来是碎片乱闪。
      try {
        var repaired = await repairSheetFrames(S.slots);
        if (repaired) toast('已自动修好 ' + repaired + ' 张被切碎的动图 · 刷新一下小屋就能看到');
      } catch (e) { console.warn('[room-char] 修动图失败:', e); }
      S.custom = await Store.listFramePaths();
      var identity = await Store.getIdentity();
      // 首次进来: 用宿主的名字把默认值填上 (只在还没自定义过的情况下)
      if (!identity.ownerName) identity.ownerName = defaultOwnerName();
      if (!identity.companionName) identity.companionName = defaultCompanionName();
      // 2026-12-13: 宠物的默认名 = 角色包里的 (渺渺) —— 跟 AI 角色各存各的。
      if (!identity.petName) identity.petName = defaultPetName();
      await Store.setIdentity(identity);
      S.identity = identity;
      render();
    } catch (error) {
      console.error('[room-char] 打开失败', error);
      toast('读取角色包失败: ' + (error.message || error), true);
    }
  }

  /**
   * 包一层 showScreen: 谁把界面切到「我的人物」这一页, 就顺手把清单拉出来渲染。
   * (不然只能靠入口按钮的 onclick 触发, 以后从别的入口进来就空了。)
   */
  function wrapShowScreen() {
    var orig = global.showScreen;
    if (typeof orig !== 'function' || orig._roomCharWrapped) return;
    var wrapped = function (id) {
      var result = orig.apply(this, arguments);
      if (id === 'room-character-screen') {
        try { open(); } catch (e) { console.error('[room-char] 渲染失败', e); }
      }
      return result;
    };
    wrapped._roomCharWrapped = true;
    global.showScreen = wrapped;
  }

  function bind() {
    wrapShowScreen();
    var single = el('room-char-file-input');
    if (single && !single._bound) {
      single._bound = true;
      single.addEventListener('change', handleSingleFile);
    }    var batch = el('room-char-batch-input');
    if (batch && !batch._bound) {
      batch._bound = true;
      batch.addEventListener('change', handleBatchFiles);
    }
    var batchBtn = el('room-char-batch-btn');
    if (batchBtn && !batchBtn._bound) {
      batchBtn._bound = true;
      batchBtn.addEventListener('click', function () { el('room-char-batch-input').click(); });
    }
    var unifyBtn = el('room-char-unify-btn');
    if (unifyBtn && !unifyBtn._bound) {
      unifyBtn._bound = true;
      unifyBtn.addEventListener('click', handleUnify);
    }
    // 2026-12-15: 「按调过的那张」—— 全组按你调过的那一帧的倍数一起缩
    var syncBtn = el('room-char-sync-btn');
    if (syncBtn && !syncBtn._bound) {
      syncBtn._bound = true;
      syncBtn.addEventListener('click', handleSyncGroup);
    }
    var resetBtn = el('room-char-reset-btn');
    // 2026-12-14: 「全选」/「清空」—— 勾选这一组的时候用得上
    var pickAllBtn = el('room-char-pick-all-btn');
    if (pickAllBtn && !pickAllBtn._bound) {
      pickAllBtn._bound = true;
      pickAllBtn.addEventListener('click', function () { pickAll(true); });
    }
    var pickNoneBtn = el('room-char-pick-none-btn');
    if (pickNoneBtn && !pickNoneBtn._bound) {
      pickNoneBtn._bound = true;
      pickNoneBtn.addEventListener('click', function () { pickAll(false); });
    }
    if (resetBtn && !resetBtn._bound) {
      resetBtn._bound = true;
      resetBtn.addEventListener('click', handleReset);
    }
    var nameInput = el('room-char-name-input');
    if (nameInput && !nameInput._bound) {
      nameInput._bound = true;
      nameInput.addEventListener('change', handleNameChange);
    }
    // 【保存】按钮 (2026-12-09): 用户原话「我人物图片上传页连个保存都没有」。
    var nameSaveBtn = el('room-char-name-save-btn');
    if (nameSaveBtn && !nameSaveBtn._bound) {
      nameSaveBtn._bound = true;
      nameSaveBtn.addEventListener('click', handleNameSave);
    }
    // AI 自主生活开关 (2026-12-10)
    var autonomyToggle = el('garden-room-autonomy-toggle');
    if (autonomyToggle && !autonomyToggle._bound) {
      autonomyToggle._bound = true;
      autonomyToggle.addEventListener('change', handleAutonomyToggle);
    }
    // 「给 AI 看画面」开关 (2026-12-11)
    var visionToggle = el('garden-room-vision-toggle');
    if (visionToggle && !visionToggle._bound) {
      visionToggle._bound = true;
      visionToggle.addEventListener('change', handleVisionToggle);
    }
    // 先回显一次: 这一页还没打开过也要显示对 (默认是开的, 别让它看着像关的)
    renderAutonomyToggle();
    renderVisionToggle();
  }

  function ensureBound() {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', bind);
    } else {
      bind();
    }
  }

  /** 从衣柜「管理素材」跳过来时预选角色 + 装扮 (下一次 open() 生效)。 */
  function preselect(role, outfitId) {
    S.pendingSelect = { role: role || '', outfit: outfitId || '' };
  }

  global.RoomCharacterUI = {
    open: open,
    preselect: preselect,
    // 2026-12-16: 修「动图格上传普通图 → 显示乱」的老数据 (进小屋前也要修)。
    repairSheetFrames: repairSheetFrames,
    bind: ensureBound,
    // 2026-12-12: 导出给探针用 —— 上传归一化的唯一入口
    saveSlotFrame: saveSlotFrame,
    // 2026-12-14: 导出给探针用 —— 「调整」浮层的入口
    openEditor: openEditor,
    // 2026-12-15: 导出给探针用 —— 组内统一高度 / 站立帧基准高度
    //   (查「上传的走路帧为什么没跟站立对齐」时要用)
    __planForSlots: planForSlots,
    __roleIdleReference: roleIdleReference,
    __builtinContentHeight: builtinContentHeight,
  };

  // 自初始化: 包一层 showScreen, 谁切到「我的人物」这一页就自动把清单渲染出来。
  // (不这么做的话, 只有手点那个入口按钮才会渲染 —— 从别处进来就是空白页。)
  ensureBound();
})(window);
