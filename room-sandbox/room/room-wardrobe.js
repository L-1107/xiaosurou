/* ============================================================================
 * room-wardrobe.js — 花园小屋 · 衣柜弹窗 (2026-12-16)
 * ============================================================================
 *
 * 【干什么】
 *   卧室里的衣柜 (bedroom-wardrobe-1, 种子 initial-state.json 里写了 openPanel:"wardrobe")
 *   点一下 → 弹这个弹窗:
 *     · 按角色分区: 我 / AI 角色 / 宠物 —— 每个角色一排装扮卡片 (2 列)
 *     · 卡片上半 = 这套装扮【正面站立】预览图 (idle.down; 没传图的那格自然就是原装那张)
 *     · 点卡片 = 立刻原地换装 (scene.setCharacterOutfit: 不走过去、无动画)
 *     · 卡片右上角小铅笔 → 改名 / 删除 (原装那套没有铅笔, 不能删)
 *      · 末尾「＋ 新建装扮」→ 起个名字 → 直接穿上
 *   · 底部「管理素材 →」→ 关弹窗, 告诉宿主打开「我的人物」并预选到当前角色/装扮
 *     (embed-bridge.js 转发 room:open-character-settings; 在「我的人物」页里传这整套图)
 *
 * 【数据在哪】
 *   装扮表: RoomCharacterDB/meta (id='outfits') —— 由 room-character-store.js 读写。
 *   角色包: globalThis.ROOM_MCP_KIT_RUNTIME.characterPack.roles.<role>.outfits.<outfit>.frames
 *           (启动时 apply() 已经把装扮注入进去; 弹窗里新建/删除后调 scene.syncOutfitsFromMeta() 补齐)。
 *
 * 【为什么纯 DOM】
 *   房间画面是 Phaser 画布, 弹窗要滚动 / 点击 / 输入框 —— 用 DOM 浮层最省事 (跟「在屋里调」同一路子)。
 *   样式在下面的 CSS 字符串里 (注入一个 <style>), 不占 room.css 的缓存版本。
 * ========================================================================== */

(function (global) {
  'use strict';

  var ROLE_ORDER = ['owner', 'companion', 'pet'];
  var ROLE_TITLES = { owner: '我', companion: 'AI 角色', pet: '宠物' };
  var STYLE_ID = 'room-wardrobe-style';

  var els = null;            // { root, panel, body }
  var currentRole = 'owner'; // 「管理素材 →」带哪个角色过去 (最近点过的那个分区)

  // ---------------------------------------------------------------- 小工具

  function getPack() {
    var rt = global.ROOM_MCP_KIT_RUNTIME;
    return (rt && rt.characterPack) || null;
  }

  function getStore() { return global.RoomCharacterStore || null; }

  function getScene() { return global.__roomScene || null; }

  function findOutfit(roleId, outfitId) {
    var pack = getPack();
    var role = pack && pack.roles && pack.roles[roleId];
    return (role && role.outfits && role.outfits[outfitId]) || null;
  }

  /** 这个角色的装扮表 + 默认那套的 id。 */
  function roleEntry(roleId) {
    var pack = getPack();
    var role = pack && pack.roles && pack.roles[roleId];
    if (!role || !role.outfits) return null;
    var store = getStore();
    var meta = store && typeof store.outfitMeta === 'function' ? store.outfitMeta() : null;
    var entry = meta && meta[roleId];
    var defId = role.defaultOutfit || Object.keys(role.outfits)[0] || 'default';
    var list = (entry && Array.isArray(entry.list) && entry.list.length)
      ? entry.list.slice() : [{ id: defId, name: '原装' }];
    if (!list.some(function (o) { return o && o.id === defId; })) {
      list.unshift({ id: defId, name: '原装' });
    }
    return { role: role, defId: defId, list: list };
  }

  /** 这个角色现在穿着哪套 (装扮表 meta.active; 不合法就退回原装)。 */
  function wornOf(roleId, defId) {
    var store = getStore();
    var active = store && typeof store.activeOutfit === 'function' ? store.activeOutfit(roleId) : '';
    if (active && findOutfit(roleId, active)) return active;
    return defId || 'default';
  }

  function previewSrc(roleId, outfitId) {
    var outfit = findOutfit(roleId, outfitId);
    var idle = outfit && outfit.frames && outfit.frames.idle;
    if (!idle) return '';
    return idle.down || idle.left || idle.right || idle.up || '';
  }

  function svgIcon(kind) {
    if (kind === 'heart') {
      return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20s-7-4.4-7-9.4A4 4 0 0 1 12 8a4 4 0 0 1 7 2.6c0 5-7 9.4-7 9.4z"/></svg>';
    }
    if (kind === 'star') {
      return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l2.6 5.6L20 9.5l-4 4 1 5.7L12 16.4 7 19.2l1-5.7-4-4 5.4-.9z"/></svg>';
    }
    if (kind === 'paw') {
      return '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="7" cy="9" r="2"/><circle cx="12" cy="6.5" r="2"/><circle cx="17" cy="9" r="2"/><path d="M12 11c-3 0-5.5 2.4-5.5 4.8 0 1.7 1.4 2.7 3 2.4 1.6-.3 3.2-.3 4.9 0 1.7.3 3.1-.7 3.1-2.4C17.5 13.4 15 11 12 11z"/></svg>';
    }
    if (kind === 'pencil') {
      return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20l1-4L16.5 4.5a2.1 2.1 0 0 1 3 3L8 19l-4 1z"/></svg>';
    }
    if (kind === 'sparkle') {
      return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2l1.8 6.2L20 10l-6.2 1.8L12 18l-1.8-6.2L4 10l6.2-1.8z"/></svg>';
    }
    if (kind === 'close') {
      return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
    }
    return '';
  }

  // ---------------------------------------------------------------- 样式 (粉黄系 · 奇迹暖暖风 · 纯 CSS 花纹)

  var CSS = [
    '#room-wardrobe{position:fixed;inset:0;z-index:60;display:flex;align-items:center;justify-content:center;padding:10px;box-sizing:border-box;font-family:ui-sans-serif,system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;-webkit-tap-highlight-color:transparent;}',
    '#room-wardrobe[hidden]{display:none;}',
    '#room-wardrobe .wb-backdrop{position:absolute;inset:0;background:radial-gradient(circle at 18% 8%,rgba(255,196,222,.55),transparent 52%),radial-gradient(circle at 86% 92%,rgba(255,226,160,.6),transparent 52%),rgba(104,58,72,.42);-webkit-backdrop-filter:blur(2px);backdrop-filter:blur(2px);}',
    '#room-wardrobe .wb-panel{position:relative;width:min(100%,440px);max-height:100%;display:flex;flex-direction:column;border-radius:26px 26px 22px 22px;background:linear-gradient(168deg,#fffbf1 0%,#ffeef4 44%,#ffe7c4 100%);box-shadow:0 20px 50px rgba(150,64,88,.42),inset 0 0 0 2px rgba(255,255,255,.9),0 0 0 3px rgba(255,158,190,.5);overflow:hidden;}',
    '#room-wardrobe .wb-panel.wb-anim{animation:wbPop .24s cubic-bezier(.2,.9,.3,1.15);}',
    '@keyframes wbPop{from{opacity:0;transform:translateY(16px) scale(.96);}to{opacity:1;transform:translateY(0) scale(1);}}',
    /* 纯代码花纹: 粉黄波点 + 小十字闪点 (铺满面板, 低透明度) */
    '#room-wardrobe .wb-panel::before{content:"";position:absolute;inset:0;pointer-events:none;opacity:.55;background-image:radial-gradient(circle at 13px 13px,rgba(255,164,198,.55) 2.4px,transparent 3px),radial-gradient(circle at 36px 36px,rgba(255,200,110,.7) 2.4px,transparent 3px),radial-gradient(circle at 36px 13px,rgba(255,255,255,.95) 1.3px,transparent 2px),radial-gradient(circle at 13px 36px,rgba(255,255,255,.95) 1.3px,transparent 2px);background-size:49px 49px;}',
    '#room-wardrobe .wb-head{position:relative;display:flex;align-items:center;gap:8px;padding:14px 14px 13px 18px;background:linear-gradient(90deg,#ffc2d8 0%,#ffe1a6 52%,#ffe9cc 100%);border-bottom:2px dashed rgba(255,255,255,.9);}',
    /* 标题栏下沿的蕾丝花边 (一排小圆瓣) */
    '#room-wardrobe .wb-head::after{content:"";position:absolute;left:0;right:0;bottom:-8px;height:9px;pointer-events:none;background:radial-gradient(circle at 9px 0,#ffe3b4 6.5px,transparent 7.5px) repeat-x;background-size:19px 9px;opacity:.95;}',
    '#room-wardrobe .wb-spark{display:inline-flex;width:17px;height:17px;color:#fff;filter:drop-shadow(0 1px 1px rgba(200,110,130,.45));}',
    '#room-wardrobe .wb-spark svg{width:100%;height:100%;fill:currentColor;}',
    '#room-wardrobe .wb-title{font-size:17px;font-weight:800;letter-spacing:.08em;background:linear-gradient(90deg,#d95d87 0%,#e2775a 60%,#d99a3c 100%);-webkit-background-clip:text;background-clip:text;color:transparent;filter:drop-shadow(0 1px 0 rgba(255,255,255,.85));}',
    '#room-wardrobe .wb-title small{font-size:10.5px;font-weight:700;letter-spacing:.14em;margin-left:6px;color:#c98aa0;-webkit-text-fill-color:#c98aa0;}',
    '#room-wardrobe .wb-close{margin-left:auto;width:30px;height:30px;padding:0;border-radius:50%;border:2px solid #fff;background:linear-gradient(180deg,#ff9dbb,#ef6f97);display:inline-flex;align-items:center;justify-content:center;box-shadow:0 3px 8px rgba(200,80,116,.4);cursor:pointer;}',
    '#room-wardrobe .wb-close svg{width:14px;height:14px;fill:none;stroke:#fff;stroke-width:2.6;stroke-linecap:round;}',
    '#room-wardrobe .wb-close:active{transform:scale(.92);}',
    '#room-wardrobe .wb-body{position:relative;flex:1 1 auto;min-height:0;overflow-y:auto;-webkit-overflow-scrolling:touch;padding:12px 12px 6px;overscroll-behavior:contain;}',
    '#room-wardrobe .wb-sec{margin-bottom:12px;}',
    '#room-wardrobe .wb-sec-head{display:flex;align-items:center;gap:7px;margin:2px 4px 8px;}',
    '#room-wardrobe .wb-ico{width:22px;height:22px;flex:0 0 auto;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;background:linear-gradient(160deg,#fff,#ffe1ec);box-shadow:inset 0 0 0 1.5px #ffcade,0 1px 3px rgba(190,110,130,.2);}',
    '#room-wardrobe .wb-ico svg{width:13px;height:13px;fill:#e27a9d;}',
    '#room-wardrobe .wb-sec[data-role="companion"] .wb-ico svg{fill:#e0a34a;}',
    '#room-wardrobe .wb-sec[data-role="pet"] .wb-ico svg{fill:#c9846a;}',
    '#room-wardrobe .wb-sec-name{font-size:13.5px;font-weight:800;color:#a04f69;letter-spacing:.04em;}',
    '#room-wardrobe .wb-sec-now{margin-left:auto;font-size:10.5px;color:#b88795;max-width:52%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
    '#room-wardrobe .wb-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;}',
    '#room-wardrobe .wb-card{position:relative;display:flex;flex-direction:column;align-items:stretch;padding:0 0 7px;border:0;border-radius:16px;background:linear-gradient(180deg,#ffffff 0%,#fff3f7 100%);box-shadow:0 4px 10px rgba(186,104,126,.18),inset 0 0 0 2px #ffd7e3;cursor:pointer;text-align:center;font:inherit;color:inherit;transition:transform .12s ease,box-shadow .12s ease;}',
    '#room-wardrobe .wb-card:active{transform:scale(.965);}',
    '#room-wardrobe .wb-card.worn{background:linear-gradient(180deg,#fffefa 0%,#fff0d6 100%);box-shadow:0 6px 16px rgba(226,150,62,.34),inset 0 0 0 2.5px #ffb457,0 0 0 2px #fff4da;}',
    '#room-wardrobe .wb-stage{position:relative;margin:7px 7px 0;height:96px;border-radius:12px;overflow:hidden;display:flex;align-items:flex-end;justify-content:center;background-image:radial-gradient(circle at 12px 12px,rgba(255,255,255,.9) 2px,transparent 2.6px),radial-gradient(circle at 32px 32px,rgba(255,255,255,.65) 1.6px,transparent 2.2px),linear-gradient(160deg,#ffe6f0 0%,#ffe9c8 100%);background-size:20px 20px,20px 20px,100% 100%;box-shadow:inset 0 0 0 1.5px rgba(255,255,255,.95);}',
    /* 舞台底部的小花边 (圆弧) */
    '#room-wardrobe .wb-stage::before{content:"";position:absolute;left:0;right:0;bottom:0;height:10px;background:radial-gradient(circle at 8px 10px,rgba(255,255,255,.75) 6px,transparent 7px) repeat-x;background-size:16px 10px;opacity:.85;pointer-events:none;}',
    /* 舞台里的斜向高光条 (像绸带) */
    '#room-wardrobe .wb-stage::after{content:"";position:absolute;top:-20%;left:-30%;width:60%;height:150%;background:linear-gradient(90deg,rgba(255,255,255,0),rgba(255,255,255,.42),rgba(255,255,255,0));transform:rotate(18deg);pointer-events:none;}',
    '#room-wardrobe .wb-stage img{position:relative;z-index:1;max-height:95px;max-width:92%;object-fit:contain;display:block;filter:drop-shadow(0 3px 3px rgba(140,76,84,.28));pointer-events:none;-webkit-user-drag:none;}',
    '#room-wardrobe .wb-name{margin-top:6px;padding:0 8px;font-size:12.5px;font-weight:700;color:#8f4a60;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:1.3;}',
    '#room-wardrobe .wb-card.worn .wb-name{color:#b2561f;}',
    '#room-wardrobe .wb-badge{position:absolute;left:-4px;top:-6px;z-index:2;padding:3px 9px 3px 8px;border-radius:10px 10px 10px 3px;background:linear-gradient(90deg,#ff9566,#ffb64f);color:#fff;font-size:10px;font-weight:800;letter-spacing:.06em;box-shadow:0 3px 6px rgba(210,120,54,.38);}',
    '#room-wardrobe .wb-edit{position:absolute;right:6px;top:6px;z-index:3;width:25px;height:25px;padding:0;border-radius:50%;border:1.5px solid #ffd0dd;background:rgba(255,255,255,.94);display:inline-flex;align-items:center;justify-content:center;box-shadow:0 2px 5px rgba(186,104,126,.25);cursor:pointer;}',
    '#room-wardrobe .wb-edit svg{width:12px;height:12px;fill:#e1819e;}',
    '#room-wardrobe .wb-edit:active{transform:scale(.9);}',
    '#room-wardrobe .wb-card-add{min-height:130px;border-radius:16px;border:2px dashed #ffafc9;background:linear-gradient(160deg,rgba(255,255,255,.8),rgba(255,236,212,.82));display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;color:#c06a88;cursor:pointer;padding:8px;}',
    '#room-wardrobe .wb-card-add:active{transform:scale(.965);}',
    '#room-wardrobe .wb-plus{width:34px;height:34px;border-radius:50%;display:flex;align-items:center;justify-content:center;background:linear-gradient(180deg,#ffd2e0,#ffacc6);color:#fff;font-size:21px;line-height:1;font-weight:700;box-shadow:0 3px 8px rgba(224,122,156,.36),inset 0 0 0 1.5px rgba(255,255,255,.7);}',
    '#room-wardrobe .wb-add-t{font-size:12.5px;font-weight:800;letter-spacing:.04em;}',
    '#room-wardrobe .wb-add-s{font-size:10.5px;color:#d19cab;}',
    '#room-wardrobe .wb-foot{position:relative;display:flex;align-items:center;gap:8px;padding:8px 12px 11px;border-top:2px dashed rgba(234,150,176,.42);background:linear-gradient(180deg,rgba(255,255,255,.4),rgba(255,240,224,.82));}',
    '#room-wardrobe .wb-hint{flex:1 1 auto;min-width:0;font-size:10.5px;line-height:1.4;color:#a87683;}',
    '#room-wardrobe .wb-manage{flex:0 0 auto;padding:8px 13px;border-radius:999px;border:0;background:linear-gradient(90deg,#ff9fbb,#ffbd76);color:#fff;font-size:12px;font-weight:800;letter-spacing:.03em;box-shadow:0 3px 9px rgba(232,128,102,.36),inset 0 0 0 1.5px rgba(255,255,255,.45);cursor:pointer;font-family:inherit;}',
    '#room-wardrobe .wb-manage:active{transform:scale(.95);}',
    /* ---- 弹窗里的行内对话框 (新建 / 改名 / 删除确认) ---- */
    '#room-wardrobe .wb-mask{position:absolute;inset:0;z-index:5;display:flex;align-items:center;justify-content:center;background:rgba(120,58,80,.34);-webkit-backdrop-filter:blur(1px);backdrop-filter:blur(1px);border-radius:24px;}',
    '#room-wardrobe .wb-dialog{width:min(82%,300px);padding:15px 14px 13px;border-radius:20px;background:linear-gradient(170deg,#fffdf7 0%,#ffeff3 100%);box-shadow:0 14px 34px rgba(140,64,88,.4),inset 0 0 0 2px #ffe0e9;}',
    '#room-wardrobe .wb-dialog-title{margin:0 0 9px;font-size:13.5px;font-weight:800;color:#a8526e;letter-spacing:.03em;text-align:center;}',
    '#room-wardrobe .wb-dialog-title .wb-q{color:#e2775a;}',
    '#room-wardrobe .wb-input{width:100%;box-sizing:border-box;padding:10px 11px;border-radius:12px;border:1.5px solid #ffc7d8;background:#fff;font-size:15px;color:#6c4150;outline:none;font-family:inherit;}',
    '#room-wardrobe .wb-input:focus{border-color:#ff9fbb;box-shadow:0 0 0 3px rgba(255,159,187,.25);}',
    '#room-wardrobe .wb-dialog-text{font-size:12.5px;line-height:1.55;color:#8a5b69;text-align:center;margin:2px 2px 4px;}',
    '#room-wardrobe .wb-dialog-btns{display:flex;gap:8px;margin-top:12px;justify-content:center;flex-wrap:wrap;}',
    '#room-wardrobe .wb-btn{padding:9px 15px;border-radius:999px;border:0;font-size:13px;font-weight:800;font-family:inherit;cursor:pointer;letter-spacing:.03em;}',
    '#room-wardrobe .wb-btn:active{transform:scale(.95);}',
    '#room-wardrobe .wb-btn.plain{background:#f5e7eb;color:#947084;}',
    '#room-wardrobe .wb-btn.pink{background:linear-gradient(90deg,#ff9dbd,#ff87a8);color:#fff;box-shadow:0 3px 8px rgba(226,110,146,.3);}',
    '#room-wardrobe .wb-btn.danger{background:linear-gradient(90deg,#f08c8c,#e56c7b);color:#fff;box-shadow:0 3px 8px rgba(206,96,112,.3);}',
    /* 窄屏 (手机) 卡片舞台稍微矮一点, 免得面板太高 */
    '@media (max-height:640px){#room-wardrobe .wb-stage{height:82px;}#room-wardrobe .wb-stage img{max-height:81px;}#room-wardrobe .wb-head{padding-top:11px;padding-bottom:10px;}#room-wardrobe .wb-body{padding-top:10px;}}'
  ].join('\n');

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = CSS;
    document.head.appendChild(style);
  }

  // ---------------------------------------------------------------- DOM

  function ensureDom() {
    if (els) return els;
    ensureStyle();
    var root = document.createElement('div');
    root.id = 'room-wardrobe';
    root.hidden = true;
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', '衣柜');

    var backdrop = document.createElement('div');
    backdrop.className = 'wb-backdrop';
    backdrop.addEventListener('click', close);

    var panel = document.createElement('div');
    panel.className = 'wb-panel';

    var head = document.createElement('div');
    head.className = 'wb-head';
    head.innerHTML =
      '<span class="wb-spark">' + svgIcon('sparkle') + '</span>'
      + '<span class="wb-title">梦幻衣橱<small>WARDROBE</small></span>'
      + '<span class="wb-spark" style="width:12px;height:12px;opacity:.8;">' + svgIcon('sparkle') + '</span>';
    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'wb-close';
    closeBtn.id = 'wb-close-btn';
    closeBtn.setAttribute('aria-label', '关闭衣柜');
    closeBtn.innerHTML = svgIcon('close');
    closeBtn.addEventListener('click', close);
    head.appendChild(closeBtn);

    var body = document.createElement('div');
    body.className = 'wb-body';

    var foot = document.createElement('div');
    foot.className = 'wb-foot';
    var hint = document.createElement('div');
    hint.className = 'wb-hint';
    hint.textContent = '点卡片立刻换装 · 卡片右上角铅笔可改名/删除 · 没画的格子自动用原装那张';
    var manage = document.createElement('button');
    manage.type = 'button';
    manage.className = 'wb-manage';
    manage.id = 'wb-manage-btn';
    manage.textContent = '管理素材 →';
    manage.addEventListener('click', handleManage);
    foot.appendChild(hint);
    foot.appendChild(manage);

    panel.appendChild(head);
    panel.appendChild(body);
    panel.appendChild(foot);
    root.appendChild(backdrop);
    root.appendChild(panel);
    document.body.appendChild(root);
    els = { root: root, panel: panel, body: body };
    return els;
  }

  function closeDialog() {
    if (!els) return;
    var old = els.panel.querySelector('.wb-mask');
    if (old && old.parentNode) old.parentNode.removeChild(old);
  }

  function buildDialog(titleParts, inputSpec, buttons) {
    closeDialog();
    var mask = document.createElement('div');
    mask.className = 'wb-mask';
    mask.addEventListener('click', function (e) { if (e.target === mask) closeDialog(); });
    var box = document.createElement('div');
    box.className = 'wb-dialog';
    var title = document.createElement('div');
    title.className = 'wb-dialog-title';
    title.textContent = titleParts || '';
    box.appendChild(title);
    var input = null;
    if (inputSpec) {
      input = document.createElement('input');
      input.className = 'wb-input';
      input.type = 'text';
      input.maxLength = 16;
      input.value = inputSpec.value || '';
      input.placeholder = inputSpec.placeholder || '';
      box.appendChild(input);
    }
    var btns = document.createElement('div');
    btns.className = 'wb-dialog-btns';
    buttons.forEach(function (b) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'wb-btn ' + (b.cls || 'plain');
      btn.dataset.act = b.act || '';
      btn.textContent = b.label;
      btn.addEventListener('click', function () { b.onClick(input ? input.value : ''); });
      btns.appendChild(btn);
    });
    box.appendChild(btns);
    mask.appendChild(box);
    els.panel.appendChild(mask);
    if (input) {
      input.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          var primary = box.querySelector('.wb-btn.pink');
          if (primary) primary.click();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          closeDialog();
        }
      });
      try { input.focus(); input.select(); } catch (e) { /* ignore */ }
    }
    return box;
  }

  // ---------------------------------------------------------------- 动作

  function wearOutfit(roleId, outfitId) {
    currentRole = roleId;
    var store = getStore();
    var scene = getScene();
    if (store && typeof store.setActiveOutfit === 'function') {
      try { var p = store.setActiveOutfit(roleId, outfitId); if (p && p.catch) p.catch(function () {}); } catch (e) { /* ignore */ }
    }
    if (scene && typeof scene.setCharacterOutfit === 'function') {
      scene.setCharacterOutfit(roleId, outfitId);
    }
    render();
  }

  function openCreateDialog(roleId) {
    currentRole = roleId;
    var entry = roleEntry(roleId);
    if (!entry) return;
    var used = {};
    entry.list.forEach(function (o) { used[o.name] = true; });
    var n = 1;
    var defName = '新装扮';
    while (used[defName + (n > 1 ? n : '')]) n += 1;
    if (n > 1) defName = defName + n;
    buildDialog('新建装扮 · ' + (ROLE_TITLES[roleId] || roleId), {
      value: defName, placeholder: '给这套装扮起个名字',
    }, [
      { label: '取消', cls: 'plain', act: 'cancel', onClick: function () { closeDialog(); } },
      { label: '就它了', cls: 'pink', act: 'create', onClick: function (value) {
        doCreateOutfit(roleId, value);
      } },
    ]);
  }

  async function doCreateOutfit(roleId, rawName) {
    var store = getStore();
    var scene = getScene();
    if (!store || typeof store.createOutfit !== 'function') { closeDialog(); return; }
    var entry = roleEntry(roleId);
    var defId = entry ? entry.defId : 'default';
    var name = String(rawName == null ? '' : rawName).trim().slice(0, 16) || '新装扮';
    try {
      var item = await store.createOutfit(roleId, name);
      if (!item) { closeDialog(); return; }
      if (scene && typeof scene.syncOutfitsFromMeta === 'function') scene.syncOutfitsFromMeta();
      closeDialog();
      wearOutfit(roleId, item.id);
    } catch (e) {
      closeDialog();
    }
  }

  function openEditDialog(roleId, outfitId) {
    currentRole = roleId;
    var entry = roleEntry(roleId);
    if (!entry || outfitId === entry.defId) return;
    var hit = null;
    entry.list.forEach(function (o) { if (o.id === outfitId) hit = o; });
    if (!hit) return;
    buildDialog('装扮 · ' + hit.name, {
      value: hit.name, placeholder: '装扮名字',
    }, [
      { label: '删除', cls: 'danger', act: 'delete', onClick: function () { openDeleteConfirm(roleId, hit); } },
      { label: '取消', cls: 'plain', act: 'cancel', onClick: function () { closeDialog(); } },
      { label: '改名', cls: 'pink', act: 'rename', onClick: function (value) {
        doRenameOutfit(roleId, hit.id, value);
      } },
    ]);
  }

  async function doRenameOutfit(roleId, outfitId, rawName) {
    var store = getStore();
    if (!store || typeof store.renameOutfit !== 'function') { closeDialog(); return; }
    var name = String(rawName == null ? '' : rawName).trim().slice(0, 16);
    if (!name) { closeDialog(); return; }
    try {
      await store.renameOutfit(roleId, outfitId, name);
      closeDialog();
      render();
    } catch (e) {
      closeDialog();
    }
  }

  function openDeleteConfirm(roleId, outfit) {
    buildDialog('删除「' + outfit.name + '」？', null, [
      { label: '取消', cls: 'plain', act: 'cancel', onClick: function () { closeDialog(); } },
      { label: '确定删除', cls: 'danger', act: 'confirm-delete', onClick: function () {
        doDeleteOutfit(roleId, outfit.id);
      } },
    ]);
    var box = els.panel.querySelector('.wb-dialog');
    if (!box) return;
    var title = box.querySelector('.wb-dialog-title');
    if (title) title.className = 'wb-dialog-title';
    var text = document.createElement('div');
    text.className = 'wb-dialog-text';
    text.textContent = '这套装扮里传过的图会一起删掉，删了就找不回来了。';
    if (title && title.parentNode) title.parentNode.insertBefore(text, title.nextSibling);
  }

  async function doDeleteOutfit(roleId, outfitId) {
    var store = getStore();
    var scene = getScene();
    if (!store || typeof store.deleteOutfit !== 'function') { closeDialog(); return; }
    try {
      await store.deleteOutfit(roleId, outfitId);
      if (scene && typeof scene.syncOutfitsFromMeta === 'function') scene.syncOutfitsFromMeta();
      closeDialog();
      render();
    } catch (e) {
      closeDialog();
    }
  }

  function handleManage() {
    var entry = roleEntry(currentRole);
    var defId = entry ? entry.defId : 'default';
    var outfitId = wornOf(currentRole, defId);
    close();
    try {
      global.dispatchEvent(new CustomEvent('room:request-character-settings', {
        detail: { role: currentRole, outfit: outfitId },
      }));
    } catch (e) { /* ignore */ }
  }

  // ---------------------------------------------------------------- 渲染

  function render() {
    if (!els) return;
    closeDialog();
    var pack = getPack();
    var body = els.body;
    body.innerHTML = '';
    if (!pack || !pack.roles) return;
    if (typeof getScene()?.syncOutfitsFromMeta === 'function') {
      try { getScene().syncOutfitsFromMeta(); } catch (e) { /* ignore */ }
    }
    ROLE_ORDER.forEach(function (roleId) {
      var entry = roleEntry(roleId);
      if (!entry) return;
      var worn = wornOf(roleId, entry.defId);
      var wornName = '';
      entry.list.forEach(function (o) { if (o.id === worn) wornName = o.name; });

      var sec = document.createElement('div');
      sec.className = 'wb-sec';
      sec.dataset.role = roleId;

      var head = document.createElement('div');
      head.className = 'wb-sec-head';
      var ico = document.createElement('span');
      ico.className = 'wb-ico';
      ico.innerHTML = svgIcon(roleId === 'owner' ? 'heart' : roleId === 'companion' ? 'star' : 'paw');
      var name = document.createElement('span');
      name.className = 'wb-sec-name';
      name.textContent = ROLE_TITLES[roleId] || roleId;
      var now = document.createElement('span');
      now.className = 'wb-sec-now';
      now.textContent = wornName ? ('穿着：' + wornName) : '';
      head.appendChild(ico);
      head.appendChild(name);
      head.appendChild(now);
      sec.appendChild(head);

      var grid = document.createElement('div');
      grid.className = 'wb-grid';

      entry.list.forEach(function (item) {
        var card = document.createElement('div');
        card.className = 'wb-card' + (item.id === worn ? ' worn' : '');
        card.dataset.role = roleId;
        card.dataset.outfit = item.id;
        card.setAttribute('role', 'button');
        card.tabIndex = 0;
        card.setAttribute('aria-label', (ROLE_TITLES[roleId] || roleId) + ' 的装扮 ' + item.name);

        var stage = document.createElement('div');
        stage.className = 'wb-stage';
        var src = previewSrc(roleId, item.id);
        if (src) {
          var img = document.createElement('img');
          img.src = src;
          img.alt = item.name;
          img.draggable = false;
          stage.appendChild(img);
        }
        card.appendChild(stage);

        var nm = document.createElement('div');
        nm.className = 'wb-name';
        nm.textContent = item.name;
        card.appendChild(nm);

        if (item.id === worn) {
          var badge = document.createElement('span');
          badge.className = 'wb-badge';
          badge.textContent = '穿着中';
          card.appendChild(badge);
        }

        if (item.id !== entry.defId) {
          var edit = document.createElement('button');
          edit.type = 'button';
          edit.className = 'wb-edit';
          edit.setAttribute('aria-label', '改名字或删除');
          edit.innerHTML = svgIcon('pencil');
          edit.addEventListener('click', function (e) {
            e.stopPropagation();
            e.preventDefault();
            openEditDialog(roleId, item.id);
          });
          card.appendChild(edit);
        }

        card.addEventListener('click', function () {
          wearOutfit(roleId, item.id);
        });
        card.addEventListener('keydown', function (e) {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            wearOutfit(roleId, item.id);
          }
        });
        grid.appendChild(card);
      });

      var add = document.createElement('div');
      add.className = 'wb-card-add';
      add.dataset.role = roleId;
      add.id = 'wb-add-' + roleId;
      add.setAttribute('role', 'button');
      add.tabIndex = 0;
      add.innerHTML = '<span class="wb-plus">＋</span><span class="wb-add-t">新建装扮</span><span class="wb-add-s">给它起个名字</span>';
      add.addEventListener('click', function () { openCreateDialog(roleId); });
      add.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openCreateDialog(roleId);
        }
      });
      grid.appendChild(add);

      sec.appendChild(grid);
      body.appendChild(sec);
    });
  }

  // ---------------------------------------------------------------- 开关

  function open() {
    if (!getPack()) return;
    ensureDom();
    closeDialog();
    els.root.hidden = false;
    render();
    els.panel.classList.remove('wb-anim');
    try { void els.panel.offsetWidth; } catch (e) { /* ignore */ }
    els.panel.classList.add('wb-anim');
  }

  function close() {
    if (!els) return;
    closeDialog();
    els.root.hidden = true;
  }

  function isOpen() {
    return !!(els && els.root && !els.root.hidden);
  }

  // ---------------------------------------------------------------- 事件

  global.addEventListener('room:open-panel', function (event) {
    var panel = event && event.detail && event.detail.panel;
    if (panel === 'wardrobe') open();
  });
  global.addEventListener('room:close-panel', function () { close(); });
  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape' && isOpen()) close();
  });

  global.RoomWardrobe = {
    open: open,
    close: close,
    isOpen: isOpen,
    render: render,
  };
})(window);
