import { RoomScene } from "./scenes/RoomScene.js?v=pose84";
import { RoomServiceClient } from "./RoomServiceClient.js?v=store10";

const Phaser = globalThis.Phaser;
const loading = document.getElementById("room-loading");
const status = document.getElementById("room-status");
const actions = document.getElementById("room-actions");
const buildToggle = document.getElementById("room-build-toggle");
const buildRefresh = document.getElementById("room-build-refresh");
const buildHint = document.getElementById("room-build-hint");
const cameraSlider = document.getElementById("room-camera-slider");
const cameraZoom = document.getElementById("room-camera-zoom");
const characterCards = document.getElementById("room-character-cards");
let engineSummary = "Phaser 4.2.1";
let latestCharacters = [];
let latestAuthorityState = null;
/**
 * 当前生效的两个角色名 (owner / companion)。
 *
 * ⚠️ 为什么单独记一份: 卡片上那两栏的名字, 权威是「宿主推来的 identity」和
 *    IndexedDB 里存的那份, 不是角色包里的种子名 ("Companion" / "糖糖")。
 *    而权威快照 (room:authority-state) 只在小屋启动时来一次 —— 之后没人再重画
 *    卡片, 名字就永远停在种子值上 (用户报: "男娃的名字一直是 Companion")。
 */
let latestIdentityNames = { owner: "", companion: "", pet: "" };
let noticeTimer = null;
let buildMode = false;
let serviceConnected = false;
let roomViewportSize = { width: 1280, height: 720 };
const roomService = new RoomServiceClient();
const RUNTIME_CONFIG_URLS = {
  // 2026-10-16: 新增影院电视贴图 v2-cinema-tv-back。贴图在 preload() 里从
  // manifest.textures 批量 load, manifest 本身不带 ?v 必须显式 bump, 否则刷新也拿不到新 key。
  // 2026-10-16 晚: 客厅新增 v2-kitchen-cabinet-back / v2-coffee-bar-back -> v=furniture4
  // 2026-10-29: 咖啡台换成用户新画的 L 形吧台 + 新增 v2-stool-back (三张吧凳) -> v=furniture5
  // 2026-10-30: 新增 v2-pet-zone-back (用户新画的「宠物区」整组: 帷幔圆床+花架+地毯) -> v=furniture6
  // 2026-10-30 晚: 宠物区原图抠干净黑点后重出贴图 (路径加 ?v=2) -> v=furniture7
  // 2026-10-31: 吧凳换成用户新画的「两张高背吧椅」(同路径换内容, stool 贴图加 ?v=1) -> v=furniture8
  // 2026-12-08: 浴室新增用户新画的「浴缸」(新目录 bathtub/back.png) -> v=furniture9
  // 2026-12-09: 浴室新增用户新画的「洗漱台 / 浴室地毯 / 装饰花盆」 -> v=furniture10
  // 2026-12-12: 大电视加一张全透明遮罩 (照沙发那张 invisible.png 的做法) -> v=furniture11
  // 2026-12-15: 书房新增用户自己画的「书桌」(点它跳图书馆沙盒) -> v=furniture12
  furnitureManifest: "room/assets/room-v2/config/furniture-manifest.json?v=furniture12",
  // 角色帧表缓存 ?v= 要跟 main.js 的 pose 号同步。改 character-pack.json (换动作贴图)
  // 时只 bump 这个号就够了, 不必再靠 Ctrl+Shift+R —— 否则改完看着"没反应"很难查。
  // 2026-10-13: 站姿/走路体型 ×0.85 (owner 360x570→306x485, companion 351x555→298x472) → v=pose17
  // 2026-10-27: 走路帧裁到每方向 3 帧 (两角色共 24 张), pack 里不再有 12 帧 → v=pose29
  // 2026-12-10: 新增「泡澡」动作 (bathe, 走 free 原图尺寸通道); owner=女娃 / companion=男娃 两张贴图 → v=pose32
  // 2026-12-12: 新增「宠物」角色 (渺渺) —— 16 张站走 + 7 张动作帧 -> v=pose35
  characterPack: "room/assets/room-v2/config/character-pack.json?v=pose40",
  // 2026-10-13: 沙发双人图 transform.y。⚠️ 方向坑: position.y + transform.y, 负数=往上飞。
  // -35 → -40 → -50 → -110 全是越改越高(错), 现在 -20。往下要往 0 / 正数走。
  // 2026-10-15: 双人睡觉图 scale 1 -> 1.15, transform.y 16 -> 71 (下移 55)。-> v=pose27
  // 2026-10-16: 新增 cinema-sofa 双人坐条目 (书房影院沙发, 沙发画在背景图里, 用全透明贴图顶交互)。-> v=pose28
  // 2026-12-10: 双人泡澡 GIF -> 3x3 spritesheet 动画条目 (bathtub/bathe) -> v=pose29
  // 2026-12-10: 双人泡澡 GIF -> 3x3 多帧大图条目 (bathtub/bathe); 帧在 RoomScene 里手动切 -> v=pose30
  // 2026-12-10: 双人泡澡 GIF -> 3x3 多帧大图条目 (bathtub/bathe), 走标准 spritesheet 动画 -> v=pose31
  // 2026-12-10: 双人泡澡 GIF -> 3x3 多帧大图条目 (bathtub/bathe), 走标准 spritesheet 动画; 缩到 0.8 -> v=pose32
  // 2026-12-10: 双人泡澡 GIF -> 3x3 多帧大图条目 (bathtub/bathe), 走标准 spritesheet 动画; 缩到 0.72 -> v=pose33
  actionPack: "room/assets/room-v2/config/action-pack.json?v=pose33",
  roomBundle: "room/data/bundle.json",
};
const ACTIVITY_LABELS = {
  idle: "空闲",
  moving: "走动中",
  sleep: "睡觉",
  rest: "休息中",
  sit: "坐着",
  work: "工作中",
  read: "看书",
  watch_tv: "看电视",
  sleep_together: "一起睡觉中",
  rest_together: "一起休息中",
  sit_together: "一起坐着",
  work_together: "一起工作中",
  read_together: "一起看书",
  scrubbing: "搓泡泡中",
  scrub: "搓泡泡中",
  cook: "做饭中",
};
const FURNITURE_LABELS = {
  bed: "床",
  sofa: "沙发",
  workstation: "双人工位",
  computer: "双人工位",
  television: "电视机",
  rug: "地毯",
  "coffee-table": "茶几",
  dresser: "斗柜",
  wardrobe: "衣柜",
  bookcase: "书架",
  "lounge-area": "休闲区",
  "bath-rug": "浴室地垫",
};
const INTERACTION_LABELS = {
  sleep: "睡觉",
  rest: "休息",
  sit: "坐下",
  sit_bar: "坐下",
  work: "工作",
  read: "看书",
  toggle_tv: "开关电视",
  bathe: "泡澡",
  scrub: "搓泡泡",
  cook: "做饭",
};
window.addEventListener("pointerdown", (pointerEvent) => {
  const actionButton = pointerEvent.target instanceof Element
    ? pointerEvent.target.closest(".room-action-button")
    : null;
  if (!actionButton || !actions?.contains(actionButton)) return;

  pointerEvent.preventDefault();
  pointerEvent.stopImmediatePropagation();
  const { furnitureId, interaction, actorId } = actionButton.dataset;
  if (!furnitureId || !interaction) return;

  //
  // 原因: 这条路径直接调 roomService.useFurniture() 走 REST, 【不经过】
  //   RoomScene.performInteraction(); 而收菜单的 closeFurnitureActions() 只在
  //   performInteraction 里调过。于是云端模式下菜单永远留着。
  // 这里点完先自己收掉(本地模式走 else 分支, performInteraction 也会收一次, 重复收无害)。
  actions.hidden = true;
  actions.replaceChildren();

  if (roomService.connected) {
    roomService.useFurniture(furnitureId, interaction, actorId || "owner").catch((error) => {
      window.dispatchEvent(new CustomEvent("room:notice", {
        detail: { message: error.message || "家具暂时不能使用" },
      }));
    });
  } else {
    window.dispatchEvent(new CustomEvent("room:interact", {
      detail: { furnitureId, interaction, actorId: actorId || "owner" },
    }));
  }
}, { capture: true });

function renderCharacterStatus() {
  if (!status) return;
  status.textContent = `${engineSummary} · ${serviceConnected ? "云端状态已连接" : "本地模式"}`;
}

function localActivity(character) {
  return {
    idle: "idle",
    walking: "moving",
    sleeping: "sleep",
    resting: "rest",
    scrubbing: "scrub",
    cooking: "cook",
    sitting: "sit",
    working: "work",
    reading: "read",
    watching_tv: "watch_tv",
  }[character.action] || character.action;
}

function renderCharacterCards(characters) {
  if (!characterCards) return;
  const byId = new Map((characters || []).map((character) => [character.id, character]));
  const authorityById = new Map(
    ((latestAuthorityState && latestAuthorityState.characters) || []).map((character) => [character.id, character])
  );
  for (const characterId of ["owner", "companion"]) {
    const card = characterCards.querySelector(`[data-character-card="${characterId}"]`);
    // 实时状态里没有这个角色 (它在别的房间) → 退回权威快照那份, 别让卡片空着
    const character = byId.get(characterId) || authorityById.get(characterId);
    if (!card || !character) continue;
    // 名字的优先级: 实时身份 > 快照里的名字 > 角色包种子名。
    // ⚠️ 实时身份必须排第一: 权威快照是启动时拍的, 里面装的是种子名 ("Companion")。
    const displayName = latestIdentityNames[characterId]
      || character.display_name
      || character.displayName
      || globalThis.ROOM_MCP_KIT_RUNTIME?.characterPack?.roles?.[characterId]?.displayName
      || characterId;
    const activity = character.activity || localActivity(character);
    const mood = character.mood;
    const activeFurniture = character.active_furniture_id;
    // 纯前端化 (2026-12-06): 本地权威快照里的 position 可能是 null
    // (这间房还没记过落点, 场景用种子位置) —— 直接读 .x 会让整个面板崩掉。
    const position = character.position ?? {};
    const location = activeFurniture
      ? FURNITURE_LABELS[activeFurniture] || activeFurniture
      : `位置 ${position.x ?? "?"}, ${position.y ?? "?"}`;
    card.querySelector("[data-character-activity]").textContent = ACTIVITY_LABELS[activity] || activity;
    card.querySelector("[data-character-location]").textContent = location;
    card.querySelector("[data-character-mood]").textContent = mood?.label
      ? `心情：${mood.label}`
      : "心情：未设置";
    card.querySelector("strong").textContent = displayName;
  }
}

function showReady(detail) {
  loading?.classList.add("is-ready");
  status?.classList.add("is-ready");
  engineSummary = `Phaser 4.2.1 · ${detail.renderer}`;
  // ⚠️ detail.width/height 是 Phaser 的【画布像素】—— 高 DPI 模式下 = CSS 尺寸 × dpr,
  // 而下面那些 HTML 按钮 (家具操作面板 / 退出键) 是按 CSS 像素摆的 → 这里换算回 CSS 尺寸。
  const pr = globalThis.ROOM_PIXEL_RATIO || 1;
  roomViewportSize = { width: detail.width / pr, height: detail.height / pr };
  renderCharacterStatus();
}

function setBuildMode(enabled) {
  buildMode = enabled;
  buildToggle?.setAttribute("aria-pressed", String(enabled));
  buildToggle?.classList.toggle("is-active", enabled);
  const label = buildToggle?.querySelector(".room-build-toggle-label");
  if (label) label.textContent = enabled ? "完成摆放" : "建造模式";
  if (buildRefresh) buildRefresh.hidden = !enabled;
  if (buildHint) buildHint.hidden = !enabled;
  if (enabled && actions) {
    actions.replaceChildren();
    actions.hidden = true;
  }
  window.dispatchEvent(new CustomEvent("room:build-mode", { detail: { enabled } }));
}

buildToggle?.addEventListener("click", () => setBuildMode(!buildMode));


cameraSlider?.addEventListener("input", () => {
  window.dispatchEvent(new CustomEvent("room:camera-x", {
    detail: { ratio: Number(cameraSlider.value) / 1000 },
  }));
});
buildRefresh?.addEventListener("click", () => {
  buildRefresh.disabled = true;
  buildRefresh.textContent = "刷新中…";
  window.dispatchEvent(new CustomEvent("room:refresh-layout"));
});
window.addEventListener("room:layout-refreshed", () => {
  if (!buildRefresh) return;
  buildRefresh.disabled = false;
  buildRefresh.textContent = "刷新房间";
});

window.addEventListener("room:ready", (event) => {
  showReady(event.detail);
}, { once: true });
window.addEventListener("room:state", (event) => {
  latestCharacters = event.detail.characters;
  clearTimeout(noticeTimer);
  renderCharacterStatus();
  // 【用户 2026-12-10】「这个更新状态」—— 卡片要跟着动作刷新。
  //   以前这里是 `if (!latestAuthorityState) renderCharacterCards(...)`:
  //   权威快照在小屋启动时就有了 → 这个条件永远为假 → 卡片只在启动时画一次,
  //   之后上床 / 坐下 / 换房都不刷新。
  //   实时状态 (RoomScene.publishState → actor.state) 字段跟快照一样;
  //   名字那栏 renderCharacterCards 里本来就是「实时身份优先」, 所以直接照实时状态重画。
  renderCharacterCards(latestCharacters);
});
window.addEventListener("room:authority-state", (event) => {
  latestAuthorityState = event.detail;
  renderCharacterCards(event.detail.characters);
});

/**
 * 身份变了 (宿主推来 identity / 小屋启动时从 IndexedDB 读到名字)
 * → 卡片上那两栏立刻重画。
 *
 * ⚠️ 不能指望 room:state 顺带刷: 那个事件只在【没有】权威快照时才重画卡片,
 *    而权威快照在小屋启动时就有了 —— 于是卡片永远停在种子名上。
 */
function refreshCharacterCardNames() {
  if (!characterCards) return;
  for (const characterId of ["owner", "companion"]) {
    const name = latestIdentityNames[characterId];
    if (!name) continue;
    const card = characterCards.querySelector(`[data-character-card="${characterId}"]`);
    const strong = card?.querySelector("strong");
    if (strong) strong.textContent = name;
  }
}

window.addEventListener("room:identity-change", (event) => {
  const detail = event.detail || {};
  latestIdentityNames.owner = String(detail.ownerName || "");
  latestIdentityNames.companion = String(detail.companionName || "");
  // 2026-12-13: 宠物也有自己的名字了 (以前它蹭 AI 角色的名字)
  latestIdentityNames.pet = String(detail.petName || "");
  refreshCharacterCardNames();
});
window.addEventListener("room:service", (event) => {
  serviceConnected = Boolean(event.detail.connected);
  window.dispatchEvent(new CustomEvent("room:remote-mode", {
    detail: { enabled: serviceConnected },
  }));
  renderCharacterStatus();
});
window.addEventListener("room:layout-snapshot", (event) => {
  // 纯前端化 (2026-11): 布局已经写进浏览器本地 (RoomScene.saveFurnitureLayout),
  // **不再**回传后端 —— 以前这一下是 PUT /layout, 写的是 SQLite。
  // 纯前端化 (2026-12-06): 后端整个没了, 这里连「留着备用」都不用留。
});
window.addEventListener("room:move-request", (event) => {
  if (!roomService.connected) return;
  roomService.moveOwner({ kind: "tile", ...event.detail.target }).catch((error) => {
    window.dispatchEvent(new CustomEvent("room:notice", {
      detail: { message: error.message || "这里暂时走不过去" },
    }));
  });
});
window.addEventListener("room:notice", (event) => {
  if (!status) return;
  clearTimeout(noticeTimer);
  status.textContent = event.detail.message;
  noticeTimer = setTimeout(renderCharacterStatus, 1400);
});
window.addEventListener("room:camera", (event) => {
  if (event.detail.viewportWidth && event.detail.viewportHeight) {
    // ⚠️ 高 DPI: viewportWidth/Height 是【画布像素】(= CSS 尺寸 × dpr),
    // 而这个值是拿去摆 HTML 按钮的 (CSS 像素) → 要换算回去。
    const pr = globalThis.ROOM_PIXEL_RATIO || 1;
    roomViewportSize = {
      width: event.detail.viewportWidth / pr,
      height: event.detail.viewportHeight / pr,
    };
  }
  if (cameraSlider && document.activeElement !== cameraSlider) {
    cameraSlider.value = String(Math.round(event.detail.ratio * 1000));
  }
  if (cameraZoom) {
    cameraZoom.textContent = `${Math.round((event.detail.zoomRatio ?? event.detail.zoom) * 100)}%`;
  }
});
window.addEventListener("room:interaction", (event) => {
  if (!actions) return;
  const furniture = event.detail.furniture;
  const anchor = event.detail.anchor;
  const viewport = event.detail.viewport ?? roomViewportSize;
  actions.replaceChildren();

  if (buildMode || !furniture) {
    actions.hidden = true;
    return;
  }

  for (const interaction of furniture.interactions) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "room-action-button";
    button.dataset.furnitureId = furniture.id;
    button.dataset.interaction = interaction;
    // 🔴 2026-12-10: 这个动作【由谁演】—— 按钮是【用户】点的, 所以优先派给
    //   用户自己的角色 (owner = 糖糖 = 女娃)。
    //   踩过的坑: 第一版写成「取槽位里的第一个角色」, 而浴缸槽位配的是 companion
    //   → 用户点一下泡澡, 把 AI 沈清越指挥进了浴缸 (用户原话: 「怎么我也能指挥男娃了」)。
    //   现在: 【任何一个】槽位允许 owner 就派 owner; 只有所有槽位都明确不收 owner 时,
    //   才退回第一个槽位里的第一个角色。
    //   AI 那条路 (RoomServiceClient 的 companion 控制层) 仍然可以让男娃自己泡澡。
    // 🔴 2026-12-11 修: 原来只看了 slots[0] 的 actorIds —— 床的 rest 槽位是
    //   [0]=restLeft(companion) [1]=restRight(owner), 于是用户点「休息」把男娃派上了床,
    //   女娃上不去 (用户原话: 「女娃上不了床了…现在只能睡觉了」)。
    //   改成先找【允许 owner 的那个槽位】, 找不到才退回老逻辑。
    const slots = furniture.interactionSlots?.[interaction] ?? [];
    const ownerSlot = slots.find((slot) => Array.isArray(slot.actorIds) && slot.actorIds.includes("owner"));
    const allowed = ownerSlot?.actorIds ?? slots[0]?.actorIds ?? [];
    button.dataset.actorId = ownerSlot ? "owner" : (allowed[0] ?? "owner");
    button.textContent = interaction === "toggle_tv"
      ? (furniture.textureState === "on" ? "关电视" : "开电视")
      : (INTERACTION_LABELS[interaction] ?? interaction);
    button.addEventListener("click", (clickEvent) => {
      clickEvent.preventDefault();
      clickEvent.stopPropagation();
    });
    actions.append(button);

  }

  if (anchor) {
    actions.style.left = `${anchor.x / viewport.width * 100}%`;
    actions.style.top = `${anchor.y / viewport.height * 100}%`;
  }
  actions.hidden = false;
});

if (!Phaser) {
  if (status) status.textContent = "Phaser 未能加载";
  if (loading) loading.textContent = "房间启动失败";
  throw new Error("Phaser 4.2.1 was not loaded before Room main.js");
}

async function loadRuntimeConfig() {
  const entries = await Promise.all(
    Object.entries(RUNTIME_CONFIG_URLS).map(async ([key, url]) => {
      const response = await fetch(url, { cache: "no-store" });
      if (!response.ok) throw new Error(`${url} returned ${response.status}`);
      return [key, await response.json()];
    }),
  );
  return Object.fromEntries(entries);
}

/**
 * 阶段 5: 创建一个绝对定位的 HTML 浮动按钮,固定在 .room-game-frame 左上角。
 * 用 HTML 而非 Phaser 渲染,因为:
 *   - setScrollFactor(0) 在 Phaser 4 不能真钉屏
 *   - cameras.main.ignore() 又会让 game object 完全不渲染
 *   - HTML 按钮用 CSS 定位,坐标直接对 canvas 容器,跟 camera / zoom 完全无关
 * 点击调 globalThis.__roomScene.switchRoom("home") — RoomScene.create() 暴露 scene 引用。
 * 显示/隐藏由 RoomScene.cleanupRoom (切回 home) / createExitHotspots (进非 home) 控制。 */
function createRoomExitButton() {
  if (document.getElementById("room-exit-btn")) return;
  const frame = document.querySelector(".room-game-frame");
  if (!frame) return;

  // .room-game-frame 必须 relative 定位,这里强行确认一下(index.html 默认就是 relative)
  const computed = window.getComputedStyle(frame);
  if (computed.position === "static") {
    frame.style.position = "relative";
  }

  const btn = document.createElement("button");
  btn.id = "room-exit-btn";
  btn.type = "button";
  btn.className = "room-exit-btn";
  btn.setAttribute("aria-label", "返回 home");
  btn.innerHTML = `
    <svg class="room-exit-btn-icon" viewBox="0 0 22 22" aria-hidden="true">
      <path d="M11 3 L4 10 L4 19 L18 19 L18 10 Z"
            fill="rgba(255,250,235,0.92)"
            stroke="rgba(80,60,40,0.88)" stroke-width="1"
            stroke-linejoin="round"/>
      <rect x="9" y="13" width="4" height="6" fill="rgba(80,60,40,0.88)"/>
    </svg>
    <span class="room-exit-btn-label">返回</span>
  `;
  btn.style.cssText = `
    position: absolute;
    top: 14px;
    left: 14px;
    z-index: 10;
    display: none;
    align-items: center;
    gap: 8px;
    padding: 8px 16px 8px 10px;
    border: 1px solid rgba(180,170,150,0.55);
    border-radius: 22px;
    background: rgba(255,250,235,0.88);
    color: rgba(80,60,40,0.92);
    font-family: ui-sans-serif, system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
    font-size: 15px;
    font-weight: 500;
    cursor: pointer;
    box-shadow: 0 2px 8px rgba(0,0,0,0.18);
    backdrop-filter: blur(6px);
    -webkit-backdrop-filter: blur(6px);
    transition: background 0.15s ease, transform 0.12s ease;
  `;
  btn.addEventListener("mouseenter", () => {
    btn.style.background = "rgba(255,250,235,1.0)";
    btn.style.transform = "scale(1.05)";
  });
  btn.addEventListener("mouseleave", () => {
    btn.style.background = "rgba(255,250,235,0.88)";
    btn.style.transform = "scale(1.0)";
  });
  btn.addEventListener("mousedown", () => {
    btn.style.transform = "scale(0.96)";
  });
  btn.addEventListener("mouseup", () => {
    btn.style.transform = "scale(1.05)";
  });
  btn.addEventListener("click", () => {
    // 返回客厅 = 糖糖本人回到 home, 必须先让 backend 更新 owner.current_room,
    // 否则新房间读不到 owner 就会显示成「糖糖不见了」。
    // 具体 owner 状态迁移逻辑在 RoomScene.returnOwnerToHome() 里,
    // 这里只做转发, 不重复实现。
    const scene = globalThis.__roomScene;
    if (scene && typeof scene.returnOwnerToHome === "function") {
      try {
        scene.returnOwnerToHome();
      } catch (error) {
        console.error("Failed to exit to home", error);
      }
      return;
    }
    // 兼容: scene 还没就绪时退回旧的纯切房行为
    if (scene && typeof scene.switchRoom === "function") {
      try {
        scene.switchRoom("home");
      } catch (error) {
        console.error("Failed to exit to home", error);
      }
    }
  });

  // 内嵌 SVG 样式
  const style = document.createElement("style");
  style.textContent = `
    .room-exit-btn-icon {
      width: 20px;
      height: 20px;
      flex-shrink: 0;
    }
    .room-exit-btn-label {
      line-height: 1;
    }
  `;
  document.head.appendChild(style);

  frame.appendChild(btn);
}

async function startRoom() {
  createRoomExitButton();
  globalThis.ROOM_MCP_KIT_RUNTIME = await loadRuntimeConfig();
  // 2026-12-07: 用户自己上传的人物素材。
  // 宿主 (330) 的「我的人物」设置页把图压缩好存进 IndexedDB (RoomCharacterDB),
  // 小屋跟宿主同源 → 直接读。在建场景【之前】套到角色包上:
  // 凡是用户换过的贴图 → 换成 blob: URL, 角色名也换成用户设的。
  // RoomScene 一个字都不用改 —— 它只是 this.load.image(key, path), path 换成 blob: 照常加载。
  if (globalThis.RoomCharacterStore && typeof globalThis.RoomCharacterStore.apply === 'function') {
    try {
      await globalThis.RoomCharacterStore.apply(globalThis.ROOM_MCP_KIT_RUNTIME);
      // 建角色之前把名字塞进 state (角色名来自共用的种子文件, 只能在这儿改)
      globalThis.RoomCharacterStore.installNameHook(RoomScene);
    } catch (error) {
      console.warn('[room-char] 套用用户人物素材失败, 这次用内置的', error);
    }
  }
  // ─────────────────────────────────────────────────────────────
  // 2026-12-10: 按【屏幕真实像素】渲染 (高 DPI) —— 别退回 RESIZE 模式。
  //
  //   症状 (用户原话): 「娃头上气泡字体很模糊, 整个这个小屋还有像素化效果吗」
  //
  //   先分清两件事:
  //     · 像素化 —— 早就没了。2026-10-12 就把 pixelArt/antialias/roundPixels 全关了。
  //     · 模糊 —— 这是另一回事, 真凶是【画布没按屏幕像素渲染】。
  //
  //   Phaser 4 的 ScaleManager 在 RESIZE 模式下是这么写的:
  //       canvas.width  = 父容器的【CSS 宽度】;      // 一个 DPR 都不乘
  //       canvas.height = 父容器的【CSS 高度】;
  //   所以手机 (DPR=3) 上, 浏览器是把 398×630 的画布拉伸成 1194×1890 显示的 → 整屏都软。
  //   气泡文字最惨: 它是 Phaser 现场栅格化的 26px 纹理, 被相机缩到 14.7 个画布像素,
  //   笔画细节当场被抹掉 —— 贴图源分辨率高所以看着不糊, 只有字糊 (跟用户观察到的一致)。
  //   ⚠️ 只给文字加 setResolution 治不了根 (实测): 画布上那 14.7 个像素能承载的信息就那么多,
  //      再高的纹理分辨率也换不回信息量。
  //
  //   改法: 换 EXPAND 模式, 它的 config 尺寸按 dpr 放大后正好给出:
  //       canvas.width  = config.width  (父容器 CSS × dpr)  → backing 是物理像素
  //       canvas.style  = displaySize   (父容器 CSS)         → 布局一点不动
  //   而且 RoomScene 的取景规则是 cameraBaseZoomFor = 画布宽 ÷ 864,
  //   画布宽 ×dpr → zoom 自动 ×dpr → 看到的世界范围不变 → 【构图一点不动】。
  //
  //   ⚠️ dpr 上限取 3 —— 4x 屏的 backing 会到 16 倍像素量, 手机扛不住。
  const gameParent = document.getElementById("room-game");
  const pixelRatio = Math.min(Math.max(Number(window.devicePixelRatio) || 1, 1), 3);
  globalThis.ROOM_PIXEL_RATIO = pixelRatio;
  const parentRect = gameParent ? gameParent.getBoundingClientRect() : null;
  const renderWidth = Math.max(1, Math.round((parentRect?.width || 398) * pixelRatio));
  const renderHeight = Math.max(1, Math.round((parentRect?.height || 630) * pixelRatio));

  const game = new Phaser.Game({
    type: Phaser.AUTO,
    parent: "room-game",
    width: renderWidth,
    height: renderHeight,
    backgroundColor: "#edc59f",
    // 2026-10-12: 像素风全关。原来 pixelArt/antialias:false/roundPixels:true
    // 把全局默认贴图过滤设成最近邻并强制整数像素, 手绘的家具图缩放时细节被大量丢弃。
    // 备份见 main.js.bak_nopixel, 想恢复把那 6 行改回去即可。
    pixelArt: false,
    antialias: true,
    roundPixels: false,
    render: {
      antialias: true,
      pixelArt: false,
      roundPixels: false,
      // 🔴 2026-12-11: 保留绘制缓冲 —— 不然宿主抓不到屋里的画面。
      //   Phaser.AUTO 在手机上会选 WebGL, 而 WebGL canvas 默认【不保留】绘制缓冲:
      //   直接 toDataURL() 抓出来是一张全白图。
      //   打开这个之后, 宿主才能 drawImage(canvas) 再 toDataURL 拿到真实画面。
      //   代价: 这块缓冲浏览器不能随手丢掉 (内存略增) —— 对这个小场景可以接受。
      preserveDrawingBuffer: true,
    },
    scale: {
      // 🔴 2026-12-10: RESIZE → EXPAND。RESIZE 下 canvas.width 恒等于父容器 CSS 宽度,
      //    一个 DPR 都不乘 → 高分屏上整屏被拉伸变软。EXPAND 才是高 DPI 该用的模式。
      mode: Phaser.Scale.EXPAND,
    },
    input: {
      activePointers: 3,
    },
    physics: {
      default: "arcade",
      arcade: {
        gravity: { x: 0, y: 0 },
        debug: false,
      },
    },
    scene: [RoomScene],
  });
  globalThis.__roomGame = game;

  /**
   * 抓一帧屋里的画面 —— 给 330 那边的主 API 【真的看到】屋里的样子。
   *
   * 🔴 2026-12-11 用户原话:
   *   「主聊天那套通过别的模型识图的方式也不会好, 主API还是只能看到文字描述,
   *     我其实是想让他自己看到图」
   *   → 所以这条路【不发像素给别的模型】, 直接把小屋这一帧塞进主 API 的请求里。
   *
   * 【为什么缩到 maxSize (默认 512)】
   *   主 API 按 token 收费, 图越大越贵; 屋里要看的只是「谁在哪、什么氛围」,
   *   512px 足够看清。原始 canvas 是 CSS×dpr (手机上可能 1194×1890), 直接发太贵。
   * 【为什么用 jpeg】
   *   png 体积大 5~10 倍; jpeg 0.55 肉眼看不出差别, 但体积小一个量级。
   */
  /**
   * 「在屋里调」(2026-12-14 重做): 宿主让小屋把【那一张图】贴出来, 等用户调完。
   *
   * 【为什么在这儿等】
   *   调整是【人机交互】—— 用户要拖半天, 所以不能立刻回包,
   *   得等他点【完成】/【取消】。
   *
   * 【活儿谁干】room/room-char-adjust.js —— 一个浮在画面上的 DOM 图层,
   *   照抄家庭影院 (modules/cinema-room.js) 那套: 单指拖动 (pointer) +
   *   双指捏合 (touch) 两路并存, 再加一条缩放滑条。
   *   场景那边 (RoomScene) 只提供「这张图该多大 / 该贴哪 / 调完怎么套回去」。
   */
  globalThis.__roomCharAdjust = function (cmd) {
    var adjust = globalThis.RoomCharAdjust;
    if (!adjust || typeof adjust.start !== 'function') {
      return Promise.resolve({ ok: false, error: 'char_adjust_unsupported' });
    }
    // 2026-12-16: 先把小屋切到【那件家具所在的房间】——
    //   动作图/双人图的位置是家具定的, 不在那间房时预览只能摆个替身,
    //   用户拖出来的偏移就是盲调 (用户原话「浴室泡澡它没趴对地方, 我想换换又不能拖」)。
    var scene = globalThis.__roomScene;
    var prep = (scene && typeof scene.prepareCharAdjustRoom === 'function')
      ? scene.prepareCharAdjustRoom({
        role: cmd && cmd.role,
        path: cmd && cmd.path,
        pose: (cmd && cmd.pose) || null,
      })
      : Promise.resolve(null);
    return Promise.resolve(prep)
      .catch(function () { return null; })
      .then(function () {
        return Promise.resolve(adjust.start({
          role: cmd && cmd.role,
          path: cmd && cmd.path,
          pose: (cmd && cmd.pose) || null,
          label: (cmd && cmd.label) || '',
        }));
      })
      .then(function (r) {
        return r && r.ok ? r : { ok: false, error: (r && r.error) || 'char_adjust_failed' };
      });
  };

  /**
   * 整组同步 (2026-12-15): 一次套上【好几张图】的新大小。
   *
   * 「在屋里调」一张张调太累 —— 用户原话「我只缩放一个图, 全部图都能一起缩小吗」。
   * 素材页勾一组 → 「按调过的那张」→ 宿主把新倍数一次性发过来, 这里套到场景里。
   */
  globalThis.__roomCharApply = function (cmd) {
    var scene = globalThis.__roomScene;
    if (!scene || typeof scene.applyCharLayouts !== 'function') {
      return Promise.resolve({ ok: false, error: 'char_apply_unsupported' });
    }
    try {
      var count = scene.applyCharLayouts((cmd && cmd.layouts) || []);
      return Promise.resolve({ ok: true, count: count });
    } catch (error) {
      return Promise.resolve({ ok: false, error: String((error && error.message) || error) });
    }
  };

  globalThis.__roomCaptureFrame = function (options) {
    var opts = options || {};
    var maxSize = Number(opts.maxSize) > 0 ? Number(opts.maxSize) : 512;
    var quality = typeof opts.quality === 'number'
      ? Math.min(Math.max(opts.quality, 0.1), 0.95)
      : 0.55;
    try {
      var canvas = (globalThis.__roomGame && globalThis.__roomGame.canvas)
        || document.querySelector('#room-game canvas')
        || document.querySelector('canvas');
      if (!canvas) return { ok: false, error: 'no_canvas' };
      var w = canvas.width || 0;
      var h = canvas.height || 0;
      if (!w || !h) return { ok: false, error: 'canvas_empty' };
      var scale = Math.min(1, maxSize / Math.max(w, h));
      var out = document.createElement('canvas');
      out.width = Math.max(1, Math.round(w * scale));
      out.height = Math.max(1, Math.round(h * scale));
      var ctx = out.getContext('2d');
      if (!ctx) return { ok: false, error: 'no_2d_ctx' };
      ctx.drawImage(canvas, 0, 0, out.width, out.height);
      var url = out.toDataURL('image/jpeg', quality);
      if (!url || url.length < 128) return { ok: false, error: 'capture_failed' };
      return { ok: true, url: url, width: out.width, height: out.height, bytes: url.length };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  };

  // 父容器尺寸变了 (旋转 / 窗口缩放 / 键盘弹出) → EXPAND 的基准尺寸要跟着更新成
  // 新的 CSS 尺寸 × dpr, 否则 backing 和 CSS 的比例对不上, 画面会被拉变形。
  if (gameParent && typeof ResizeObserver === "function") {
    const syncRenderSize = () => {
      const rect = gameParent.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const w = Math.round(rect.width * pixelRatio);
      const h = Math.round(rect.height * pixelRatio);
      if (game.config.width === w && game.config.height === h) return;
      game.config.width = w;
      game.config.height = h;
      game.scale.refresh();
    };
    const observer = new ResizeObserver(syncRenderSize);
    observer.observe(gameParent);
  }
}

startRoom().catch((error) => {
  if (status) status.textContent = "房间配置加载失败";
  if (loading) loading.textContent = "房间启动失败";
  console.error(error);
});

window.addEventListener("room:ready", async () => {
  // 纯前端化 (2026-12-06): 连的是**本地状态仓库**, 没有后端要同步。
  // 以前这里是「revision===0 时把本地布局回传后端」的一次性补齐,
  // 现在布局本来就只存在浏览器本地 (RoomScene.saveFurnitureLayout),
  // 回传是多余的。
  await roomService.connect();
  applyDemoParam();
}, { once: true });
window.addEventListener("pagehide", () => roomService.close(), { once: true });

/**
 * 🔧 调试用 URL 参数 (2026-12-11): ?demo=scrub-duo
 *
 *   让**两个娃一起**坐上浴室的小板凳搓泡泡 —— 用来给人看「双人同框」的效果。
 *
 *   为什么需要它: 菜单里每个 interaction 只出一个按钮, 而且按设计派给**用户自己**
 *   (owner = 糖糖); 男娃那条路要走 AI (宿主下发指令), 沙盒独立打开时没有宿主,
 *   所以在沙盒里没法手动让男娃也坐上去。
 *
 *   跟 ?hideFurniture=1 同一性质: 只影响演示, 不改任何产品语义。
 *   目前只认 scrub-duo 一个值。
 */
function applyDemoParam() {
  const demo = new URLSearchParams(window.location.search).get("demo");
  if (demo !== "scrub-duo" && demo !== "pet-bathe" && demo !== "pet-scrub") return;
  const scene = globalThis.__roomScene;
  if (!scene) return;
  const dispatch = () => {
    // 2026-12-16: 宠物用自己那张图泡澡/搓澡 (之前它没有这两张图, 引擎退到「坐」图)。
    //   只让【猫】上 —— 用户要看的是猫泡澡, 不是人的。
    //   猫可能在别的房间 (它的权威记录在那儿) → 场景里根本没有这个 actor,
    //   performInteraction 会直接 return false → 先把它送到浴室。
    if (demo === "pet-bathe" || demo === "pet-scrub") {
      const target = demo === "pet-bathe"
        ? { furnitureId: "bathroom-bathtub-1", interaction: "bathe" }
        : { furnitureId: "bathroom-bath-rug-1", interaction: "scrub" };
      const client = globalThis.__roomServiceClient;
      const sendPet = () => {
        scene.performInteraction({ ...target, actorId: "pet" });
      };
      if (client && typeof client.travelPet === "function") {
        Promise.resolve(client.travelPet("bathroom"))
          .catch(() => {})
          .then(() => { window.setTimeout(sendPet, 1500); });
        return;
      }
      window.setTimeout(sendPet, 1500);
      return;
    }
    scene.performInteraction({
      furnitureId: "bathroom-bath-rug-1", interaction: "scrub", actorId: "owner",
    });
    window.setTimeout(() => {
      scene.performInteraction({
        furnitureId: "bathroom-bath-rug-1", interaction: "scrub", actorId: "companion",
      });
    }, 1500);
  };
  if (scene.currentRoomId !== "bathroom") {
    window.roomDebug.switchRoom("bathroom");
    window.setTimeout(dispatch, 4500);
    return;
  }
  window.setTimeout(dispatch, 600);
}
