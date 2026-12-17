const Phaser = globalThis.Phaser;

const TILE_SIZE = 16;
const WORLD_WIDTH = 1600;
const WORLD_HEIGHT = 1600;
// 🔴 2026-10-13 取景基准 —— 唯一视口常量。
// 取代旧的 VIEWPORT_WIDTH=1280 / VIEWPORT_HEIGHT=720 / MOBILE_VIEWPORT_WORLD_WIDTH=720 三件套:
//   旧的三件套按「桌面 1280 / 手机竖屏 720」分叉成两套设备规则, 而且书房改成 9:16 竖版后
//   哪个都对不上。规则现在只有一条 —— **一片视口 = 864 世界单位宽**, 与房间、与设备都无关。
//   推导见 cameraBaseZoomFor 里的完整说明。
const PWA_VIEWPORT_WORLD_WIDTH = 864;
// 🔴 2026-10-13 PWA 视口高度基准。
// 手机房间框约 378×573 (topbar + 相机条 + 人物卡 + 状态栏把上下占掉了), 所以
//   视口世界高 = 864 × 573/378 ≈ 1310。
// 世界高度不足 1310 的房间 (bedroom/bathroom 都是 1000) 会在下面 createRoomFloorPad()
// 用自己的地板往下补到这条线; 够高的 (书房 1536 / 客厅 1600 / 花园 1600) 不补。
// ⚠️ 1310 是按上面那个**估算的**框推的, 真机 PWA 接进来后要按实测框宽高重算。
const PWA_VIEWPORT_WORLD_HEIGHT = 1310;
const MIN_CAMERA_ZOOM_RATIO = 0.8;
const MAX_CAMERA_ZOOM_RATIO = 1.6;
const INITIAL_CAMERA_ZOOM_RATIO = 1;  // 阶段 8 (2026-09-23): 用户明确要求不缩房间比例 — 视野外 hotspot 由用户手动拖相机过去点即可,默认不需要"第一眼看到全部"。
const CAMERA_DRAG_THRESHOLD = 12;
// 步速**必须和后端 core.py 的 step_seconds 保持一致** (step_seconds = TILE_SIZE / WALK_SPEED)。
// 两边不一致时前端会先到或后到, 权威快照的 applyAuthorityCharacter 就会把精灵
// setPosition 硬拽回后端位置 —— 表现成「瞬移 + 一次走不到点击的地方」。
// 192 -> 128: 12 格/秒 降到 8 格/秒, 走路节奏慢一档。
const WALK_SPEED = 128;
const WORK_FRAME_MS = 330;
const ROOM_LAYOUT_STORAGE_KEY_PREFIX = "room-mcp-kit:layout:";
// 纯前端化 (2026-11): 「编辑数据」单独一个键 —— 摆位槽位 + 建造模式新增的家具实例。
// 以前这两类都写后端 SQLite, 于是「加一件家具 / 调一次大小」必须停服 → 写库 → 重启。
// 现在只写浏览器本地: 刷新即恢复, 后端完全不参与编辑。
const ROOM_EDIT_STORAGE_KEY_PREFIX = "room-mcp-kit:edit:";

// 阶段 3: 多房间尺寸 + 背景 — 仅覆盖 bedroom/study/bathroom 三个新房间。
// home 保留 WORLD_WIDTH/WORLD_HEIGHT=1600 不变(原有墙图 + 相机 bounds 不动)。
// 阶段 7: bedroom/study world 尺寸按背景图比例 + 锁定现有 height 算出 (background.png 比例是唯一输入,canvas 不参与)。
//   bedroom:  1000 × (1184/880) = 1345.45 → 1345 (height 1000 锁定)
//   study:    影院房间 (2026-10-13)。原手绘书房背景对面是窗, 无法挂电视, 整间作废。
//             改用 330 影院同款图 cinema-room-bg.webp (1080×1920, 9:16 竖版):
//             864/1536 = 0.5625 = 正好 9:16, 且 1080/864 = 1920/1536 = 0.8 (cover 缩放两边相等,
//             offset 0,0 不裁不压)。864/16=54、1536/16=96 都是整数格, 不留半格碰撞。
//   bathroom: 1000 × (1374/1145) = 1200.00 → 1200 (height 1000 锁定,之前已是)
//   home:     不动 (1620 墙图 + 特殊 camera bounds 保留)。
const ROOM_DIMENSIONS = {
  // worldTop = 相机能拖到的**最上边**, 也是「画面真正画出来」的顶边。
  //
  // 🔴 2026-10-13 之前所有房间一律 bounds=(0,0,W,H), 结果客厅拉到顶会露出一条黄边。
  // 原因在素材本身: home 的墙体贴图 wall-3door.png 是 1606×941 RGBA, 画只落在源图
  // 第 236~650 行, 上面 236 行全透明。贴图按 setDisplaySize(1600, 937) 画在 y=-10,
  // scaleY = 937/941 = 0.995749, 所以:
  //   alpha 包围盒顶 236 行 -> world 225.0, 但那行只有 0.12% 的像素有 alpha
  //   237 行 17% / 238~244 行 55~63% (半透明的顶部线条, 铺不满整宽)
  //   **246 行起整行不透明** (只余 x=0~2 的贴图左边缘) -> world 234.95
  // 地板 room-floor.jpg 从 y=619 铺到 1600, 与墙底 (world 637) 接得上。
  // 于是 world y ∈ [0, 235) 没有任何实心画面, 相机却能拖进去 -> 只剩清屏底色 #edc59f。
  //
  // ⚠️ worldTop 必须取 **246 行**那个值 (235), 不能照着 alpha 包围盒的 236 行算成 225:
  //    225 会把上面那几行半透明的顶部线条一起纳入视野, 顶上就成了一条麻点细线。
  //
  // 这个数不是猜的: 上面是逐行统计 alpha 覆盖率量出来的; 项目里原来那条被删掉的
  // home 特例 setBounds(0, 225, 1600, 1375) 也是同一个位置 —— 当初作者量的就是这里,
  // 2026-10-13 「统一 bounds」时把它当成冗余删掉, 顺手把这个缺口放了回来。
  //
  // 规则本身仍然统一: 「相机 bounds == 画面真正画出来的范围」。其余房间的背景图是
  // cover 铺满整个房间矩形的, 顶边本来就是 0, 所以只有 home 需要显式给值。
  home:     { width: 1600, height: 1600, worldTop: 235 },
  bedroom:  { width: 1345, height: 1000 },
  study:    { width:  864, height: 1536 },
  bathroom: { width: 1200, height: 1000 },
  garden:   { width: 2000, height: 1600 },
};
// 背景图原始像素尺寸,用于 cover-mode 计算 (保持比例不拉伸,可能裁切一边)。
// garden 是唯一双层 (ground + wall),其他房间单层,schema 不一致。
const ROOM_BACKGROUND_IMAGES = {
  bedroom:  { imgWidth: 1184, imgHeight:  880, textureKey: "bg-bedroom",  path: "room/assets/rooms/bedroom/background.png?v=1",
              // floorPad: 从背景图底部切一块纯地板, 铺到 PWA_VIEWPORT_WORLD_HEIGHT (见 createRoomFloorPad)
              floorPad: { srcY: 700, srcH: 180, worldY: 1000, worldH: 205 } },
  study:    { imgWidth: 1080, imgHeight: 1920, textureKey: "bg-study",    path: "room/assets/rooms/study/cinema-room-bg.webp?v=1" },
  bathroom: { imgWidth: 1374, imgHeight: 1145, textureKey: "bg-bathroom", path: "room/assets/rooms/bathroom/background.png?v=2",
              floorPad: { srcY: 790, srcH: 355, worldY: 1000, worldH: 310 } },
  garden:   {
    ground: { imgWidth: 2000, imgHeight: 1600, textureKey: "bg-garden-ground", path: "room/assets/rooms/garden/ground.png?v=1" },
    wall:   { imgWidth: 2000, imgHeight:  880, textureKey: "bg-garden-wall",   path: "room/assets/rooms/garden/wall.png?v=1" },
  },
};

// 阶段 4: home 门热点 — 仅在 home 渲染,精确覆盖三扇门的实际像素区域 (基于 wall-3door.png 像素扫描)。
// PNG 扫描 (RGB max < 200, 不透明) 得到 3 扇门的 x bbox:
//   左门 PNG x[85, 253]  (w 168), 中门 PNG x[404, 540] (w 137), 右门 PNG x[687, 827] (w 141)
// 共享 PNG y[245, 636]。displaySize 1600×937 + setPosition(0, -10) → 世界坐标 × (1600/1606) ≈ 原始 PNG,
// y = (png_y / 941) * 937 - 10 ≈ png_y - 11 → 世界 y[234, 625]。
// 严格门位映射: 左=bathroom, 中=study, 右=bedroom。
// 阶段 9 (2026-09-23): 门 hotspot 数据源改读 initialState.doors。
// 阶段 10 (2026-09-23): door schema 加 hotspot 字段,与 approach 分离 —
//   approach 仍只用于 AI/backend 寻路 (Phase 9 验证通过),hotspot 只用于前端 Phaser Zone 位置。
// 反向房 (bedroom/study/bathroom/garden → home) 的 door 当前不填 hotspot 字段,
// createDoorHotspots() 会 skip 这些 door,反向房用户入口走 HTML 浮动按钮 (createExitHotspots)。
//
// Phase 4 / Phase 8 原始 hotspot 坐标 (home,基于 wall-3door.png 像素扫描):
//  - home-bathroom-door: hotspot {x:80, y:230, w:180, h:400} — 中心 (170, 430)
//  - home-study-door:    hotspot {x:397, y:230, w:148, h:400} — 中心 (471, 430)
//  - home-bedroom-door:  hotspot {x:680, y:230, w:150, h:400} — 中心 (755, 430)
//  - home-garden-door:   hotspot {x:1534, y:265, w:51, h:354} — 中心 (1559.5, 442)
const HOME_DOOR_HOTSPOTS = null;
// 阶段 5: 房间 → home 出口热点 — 仅在 bedroom/study/bathroom 渲染。
// 按钮固定在屏幕左上角 (setScrollFactor(0) + 屏幕坐标 (54, 54)),
// 用 SVG 渲染的圆形 home 按钮,统一外观,跟具体房间尺寸无关。
// (具体坐标在 createExitHotspots 里硬编码,不再需要房间级 hotspot 配置。)
const DIRECTIONS = ["down", "left", "up", "right"];
// 走路帧「有哪些」以 character-pack.json 为准
// (roles.<role>.outfits.<outfit>.frames.walk.<direction> 的键),
// preload / configureCharacterTextures 按 pack 的键加载 —— 不再有一份写死的帧号表。
// 2026-10-27 用户拍板: 素材只保留实际会播的帧, 现在每方向就 3 张 (两角色共 24 张)。
//
// 下面 WALK_PLAY_SEQUENCE_BY_ROLE 管的是「播放顺序」, 见下方注释。

// 实际播放哪 3 帧 = 按角色 + 按方向各配一套 (2026-10-11 用户逐方向挑的)。
// 每组三帧分别是: 起始接触 / 中间(迈另一只脚 + 摆另一只手) / 回到接触。
// 中间帧选错会让步伐像原地蹭, 这是之前 6 帧方案不自然的原因。
// 起始帧一律用 11 —— 原来的 0 帧当初是从另一个视频里抽的,
// 和其余帧不是同一批素材(糖糖右侧尤其明显: 站立帧与行走帧头发深浅不一致),
// 换成同源的 11 帧后整组 3 帧出自同一次抽帧。
const WALK_PLAY_SEQUENCE_BY_ROLE = {
  owner: {
    down: ["11", "2", "4"],
    up: ["11", "1", "3"],
    left: ["11", "5", "10"],
    right: ["11", "3", "8"],
  },
  companion: {
    down: ["11", "5", "10"],
    up: ["11", "2", "7"],
    left: ["11", "2", "4"],
    right: ["11", "2", "4"],
  },
  // 2026-12-12: 宠物「渺渺」—— 走路帧是用户自己画的, 每方向 3 帧,
  //   帧号跟人 (11/2/4 那一套) 完全不同, 所以要单独登记一遍播放顺序。
  pet: {
    down: ["1", "2", "3"],
    up: ["1", "2", "3"],
    left: ["1", "2", "3"],
    right: ["1", "2", "3"],
  },
};
const WALK_FRAME_MS = 180;  // 3 帧 x 180ms = 540ms 一个步态循环(与早期 3 帧版同速)
// 走路帧在素材里画得比 idle 矮一截 (实测内容高度: 糖糖 idle 240 / walk 220, 屌哥 252 / 232),
// 但**脚的位置一致**(都在画布底往上 8px) —— 只是头顶低 20px, 直接换贴图会看出"走着走着人矮了"。
// 精灵锚点是 setOrigin(0.5, 1) 脚底, 所以走路时把 displaySize 放大, 脚不动、头顶自动补齐。
const WALK_DISPLAY_SCALE = 1.09;
// 🔴 2026-10-12 用户要求: 同一个 displaySize 在不同房间观感不一样。
//   home 背景是 1600×1600、家具按那个比例画; bedroom 是 1200×1000 ——
//   女娃的站姿在客厅显得偏大。这里按【房间 × 角色】微调站姿体型 (缺省 1)。
//   ⚠️ 只影响站姿/走路 (走路的补偿倍率跟着这个基准走); 坐姿由家具槽位的 scale 控制,
//      两者互不干扰。
const ROOM_CHARACTER_SCALE = {
  // 🔴 2026-10-13 清空为 {} —— 取景改成房间无关的常量视口后 (见 cameraBaseZoomFor),
  //   任何「按房间微调体型」的系数都会在 PWA 上变成角色大小不一。
  //   原先这里是 home: { owner: 0.9 } (2026-10-12 因「女娃在客厅显得偏大」加的),
  //   它让女娃在客厅是 288 世界像素、别的房间 320 —— 同一块 PWA 屏上差 10%。
  //   房间与家具的比例要调, 应该改背景图或改家具贴图, 不该拿角色体型去凑。
};
const CHARACTER_FRAME_WIDTH = 192;
const CHARACTER_FRAME_HEIGHT = 304;
const CHARACTER_FOOT_WIDTH = 12;
const CHARACTER_FOOT_HEIGHT = 6;
// ─────────────────────────────────────────────────────────────
// 头顶气泡 (speech bubble) —— 粉白相间
// 2026-12-07
//
// 330 那边的 AI 在小屋里说话时, 头顶冒一个气泡。
// 配色走「粉白相间」: 纯白上半 + 淡粉下半 叠出竖向过渡, 外加粉描边 + 深玫红字。
// 气泡用【世界坐标】尺寸 (跟角色帧 304px 同量级), 相机缩放时气泡跟人一起缩放,
// 不会出现"字巨大人很小"。
// ─────────────────────────────────────────────────────────────
const SPEECH_BUBBLE = {
  fillTop: 0xffffff,      // 上半: 纯白
  fillBottom: 0xffe0ee,   // 下半: 淡粉
  border: 0xff8fbc,       // 描边: 粉
  text: "#5a5358",        // 字: 深灰 (带一点点粉紫调, 跟粉白底协调, 比玫红耐看)
  shadow: 0x9c5f7d,       // 影子: 灰粉
  radius: 16,
  padX: 18,
  padY: 12,
  fontSize: 26,
  maxTextWidth: 300,
  tailSize: 15,
  lifeMs: 4500,
  fadeMs: 420,
  depth: 5001,
};

// ─────────────────────────────────────────────────────────────
// 宠物名气泡 (2026-12-12)
// 渺渺的心里话从主聊天框搬进小屋以后, 造型跟着以前那只桌宠气泡走:
//   奶油白药丸 + 细棕边 + 宠物名在前 (跟聊天框里 .pet-say-name 一个颜色),
//   不是男娃那种粉白相间的大气泡。
//   抄的是 css/pet-nest.css 里 #pn-desktop-pet-bubble 的那几个值。
// ─────────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────
// 渺渺【对话】气泡 (2026-12-12)
// 用户原话: 「渺渺回话就在头上出一个淡黄白相间的气泡,
//   样式类似于小人的样式, 就颜色不一样, 字体颜色一样」
// → 几何/字号/停留时间全部沿用 SPEECH_BUBBLE (小人那套) 一个字不改,
//   只把 白→粉 换成 白→淡黄, 描边换金黄; 字色跟小人一样 (#5a5358)。
// ─────────────────────────────────────────────────────────────
const PET_CHAT_BUBBLE = Object.assign({}, SPEECH_BUBBLE, {
  fillBottom: 0xfff3c4,   // 下半: 淡黄
  border: 0xf2c94c,       // 描边: 金黄
  shadow: 0xb08d3a,       // 影子: 暗金
});

const PET_BUBBLE = {
  fill: 0xfffdf8,          // 背景: #fffdf8
  border: 0x7a623e,        // 描边: rgba(122,98,62,.28) 的实心版
  nameColor: "#a9762f",    // 宠物名: 跟聊天框的 .pet-say-name 同色
  text: "#5a4f3d",         // 正文: 跟桌宠气泡同色
  shadow: 0x583e20,        // 影子
  radius: 999,             // 药丸形 (桌面气泡是 border-radius: 999px)
  padX: 18,
  padY: 10,
  fontSize: 19,
  maxTextWidth: 230,
  tailSize: 12,
  lifeMs: 6000,
  fadeMs: 420,
  depth: 5002,
};

/**
 * 气泡字号: 字越多越小。
 *
 * 2026-12-08: 屋里不再有消息面板, 聊天内容全靠头顶气泡显示。
 * 气泡是世界坐标里的方块, 26px 的字碰上长回复能盖住半个屏幕,
 * 所以按字数自动降档 (配合 showSpeechBubble 里的 maxTextWidth 换行)。
 */
function bubbleFontSize(len, cfg) {
  if (len > 70) return Math.round(cfg.fontSize * 0.69);   // 26 -> 18
  if (len > 40) return Math.round(cfg.fontSize * 0.81);   // 26 -> 21
  if (len > 26) return Math.round(cfg.fontSize * 0.88);   // 26 -> 23
  return cfg.fontSize;
}
const FURNITURE_NAMES = {
  bed: "床",
  sofa: "沙发",
  computer: "双人工位",
  television: "电视区",
  rug: "地毯",
  "coffee-table": "茶几",
  stool: "吧凳",
  dresser: "斗柜",
  wardrobe: "衣柜",
  bookcase: "书架阅读区",
  "lounge-area": "娱乐区",
  "wall-shelf": "墙面置物架",
  "wall-photo": "照片墙",
  // 2026-12-07: 下面这些是「房间实例」用的 asset 名 (id 长得像 home-stool-1,
  //   中文名得按 asset 查才查得到)。给 330 的 AI 看屋里有啥家具时用得上 ——
  //   全是英文 id 的话 AI 认不出哪个是能坐的。
  carpet: "地毯",
  "pink-european-bed": "粉色欧式大床",
  "kitchen-cabinet": "厨房橱柜",
  "coffee-bar": "咖啡吧台",
  "pet-zone": "宠物角",
  "cinema-tv": "家庭影院大屏",
  "cinema-sofa": "影院沙发",
  // 2026-12-08: 用户新画的浴缸 (浴室)。
  bathtub: "浴缸",
  // 2026-12-09: 用户新画的三件浴室家具 (洗漱台 / 浴室地毯 / 装饰花盆)。
  washbasin: "洗漱台",
  "bath-rug": "浴室地垫",
  "flower-pot": "装饰花盆",
};
const INTERACTION_ACTIONS = {
  sleep: "sleeping",
  rest: "resting",
  sit: "sitting",
  sit_bar: "sitting",
  work: "working",
  read: "reading",
  toggle_tv: "watching_tv",
  bathe: "bathing",
  scrub: "scrubbing",
  cook: "cooking",
};
const ACTION_BADGES = {
  sleeping: "Zzz",
  resting: "休息",
  sitting: "坐下",
  working: "工作",
  reading: "看书",
  watching_tv: "看电视",
  bathing: "泡澡",
  scrubbing: "搓泡泡",
  cooking: "做饭",
};
const ACTION_POSES = {
  sleep: { pose: "sleep", anchor: "pillowAnchor", canvas: "lying" },
  rest: { pose: "rest", anchor: "pillowAnchor", canvas: "lying", depthBoost: 5 },
  sit: { pose: "sit", anchor: "hipAnchor", canvas: "seated" },
  // 「原图尺寸」姿势 (2026-10-30): 图片按【原始像素】画, 锚点 = 图片底边中点 (角色脚下)。
  //
  // 为什么不切图 + 不烘锚点: 以后搬进 330 时人物素材是【用户自己在浏览器上传】的
  // (照 330 影院 cinemaChars 那套), 每张图尺寸/比例都不一样 ——
  // 把锚点烘进 PNG 的做法在第一次上传时就废了。所以这条路径不做任何预处理,
  // 位置和大小全部交给摆位工具让用户自己拖。
  //
  // free: true 时 character-pack 里那张图是「原图」, 引擎不套用 canvases/anchors 约定。
  sit_bar: { pose: "sit_bar", free: true },
  work: { pose: "work", anchor: "hipAnchor", canvas: "seated" },
  read: { pose: "read", anchor: "hipAnchor", canvas: "seated" },
  // 「泡澡」(2026-12-10): 走【原图尺寸】通道 (free) —— 泡澡图自带水面和泡泡,
  //   人只露上半身, 所以不套 canvases/anchors 那套统一画布约定。
  //   位置和大小全靠家具的 actionAnchors + actionScale 调。
  bathe: { pose: "bathe", free: true },
  // 「搓泡泡」(2026-12-11): 浴室地垫上搓泡泡, 跟泡澡一样走 free (原图尺寸) 通道。
  scrub: { pose: "scrub", free: true },
  // 「做饭」(2026-12-15): 站在厨房橱柜前炒菜, 跟泡澡/搓泡泡一样走 free (原图尺寸) 通道。
  //   贴图是用户画的全身「娃娃」(拿着锅铲炒菜), 两张图尺寸/留白都不一样 →
  //   位置和大小全靠家具的 interactionSlots (anchor + scale) 调, 引擎不套统一画布。
  cook: { pose: "cook", free: true },
};

/**
 * 读一个可能「没配置」的数值字段。
 *
 * ⚠️ 关键坑: Number(null) === 0, Number("") === 0 —— 直接 Number() 会把
 * 「没配置」悄悄变成 0。depthOffset 缺省时必须能回退到 ACTION_POSES.depthBoost,
 * 一旦被当成 0, rest 角色会落到家具 front 层之下被被子整个盖住,
 * 表现就是「床上一个人都看不见」(2026-10-11 实踩)。
 */
function optionalNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export class RoomScene extends Phaser.Scene {
  constructor() {
    super("RoomScene");
    this.map = null;
    this.wallLayer = null;
    this.floorLayer = null;
    this.actors = new Map();
    this.furniture = new Map();
    // 头顶气泡 (2026-12-07): characterId -> { container, timer }
    this.speechBubbles = new Map();
    this.furnitureTiles = new Set();
    this.furnitureSlotOccupancy = new Map();
    this.furnitureManifest = null;
    this.characterPack = null;
    // 2026-12-14: 用户在「我的人物」页调的大小/位置 (从 IndexedDB 读出来)。
    this.slotLayouts = {};
    // 贴图 key → 原始贴图路径 (layout 的 key 是原始路径)
    this.textureKeyToPath = {};
    this.characterTextureKeyByPath = {};
    this.charAdjust = null;
    this.actionPack = null;
    this.roomBundle = null;
    this.currentRoomId = null;
    this.currentDimensions = { width: WORLD_WIDTH, height: WORLD_HEIGHT };
    this.currentWorldHeight = WORLD_HEIGHT;
    this.currentWorldTop = 0;
    this.backgroundImage = null;
    this.floorImage = null;
    this.roomFloorPad = null;
    this.doorHotZones = [];
    this.exitHotZones = [];
    this.targetMarker = null;
    // v3 Step 8: backend authority 告诉我们的「companion 真实所在房间」缓存。
    //   key = character id, value = current_room。
    // 2026-09-29: 只用于 companion (独立 NPC, 房间由 MCP 权威决定)。
    //   owner 不参与 —— 它的房间恒等于 currentRoomId (用户视野), 见 loadRoomData /
    //   applyAuthorityState 里对 isOwnerAvatar 的分支。
    this.authorityCharacterRooms = {};
    // 最近一次 backend authority snapshot (含 characters[].current_room)。
    // 用于「authority 早于 scene 就绪到达」的窗口, 那时 actor 还没建, 销毁逻辑作用不到。
    this.latestAuthorityState = null;
    // 当前房间 initial-state 里的角色 seed (仅作 fallback, 位置随后被 authority 覆盖)。
    this.actorSeedById = new Map();
    // 切房门闩: owner 点门到 switchRoom 完成之间为 true。
    // 这段时间到达的 authority-state 只缓存不应用, 避免用旧 currentRoomId
    // 把刚进新房间的角色误判为「在别处」而销毁。
    this._roomSwitchInProgress = false;
    // 用户是否主动切过房 (点门/点返回)。为 true 后不再跟随 backend 的
    // runtime_current_scene 自动切, 避免和用户意图打架。
    this._userSwitchedRoom = false;
    // 「返回 home」请求进行中标志, 防重复点击。
    this._returnDoorPending = false;
    this.buildMode = false;
    this.draggedFurniture = null;
    this.footprintPreview = null;
    this.refreshingDefinitions = false;
    this.remoteMode = false;
    this.cameraPointers = new Map();
    this.cameraGestureDragged = false;
    this.clickingFurniture = false;
    this.lastShowFurnitureActionsAt = 0;
    this.cameraGesturePinched = false;
    this.pinchDistance = 0;
    this.cameraBaseZoom = 1;
  }

  preload() {
    const runtime = globalThis.ROOM_MCP_KIT_RUNTIME;
    if (!runtime?.furnitureManifest || !runtime?.characterPack || !runtime?.actionPack) {
      throw new Error("Room MCP Kit runtime configuration is missing");
    }
    this.furnitureManifest = runtime.furnitureManifest;
    this.characterPack = runtime.characterPack;
    this.actionPack = runtime.actionPack;
    // 阶段 2: 房间切换 — preload 阶段就把 bundle + 4 个房间的 initial-state/room-map 全部加载,
    // 切房时直接 this.cache.json.get / cache.tilemap.get 取,避免运行时再 fetch。
    this.roomBundle = runtime.roomBundle ?? null;
    this.load.json("bundle", "room/data/bundle.json?v=1");
    for (const roomId of ["home", "bedroom", "study", "bathroom", "garden"]) {
      // 2026-10-13: 沙发坐姿贴图 slot.scale 1.2 -> 1.4 → v=5 破缓存
      // 2026-10-30: 家具布局写回种子 (DB -> initial-state.json) → v=6 破缓存
      // 2026-10-30 晚: 吧凳加「坐下」交互槽 (sit_bar) → v=7 破缓存
      // 2026-10-31: 吧台/橱柜放大 20% (transform.scale 1.2) + 吧凳占地按新贴图重算 → v=8 破缓存
      // 2026-10-31 晚: study 的门 approach 从 (10,72) 挪到 (10,73) (被影院沙发占地压住, 门不可达) → v=9 破缓存
      // 2026-12-09: 浴室新增洗漱台 / 浴室地毯 / 装饰花盆 (用户新画的) → v=10 破缓存
      // 2026-12-10: 浴缸加「泡澡」交互 (interactions / actionAnchors / interactionSlots) → v=11 破缓存
      // 2026-12-10: 女娃泡澡贴图重新定位 (往下挪+往左挪, 让手靠缸内左壁) → v=12 破缓存
      // 2026-12-11: 浴室地垫加「搓泡泡」; 地垫命中区改成只圈板凳那一小块 (solid 遮罩),
      //   不再整块 pointerPassthrough —— 用户原话「不圈地垫, 圈那个板凳就是了嘛」→ v=14 破缓存
      // 2026-12-15: 客厅吧凳 / 厨房橱柜 / 宠物窝的位置固定成用户摆好的那版 → v=16 破缓存
      // 2026-12-15: 客厅加「做饭」交互 (橱柜 interactions/interactionSlots) → v=17 破缓存
      // 2026-12-15: 客厅地图 walls 第 36..39 行补成墙 (可走区对齐地板线) + 4 个门 approach y 37->40 → v=18 破缓存
      // 2026-12-16: 卧室衣柜加 openPanel:"wardrobe" (点它弹衣柜弹窗) → v=21 破缓存
      this.load.json(`room-${roomId}-initial`, `room/data/rooms/${roomId}/initial-state.json?v=22`);
      // 2026-10-13: bedroom/bathroom 的 walls 第 62~81 行 (世界 y992~1312) 清成可走地板 → v=2 破缓存
      // 2026-10-31: garden 地图重画 (顶部 32 行花墙带为墙, 其余草地可走 8500/12500) → v=3 破缓存
    // 2026-12-15: 客厅 room-map.json 的 walls 第 36..39 行改成墙 (之前那 4 行墙带被当成可走,
    //   AI 往门口走会横穿墙面 → 悬空走路) → v=4 破缓存
    this.load.tilemapTiledJSON(`room-${roomId}-map`, `room/data/rooms/${roomId}/room-map.json?v=4`);
    }
    this.load.image(this.furnitureManifest.background.key, this.furnitureManifest.background.path);
    // 阶段 3: 多房间背景图 (bedroom/study/bathroom),home 仍走 furnitureManifest.background。
    // garden 用双层 (ground + wall),其他房间单层。
    for (const cfg of Object.values(ROOM_BACKGROUND_IMAGES)) {
      if (cfg.ground && cfg.wall) {
        this.load.image(cfg.ground.textureKey, cfg.ground.path);
        this.load.image(cfg.wall.textureKey, cfg.wall.path);
      } else {
        this.load.image(cfg.textureKey, cfg.path);
      }
    }
    if (this.furnitureManifest.floor) {
      this.load.image(this.furnitureManifest.floor.key, this.furnitureManifest.floor.path);
    }
    for (const [key, path] of Object.entries(this.furnitureManifest.textures)) {
      this.load.image(`furniture-${key}`, path);
    }
    for (const item of this.actionPack.duoActions ?? []) {
      const duoKey = this.duoActionTextureKey(item.furniture, item.id);
      if (item.sprite?.frameWidth) {
        // 2026-12-10: 双人泡澡用「GIF 拆出来的 3x3 多帧大图」, 走标准 spritesheet 动画。
        // ⚠️ 这张 PNG 必须是「浏览器 canvas 导出的」那一版 (见 _reports/export_sheet_via_browser.mjs)。
        //    Phaser 4.2.1 的 PNG 解析器读不了 node 手写的 PNG (手写版报
        //    "Failed to process file: image ..." -> 纹理进不来 -> 整间房起不来),
        //    跟 zlib 压缩级别、IDAT 切块都无关, 就是编码细节不同。
        this.load.spritesheet(duoKey, item.path, {
          frameWidth: item.sprite.frameWidth,
          frameHeight: item.sprite.frameHeight,
        });
      } else {
        this.load.image(duoKey, item.path);
      }
    }
    // 2026-12-16: 装扮 —— 新装扮里没传图的格子【回落】到原装那张 (贴图 key 也解析成原装的 key,
    //   见 characterTextureKey), 所以同一个 key 会被走到两次。Phaser 同一个 key 加载两遍会重复
    //   注册, 这里只加载一次 (先到先得: 默认装扮排在最前面, 它的 key 就是回落后的那个 key)。
    const queuedCharacterKeys = new Set();
    const loadCharacterTexture = (key, path) => {
      if (queuedCharacterKeys.has(key)) return;
      queuedCharacterKeys.add(key);
      this.load.image(key, path);
    };
    for (const [id, role] of Object.entries(this.characterPack.roles)) {
      for (const [outfitId, outfit] of Object.entries(role.outfits)) {
        for (const direction of DIRECTIONS) {
          loadCharacterTexture(
            this.characterTextureKey(id, direction, "idle", outfitId),
            this.characterFramePath(outfit, "idle", direction),
          );
          // 走路帧按 pack 里的键加载 —— pack 就是"有哪些帧"的唯一事实源,
          // 不用再遍历一份写死的帧号表 (素材已经裁到每方向 3 张)。
          for (const frame of this.walkFrameKeysOf(outfit, direction)) {
            loadCharacterTexture(
              this.characterTextureKey(id, direction, frame, outfitId),
              this.characterFramePath(outfit, "walk", direction, frame),
            );
          }
        }
        // sit_floor = 坐在【贴地】家具 (地毯) 上的姿势, 与 sit (沙发/椅子等有高度) 分开。
        // 两者几何相同 (同一 canvas / anchor), 只是贴图不同, 所以挂点/缩放逻辑完全复用。
        // sit_bar = 吧台坐姿, 走「原图尺寸」通道 (ACTION_POSES.sit_bar.free), 同样在这里预载。
        // bathe = 泡澡姿势, 也是「原图尺寸」通道 (自由裁的半身泡澡图)。
        //
        // 🔴 2026-12-10: 缺图【跳过】, 不再 throw。
        //   这个循环是【每个角色 × 每个 outfit】都跑一遍, 但并不是每个角色都有全部姿势 ——
        //   例: 「泡澡」目前只有 companion (沈清越) 有, owner (用户自己) 还没画。
        //   原来直接 characterActionPath() → throw → 整间房 __roomScene 起不来 (白屏)。
        //   pack 就是「有哪些贴图」的唯一事实源 (跟上面 walkFrameKeysOf 一个思路), 缺就跳过。
        for (const pose of ["sit", "sit_floor", "sit_bar", "sleep", "rest", "read", "bathe", "scrub", "cook"]) {
          const path = this.characterActionPathIfPresent(outfit, pose);
          if (!path) continue;
          loadCharacterTexture(
            this.characterActionTextureKey(id, pose, null, outfitId),
            path,
          );
        }
        // 🔴 2026-12-12: work 帧也要【缺就跳过】。
        //   上面那圈姿势早就用 IfPresent 了, 唯独这里还在用会 throw 的 characterActionPath()。
        //   宠物「渺渺」删掉 read / work 之后 (它不会看书工作) 这里就抛
        //   "Missing action path for work:0" → 整间房起不来白屏。
        //   (同一个坑 2026-12-10 踩过一次: 泡澡只有 companion 有。)
        for (const frame of ["0", "1"]) {
          const workPath = this.characterActionPathIfPresent(outfit, "work", frame);
          if (!workPath) continue;
          loadCharacterTexture(
            this.characterActionTextureKey(id, "work", frame, outfitId),
            workPath,
          );
        }
      }
    }
  }

  // 🔴 2026-10-13 覆盖 Phaser 相机的滚动区间计算。
  //
  // Phaser 原实现 (phaser.min.js 逐字抄的) 是:
  //     clampX:    r = bounds.x + (displayWidth - this.width) / 2
  //     centerOnX: scrollX = x - this.width * 0.5
  // 用的是 **this.width / this.height** —— 未缩放的画布像素。而真正决定"能看到多大一片世界"的
  // 是 displayWidth / displayHeight (= 画布像素 × zoom)。少了 zoom 这一层, 合法滚动区间会整体偏掉
  // 半个画布, 表现为:
  //   · 书房 (864 宽, 视口也 864 宽) 在手机上左右拖**纹丝不动** —— 范围被算成 "243..243" 一个点,
  //     正确值是 "0..0"。位置差 243 → 只能看到 72% 的宽度, 左边空 243 世界px。
  //   · 客厅横向只能拖 243..979: 房间最左边 243 世界px 永远够不着, 往右又能拖出房间 243。
  //   · 纵向同理, 被钉在"溢出中心", 相机下沿落到世界之外 → 底部空一截。
  //
  // 换成 displayWidth / displayHeight 之后, bounds 设成 (0,0,roomW,roomH) 时
  // 「相机能拖到的范围 == 房间世界大小」: 每间房的四个角都拖得到, 也拖不出界。
  //
  // preRender() 每帧都调 clampX/clampY, 所以覆盖实例方法即可, setBounds 本身不用动。
  installZoomAwareCameraClamp() {
    const camera = this.cameras.main;
    camera.clampX = function (scrollX) {
      const b = this._bounds;
      // 可视世界左边界 = scrollX + shift, 视 scrollX 是"屏幕正中央那个世界坐标", 不是左上角。
      const shift = (this.width - this.displayWidth) / 2;
      const viewX = scrollX + shift;
      const lo = b.x;
      const hi = Math.max(lo, lo + b.width - this.displayWidth);
      return (viewX < lo ? lo : (viewX > hi ? hi : viewX)) - shift;
    };
    camera.clampY = function (scrollY) {
      const b = this._bounds;
      const shift = (this.height - this.displayHeight) / 2;
      const viewY = scrollY + shift;
      const lo = b.y;
      const hi = Math.max(lo, lo + b.height - this.displayHeight);
      return (viewY < lo ? lo : (viewY > hi ? hi : viewY)) - shift;
    };
    // ⚠️ centerOnX / centerOnY **不要覆盖**。
    // Phaser 原版 `scrollX = x - this.width * 0.5` 看着像漏了 zoom, 其实是对的:
    // 它算的正是"让 x 落在屏幕正中央", 与上面的 shift 天然抵消。
    // (2026-10-13 这里曾经被我覆盖成 `x - displayWidth*0.5`, 结果把对的换成了错的,
    //  书房直接歪掉 —— 左边空 195 世界px、右边被切掉 195。)
  }

  // 🔴 2026-10-13 世界高度不够 PWA 视口的房间, 用自己的地板往下补。
  //
  // 背景: 手机竖屏一片视口是 864 × 1310 世界px, 而 bedroom / bathroom 的世界只有 1000 高。
  // 相机 bounds = (0,0,roomW,roomH) 时, 视口比 bounds 高 → clamp 把 scrollY 钉死 0,
  // 画面下沿落在世界 y=1310, 而画只画到 1000 → 底下 310 世界px 是清屏底色。
  //
  // 做法: 不新增素材文件, 直接从**已有的背景图**上切一块纯地板做成 canvas 贴图, 再往下平铺。
  //   srcY/srcH = 在背景图原图里切哪几行 (都挑的是纯地板, 不含家具/墙);
  //   worldY   = 这块地板在世界里的 y (= 房间世界高度);
  //   worldH   = 切出来按世界尺寸渲染的高度 (源行 × 世界缩放比)。
  // 生成的 canvas 直接按**世界像素**出图, 所以 TileSprite 的 tileScale 是 1:1, 不用再算缩放。
  createRoomFloorPad(roomId) {
    const roomCfg = ROOM_BACKGROUND_IMAGES[roomId];
    const cfg = roomCfg?.floorPad;
    if (!cfg) return;
    const padBottom = PWA_VIEWPORT_WORLD_HEIGHT;
    const height = padBottom - cfg.worldY;
    if (height <= 0) return;

    // ⚠️ textureKey / imgWidth 都挂在**父级** roomCfg 上, 不在 floorPad 子配置里。
    //    (2026-10-13 这里踩过: 写成 cfg.textureKey → undefined → textures.get(undefined)
    //     返回 32×32 的 __MISSING 占位图, 地板一片空白还不报错。)
    if (!this.textures.exists(roomCfg.textureKey)) return;
    const padKey = `bg-${roomId}-floorpad`;
    const source = this.textures.get(roomCfg.textureKey)?.getSourceImage();
    if (!source) return;
    if (!this.textures.exists(padKey)) {
      const canvas = this.textures.createCanvas(padKey, this.currentDimensions.width, cfg.worldH);
      const ctx = canvas.context ?? canvas.getContext();
      ctx.drawImage(
        source,
        0, cfg.srcY, roomCfg.imgWidth, cfg.srcH,
        0, 0, this.currentDimensions.width, cfg.worldH,
      );
      canvas.refresh();
    }

    this.roomFloorPad = this.add.tileSprite(
      0,
      cfg.worldY,
      this.currentDimensions.width,
      height,
      padKey,
    )
      .setOrigin(0)
      .setDepth(0);
  }

  create() {
    // 阶段 5: 把 scene 引用暴露给全局,让 main.js 创建的 HTML 浮动按钮可以调 switchRoom。
    globalThis.__roomScene = this;
    // Step 10 (2026-09-29) 临时工具: URL 加 ?hideFurniture=1 时隐藏所有家具渲染,
    // 便于目视绘制 bedroom room-map。纯视觉开关, 不改任何数据。切房后会重新生效。
    this.hideFurnitureRequested = new URLSearchParams(globalThis.location?.search ?? "")
      .get("hideFurniture") === "1";
    console.log("[hideFurniture] search=", globalThis.location?.search,
      "requested=", this.hideFurnitureRequested);
    this.createPlaceholderTileset();
    // 2026-12-14: 用户调过的大小/位置 —— 小屋启动时从 IndexedDB 读出来套上。
    this.slotLayouts = { ...(globalThis.__roomSlotLayouts || {}) };
    this.buildCharacterTexturePathMap();
    this.configureCharacterTextures();
    this.configureFurnitureTextures();
    this.configureDuoActionTextures();
    // 三门墙1.png 1606×941 (含 alpha); 内容 bbox y[236..650] (415 px 墙内容), 顶部留白 236 / 底部留白 290
    // displayWidth = 1600 (填满世界宽) → displayHeight = round(1600 * 941/1606) = 937
    // 内容底部世界 y = (650/941) * 937 ≈ 647 → setPosition.y = -10 → 墙底世界 y = 637, 地板顶 y = 619, overlap = 18 px
    // (抗锯齿会把 0.2 px 缝隙放大成可见缝,18 px overlap 完全覆盖)
    // 内容顶部世界 y = (236/941) * 937 - 10 ≈ 225 → 顶部 0..225 是 wall alpha=0 (cream bg)
    if (this.furnitureManifest.floor) {
      this.floorImage = this.add.image(0, 619, this.furnitureManifest.floor.key)
        .setOrigin(0)
        .setDisplaySize(1600, 981)
        .setDepth(0);
    }
    this.backgroundImage = this.add.image(0, -10, this.furnitureManifest.background.key)
      .setOrigin(0)
      .setDisplaySize(1600, Math.round(1600 * 941 / 1606))
      .setDepth(0.5);

    // 阶段 2: 起始房间优先跟随 backend 的 runtime_current_scene,
    // 拿不到时退回 bundle.json 的 defaultRoom (当前为 "home")。
    //
    // 为什么不能硬编码 defaultRoom: owner 点门成功后 runtime_current_scene 会变成
    // 目标房间, 但用户刷新页面时若又从 home 加载, 就会出现
    // 「owner 权威位置在 bedroom / 画面停在 home / 点门被后端拒绝(owner_not_in_scene)」。
    // runtime_current_scene 表达的是「前端当前显示哪间房」, 用它决定刷新后的起始房间
    // 是正确的 —— 它不参与角色归属判断 (那仍由 characters[].current_room 决定)。
    //
    // 注意: create() 早于 RoomServiceClient.connect(), 此时 latestAuthorityState 还是 null,
    // 所以这里会先用 defaultRoom 起步; connect() 拿到 authority 后会调
    // syncRoomToAuthority() 补切到 backend 当前房间。
    // 必须在 loadRoomData() 之前 —— loadRoomData() 里的 centerOn() 要用修正后的 clamp。
    this.installZoomAwareCameraClamp();
    this.cleanupRoom();
    // ?room=bathroom (2026-12-08): 直接打开某间房。
    // 给用户看某间屋子的效果时不用先在客厅走门 —— 打开就是那间屋。
    // 优先于 authority / defaultRoom (authority 只在 connect() 之后才会到)。
    const urlRoom = new URLSearchParams(globalThis.location?.search ?? "").get("room");
    const urlRoomValid = !!(urlRoom && this.roomBundle?.rooms?.some((r) => r.roomId === urlRoom));
    const defaultRoomId = (urlRoomValid ? urlRoom : null)
      ?? this.initialRoomFromAuthority()
      ?? this.roomBundle?.defaultRoom
      ?? "home";
    this.loadRoomData(defaultRoomId);

    this.cameraBaseZoom = this.cameraBaseZoomFor(this.scale.width, this.scale.height);
    this.cameras.main.setZoom(this.cameraBaseZoom * INITIAL_CAMERA_ZOOM_RATIO);

    // 2026-12-14: 调整模式下手指是给【角色】用的, 相机别动。
    // 2026-12-14 重做: 调整模式下手指是给【那层图】的 (DOM 图层, 见 room-char-adjust.js),
    //   Phaser 这边别抢 —— 相机也别动。
    this.input.on("pointerdown", (pointer) => {
      if (this.charAdjust) { return; }
      this.beginCameraGesture(pointer);
    });
    this.input.on("pointermove", (pointer) => {
      if (this.charAdjust) { return; }
      this.updateCameraGesture(pointer);
    });
    this.input.on("pointerup", (pointer) => {
      if (this.charAdjust) { return; }
      this.endCameraGesture(pointer);
      // 🔴 2026-12-17: clickingFurniture 旗标必须在【每次 pointerup】后清掉。
      //
      // 为什么不能只靠 endCameraGesture 里清:
      //   家具 sprite 的 pointerdown 调了 event.stopPropagation() -> Phaser 不再把
      //   这次 pointerdown 派给场景级监听 -> beginCameraGesture 没跑 ->
      //   cameraPointers 里没有这个 pointer -> endCameraGesture 第一行就 return 了。
      //   而 clickingFurniture 是在【家具的 pointerdown】里置 true 的, 原本靠
      //   endCameraGesture 主体里那一行清 —— 现在那行走不到, 旗标就一直 true。
      //   后果: 点了家具之后再点地板, 这一次也会被当成「被家具吃掉的点击」丢掉 ->
      //   小人点一下地板不走, 得点两下 (用户报「没地方下脚」时一起挖出来的)。
      //
      // 旗标要表达的是「**这一次**点击被家具消费了」, 生命周期到本次 pointerup 为止。
      this.clickingFurniture = false;
    });
    this.input.on("pointerupoutside", (pointer) => {
      if (this.charAdjust) { return; }
      this.endCameraGesture(pointer, true);
      this.clickingFurniture = false;
    });
    this.input.on("wheel", (pointer, _objects, _deltaX, deltaY) => {
      this.handleCameraWheel(pointer, deltaY);
    });
    this.input.on("dragstart", (_pointer, gameObject) => this.startFurnitureDrag(gameObject));
    this.input.on("drag", (_pointer, gameObject, dragX, dragY) => {
      this.dragFurniture(gameObject, dragX, dragY);
    });
    this.input.on("dragend", (_pointer, gameObject) => this.finishFurnitureDrag(gameObject));
    this.roomInteractHandler = (event) => this.performInteraction(event.detail);
    this.roomBuildModeHandler = (event) => this.setBuildMode(event.detail.enabled);
    this.roomRefreshLayoutHandler = () => this.refreshFurnitureDefinitions();
    this.roomCameraXHandler = (event) => this.setCameraXRatio(event.detail.ratio);
    this.roomRemoteModeHandler = (event) => {
      this.remoteMode = Boolean(event.detail.enabled);
    };
    this.roomAuthorityStateHandler = (event) => this.applyAuthorityState(event.detail);
    this.roomResizeHandler = (gameSize) => this.handleViewportResize(gameSize);
    window.addEventListener("room:interact", this.roomInteractHandler);
    window.addEventListener("room:build-mode", this.roomBuildModeHandler);
    window.addEventListener("room:refresh-layout", this.roomRefreshLayoutHandler);
    window.addEventListener("room:camera-x", this.roomCameraXHandler);
    window.addEventListener("room:remote-mode", this.roomRemoteModeHandler);
    window.addEventListener("room:authority-state", this.roomAuthorityStateHandler);
    this.scale.on("resize", this.roomResizeHandler);
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => {
      window.removeEventListener("room:interact", this.roomInteractHandler);
      window.removeEventListener("room:build-mode", this.roomBuildModeHandler);
      window.removeEventListener("room:refresh-layout", this.roomRefreshLayoutHandler);
      window.removeEventListener("room:camera-x", this.roomCameraXHandler);
      window.removeEventListener("room:remote-mode", this.roomRemoteModeHandler);
      window.removeEventListener("room:authority-state", this.roomAuthorityStateHandler);
      this.scale.off("resize", this.roomResizeHandler);
      // 测试入口清理(用同一个函数引用比较)
      if (globalThis.roomDebug?.switchRoom === this._roomDebugSwitchRoom) {
        delete globalThis.roomDebug.switchRoom;
        this._roomDebugSwitchRoom = null;
      }
    });
    this.syncActorDecorations();
    this.publishState();

    // v3 Step 8: scene 就绪后重放一次 authority。
    // RoomServiceClient.connect() 可能在 scene 建 actor 之前就 applyState 了,
    // 那时 this.actors 为空, 销毁/补建都没作用到; 这里在 actor 建完之后再纠正一次。
    this.replayLatestAuthority();

    const renderer = this.game.renderer.type === Phaser.WEBGL ? "WebGL" : "Canvas";
    window.dispatchEvent(new CustomEvent("room:ready", {
      detail: {
        renderer,
        width: this.scale.width,
        height: this.scale.height,
        worldWidth: WORLD_WIDTH,
        worldHeight: WORLD_HEIGHT,
        zoom: this.cameras.main.zoom,
        currentRoomId: this.currentRoomId,
      },
    }));
    this.publishCameraState();
    this.publishLayoutSnapshot("loaded");

    // 阶段 2: 测试入口 — 仅 dev 用,正式 UI 留到下一阶段做门/按钮。
    if (!globalThis.roomDebug) globalThis.roomDebug = {};
    this._roomDebugSwitchRoom = (roomId) => this.switchRoom(roomId);
    globalThis.roomDebug.switchRoom = this._roomDebugSwitchRoom;
    globalThis.roomDebug.currentRoom = () => this.currentRoomId;
  }

  update(_time, delta) {
    for (const actor of this.actors.values()) {
      this.updateActor(actor, delta);
      this.updateActorAction(actor, delta);
    }
    // 头顶气泡跟着角色走 (2026-12-07)
    for (const characterId of this.speechBubbles.keys()) {
      this.updateSpeechBubble(characterId);
    }
  }

  // ─────────────────────────────────────────────────────────────
  // 阶段 2: 多房间扩展 — 房间切换相关方法
  // ─────────────────────────────────────────────────────────────

  /** 当前房间的 localStorage 键,每个房间独立一份布局。 */
  layoutStorageKey() {
    return `${ROOM_LAYOUT_STORAGE_KEY_PREFIX}${this.currentRoomId ?? "home"}:v1`;
  }

  /**
   * 当前房间的「编辑数据」localStorage 键 (纯前端化, 2026-11)。
   *
   * 位置继续走 layout 键; 这里放另外两类**只有用户能改**的数据:
   *   slots     —— 摆位面板调出来的 anchor / scale / depthOffset
   *   instances —— 建造模式新增的家具实例 (定义 + 落点)
   *
   * 值形如 { sceneId, slots: {...}, instances: {...} }。
   * 读取端会校验 sceneId, 跨房间隔离靠 key 后缀 + sceneId 双保险。
   */
  editStorageKey(roomId = this.currentRoomId) {
    return `${ROOM_EDIT_STORAGE_KEY_PREFIX}${roomId ?? "home"}:v1`;
  }

  loadLocalEdit(roomId = this.currentRoomId) {
    if (!roomId) return null;
    try {
      const raw = localStorage.getItem(this.editStorageKey(roomId));
      if (!raw) return null;
      const saved = JSON.parse(raw);
      if (saved?.sceneId !== roomId) return null;
      return saved;
    } catch (_error) {
      return null;
    }
  }

  saveLocalEdit(patch, roomId = this.currentRoomId) {
    if (!roomId) return false;
    const current = this.loadLocalEdit(roomId) ?? {};
    const next = {
      ...current,
      ...patch,
      sceneId: roomId,
      slots: { ...(current.slots ?? {}), ...(patch?.slots ?? {}) },
      instances: { ...(current.instances ?? {}), ...(patch?.instances ?? {}) },
    };
    try {
      localStorage.setItem(this.editStorageKey(roomId), JSON.stringify(next));
      return true;
    } catch (_error) {
      return false;
    }
  }

  /**
   * 清理当前房间所有 GameObject:
   * - actors (sprite + label + actionBadge + wallCollider)
   * - furniture (layer sprites)
   * - tilemap (map + wallLayer + floorLayer)
   * - targetMarker / footprintPreview
   * - furnitureTiles / furnitureSlotOccupancy Sets/Maps
   * 调用后 Scene 回到"无房间"状态,可以再调用 loadRoomData() 加载新房间。
   */
  cleanupRoom() {
    // 2026-12-16: 换房 / 重建房间 → 把打开的弹窗 (衣柜…) 收掉
    try {
      window.dispatchEvent(new CustomEvent("room:close-panel", { detail: { reason: "room-cleanup" } }));
    } catch (e) { /* ignore */ }
    // 1. 销毁 actors (含 collider, sprite, label, actionBadge)
    for (const actor of this.actors.values()) {
      if (actor.wallCollider) {
        try { actor.wallCollider.destroy(); } catch (_e) { /* ignore */ }
        actor.wallCollider = null;
      }
      if (actor.sprite) actor.sprite.destroy();
      if (actor.label) actor.label.destroy();
      if (actor.actionBadge) actor.actionBadge.destroy();
    }
    this.actors.clear();

    // 2. 销毁 furniture (layer sprites)
    for (const entry of this.furniture.values()) {
      if (entry.layerSprites) {
        for (const layer of entry.layerSprites.values()) {
          if (layer) layer.destroy();
        }
      }
    }
    this.furniture.clear();
    this.furnitureTiles.clear();
    this.furnitureSlotOccupancy.clear();

    // 3. 销毁 marker / preview
    if (this.targetMarker) {
      this.targetMarker.destroy();
      this.targetMarker = null;
    }
    if (this.footprintPreview) {
      this.footprintPreview.destroy();
      this.footprintPreview = null;
    }
    // 3b. 阶段 3: 销毁 floorImage (home 才会有;bedroom/study/bathroom 不创建)
    if (this.floorImage) {
      this.floorImage.destroy();
      this.floorImage = null;
    }
    // 3b-2. 销毁世界高度不足时补的地板 (bedroom/bathroom)
    if (this.roomFloorPad) {
      this.roomFloorPad.destroy();
      this.roomFloorPad = null;
    }
    // 3c. 阶段 4: 销毁门点击 hotspots
    for (const zone of this.doorHotZones) {
      zone.destroy();
    }
    this.doorHotZones = [];
    // 3d. 阶段 5: 销毁房间 → home 的 exit hotspots (与 doorHotZones 互斥,各自独立管理)
    for (const zone of this.exitHotZones) {
      zone.destroy();
    }
    this.exitHotZones = [];

    // 4. 销毁 tilemap (注意: wallLayer/floorLayer 引用同一个 tilemap,
    //    必须先 destroy layer 再 destroy map,否则 layer 引用会泄漏)
    if (this.wallLayer) {
      try { this.wallLayer.destroy(); } catch (_e) { /* ignore */ }
      this.wallLayer = null;
    }
    if (this.floorLayer) {
      try { this.floorLayer.destroy(); } catch (_e) { /* ignore */ }
      this.floorLayer = null;
    }
    if (this.map) {
      try { this.map.destroy(); } catch (_e) { /* ignore */ }
      this.map = null;
    }

    // 5. 物理世界 bounds 重置 (避免 stale 引用)
    this.physics.world.setBounds(0, 0, WORLD_WIDTH, WORLD_HEIGHT);

    // 6. 清掉家具拖拽中状态
    this.draggedFurniture = null;

    // 阶段 5: 隐藏 HTML 浮动返回按钮 (切回 home 时由 createExitHotspots 重新显示)。
    const exitBtn = document.getElementById("room-exit-btn");
    if (exitBtn) exitBtn.style.display = "none";
  }

  /**
   * 从 preload 缓存里取目标房间的 initial-state + room-map,
   * 重建 tilemap/walls/furniture/actors/targetMarker。
   * 注意: 调用前必须先 cleanupRoom()。
   */
  loadRoomData(roomId) {
    if (!this.roomBundle) {
      throw new Error("Room bundle is not loaded; preload stage did not finish");
    }
    const bundleRoom = this.roomBundle.rooms.find((r) => r.roomId === roomId);
    if (!bundleRoom) {
      throw new Error(`Unknown roomId in bundle: ${roomId}`);
    }

    const initialState = this.cache.json.get(`room-${roomId}-initial`);
    if (!initialState) throw new Error(`Missing cached initial-state for ${roomId}`);

    this.currentRoomId = roomId;
    this.currentDimensions = ROOM_DIMENSIONS[roomId] ?? ROOM_DIMENSIONS.home;
    // 🔴 2026-10-13 **世界高度**与**画面内容高度**拆开。
    //   currentDimensions.height = 背景图按 cover 铺满房间所需的高度 (bedroom/bathroom = 1000)。
    //   currentWorldHeight      = 相机/物理真正的高度, 不足 PWA_VIEWPORT_WORLD_HEIGHT 的补到 1310,
    //                              多出来的那截就是 createRoomFloorPad() 铺的地板, 并且是可走的。
    // ⚠️ 千万别把 currentDimensions.height 直接改成 1310: cover 的 scale 会从 1.136 跳到 1.489,
    //    背景图被放大 31% 变成 1763×1310, 左右各裁掉 209, 构图整个坏掉。
    this.currentWorldHeight = Math.max(this.currentDimensions.height, PWA_VIEWPORT_WORLD_HEIGHT);
    // 画面真正画出来的顶边 (home = 235, 它的墙体贴图上面 245 行是透明/半透明的)。
    // 相机 bounds 用它, 免得能拖进没画的区域看到清屏底色。详见 ROOM_DIMENSIONS 注释。
    this.currentWorldTop = this.currentDimensions.worldTop ?? 0;
    // 阶段 9 (2026-09-23): 门列表从 initial-state.doors 读,所有房间都走 createDoorHotspots。
    this.currentDoors = Array.isArray(initialState.doors) ? initialState.doors : [];

    // 1. 重建 tilemap + walls (占位地图依然走 placeholder tileset,见 createPlaceholderTileset)
    // 必须用 cache key 走 tilemapTiledJSON 加载路径,否则 Phaser 把数据当原始 grid 而非 Tiled JSON,
    // layers 是空,createLayer("floor") 报 "Invalid Tilemap Layer ID: floor"。
    this.map = this.make.tilemap({ key: `room-${roomId}-map` });
    const tileset = this.map.addTilesetImage(
      "room-placeholder-tiles",
      "room-placeholder-tiles",
      TILE_SIZE, TILE_SIZE, 0, 0,
    );
    if (!tileset) throw new Error("Room placeholder tileset could not be created");

    this.floorLayer = this.map.createLayer("floor", tileset, 0, 0).setAlpha(0);
    this.wallLayer = this.map.createLayer("walls", tileset, 0, 0);
    this.wallLayer.setAlpha(0);
    this.wallLayer.setCollisionByExclusion([-1]);

    // 2. 物理世界 bounds = 房间宽度 × **世界高度** (不足视口高度的补到 1310, 见 currentWorldHeight)
    //    bedroom/study/bathroom 也用房间世界尺寸,忽略占位 tilemap 的 1600×1600
    this.physics.world.setBounds(0, 0, this.currentDimensions.width, this.currentWorldHeight);

    // 3. camera bounds 重设 (切房后 camera 回到初始位置)
    //
    // 🔴 2026-10-13 统一成「bounds = 整个房间世界」, 高度用 currentWorldHeight (视口高度下限 1310),
    // 所有房间写法一致, 不再有 home 的特例。
    //
    // 宽度锁死不动 (横向可拖 0 ~ roomW-864); 高度对 bedroom/bathroom 来说视口(1310) == bounds(1310),
    // 所以上下正好锁死拖不动 —— 手机上一屏刚好装下整间房。
    //
    // 这里不碰 zoom —— base zoom 是**房间无关的常量** (见 cameraBaseZoomFor),
    // 切房不需要重算, 用户调过的缩放比例也自然跨房间保持一致。
    this.cameras.main
      .setBounds(0, this.currentWorldTop, this.currentDimensions.width,
        this.currentWorldHeight - this.currentWorldTop)
      .centerOn(this.currentDimensions.width / 2, this.currentWorldTop + (this.currentWorldHeight - this.currentWorldTop) / 2);

    // 4. 阶段 3: 重建背景图
    //    bedroom/study/bathroom 按 ROOM_BACKGROUND_IMAGES + cover mode 计算 display size,
    //    保持原图比例,可能裁切一边以填满房间。
    //    home 复用 create() 里的硬编码参数 (setDisplaySize 1600×937 + setPosition 0,-10,depth 0.5),
    //    并创建地板 (floorImage,depth 0)。
    if (this.backgroundImage) {
      this.backgroundImage.destroy();
      this.backgroundImage = null;
    }
    if (roomId === "home") {
      // home 地板 (有 manifest.floor 才创建,跟 create() 同步)
      if (this.furnitureManifest.floor) {
        this.floorImage = this.add.image(0, 619, this.furnitureManifest.floor.key)
          .setOrigin(0)
          .setDisplaySize(1600, 981)
          .setDepth(0);
      }
      // home 墙体 (跟 create() 同步:三门墙1.png 1606×941)
      this.backgroundImage = this.add.image(0, -10, this.furnitureManifest.background.key)
        .setOrigin(0)
        .setDisplaySize(1600, Math.round(1600 * 941 / 1606))
        .setDepth(0.5);
    } else if (roomId === "garden") {
      // 阶段 8: garden 双层 — ground (2000×1600 depth 0) + wall (2000×880 depth 0.5, alpha 透出 ground)
      const cfg = ROOM_BACKGROUND_IMAGES.garden;
      if (cfg?.ground) {
        this.floorImage = this.add.image(0, 0, cfg.ground.textureKey)
          .setOrigin(0)
          .setDisplaySize(this.currentDimensions.width, this.currentDimensions.height)
          .setDepth(0);
      }
      if (cfg?.wall) {
        this.backgroundImage = this.add.image(0, 0, cfg.wall.textureKey)
          .setOrigin(0)
          .setDisplaySize(cfg.wall.imgWidth, cfg.wall.imgHeight)
          .setDepth(0.5);
      }
    } else {
      const cfg = ROOM_BACKGROUND_IMAGES[roomId];
      if (cfg) {
        const scaleX = this.currentDimensions.width / cfg.imgWidth;
        const scaleY = this.currentDimensions.height / cfg.imgHeight;
        const scale = Math.max(scaleX, scaleY);
        const displayW = Math.round(cfg.imgWidth * scale);
        const displayH = Math.round(cfg.imgHeight * scale);
        const offsetX = Math.round((this.currentDimensions.width - displayW) / 2);
        const offsetY = Math.round((this.currentDimensions.height - displayH) / 2);
        this.backgroundImage = this.add.image(offsetX, offsetY, cfg.textureKey)
          .setOrigin(0)
          .setDisplaySize(displayW, displayH)
          .setDepth(0);
      }
      this.createRoomFloorPad(roomId);
    }

    // 5. 重建 furniture (占位房间的 furniture 数组为空,for 循环 0 次)
    for (const furniture of (initialState.furniture ?? [])) {
      this.createFurniture(JSON.parse(JSON.stringify(furniture)));
    }
    // 纯前端化 (2026-11): 建造模式新增的实例 + 摆位槽位都存在浏览器本地。
    // 必须在 applySavedLayout 之前补建实例 —— 否则它们的落点套不上 (layout 键按 id 存位置)。
    this.applyLocalInstances();
    this.applySavedLayout();
    this.applyLocalSlots();
    this.rebuildFurnitureTiles();

    // 6. 重建 actors
    // 2026-09-29 产品规则 —— 两个角色的房间判定**不对称**:
    //
    //   owner (糖糖) = 用户本人的房间化身。
    //     它的房间就是 currentRoomId (用户当前视野), 所以**不参与**任何
    //     current_room 过滤: 只要当前场景正常加载就一定创建它。
    //     旧代码在这里按 owner.current_room 过滤, 一旦它与 scene 不同步就会
    //     「用户站在 home 但客厅没有糖糖」。
    //
    //   companion (屌哥) = 独立 NPC。
    //     current_room 是 MCP 权威位置, 允许与用户视野不同, 过滤逻辑保持原样。
    this.actorSeedById = new Map();
    for (const character of (initialState.characters ?? [])) {
      this.actorSeedById.set(character.id, character);
      const knownRoom = this.authorityCharacterRoom(character.id);
      const isOwnerAvatar = character.id === "owner";
      // 🔴 2026-12-12 改: 宠物「渺渺」现在会【自己巡视全屋】(包括大花园),
      //   所以它跟 companion 一样按 current_room 决定显示/不显示 —— 不再永远跟着用户走。
      //   (上一版把它当成"永远跟着用户的猫", 那样它就不可能出现在别的房间。)
      if (!isOwnerAvatar && knownRoom && knownRoom !== roomId) {
        // backend 明确说该 NPC 在别的房间 -> 当前场景不显示它
        continue;
      }
      this.createActor(JSON.parse(JSON.stringify(character)));
    }
    // authority 已到达时, 可能存在 initial-state 里没有的角色(理论上不会发生,
    // 但 characters 表才是权威), 交给 applyAuthorityState 的 ensureActorFromSeed 处理。

    // 7. targetMarker (仅当 owner 存在时创建;占位房间允许没有 owner)
    const owner = this.actors.get("owner");
    if (owner) {
      this.targetMarker = this.add.rectangle(
        owner.sprite.x, owner.sprite.y,
        TILE_SIZE - 2, TILE_SIZE - 2,
        0xfff1cf, 0.16,
      ).setStrokeStyle(1, 0xfff1cf, 0.9).setVisible(false).setDepth(4);
    } else {
      this.targetMarker = null;
    }

    // 8. 阶段 4 + 9: 门点击 hotspot — 所有 room 都从 initial-state.doors 创建。
    //    反向房 (bedroom/study/bathroom/garden → home) 同样从对应 initial-state 的 doors 读,
    //    不再硬编码 "home only" 分支。HTML 返回按钮仍由 createExitHotspots 渲染作 fallback。
    this.createDoorHotspots();
    if (roomId !== "home") {
      this.createExitHotspots(roomId);
    }

    // 9. 广播:状态 + camera + layout 都用新 roomId
    this.syncActorDecorations();
    this.publishState();
    this.publishCameraState();
    this.publishLayoutSnapshot("loaded");
    // 摆位手柄必须在家具建完之后才有意义: room:ready 比 loadRoomData 先触发,
    // 所以「刷新后恢复摆位模式」那条路径进来时 this.furniture 还是空的,
    // 手柄会一个都建不出来 (2026-10-11 实测: 模式恢复了但手柄没了)。
  }

  /**
   * 阶段 9 (2026-09-23): 从 this.currentDoors (每房间 initial-state.doors) 创建透明点击 hotspot。
   * 阶段 10 (2026-09-23): door.hotspot 与 door.approach 数据分离 —
   *   hotspot 矩形坐标取自 door.hotspot {x, y, width, height} (世界坐标,非 tile)。
   *   approach 字段不再参与 Phaser Zone 位置计算,只用于 AI/backend 寻路。
   *   若 door 没有 hotspot 字段 (反向房 bedroom/study/bathroom/garden → home),
   *   skip 这条 door — 反向房用户入口走 HTML 浮动按钮 (createExitHotspots)。
   * Phaser Zone 默认不可见 + setInteractive 后支持鼠标 / 触摸。
   * depth=10 保证不被墙图 (depth=0.5) 或家具挡住。
   * Zone.setData("doorId"/"targetRoom") 便于调试 + 后续扩展。
   * 点击 → 调现有 this.switchRoom(targetRoom),复用切房流程。
   */
  createDoorHotspots() {
    for (const door of this.currentDoors ?? []) {
      const hotspot = door.hotspot;
      if (!hotspot) continue;
      const x = Number(hotspot.x);
      const y = Number(hotspot.y);
      const w = Number(hotspot.width);
      const h = Number(hotspot.height);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) continue;
      const zone = this.add.zone(x, y, w, h)
        .setOrigin(0)
        .setDepth(10)
        .setInteractive({ useHandCursor: true });
      zone.setData("doorId", door.id);
      zone.setData("targetRoom", door.targetRoom);
      zone.on("pointerdown", () => {
        // 糖糖点门 = owner 本人进房, 必须先让 backend 更新 owner.current_room,
        // 否则切过去的新房间读到「owner 还在上一间」, 不会创建 owner 的 actor。
        // 顺序: ownerEnterDoor 成功 -> 才 switchRoom。
        // 失败则不切房, 不动 owner 本地位置。
        this.enterDoorAsOwner(door);
      });
      this.doorHotZones.push(zone);
    }
  }

  /**
   * 糖糖(用户角色)点门进房。
   *
   * 用 roomService.enterDoorAsOwner —— 它内部调 backend owner_enter_door,
   * 成功后 owner.current_room 已是目标房间, 再 switchRoom 让新房间正确创建 owner。
   *
   * 防重复点击: 同一扇门在请求进行中会被忽略, 完成(成功或失败)后恢复。
   */
  async enterDoorAsOwner(door) {
    const roomService = globalThis.__roomServiceClient;
    const doorId = door?.id;
    const targetRoom = door?.targetRoom;
    if (!roomService?.ownerEnterDoor || !doorId || !targetRoom) {
      // 没有 service (未连接) 时退化: 只切房, 不改任何权威状态。
      this.switchRoom(targetRoom);
      return;
    }
    if (this._ownerDoorPending === doorId) return;   // 同门请求中, 忽略重复
    this._ownerDoorPending = doorId;
    // 用户主动点门 -> 之后不再被 backend 的 runtime_current_scene 拉着切。
    this._userSwitchedRoom = true;
    try {
      await roomService.ownerEnterDoor(doorId, this.currentRoomId);

      // owner_enter_door 内部会 applyState -> 同步派发 room:authority-state,
      // 那时 currentRoomId 还是旧房间, applyAuthorityState 会把 owner 判成
      // 「在别处」并销毁。这里先上「切房中」门闩: authority 只缓存不应用,
      // 等 switchRoom 完成后 (loadRoomData 建好 actor) 再放行并重放。
      this._roomSwitchInProgress = true;
      try {
        this.switchRoom(targetRoom);
      } finally {
        this._roomSwitchInProgress = false;
      }
      // 切房完成, 把「切房期间被缓存的 authority」应用到新房间。
      this.replayLatestAuthority();
      // 纯前端化 (2026-12-06): 还原之后要再广播一次状态 ——
      // owner 的落点是刚被 authority 还原的 (门定义里的 spawn),
      // 不广播的话本地仓库记的还是新房间的种子位置, 刷新就回不到 spawn。
      this.publishState();
    } catch (error) {
      console.error(`Failed to enter ${targetRoom} via ${doorId}`, error);
    } finally {
      if (this._ownerDoorPending === doorId) this._ownerDoorPending = null;
    }
  }

  /**
   * 阶段 5: 在 bedroom / study / bathroom 创建 1 个透明出口热点 → 返回 home。
   * 与 createDoorHotspots 互斥 (只在非 home 渲染),各自 push 到独立的 this.exitHotZones,
   * 切回 home 时由 cleanupRoom() 统一销毁,避免残留透明热点。
   * Phaser Zone 默认不可见,setInteractive 自动支持 mouse / touch / pointer。
   */
  createExitHotspots(roomId) {
    // 阶段 5: 显示 HTML 浮动按钮 (由 main.js 启动时创建,挂在 .room-game-frame 里)。
    // 之前的 Phaser SVG image 方案不行 — setScrollFactor(0) 不能真钉屏,
    // cameras.main.ignore() 又会让按钮完全不渲染。所以改成 HTML 按钮,
    // 用 CSS absolute 定位,跟 canvas 一起被 .room-game-frame 容器管理。
    // 点击按钮在 main.js 那里绑定,调 globalThis.__roomScene.switchRoom("home")。
    const exitBtn = document.getElementById("room-exit-btn");
    if (exitBtn) exitBtn.style.display = "flex";
  }

  /**
   * 公开入口:切换到 roomId。已加载则 no-op。
   * 同步执行 (cleanupRoom + loadRoomData 都不需要 await)。
   * 异常时抛 Error (调用方决定如何处理,例如 console.error)。
   */
  switchRoom(roomId) {
    if (roomId === this.currentRoomId) {
      return { roomId, switched: false };
    }
    if (!this.roomBundle?.rooms.some((r) => r.roomId === roomId)) {
      throw new Error(`Unknown roomId: ${roomId}`);
    }
    if (this.refreshingDefinitions) {
      // 不在 refresh 过程中切房,等下次手动调用
      throw new Error("Cannot switch room while refreshing furniture definitions");
    }
    this.cleanupRoom();
    this.loadRoomData(roomId);
    return { roomId, switched: true };
  }

  /**
   * 【单张图】调过的大小/位置 (2026-12-14)。
   *
   * 用户原话:「怎么可能整个角色一起调, 不同位置大小地方都不一样, 必须单张调」
   *   → key 是【那一格的贴图路径】, 每张图各有自己的 {scale, dx, dy}。
   *   → 存在 IndexedDB (RoomCharacterDB/meta, id="slotlayout:<path>")。
   */
  slotLayout(path) {
    const layout = path ? this.slotLayouts?.[path] : null;
    if (!layout) return { scale: 1, dx: 0, dy: 0 };
    return {
      scale: Number(layout.scale) || 1,
      dx: Number(layout.dx) || 0,
      dy: Number(layout.dy) || 0,
    };
  }

  /** 这张【贴图】的 layout (贴图 key → 原始路径 → slotLayouts)。 */
  textureLayoutFor(textureKey) {
    const path = this.textureKeyToPath?.[textureKey];
    return path ? this.slotLayout(path) : { scale: 1, dx: 0, dy: 0 };
  }

  // ---------------------------------------------------------------- 双人图 (2026-12-16)
  //
  // 【为什么单独做一套】
  //   双人图 (两个人同时用一件家具时换的那张合成图) 不在角色包里, 在 action-pack.json 的
  //   duoActions 里 —— 它的位置是【家具位置 + transform】定的, 不是角色站着的脚边。
  //   以前它:
  //     · 画的时候完全不理 slotLayouts → 用户调的大小永远不生效 (「还是小小的一张」)
  //     · 在「我的人物」里 pose 传 null → 预览贴在角色脚边 → 拖出来的位置跟床上的位置无关
  //   → 用户原话: 「双人睡觉图… 放大了, 位置也放好了, 结果还是小小的一张图,
  //                改了的状态没被用上」

  /** 去掉 ?v= 的物理路径 (素材页里那张槽位的 path 就是这个)。 */
  stripPathQuery(p) {
    return String(p == null ? '' : p).split('?')[0];
  }

  /** 这条双人图的【物理路径】(用户传过图时路径已换成 blob URL, 要反查回来)。 */
  duoPhysicalPath(definition) {
    if (!definition) return '';
    const store = globalThis.RoomCharacterStore;
    const pm = store && typeof store.pathMap === 'function' ? store.pathMap() : {};
    const original = pm[definition.path] || definition.path;
    return this.stripPathQuery(original);
  }

  /** 这条路径是不是某张双人图? 是的话返回那条定义。 */
  duoDefinitionForPath(path) {
    const phys = this.stripPathQuery(path);
    if (!phys) return null;
    const list = this.actionPack?.duoActions || [];
    for (const item of list) {
      if (!item || typeof item.path !== 'string') continue;
      if (this.duoPhysicalPath(item) === phys) return item;
    }
    return null;
  }

  /** 这张双人图自己调过的大小/位置。 */
  duoLayoutFor(definition) {
    return this.slotLayout(this.duoPhysicalPath(definition));
  }

  /**
   * 这张双人图贴图的【真实像素】(屋里画出来那张, 2026-12-16)。
   * charAdjustWorldSize 拿不到 naturalW/H 时会退到 CHARACTER_FRAME_WIDTH/HEIGHT
   * (192x304), 跟 bed-sleep.png 的 237x415 对不上 → 预览大小跟屋里画出来的不一样。
   */
  duoNaturalSize(definition) {
    const fallback = { w: CHARACTER_FRAME_WIDTH, h: CHARACTER_FRAME_HEIGHT };
    if (!definition) return fallback;
    try {
      const duoKey = this.duoActionTextureKey(definition.furniture, definition.id);
      const tex = this.textures?.get?.(duoKey);
      const src = tex && tex.getSourceImage ? tex.getSourceImage() : null;
      if (src && src.width && src.height) return { w: src.width, h: src.height };
    } catch (e) { /* ignore */ }
    return fallback;
  }

  /** 角色【当前显示的那张图】的 layout。 */
  layoutForActor(actor) {
    return this.textureLayoutFor(actor?.sprite?.texture?.key);
  }

  /** 角色在屋里的【显示位置】= 逻辑位置 + 这张图自己的偏移。 */
  setActorPosition(actor, x, y, keepOffset = false) {
    // 2026-12-15: keepOffset=true 时沿用走路中的 actor.posOffset ——
    //   到格那一下别按「当前播到的那帧走路图」的 offset 重新落位, 否则 sprite 会被拽一下。
    const layout = keepOffset
      ? (actor.posOffset || { dx: 0, dy: 0 })
      : this.layoutForActor(actor);
    actor.logicPos = { x, y };
    actor.sprite.setPosition(x + layout.dx, y + layout.dy);
    // sprite 身上实际带的就是这个偏移 —— updateActor 算方向要减它 (见 updateActor 注释)
    actor.posOffset = { dx: layout.dx, dy: layout.dy };
  }

  /**
   * 贴图路径 → 贴图 key 的表 (2026-12-14)。
   *
   * ⚠️ 小屋启动时角色包里的路径已经被换成 blob: URL (用户上传的图),
   *    所以这里记的是【blob URL → key】; 宿主给的是【原始路径】,
   *    要靠 RoomCharacterStore.pathMap() 反查回 blob URL。
   */
  buildCharacterTexturePathMap() {
    const map = {};
    const keyToPath = {};
    // path 可能是 blob: URL (用户上传过的图) → 换成宿主那份原始路径
    const store = globalThis.RoomCharacterStore;
    const pm = store && typeof store.pathMap === "function" ? store.pathMap() : {};
    const put = (path, key) => {
      if (!path) return;
      map[path] = key;
      keyToPath[key] = pm[path] || path;
    };
    for (const [id, role] of Object.entries(this.characterPack.roles || {})) {
      for (const [outfitId, outfit] of Object.entries(role.outfits || {})) {
        for (const direction of DIRECTIONS) {
          put(this.characterFramePath(outfit, "idle", direction),
            this.characterTextureKey(id, direction, "idle", outfitId));
          for (const frame of this.walkFrameKeysOf(outfit, direction)) {
            put(this.characterFramePath(outfit, "walk", direction, frame),
              this.characterTextureKey(id, direction, frame, outfitId));
          }
        }
        const actions = outfit.frames?.actions || {};
        for (const [pose, value] of Object.entries(actions)) {
          if (typeof value !== "string") continue;
          put(value, this.characterActionTextureKey(id, pose, null, outfitId));
        }
      }
    }
    this.characterTextureKeyByPath = map;
    this.textureKeyToPath = keyToPath;
  }

  // ---------------------------------------------------------------- 调整模式 (2026-12-14 重做)
  //
  // 【这一版跟上一版的区别】
  //   上一版: 把【屋里那个角色】摆到能摆这个姿势的家具上, 手指在 Phaser 画布上拖。
  //            用户真机实测: 「又不临时把图贴出来」「还要调API让AI去做个动作」
  //            「必须两个手指才能拖动, 缩放就异常困难」。
  //   这一版: 图和手势都交给【DOM 图层】(room/room-char-adjust.js, 照抄家庭影院),
  //            场景这边只负责三件事:
  //              ① 这张图在屋里【该多大】  charAdjustWorldSize
  //              ② 这张图【该贴哪】      charAdjustBaseline
  //              ③ 调完怎么【套回去】    charAdjustApply
  //
  // 【为什么图归 DOM 管】
  //   屋里启动时只从 IndexedDB 读一次图 —— 用户后来才传的那张屋里根本没有,
  //   上一版拿屋里那个角色当参照就什么都看不见 (「又不临时把图贴出来」)。
  //   DOM 图层直接回库取那张图, 跟屋里贴图在不在完全无关。

  /**
   * 这张图在屋里 scale=1 时的世界尺寸。
   *
   * - 站立/走路: 角色包的 displaySize (引擎 setDisplaySize 把它拉到那个大小)
   * - 动作姿势 (坐/睡…): 对应画布的尺寸 (引擎 setScale 画, 不拉)
   * - 「原图尺寸」姿势 (吧台/泡澡/搓泡泡): 贴图自己的像素
   */
  charAdjustWorldSize(req) {
    const pose = req && req.pose;
    if (pose) {
      const canvasName = this.characterPack?.actionCanvases?.[pose];
      if (canvasName && canvasName !== "free") {
        const c = this.characterPack?.canvases?.[canvasName];
        if (c && Array.isArray(c.size)) return { w: c.size[0], h: c.size[1] };
      }
      if (req.naturalW && req.naturalH) return { w: req.naturalW, h: req.naturalH };
    }
    const role = this.characterPack?.roles?.[req && req.role];
    const size = role && role.displaySize;
    if (Array.isArray(size)) return { w: size[0], h: size[1] };
    // 双人图这类没有角色的 → 用贴图自己的像素
    if (req.naturalW && req.naturalH) return { w: req.naturalW, h: req.naturalH };
    return { w: CHARACTER_FRAME_WIDTH, h: CHARACTER_FRAME_HEIGHT };
  }

  /**
   * 调整的基准: 这张图【现在】在屋里多大、贴在哪。
   *
   * 引擎那边每张图各自存一份 {scale, dx, dy} (见 slotLayout):
   *   scale = 贴图缩放倍数; dx/dy = 相对角色脚下往哪偏多少 (世界像素)。
   * 所以基准 = 角色脚下 + 这张图已存的偏移, 大小 = 自然尺寸 × 已存的倍数。
   * 用户在基准上拖出来的差量, 就是新的 dx/dy。
   */
  charAdjustBaseline(req) {
    // 2026-12-15: ignoreLayout=true → 问「原样」的基准 (1 倍、不偏移) ——
    //   「在屋里调」的「还原」要按它回到默认, 否则会把上次存的错偏移原样写回去。
    const ignoreLayout = !!(req && req.ignoreLayout);
    const L = ignoreLayout
      ? { scale: 1, dx: 0, dy: 0 }
      : this.slotLayout(req && req.path);
    const size = this.charAdjustWorldSize(req);
    const actor = this.actors.get(req && req.role);
    const pose = (req && req.pose) || null;
    // 2026-12-15: 动作图 (上床休息/坐沙发/泡澡/做饭…) 的基准 = 它真正会摆的那个位置,
    //   不是【角色站着的脚边】——
    //   以前用户照着站着的预览拖出来的偏移, 等 AI 上床时就被加到床上那张图上
    //   → 图被挪到床上别处 → 「调整过后的休息应该出现, 但就是消失了」。
    //   摆位定不下来 (这间房里没有那件家具) → 位置不由人定, 只能改大小。
    let offsetAllowed = true;
    let worldW = size.w * L.scale;
    let worldH = size.h * L.scale;
    let x = 0;
    let y = 0;
    let actionPlace = null;
    // 2026-12-16: 双人图 (两个人同时用一件家具时换的那张合成图) ——
    //   它的位置是【家具位置 + action-pack 的 transform】定的, 不是角色站着的脚边。
    //   以前这类槽位 pose 传的是 null → 走「站着」那条分支 → 预览贴在角色脚边,
    //   用户拖出来的偏移跟床上的位置毫无关系 (而且双人图本来也不读 layout → 白调)。
    const duoDef = this.duoDefinitionForPath(req && req.path);
    if (duoDef) {
      const t = duoDef.transform || {};
      const baseScale = Number(t.scale) || 1;
      // 大小用【屋里那张双人图贴图的真实像素】——
      //   charAdjustWorldSize 没拿到 naturalW/H 时会退到 CHARACTER_FRAME_WIDTH/HEIGHT
      //   (192x304), 跟 bed-sleep.png 的 237x415 对不上 → 预览大小跟屋里画出来的不一样。
      const nat = this.duoNaturalSize(duoDef);
      const natW = nat.w || size.w;
      const natH = nat.h || size.h;
      worldW = natW * baseScale * L.scale;
      worldH = natH * baseScale * L.scale;
      // 这件家具在当前这间房里吗? 在 → 位置就是真的
      let fx = null;
      let fy = null;
      for (const entry of this.furniture.values()) {
        if (entry.state && entry.state.asset === duoDef.furniture) {
          fx = entry.state.position.x + (Number(t.x) || 0);
          fy = entry.state.position.y + (Number(t.y) || 0);
          break;
        }
      }
      if (fx != null) {
        x = fx + L.dx;
        y = fy + L.dy;
      } else {
        // 这间房里没有这件家具 → 摆在画面中间 (偏移仍然是【相对真实位置】的微调)
        const cam = this.cameras.main;
        x = cam.midPoint.x + L.dx;
        y = cam.midPoint.y + L.dy;
      }
    } else if (pose) {
      const place = this.charAdjustActionPlacement(
        req && req.role, pose, req && req.naturalW, req && req.naturalH,
      );
      actionPlace = place;
      if (place && place.known) {
        x = place.x + L.dx;
        y = place.y + L.dy;
        worldW = place.worldW * L.scale;
        worldH = place.worldH * L.scale;
      } else {
        // 2026-12-16: 摆位定不下来 (家具在别的房间) 时【也允许拖】。
        //   以前这里直接禁掉 —— 但偏移其实是有用的:
        //   placeActorAtFurnitureAction → setActorPosition → layoutForActor
        //   会把 dx/dy 加在【真实摆位】上 → 拖一下就是相对真实位置的微调。
        //   以前禁掉只是因为基准不准, 不是因为偏移没用。
        //   (用户原话「浴室泡澡它没趴对地方, 我想换换又不能拖」)
        const scaleHint = place && place.scale ? place.scale : 1;
        worldW = size.w * scaleHint * L.scale;
        worldH = size.h * scaleHint * L.scale;
        const standing = (actor && actor.activeFurnitureAction && actor.state?.position)
          ? this.tileCenter(actor.state.position)
          : null;
        if (actor && actor.logicPos) {
          x = (standing || actor.logicPos).x;
          y = (standing || actor.logicPos).y;
        } else {
          const cam = this.cameras.main;
          x = cam.midPoint.x;
          y = cam.midPoint.y;
        }
      }
    } else if (actor && actor.logicPos) {
      // 2026-12-15: 角色正在床上/沙发上时, 动作摆位把 logicPos 改成了【床上的位置】——
      //   站着那张图的预览要落在【它站起来会站的那个格子】, 不然预览跟真位置对不上。
      const standing = (actor.activeFurnitureAction && actor.state?.position)
        ? this.tileCenter(actor.state.position)
        : null;
      const foot = standing || actor.logicPos;
      x = foot.x + L.dx;
      y = foot.y + L.dy;
    } else {
      // 角色不在屋里 → 摆在画面中间
      const cam = this.cameras.main;
      x = cam.midPoint.x;
      y = cam.midPoint.y;
    }
    // 2026-12-15: 基准要落在【看得见的范围】里 ——
    //   以前存的偏移把图甩到屋外时, 贴出来的预览整个在画面外 → 用户只看到一根条子,
    //   看着就是「那张图直接消失了」。这里把基准拉回可视区, 并把拉回来的量算进 dx/dy:
    //   「进来不动 = 什么都不改」仍然成立, 而点【完成】就能把图救回画面里。
    // 2026-12-15: 基准要落在【看得见的范围】里 ——
    //   以前存的偏移把图甩到屋外时, 贴出来的预览整个在画面外 → 用户只看到一根条子,
    //   看着就是「那张图直接消失了」。这里把基准拉回可视区, 并把拉回来的量算进 dx/dy:
    //   「进来不动 = 什么都不改」仍然成立, 而点【完成】就能把图救回画面里。
    //
    // ⚠ 2026-12-15 再修正: 旧口径要求【整张图都在画面里】, 可相机是跟着角色走的 ——
    //   角色的头本来就经常在画面上沿外面 (实测 18 个槽位里 8 个被夹:
    //   坐沙发的头、做饭的肩、睡觉的身子…)。一夹, 预览就跟屋里真实摆位对不上
    //   (实测差 30~320 世界像素), 用户照着预览拖 → 偏移落到别的位置 → 图又跑了
    //   —— 跟之前「AI 一上床图就消失」是同一个病根。
    //   现在改成【至少 25% 看得见就不碰它】(跟拖动时 clampAnchor 同一个口径),
    //   只有图几乎整个在画面外 (真的「消失了」) 才救, 而且只挪到刚刚看得见的程度。
    //
    // ⚠ 动作姿势 (上床/坐沙发/做饭…) 的位置是【家具定的】, 一点都不准都不能挪:
    //   挪了预览就跟真实摆位对不上。所以动作图一律不夹 —— 真看不见了让用户点【还原】,
    //   还原写的就是 {1,0,0}, 图会原样回到床/沙发上, 那才是真的「救回来」。
    const view = this.cameras.main.worldView;
    let dx = L.dx;
    let dy = L.dy;
    const actionPlaced = !!(pose && actionPlace && actionPlace.known);
    // 2026-12-16: 双人图的位置也是家具定的 → 跟动作姿势一样不夹 (夹了就跟真实位置对不上)
    const duoPlaced = !!duoDef;
    if (!ignoreLayout && !actionPlaced && !duoPlaced && view && view.width > 0 && view.height > 0) {
      const MIN_VISIBLE = 0.25;
      const halfW = worldW / 2;
      const overlap = (a, b, c, d) => Math.max(0, Math.min(b, d) - Math.max(a, c));
      // sprite 的 origin 是 (0.5, 1): x 是水平中心, y 是底边中点
      const visX = overlap(x - halfW, x + halfW, view.x, view.x + view.width) / worldW;
      const visY = overlap(y - worldH, y, view.y, view.y + view.height) / worldH;
      let nx = x;
      let ny = y;
      if (visX < MIN_VISIBLE) {
        // 整张图在画面左边 / 右边 → 把锚点挪进画面
        if (x + halfW <= view.x) nx = view.x;
        else if (x - halfW >= view.x + view.width) nx = view.x + view.width;
      }
      if (visY < MIN_VISIBLE) {
        // 整张图在画面上边 → 底边挂下来 25%; 在下边 → 锚点抬到画面下沿
        if (y <= view.y) ny = view.y + MIN_VISIBLE * worldH;
        else if (y - worldH >= view.y + view.height) ny = view.y + view.height;
      }
      if (nx !== x || ny !== y) {
        dx = L.dx + (nx - x);
        dy = L.dy + (ny - y);
        x = nx;
        y = ny;
      }
    }
    return {
      worldW: worldW,
      worldH: worldH,
      worldX: x,
      worldY: y,
      scale: L.scale,
      dx: dx,
      dy: dy,
      // 2026-12-15: 位置能不能由人来定 (动作图摆位定不下来时是 false)
      offsetAllowed: offsetAllowed,
    };
  }

  /**
   * 调完: 套回这张图。
   *
   * 立刻生效: 角色正在用这张图的话, 马上换成新的大小/位置。
   * 存盘: 宿主那边收到结果会写进 IndexedDB, 下次进屋自动套上。
   */
  charAdjustApply(path, layout, opts) {
    if (!path) return null;
    const L = {
      scale: Number(layout && layout.scale) || 1,
      dx: Number(layout && layout.dx) || 0,
      dy: Number(layout && layout.dy) || 0,
    };
    this.slotLayouts[path] = L;
    for (const actor of this.actors.values()) {
      if (actor.activeFurnitureAction) {
        // 2026-12-15: 正在家具上做动作的 (比如躺在床上调「上床休息」那张) →
        //   重新摆一次, 立刻看到新的大小/位置 (以前直接跳过, 看着像没生效)。
        // 2026-12-16: 改走 refreshFurnitureActionVisual —— 它认得出「这件家具上是双人图」
        //   (双人的时候画面上画的是那张合成图, 不是角色自己的 sprite),
        //   以前只 placeActorAtFurnitureAction → 双人图怎么调都不刷新。
        this.refreshFurnitureActionVisual(actor.activeFurnitureAction.furnitureId);
        continue;
      }
      const key = actor.sprite && actor.sprite.texture && actor.sprite.texture.key;
      if (!key) continue;
      this.setActorTexture(actor, key, this.actorTextureIsWalk(actor, key));
    }
    // 2026-12-15: 保存后让屋里这个角色【直接显示刚调的那张图】——
    //   以前只改「角色当前正显示的那张」: 调的要是别的朝向 / 走路帧, 预览一收,
    //   屋里什么都不会变 (用户原话「点保存以后, 那张图直接消失了」)。
    if (opts && opts.role) this.showAdjustedFrame(opts.role, path);
    return L;
  }

  /**
   * 一次套上【好几张图】的新大小 (2026-12-15)。
   *
   * 素材页「按调过的那张」用 —— 勾一组 → 一次全改完, 屋里立刻能看到。
   * 只改大小/位置, **不**切角色当前显示的那张 (那是「在屋里调」保存时干的事)。
   */
  applyCharLayouts(layouts) {
    const list = Array.isArray(layouts) ? layouts : [];
    let n = 0;
    for (const item of list) {
      if (!item || !item.path) continue;
      this.charAdjustApply(item.path, item, null);
      n += 1;
    }
    return n;
  }

  /**
   * 「在屋里调」某个动作图/双人图之前, 先把小屋切到【那件家具所在的房间】(2026-12-16)。
   *
   * 【为什么】用户原话: 「宠物的图… 浴室泡澡它没趴对地方, 我想换换又不能拖」。
   *   动作图/双人图的位置是【家具】定的 —— 不在它那间房的时候, 预览只能摆个替身,
   *   用户拖出来的偏移就是盲调 (以前干脆直接禁掉拖动, 用户更没法改)。
   *   → 先切到那间房, 预览就落在真的浴缸/床上, 拖动才有意义。
   *
   * 【安全性】
   *   切房只改【前端的画面】(角色的权威位置在宿主/后端那边, 不受影响);
   *   调完宿主会把小屋收起来, 下次打开又回到原来的房间。
   *
   * @returns {Promise<string|null>} 切过去的房间 id (没切成返回 null)
   */
  async prepareCharAdjustRoom(req) {
    const target = this.roomForCharAdjust(req);
    if (!target) return null;
    if (target === this.currentRoomId) {
      // 已经在那间房了 → 照样把相机对准那件家具
      this.focusCharAdjustCamera(req);
      return target;
    }
    try {
      this.switchRoom(target);
    } catch (e) {
      console.warn('[在屋里调] 切房失败:', e);
      return null;
    }
    // 换房本身是同步的 (cleanupRoom + loadRoomData), 但家具贴图要等资源;
    // 等家具真的建出来再返回 (最多 6 秒)。
    for (let i = 0; i < 60; i += 1) {
      if (this.currentRoomId === target && this.furniture && this.furniture.size > 0) {
        // 2026-12-16: 相机对准那件家具 —— 切房后相机是 centerOn(房间中心),
        //   床/浴缸可能在屏幕外 → 预览看不见也拖不动。
        this.focusCharAdjustCamera(req);
        return target;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (this.currentRoomId === target) {
      this.focusCharAdjustCamera(req);
      return target;
    }
    return null;
  }

  /**
   * 「在屋里调」时, 把相机对准【那张图该待的地方】(2026-12-16)。
   *
   * 【为什么必须有】
   *   相机默认 centerOn(房间中心), 而床在卧室【最左边】(x=211) →
   *   预览图有一大半在屏幕外 (实测 rect.x = -95) →
   *   用户看不见自己在调什么, 手指也落在屏幕外 → 拖都拖不动。
   *   (探针里那两条「拖动无效 / 完成没存下」就是这么来的 —— 但对真用户也一样。)
   *
   * 【对准哪儿】
   *   对准【真实摆位】: 双人图 = 家具位置 + action-pack 的 transform;
   *   动作图 = 槽位 anchor 算出来的位置 (跟 placeActorAtFurnitureAction 同一套)。
   *   ⚠ 不能用 charAdjustBaseline 的返回值 —— 那个可能被【可见性夹取】改过,
   *   夹过的位置跟屋里真实摆位对不上, 对准它等于白对。
   *   (双人图/动作图本来就不参与夹取, 但这里仍然自己算, 不依赖那条规则。)
   */
  focusCharAdjustCamera(req) {
    const cam = this.cameras.main;
    if (!cam || !req) return null;
    const pose = req.pose || null;
    const duoDef = this.duoDefinitionForPath(req.path);
    let x = null;
    let y = null;
    let h = 0;
    if (duoDef) {
      // 双人图: 位置 = 家具位置 + transform (+ 用户调过的偏移)
      const t = duoDef.transform || {};
      const L = this.duoLayoutFor(duoDef);
      for (const entry of this.furniture.values()) {
        if (entry.state && entry.state.asset === duoDef.furniture) {
          x = entry.state.position.x + (Number(t.x) || 0) + (L.dx || 0);
          y = entry.state.position.y + (Number(t.y) || 0) + (L.dy || 0);
          break;
        }
      }
      const nat = this.duoNaturalSize(duoDef);
      h = (nat.h || 0) * (Number(t.scale) || 1);
    } else if (pose) {
      // 动作图: 位置 = 槽位 anchor (跟屋里摆位同一套算法)
      const place = this.charAdjustActionPlacement(req.role, pose, req.naturalW, req.naturalH);
      if (place && place.known) {
        const L = this.slotLayout(req.path);
        x = place.x + (L.dx || 0);
        y = place.y + (L.dy || 0);
        h = place.worldH;
      }
    }
    if (x == null || y == null) return null;
    // 锚点是【底边中点】(sprite origin 0.5,1) → 对准图片中心, 整张图才在画面中间
    cam.centerOn(x, y - h * 0.5);
    cam.preRender();
    this.publishCameraState();
    return { x, y, h };
  }

  /** 这张动作图/双人图该待在哪间房 (家具在那间房)。 */
  roomForCharAdjust(req) {
    if (!req) return null;
    // ① 双人图 → 按家具名找
    const duoDef = this.duoDefinitionForPath(req.path);
    if (duoDef) {
      const room = this.roomWithFurnitureAsset(duoDef.furniture);
      if (room) return room;
    }
    // ② 动作图 → 按「谁 + 什么姿势」找
    const roleId = req.role || '';
    const pose = req.pose || null;
    if (roleId && pose) {
      const room = this.roomWithActionSlot(roleId, pose);
      if (room) return room;
    }
    return null;
  }

  /** 哪间房里有这件家具 (按 asset 名)。 */
  roomWithFurnitureAsset(asset) {
    if (!asset) return null;
    const rooms = this.roomBundle?.rooms || [];
    for (const room of rooms) {
      const roomId = room.roomId;
      if (!roomId) continue;
      if (roomId === this.currentRoomId) {
        for (const entry of this.furniture.values()) {
          if (entry.state && entry.state.asset === asset) return roomId;
        }
        continue;
      }
      const state = this.cachedRoomState(roomId);
      if (!state) continue;
      for (const item of (state.furniture || [])) {
        if (item && item.asset === asset) return roomId;
      }
    }
    return null;
  }

  /** 哪间房里有「这个角色摆这个姿势」的槽位。 */
  roomWithActionSlot(roleId, pose) {
    const rooms = this.roomBundle?.rooms || [];
    for (const room of rooms) {
      const roomId = room.roomId;
      if (!roomId) continue;
      let furniture = [];
      if (roomId === this.currentRoomId) {
        for (const entry of this.furniture.values()) {
          if (entry.state) furniture.push(entry.state);
        }
      } else {
        const state = this.cachedRoomState(roomId);
        furniture = (state && state.furniture) || [];
      }
      for (const item of furniture) {
        // 2026-12-16: 宠物的槽位在 petSlots 里 → 两边合并着扫 (见 slotsForInteraction)
        for (const interaction of this.interactionsOf(item)) {
          const definition = ACTION_POSES[interaction];
          if (!definition) continue;
          const onFloorLayer = item.layers?.some((layer) => layer.role === "floor");
          let usePose = definition.pose;
          if (definition.pose === "sit" && onFloorLayer) usePose = "sit_floor";
          if (pose && usePose !== pose) continue;
          const slotList = this.slotsForInteraction(item, interaction);
          const slot = slotList.find((s) => (s.actorIds || []).includes(roleId)) || slotList[0];
          if (!slot) continue;
          return roomId;
        }
      }
    }
    return null;
  }

  /** 别的房间的 initial-state (preload 缓存在 Phaser cache 里)。 */
  cachedRoomState(roomId) {
    try {
      return this.cache?.json?.get(`room-${roomId}-initial`) || null;
    } catch (e) {
      return null;
    }
  }

  /**
   * 把角色切到「刚调的那张图」上 (2026-12-15)。
   * 只在它是这个角色的【站立帧】时切 (动作姿势 / 走路帧归动作和步态管, 不能硬摆)。
   * 按贴图 key→原始路径反查, 所以用户上传过的图 (包里路径已换成 blob URL) 也能对上。
   */
  showAdjustedFrame(roleId, path) {
    const actor = this.actors.get(roleId);
    if (!actor || !actor.sprite || actor.activeFurnitureAction) return false;
    const outfit = this.characterOutfitId(roleId);
    for (const dir of DIRECTIONS) {
      const key = this.characterTextureKey(roleId, dir, "idle", outfit);
      if (this.textureKeyToPath?.[key] !== path) continue;
      actor.state.direction = dir;
      actor.path = [];
      actor.sprite.setVelocity(0, 0);
      this.setActorTexture(actor, key, false);
      return true;
    }
    return false;
  }

  /** 这个贴图是不是走路帧 (走路帧要乘 WALK_DISPLAY_SCALE 补偿)。 */
  actorTextureIsWalk(actor, key) {
    const outfit = this.characterOutfitId(actor.state.id);
    const frames = (this.characterPack?.roles?.[actor.state.id]?.outfits?.[outfit]?.frames?.walk) || {};
    for (const dir of Object.keys(frames)) {
      const byFrame = frames[dir] || {};
      for (const frame of Object.keys(byFrame)) {
        if (this.characterTextureKey(actor.state.id, dir, frame) === key) return true;
      }
    }
    return false;
  }

  /** 调整模式开关 (手指归那层图, 相机别动)。 */
  charAdjustBegin(req) {
    this.charAdjust = { path: req && req.role, role: req && req.role };
    // 别让他一边走一边被拖
    const actor = this.actors.get(req && req.role);
    if (actor) {
      actor.path = [];
      actor.sprite.setVelocity(0, 0);
    }
  }

  charAdjustEnd() {
    this.charAdjust = null;
  }

  createActor(state) {
    const style = this.characterPack.roles[state.id];
    if (!style) throw new Error(`Unknown Room character: ${state.id}`);

    const start = this.tileCenter(state.position);
    state.clothes = this.characterClothes(state);
    // 2026-12-14: 这张图 (idle) 自己调过的大小/位置
    const idleKey = this.characterTextureKey(state.id, state.direction, "idle", state.clothes);
    const layout = this.textureLayoutFor(idleKey);
    const sprite = this.physics.add.sprite(start.x + layout.dx, start.y + layout.dy, idleKey);
    sprite.setOrigin(0.5, 1);
    // 房间 × 角色 的站姿体型微调 (见 ROOM_CHARACTER_SCALE 注释)。
    // 乘进 baseDisplay 而不是只乘这一处 —— setActorTexture (走路补偿) 和
    // clearActorActionVisual (动作结束恢复) 都以 baseDisplay 为准, 改基准它们自动跟随。
    // 坐姿不走这里: placeActorAtFurnitureAction 用 slot.scale 直接 setScale, 与本系数无关。
    const roomScale = ROOM_CHARACTER_SCALE[this.currentRoomId]?.[state.id] ?? 1;
    // 2026-12-14: 用户调的大小乘在这里 —— 站着/走着/坐着/躺着一起变,
    //   免得角色一动起来就忽大忽小。
    sprite.setDisplaySize(
      style.displaySize[0] * roomScale * layout.scale,
      style.displaySize[1] * roomScale * layout.scale,
    );
    // 记下基准体型, 走路帧要用它算补偿后的显示尺寸
    const baseDisplay = {
      width: style.displaySize[0] * roomScale,
      height: style.displaySize[1] * roomScale,
    };
    sprite.setCollideWorldBounds(true);
    const unscaledFootWidth = CHARACTER_FOOT_WIDTH / Math.abs(sprite.scaleX);
    const unscaledFootHeight = CHARACTER_FOOT_HEIGHT / Math.abs(sprite.scaleY);
    sprite.body.setSize(unscaledFootWidth, unscaledFootHeight).setOffset(
      (CHARACTER_FRAME_WIDTH - unscaledFootWidth) / 2,
      CHARACTER_FRAME_HEIGHT - unscaledFootHeight,
    );
    const wallCollider = this.physics.add.collider(sprite, this.wallLayer);

    const label = this.add.text(
      start.x,
      start.y - CHARACTER_FRAME_HEIGHT - 4,
      state.displayName || style.displayName,
      {
        color: "#fff8ed",
        fontFamily: "ui-monospace, monospace",
        fontSize: "28px",
        padding: { x: 10, y: 5 },
        backgroundColor: style.labelBackground,
      },
    ).setOrigin(0.5, 1).setDepth(5000).setVisible(false);  // user wants name hidden

    const actionBadge = this.add.text(start.x, start.y + 6, "", {
      color: "#56463f",
      fontFamily: "ui-monospace, monospace",
      fontSize: "28px",
      padding: { x: 10, y: 5 },
      backgroundColor: "#fff1cf",
    }).setOrigin(0.5, 0).setDepth(5000).setVisible(false);

    this.actors.set(state.id, {
      state,
      sprite,
      label,
      actionBadge,
      wallCollider,
      path: [],
      walkFrame: 0,
      walkFrameElapsed: 0,
      actionFrame: 0,
      actionFrameElapsed: 0,
      // 阶段 9 (2026-09-23): 防重复切房标记,applyAuthorityCharacter enter 分支写入,切房时清掉。
      pendingEnterDoor: null,
      baseDisplay,
      // 逻辑位置 (不含这张图的偏移); setActorPosition 会更新它
      logicPos: { x: start.x, y: start.y },
      // 2026-12-15: sprite 当前位置里【实际加过】的偏移 (updateActor 算方向要减它;
      //   不能减「当前贴图」的 offset —— 走路帧每帧换图会让方向乱跳, 见 updateActor 注释)
      posOffset: { dx: layout.dx, dy: layout.dy },
      // 步速跟随后端: RoomServiceClient 下发的 character.speed。
      // 后端 core.py._character_speed() 是唯一权威(默认 owner 1.0 / companion 0.5),
      // 这里再写死一次就会出现两边不同速 -> 后端先走完 -> 前端被 setPosition 瞬移。
      walkSpeed: Number(state.speed) || 1,
    });
  }

  /**
   * 换角色贴图, 并同步显示尺寸。
   * walking=true 时按 WALK_DISPLAY_SCALE 放大, 抵消素材里走路帧画得比 idle 矮的问题
   * (脚锚点不变, 所以人是"长高"而不是"飘起来")。
   */
  setActorTexture(actor, key, walking) {
    const base = actor.baseDisplay;
    if (!base) {
      return actor.sprite.setTexture(key);
    }
    const layout = this.textureLayoutFor(key);
    const k = (walking ? WALK_DISPLAY_SCALE : 1) * layout.scale;
    actor.sprite.setTexture(key).setDisplaySize(base.width * k, base.height * k);
    // 2026-12-14: 每张图偏移不一样 (站着/坐着/躺着各有各的) →
    //   不在走路时按【这张图】的偏移重新落位。走路中不动 (位置由速度驱动)。
    if (!walking && actor.logicPos) {
      actor.sprite.setPosition(actor.logicPos.x + layout.dx, actor.logicPos.y + layout.dy);
      // 2026-12-15: 记下 sprite 身上实际加过的偏移 (updateActor 算方向要减它)
      actor.posOffset = { dx: layout.dx, dy: layout.dy };
    }
    return actor.sprite;
  }

  /**
   * 家具显示名。实例 ID 形如 `bedroom-bed-1` 不在 FURNITURE_NAMES 里,
   * 所以按 id 查不到时回退到 asset (类型 ID), 再回退到通用「家具」。
   * v3 Step 11 (2026-10-01) 随 addFurniture 引入。
   */
  furnitureLabel(state) {
    return FURNITURE_NAMES[state?.id]
      ?? FURNITURE_NAMES[state?.asset]
      ?? FURNITURE_NAMES[state?.runtime_id]
      ?? "家具";
  }

  /**
   * v3 Step 11 (2026-10-01): 新增一个家具实例 —— createFurniture() 的**上层入口**。
   *
   *   addFurniture(definition, room, position)
   *     → 本地合法性预检 (isFurniturePlacementValid)
   *     → 分配实例 ID + 存浏览器本地 (纯前端化, 2026-11)
   *     → createFurniture(state) + rebuildFurnitureTiles()
   *     → saveFurnitureLayout() 让 Build Mode 拖动能继续存本地
   *
   * ⚠️ 2026-11 纯前端化: 这一步**不再**走 POST /furniture 写后端 SQLite。
   *    以前必须「停服 → 写库 → 起服」才能加一件家具, 而且加出来的东西只在 DB 里,
   *    种子的 initial-state.json 看不到它 —— 前端 preload 时压根不知道这件家具存在。
   *    现在实例连定义一起存在浏览器本地, 刷新由 applyLocalInstances() 重建。
   *
   * definition 直接吃现有 furniture state schema, 不需要先注册进任何目录。
   * 同一种 definition 可以反复添加, 每次得到不同实例 ID (本地分配)。
   *
   * room 必须是当前视野房间, 否则只落本地不本地渲染 —— 避免把家具画到
   * 「当前显示的这间房」上。进入那间房时 loadRoomData() 会把它读出来。
   *
   * 失败一律 throw, 错误文案沿用项目现有的 snake_case 风格
   * (furniture_footprint_on_wall / layout_collision 等)。
   */
  async addFurniture(definition, room, position) {
    const roomId = String(room ?? "").trim();
    if (!roomId) throw new Error("room_id_must_not_be_empty");
    if (!this.roomBundle?.rooms.some((item) => item.roomId === roomId)) {
      throw new Error(`unknown_room: ${roomId}`);
    }
    if (!definition || typeof definition !== "object") {
      throw new Error("furniture_definition_invalid");
    }

    const layers = Array.isArray(definition.layers) ? definition.layers : [];
    if (!layers.length) throw new Error("furniture_layers_missing");
    for (const layer of layers) {
      if (!layer?.texture) throw new Error("furniture_layers_invalid");
      const textureKey = this.furnitureLayerTextureKey(definition, layer);
      // 贴图必须已 preload —— 否则会在后端落库之后才炸, 留下双状态不一致。
      if (!this.textures.exists(textureKey)) {
        throw new Error(`furniture_texture_missing: ${textureKey}`);
      }
    }

    const place = { ...(position ?? definition.position ?? {}) };
    const pos = { x: Math.round(Number(place.x)), y: Math.round(Number(place.y)) };
    if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y)) {
      throw new Error("furniture_position_invalid");
    }

    const rawFootprint = definition.footprint ?? {};
    const footprint = {
      x: Math.round(Number(rawFootprint.x)),
      y: Math.round(Number(rawFootprint.y)),
      width: Math.round(Number(rawFootprint.width)),
      height: Math.round(Number(rawFootprint.height)),
    };
    if (![footprint.x, footprint.y, footprint.width, footprint.height].every(Number.isInteger)
      || footprint.width < 1 || footprint.height < 1) {
      throw new Error("furniture_footprint_invalid");
    }

    // 1) 本地预检: 走现有 isFurniturePlacementValid, 不新造碰撞规则。
    //    只有当前房间才有本地图层可校验, 别的房间交给后端用 room-map 判。
    const isCurrentRoom = roomId === this.currentRoomId;
    if (isCurrentRoom) {
      const probe = {
        state: {
          ...JSON.parse(JSON.stringify(definition)),
          id: "__add_furniture_probe__",
          position: pos,
          footprint,
        },
      };
      if (!this.isFurniturePlacementValid(probe, footprint, this.currentActorTiles())) {
        throw new Error("furniture_placement_invalid");
      }
    }

    // 2) 本地实例化 (纯前端化, 2026-11): 分配实例 ID + 存浏览器本地, 不再走后端落库。
    //    以前这一步是 POST /furniture 写 SQLite, 于是「加一件家具」必须先停服、起服,
    //    而且加出来的东西只在 DB 里 —— 前端种子看不到, 刷新就消失。
    const instanceId = this.allocateLocalFurnitureId(definition, roomId);

    // 3) 存本地 —— 存的是**定义**, 落点另由 saveFurnitureLayout() 统一写 layout 键。
    //    存定义才能在刷新后重建出同一件家具 (种子里只有家具类型, 没有这个实例)。
    const saved = this.saveLocalEdit({
      instances: {
        [instanceId]: {
          definition: JSON.parse(JSON.stringify(definition)),
          position: pos,
          footprint,
        },
      },
    }, roomId);
    if (!saved) throw new Error("furniture_local_save_failed");

    // 4) 本地建出来 —— 复用 createFurniture(), 不复制它的 sprite/layer 逻辑。
    const state = this.furnitureStateFrom(definition, {
      id: instanceId,
      runtime_id: instanceId,
      position: pos,
      footprint,
      // 首次放置即默认锚点; 不继承 definition 里可能存在的旧 default_*。
      default_position: pos,
      default_footprint: footprint,
    });

    let entry = null;
    if (isCurrentRoom) {
      this.createFurniture(state);
      entry = this.furniture.get(state.id) ?? null;
      this.rebuildFurnitureTiles();
      this.refreshAllFurnitureActionVisuals();
      this.saveFurnitureLayout();
      this.publishState();
    }
    return { furniture_id: instanceId, furniture: state, rendered: Boolean(entry), state };
  }

  /**
   * 家具 state 的**唯一**构造函数 (v3 Step 11)。
   *
   * 两条路径共用它, 保证产出同一种 state, 不会各自长出一套 schema:
   *   - addFurniture()           —— 本地新建
   *   - applyAuthorityState()    —— 刷新后按后端权威状态补建
   *
   * source 可以是 addFurniture 的 definition, 也可以是后端 snapshot 里的一整件家具。
   * overrides 里的字段优先; default_position / default_footprint 缺省时
   * 一律取「本次放置值」, 不会把 source 自带的旧默认坐标带进新实例。
   */
  furnitureStateFrom(source, overrides = {}) {
    const state = JSON.parse(JSON.stringify(source ?? {}));
    state.id = overrides.id ?? state.id;
    state.runtime_id = overrides.runtime_id ?? state.runtime_id ?? state.id;
    state.asset = overrides.asset ?? state.asset ?? state.id;
    state.type = state.type ?? "furniture";
    state.interactions = Array.isArray(state.interactions) ? state.interactions : [];
    state.blocking = state.blocking ?? true;
    if (!Array.isArray(state.layers) || !state.layers.length) {
      throw new Error("furniture_layers_missing");
    }
    state.interactiveLayer = state.interactiveLayer ?? state.layers[0].id;
    if (overrides.position) state.position = { ...overrides.position };
    if (overrides.footprint) state.footprint = { ...overrides.footprint };
    if (overrides.default_position) state.default_position = { ...overrides.default_position };
    if (overrides.default_footprint) state.default_footprint = { ...overrides.default_footprint };
    // 首次放置即默认锚点 —— createFurniture() 会据此填 entry.defaultPosition/Footprint,
    // 后续 Build Mode 拖动才能用 layoutFromDefinition 正确推算 footprint。
    state.default_position = { ...(state.default_position ?? state.position) };
    state.default_footprint = { ...(state.default_footprint ?? state.footprint) };
    return state;
  }

  createFurniture(state) {
    if (!Array.isArray(state.layers) || state.layers.length === 0) {
      throw new Error(`Room furniture is missing v2 layers: ${state.id}`);
    }
    // ⚠️ 缺层绝不能 throw (2026-10-12 实踩)。
    //
    // 原来这里一旦发现 texture 不存在就直接抛, 异常一路冒到 loadRoomData 外面,
    // 结果是**整间房**只建了背景: 后面所有家具不建、角色也不建,
    // 最后表现成「两个娃站在地板上怎么切姿势都不动」——
    // 用户看到的症状是「休息模式切换不了」, 真正原因跟姿势毫无关系。
    //
    // 两张大图 (pink-european-bed/back.png 1.5 MB / blanket-front.png 1.8 MB)
    // 偶发没解出来就足够触发一次。所以改成: 缺哪层跳哪层, 剩下的照常建。
    const layerSprites = new Map();
    const missingLayers = [];
    for (const layer of state.layers) {
      const textureKey = this.furnitureLayerTextureKey(state, layer);
      if (!this.textures.exists(textureKey)) {
        missingLayers.push({ layerId: layer.id, wantedKey: textureKey });
        continue;
      }
      layerSprites.set(
        layer.id,
        this.add.image(state.position.x, state.position.y, textureKey).setOrigin(0.5, 1),
      );
    }
    if (missingLayers.length) {
      console.warn(`[createFurniture] ${state.id} 跳过缺失贴图层`, {
        missingLayers,
        textureState: state.textureState,
        loadedFurnitureKeys: this.textures.getTextureKeys()
          .filter((key) => key.startsWith("furniture-")),
      });
    }
    // 一层都没建出来 = 这件家具根本没法显示, 别往 entry 里塞空壳
    // (后续 furnitureSprites / layout 计算都假设至少有一层存在)。
    if (layerSprites.size === 0) return null;
    const interactiveLayerId = state.interactiveLayer ?? state.layers[0].id;
    const sprite = layerSprites.get(interactiveLayerId)
      ?? layerSprites.get(state.layers.find((layer) => layerSprites.has(layer.id))?.id);
    if (!sprite) throw new Error(`Missing interactive Room layer: ${state.id}:${interactiveLayerId}`);

    sprite.setInteractive({
      useHandCursor: !state.pointerPassthrough,
      cursor: state.pointerPassthrough ? "default" : "pointer",
    });
    sprite.setData("furnitureId", state.id);
    this.input.setDraggable(sprite, true);
    sprite.on("pointerdown", (pointer, _localX, _localY, event) => {
      if (this.buildMode) return;
      if (state.pointerPassthrough) return;
      // 2026-10-30 (用户报「宠物屋左上角那一大片空白地板还是无法行走」):
      // sprite 的命中区是**整个矩形**, 贴图里透明的像素照样点得到这个 sprite。
      // 于是 pointerdown 里 event.stopPropagation() + clickingFurniture=true
      // 把这次点击吃掉了 -> endCameraGesture 不再调 handleGroundClick
      // -> 点空白等于点家具 -> 小人永远走不过去。
      //
      // 修法: 落点不在这件家具的【可点区域】时不吃这次点击, 让它落到地板上。
      // 可点区域分两种 (见 furniturePointIsInteractive):
      //   ① 家具写了 hitRect (照着交互层贴图像素量的矩形) -> 就按那个矩形判。
      //      2026-12-17 用户报「卧室地毯/床点哪儿都弹坐下, 小人没地方下脚」。
      //   ② 没写 hitRect -> 用 solid 遮罩 (和「哪里能走」是同一份数据)。
      const worldPoint = this.cameras.main.getWorldPoint(pointer.x, pointer.y);
      if (!this.furniturePointIsInteractive(state, worldPoint, sprite)) return;
      event?.stopPropagation();
      this.clickingFurniture = true;        // 标记本次 click 是家具, endCameraGesture 别关菜单
      // 2026-12-12: 「跳转类」家具 (书房墙上那台大电视) ——
      //   点了直接跳走: 不弹操作菜单, 也不让谁走过去演一个动作。
      //   做法照沙发那张: 透明遮罩当热区, 点哪儿算哪儿。
      if (state.openTarget) {
        this.openFurnitureTarget(state.id, state.openTarget);
        return;
      }
      // 2026-12-16: 弹窗类家具 (卧室衣柜) —— 点了直接弹面板, 不弹操作菜单
      if (state.openPanel) {
        this.openFurniturePanel(state.id, state.openPanel);
        return;
      }
      this.showFurnitureActions(state.id);
    });

    const entry = {
      state,
      sprite,
      layerSprites,
      defaultPosition: { ...state.position },
      defaultFootprint: { ...state.footprint },
    };
    this.furniture.set(state.id, entry);
    this.syncFurnitureSprite(entry);
    // Step 10 (2026-09-29) 临时工具: ?hideFurniture=1 隐藏家具渲染, 便于目视绘制 room-map。
    // 只对 sprite setVisible(false); entry.state / footprint / this.furniture 全部不动,
    // 数据与碰撞完全不变, 去掉 URL 参数即恢复。
    if (this.hideFurnitureRequested) this.hideFurnitureSprites(entry);
    // 单件隐藏: state.visible === false 只藏这一件的渲染, 数据/碰撞/寻路完全不变。
    // 用于「旧家具还占着 scenes 但已经不想要了」的情况, 比删数据安全可逆。
    if (state.visible === false) this.hideFurnitureSprites(entry);
  }

  /**
   * Step 10 临时工具: 隐藏单件家具的所有图层 sprite (纯视觉)。
   * 不修改 entry.state / footprint / blocking / this.furniture 内容。
   */
  hideFurnitureSprites(entry) {
    for (const sprite of this.furnitureSprites(entry)) sprite.setVisible(false);
  }

  /** Step 10 临时工具: 隐藏当前房间全部家具 (纯视觉)。 */
  hideAllFurniture() {
    this.hideFurnitureRequested = true;
    for (const entry of this.furniture.values()) this.hideFurnitureSprites(entry);
  }

  furnitureLayerTextureKey(state, layer) {
    const alias = state.textureState && layer.textures
      ? layer.textures[state.textureState]
      : layer.texture;
    return `furniture-${alias}`;
  }

  furnitureLayerTransform(layer) {
    const transform = layer.transform ?? {};
    const scale = Number(transform.scale) || 1;
    return {
      x: Number(transform.x) || 0,
      y: Number(transform.y) || 0,
      scale,
      // scaleX / scaleY 缺省时跟 scale 走 (老数据只有 scale 字段)。
      //
      // ⚠️ 为什么要单独开这两个轴: 原来只写 scale, 渲染走 setScale(transform.scale),
      // **一个标量同时作用于 X 和 Y** —— 所以 scale=-1 是把贴图**转 180°**,
      // 不是左右镜像。左右翻会把「近大远小」的纵深排布整个上下颠倒 (2026-10-29 实踩:
      // 客厅那组三张吧凳被翻成了倒的)。要真正的左右镜像只能写
      // scaleX=-1 + scaleY=1。
      scaleX: transform.scaleX === undefined ? scale : (Number(transform.scaleX) || 1),
      scaleY: transform.scaleY === undefined ? scale : (Number(transform.scaleY) || 1),
    };
  }

  furnitureSprites(entry) {
    return Array.from(entry.layerSprites.values());
  }

  positionFurnitureLayers(entry, position) {
    for (const layer of entry.state.layers) {
      const transform = this.furnitureLayerTransform(layer);
      entry.layerSprites.get(layer.id)
        ?.setPosition(position.x + transform.x, position.y + transform.y)
        // 分轴设置: scaleX=-1 / scaleY=1 才是左右镜像 (见 furnitureLayerTransform 注释)
        .setScale(transform.scaleX, transform.scaleY);
    }
  }

  updateActor(actor, delta) {
    if (actor.path.length === 0) return;

    const nextTile = actor.path[0];
    const target = this.tileCenter(nextTile);
    // ⚠️ 2026-12-14: 减去用户调的偏移 —— sprite 的位置 = 逻辑位置 + 偏移,
    //   不减的话角色会朝着偏掉的方向走。
    // 🔴 2026-12-15 (别的用户「一点走路就原地四个方向打转」):
    //   要减的是【sprite 身上实际加过的偏移】actor.posOffset, 不是 layoutForActor(当前贴图)。
    //   走路时贴图每 180ms 换一帧、位置却不动 (setActorTexture walking=true 不落位) ——
    //   要是每帧拿「当前那帧走路图的 offset」去还原逻辑位置, 用户只要给某张走路帧
    //   单独调过位置 (在屋里调), 方向就会随贴图切换每帧翻一个样 → 原地打转。
    //   实测 (基线): 只给 down-h3-02.png 存一个 dx=-30, 直线走 4 秒方向跳 29 次、贴图跳 31 次。
    const offset = actor.posOffset || { dx: 0, dy: 0 };
    const dx = target.x - (actor.sprite.x - offset.dx);
    const dy = target.y - (actor.sprite.y - offset.dy);
    const distance = Math.hypot(dx, dy);
    const arrivalDistance = actor.walkSpeed * WALK_SPEED * (delta / 1000) + 0.5;

    if (distance <= arrivalDistance) {
      actor.sprite.setVelocity(0, 0);
      // 2026-12-15: 到格保持走路中用的那个偏移, 不按当前走路帧的 offset 重落位
      this.setActorPosition(actor, target.x, target.y, true);
      actor.state.position = { x: nextTile.x, y: nextTile.y };
      actor.path.shift();
      this.publishState();

      if (actor.path.length === 0) this.finishMovement(actor);
      this.syncActorDecorations(actor);
      return;
    }

    const direction = this.directionForDelta(dx, dy);
    const walkSeq = this.walkPlaySequence(actor.state.id, direction);
    if (direction !== actor.state.direction) {
      actor.state.direction = direction;
      actor.walkFrame = walkSeq.length > 1 ? 1 : 0;  // 起步跳过站立姿势那一帧
      actor.walkFrameElapsed = 0;
      // 立即切到走路帧,避免起步瞬间显示站姿
      this.setActorTexture(actor, this.characterTextureKey(actor.state.id, direction, walkSeq[actor.walkFrame]), true);
    }

    actor.walkFrameElapsed += delta;
    if (actor.walkFrameElapsed >= WALK_FRAME_MS) {
      actor.walkFrameElapsed %= WALK_FRAME_MS;
      actor.walkFrame = (actor.walkFrame + 1) % walkSeq.length;
    }

    this.setActorTexture(
      actor,
      this.characterTextureKey(
        actor.state.id,
        direction,
        walkSeq[actor.walkFrame],
      ),
      true,
    );
    actor.sprite.setVelocity((dx / distance) * actor.walkSpeed * WALK_SPEED, (dy / distance) * actor.walkSpeed * WALK_SPEED);
    this.syncActorDecorations(actor);
  }

  updateActorAction(actor, delta) {
    if (actor.activeFurnitureAction?.interaction !== "work") return;
    actor.actionFrameElapsed += delta;
    if (actor.actionFrameElapsed < WORK_FRAME_MS) return;
    actor.actionFrameElapsed %= WORK_FRAME_MS;
    actor.actionFrame = actor.actionFrame === 0 ? 1 : 0;
    this.refreshFurnitureActionVisual(actor.activeFurnitureAction.furnitureId);
  }

  beginCameraGesture(pointer) {
    // 2026-12-14: 调整模式下相机别动 —— 手指是给角色用的。
    if (this.charAdjust) return;
    if (this.buildMode) return;
    this.cameraPointers.set(pointer.id, {
      startX: pointer.x,
      startY: pointer.y,
      x: pointer.x,
      y: pointer.y,
    });
    if (this.cameraPointers.size === 1) {
      this.cameraGestureDragged = false;
      this.cameraGesturePinched = false;
      this.pinchDistance = 0;
    } else if (this.cameraPointers.size === 2) {
      this.cameraGesturePinched = true;
      this.cameraGestureDragged = true;
      this.pinchDistance = this.cameraPointerDistance();
      this.closeFurnitureActions();
    }
  }

  updateCameraGesture(pointer) {
    if (this.charAdjust) return;
    if (this.buildMode || !this.cameraPointers.has(pointer.id)) return;
    const tracked = this.cameraPointers.get(pointer.id);
    const previousX = tracked.x;
    const previousY = tracked.y;
    tracked.x = pointer.x;
    tracked.y = pointer.y;

    if (this.cameraPointers.size >= 2) {
      const nextDistance = this.cameraPointerDistance();
      const midpoint = this.cameraPointerMidpoint();
      if (this.pinchDistance > 0 && nextDistance > 0) {
        this.zoomCameraAt(
          midpoint.x,
          midpoint.y,
          this.cameras.main.zoom * (nextDistance / this.pinchDistance),
        );
      }
      this.pinchDistance = nextDistance;
      this.cameraGesturePinched = true;
      this.cameraGestureDragged = true;
      return;
    }

    const moved = Math.hypot(tracked.x - tracked.startX, tracked.y - tracked.startY);
    if (!this.cameraGestureDragged && moved < CAMERA_DRAG_THRESHOLD) return;
    if (!this.cameraGestureDragged) this.closeFurnitureActions();
    this.cameraGestureDragged = true;
    const camera = this.cameras.main;
    camera.scrollX -= (tracked.x - previousX) / camera.zoom;
    camera.scrollY -= (tracked.y - previousY) / camera.zoom;
    camera.preRender();
    this.publishCameraState();
  }

  endCameraGesture(pointer, cancelled = false) {
    if (!this.cameraPointers.has(pointer.id)) return;
    const wasSinglePointer = this.cameraPointers.size === 1;
    const shouldMove = wasSinglePointer
      && !cancelled
      && !this.buildMode
      && !this.cameraGestureDragged
      && !this.cameraGesturePinched;
    this.cameraPointers.delete(pointer.id);
    if (this.cameraPointers.size < 2) this.pinchDistance = 0;
    if (shouldMove) {
      // 2026-12-12: 点【渺渺】= 想跟它说话 -> 输入框自动带 @渺渺。
      //   放在 handleGroundClick 之前: 点宠物不该被当成"走过去", 也别关掉家具菜单。
      const tapPoint = this.cameras.main.getWorldPoint(pointer.x, pointer.y);
      if (this.hitTestPet(tapPoint)) {
        window.dispatchEvent(new CustomEvent("room:pet-tap"));
        return;
      }
      if (this.clickingFurniture
        || performance.now() - this.lastShowFurnitureActionsAt < 300) {
        // 家具 sprite 已消费本次点击, 或刚弹过菜单 (<300ms), 别再触发 handleGroundClick 关掉
        this.clickingFurniture = false;
      } else {
        const worldPoint = this.cameras.main.getWorldPoint(pointer.x, pointer.y);
        this.handleGroundClick(worldPoint);
      }
    }
    if (this.cameraPointers.size === 0) {
      this.cameraGestureDragged = false;
      this.cameraGesturePinched = false;
    }
  }

  /**
   * 点到的位置是不是落在【渺渺】身上 (2026-12-12)。
   *
   * 用 sprite 的显示范围判定即可: 宠物只有一只, 而且贴图上方那片透明区
   * 用户根本不会去点 (点了也不像点到猫)。要更严可以扫 alpha, 这里不值得。
   */
  hitTestPet(worldPoint) {
    if (!worldPoint) return false;
    const actor = this.actors?.get("pet");
    const sprite = actor?.sprite;
    if (!sprite || !sprite.visible) return false;

    // ⚠️ 不能直接用 sprite.getBounds(): 那是【整张画布】的矩形 (306×485),
    //   猫只占底下 ~156px, 上方全是透明 —— 在猫头顶那片空地上点一下也会弹 @渺渺。
    //   所以按 alpha 包围盒算实际范围 (跟气泡挂头顶用的是同一份数据)。
    const box = this.textureContentBox(sprite.texture.key);
    const bounds = sprite.getBounds();
    if (!bounds) return false;

    let left = bounds.x;
    let right = bounds.x + bounds.width;
    let top = bounds.y;
    let bottom = bounds.y + bounds.height;
    if (box && box.height) {
      const scaledH = sprite.displayHeight;
      const contentTop = (box.height - box.top) / box.height * scaledH;
      const contentBottom = (box.height - box.bottom - 1) / box.height * scaledH;
      top = sprite.y - contentTop;
      bottom = sprite.y - contentBottom;
    }
    if (worldPoint.x < left || worldPoint.x > right) return false;
    if (worldPoint.y < top || worldPoint.y > bottom) return false;
    return true;
  }

  handleCameraWheel(pointer, deltaY) {
    if (this.buildMode || !Number.isFinite(deltaY) || deltaY === 0) return;
    pointer.event?.preventDefault?.();
    this.closeFurnitureActions();
    this.zoomCameraAt(
      pointer.x,
      pointer.y,
      this.cameras.main.zoom * Math.exp(-deltaY * 0.0012),
    );
  }

  zoomCameraAt(screenX, screenY, requestedZoom) {
    const camera = this.cameras.main;
    const nextZoom = Phaser.Math.Clamp(
      requestedZoom,
      this.cameraBaseZoom * MIN_CAMERA_ZOOM_RATIO,
      this.cameraBaseZoom * MAX_CAMERA_ZOOM_RATIO,
    );
    if (Math.abs(nextZoom - camera.zoom) < 0.0001) return;
    const before = camera.getWorldPoint(screenX, screenY);
    camera.setZoom(nextZoom);
    camera.preRender();
    const after = camera.getWorldPoint(screenX, screenY);
    camera.scrollX += before.x - after.x;
    camera.scrollY += before.y - after.y;
    camera.preRender();
    this.publishCameraState();
  }

  cameraBaseZoomFor(width, height) {
    // 🔴 2026-10-13 取景规则重定 —— 唯一基准是**手机 PWA**。
    //
    //   目标平台就那么大一块竖屏。玩家不管进哪个房间, 能看到的永远只是**同一片区域**;
    //   房间越大, 看到的比例越少, 剩下的靠拖。所以「一片视口 = 多少世界单位」必须是
    //   **常量**, 与当前房间无关 —— 这才是「所有房间的娃在 PWA 上一样大」的前提。
    //
    //   为什么这是地基 (把公式摆出来就清楚):
    //     屏幕上角色高度 = 角色世界高度 × zoom = 角色世界高度 × 画布宽 / X
    //   角色世界高度各房间恒定 (owner 320 / companion 336, 见 ROOM_CHARACTER_SCALE),
    //   唯一变量是 X。只要 X 跟着房间变, 同一块 PWA 屏上不同房间的角色就会差出好几倍:
    //     X = 房间宽 时, 角色占屏高从 garden 16.8% 到 study 38.9%, 差 2.3 倍。
    //   X 固定则处处相同, 这就是下面这个返回值的全部意义。
    //
    //   864 的来历 —— 按 PWA 定, 不是按「桌面别留边」倒推:
    //     书房 = 864×1536 = 正好 9:16, 就是 PWA 的竖屏比例。
    //     取 864 => 手机上书房整间刚好填满, 不裁不压;
    //     其余房间都比它宽 (bathroom 1200 / bedroom 1345 / home 1600 / garden 2000),
    //     于是「看到的宽度一样、房间越宽拖得越多」, 正是 PWA 该有的形态。
    //     附带好处: 桌面端不留边 —— 留边只在 房间宽 < X 时发生, 而最窄的书房正好 = X。
    //
    //   要改视口大小只改 PWA_VIEWPORT_WORLD_WIDTH 一个常量, 所有房间所有设备一起变。
    return Math.max(0.01, width / PWA_VIEWPORT_WORLD_WIDTH);
  }

  /**
   * 阶段 6: room-aware camera zoom 计算 (仅 bedroom/study/bathroom)。
   * 算法: zoom 让 room 横向填满 viewport 宽度,右边空白归 0。
   * 接受上下裁内容(顶部墙身/窗户 + 底部地板通常不是关键视野)。
   * 注意:这是 Phaser camera zoom (1.0 = 1 world unit = 1 pixel),不是 CSS scale。
   */
  calculateRoomCameraZoom(roomWidth, roomHeight) {
    const canvasWidth = this.scale.width;
    if (canvasWidth <= 0 || roomWidth <= 0) {
      return 1;
    }
    return Phaser.Math.Clamp(canvasWidth / roomWidth, 0.05, 2.0);
  }

  handleViewportResize(gameSize) {
    const width = Number(gameSize?.width) || this.scale.width;
    const height = Number(gameSize?.height) || this.scale.height;
    const camera = this.cameras.main;
    if (this.currentRoomId === "home") {
      // home: 保持原 zoom / bounds 行为
      // 阶段 8 (2026-09-23): fallback centerX 保持 800 (跟 loadRoomData 里的 centerOn(800, 760) 对齐)
      const centerX = camera.worldView.centerX || 800;
      const centerY = camera.worldView.centerY || 760;
      const zoomRatio = this.cameraBaseZoom > 0
        ? camera.zoom / this.cameraBaseZoom
        : INITIAL_CAMERA_ZOOM_RATIO;
      this.cameraBaseZoom = this.cameraBaseZoomFor(width, height);
      camera.setZoom(this.cameraBaseZoom * Phaser.Math.Clamp(
        zoomRatio,
        MIN_CAMERA_ZOOM_RATIO,
        MAX_CAMERA_ZOOM_RATIO,
      ));
      camera.centerOn(centerX, centerY);
    } else {
      // 阶段 9 (2026-10-13): 非 home 房间的 base zoom = 画布宽 / 房间宽 (见 cameraBaseZoomFor),
      //   所以窗口一变 (canvas 宽跟着变) 就必须重算, 否则窗口拉宽后房间填不满、窗口拉窄后被裁掉两侧。
      //   保留用户当前的 zoom 比例, 只换基准 —— 与上面 home 分支同一套算法, 不重新 centerOn
      //   (非 home 的相机位置由用户拖动决定, resize 时不该把视角拽回房间中心)。
      const zoomRatio = this.cameraBaseZoom > 0
        ? camera.zoom / this.cameraBaseZoom
        : INITIAL_CAMERA_ZOOM_RATIO;
      this.cameraBaseZoom = this.cameraBaseZoomFor(width, height);
      camera.setZoom(this.cameraBaseZoom * Phaser.Math.Clamp(
        zoomRatio,
        MIN_CAMERA_ZOOM_RATIO,
        MAX_CAMERA_ZOOM_RATIO,
      ));
    }
    camera.preRender();
    this.closeFurnitureActions();
    this.publishCameraState();
  }

  cameraPointerDistance() {
    const [first, second] = Array.from(this.cameraPointers.values());
    return first && second ? Math.hypot(second.x - first.x, second.y - first.y) : 0;
  }

  cameraPointerMidpoint() {
    const [first, second] = Array.from(this.cameraPointers.values());
    return {
      x: (first.x + second.x) / 2,
      y: (first.y + second.y) / 2,
    };
  }

  setCameraXRatio(ratio) {
    if (this.buildMode || !Number.isFinite(ratio)) return;
    const camera = this.cameras.main;
    camera.preRender();
    const worldView = camera.worldView;
    const maxScroll = Math.max(0, WORLD_WIDTH - worldView.width);
    camera.scrollX = Phaser.Math.Clamp(ratio, 0, 1) * maxScroll;
    camera.preRender();
    this.closeFurnitureActions();
    this.publishCameraState();
  }

  publishCameraState() {
    const camera = this.cameras.main;
    camera.preRender();
    const worldView = camera.worldView;
    const maxScroll = Math.max(0, WORLD_WIDTH - worldView.width);
    const ratio = maxScroll > 0
      ? Phaser.Math.Clamp(worldView.x / maxScroll, 0, 1)
      : 0.5;
    window.dispatchEvent(new CustomEvent("room:camera", {
      detail: {
        ratio,
        zoom: camera.zoom,
        zoomRatio: camera.zoom / this.cameraBaseZoom,
        x: worldView.x,
        y: worldView.y,
        width: worldView.width,
        height: worldView.height,
        viewportWidth: this.scale.width,
        viewportHeight: this.scale.height,
      },
    }));
  }

  handleGroundClick(worldPoint) {
    if (this.buildMode) return;
    this.closeFurnitureActions();
    const target = this.map.worldToTileXY(worldPoint.x, worldPoint.y, true);

    if (!target || !this.isWalkable(target.x, target.y)) {
      const blockedByFurniture = target
        && this.furnitureTiles.has(this.tileKey(target.x, target.y));
      this.publishNotice(blockedByFurniture
          ? "这里摆着家具，角色走不过去"
          : "这里被墙挡住了，角色走不过去");
      return;
    }

    if (this.remoteMode) {
      window.dispatchEvent(new CustomEvent("room:move-request", {
        detail: { target: { x: target.x, y: target.y } },
      }));
      return;
    }
    this.moveCharacter("owner", target, { showTarget: true });
  }

  moveCharacter(id, target, options = {}) {
    const actor = this.actors.get(id);
    if (!actor) return false;

    if (!options.forInteraction) {
      actor.pendingInteraction = null;
      this.releaseActorSlot(actor);
    }
    this.restoreActorFootAnchor(actor);
    const current = { ...actor.state.position };
    const nextPath = this.findPath(current, target);

    if (nextPath.length === 0) {
      if (id === "owner") this.publishNotice("暂时找不到去那里的路");
      return false;
    }

    if (nextPath.length === 1) {
      const currentCenter = this.tileCenter(current);
      this.setActorPosition(actor, currentCenter.x, currentCenter.y);
      actor.state.position = { x: current.x, y: current.y };
      this.finishMovement(actor);
      return true;
    }

    actor.path = nextPath.slice(1);
    actor.state.action = "walking";
    this.clearActionFeedback(actor);
    // 重置 walkFrame,让 updateActor 第一次循环切到走路 frame 1
    actor.walkFrame = 1;
    actor.walkFrameElapsed = 0;

    if (options.showTarget) {
      const targetCenter = this.tileCenter(target);
      this.targetMarker?.setPosition(targetCenter.x, targetCenter.y).setVisible(true);
    }

    this.publishState();
    return true;
  }

  /**
   * 从一个被占住的格子向外找**最近**的可走格 (按距离, 不看阻挡)。
   *
   * 照搬后端 core.py:1130 `_nearest_walkable_tile` 的语义 ——
   * 角色站到实心家具上 (或被拖到墙里) 时, 四邻全被占 -> BFS 一步都走不出去
   * -> 小人彻底卡死, 点哪儿都不动。后端 2026-10-30 补了这个兜底, 前端一直没有。
   *
   * 找不到 (整间房都被占满) 时返回 null。
   */
  nearestWalkableTile(start) {
    const seen = new Set([this.tileKey(start.x, start.y)]);
    const queue = [{ x: start.x, y: start.y }];
    const neighbors = [
      { x: 0, y: -1 },
      { x: -1, y: 0 },
      { x: 1, y: 0 },
      { x: 0, y: 1 },
    ];
    while (queue.length) {
      const current = queue.shift();
      for (const offset of neighbors) {
        const next = { x: current.x + offset.x, y: current.y + offset.y };
        const key = this.tileKey(next.x, next.y);
        if (seen.has(key)) continue;
        if (next.x < 0 || next.y < 0 || next.x >= this.map.width || next.y >= this.map.height) continue;
        seen.add(key);
        if (this.isWalkable(next.x, next.y)) return next;
        queue.push(next);
      }
    }
    return null;
  }

  findPath(start, target) {
    // 起点被占住 (角色站到实心家具上 / 墙里) -> 先挪到最近的可走格, 不然 BFS 一步都走不出去。
    // ⚠️ 2026-10-31 补: 这是前端唯一缺的一段后端寻路逻辑 (core.py:1174-1178 同一个坑)。
    const origin = { x: Math.round(start.x), y: Math.round(start.y) };
    let seed = origin;
    if (!this.isWalkable(origin.x, origin.y)) {
      const nearest = this.nearestWalkableTile(origin);
      if (!nearest) return [];
      seed = nearest;
    }

    const startKey = this.tileKey(seed.x, seed.y);
    const targetKey = this.tileKey(target.x, target.y);
    const queue = [seed];
    const parents = new Map([[startKey, null]]);
    const neighbors = [
      { x: 0, y: -1 },
      { x: -1, y: 0 },
      { x: 1, y: 0 },
      { x: 0, y: 1 },
    ];

    for (let index = 0; index < queue.length; index += 1) {
      const current = queue[index];
      const currentKey = this.tileKey(current.x, current.y);
      if (currentKey === targetKey) break;

      for (const offset of neighbors) {
        const next = { x: current.x + offset.x, y: current.y + offset.y };
        const nextKey = this.tileKey(next.x, next.y);
        if (parents.has(nextKey) || !this.isWalkable(next.x, next.y)) continue;
        parents.set(nextKey, currentKey);
        queue.push(next);
      }
    }

    if (!parents.has(targetKey)) return [];

    const path = [];
    let cursor = targetKey;
    while (cursor) {
      const [x, y] = cursor.split(",").map(Number);
      path.push({ x, y });
      cursor = parents.get(cursor);
    }

    path.reverse();
    // 起点被占 -> 路径前面补上「脱困那一格」, 让小人先从家具上踩出来再走
    // (调用方会 slice(1) 去掉起点, 所以这里补的是**起点本身**)。
    if (seed !== origin) path.unshift(origin);
    return path;
  }

  isWalkable(x, y) {
    if (x < 0 || y < 0 || x >= this.map.width || y >= this.map.height) return false;
    const wall = this.wallLayer.getTileAt(x, y);
    return (!wall || wall.index < 0) && !this.furnitureTiles.has(this.tileKey(x, y));
  }

  finishMovement(actor) {
    actor.path = [];
    actor.sprite.setVelocity(0, 0);
    actor.walkFrame = 0;
    actor.walkFrameElapsed = 0;
    actor.state.action = "idle";
    this.clearActionFeedback(actor);
    this.setActorTexture(
      actor,
      this.characterTextureKey(actor.state.id, actor.state.direction, "idle"),
      false,
    );
    if (actor.state.id === "owner") this.targetMarker?.setVisible(false);
    const pendingInteraction = actor.pendingInteraction;
    actor.pendingInteraction = null;
    if (pendingInteraction) {
      this.executeFurnitureAction(actor, pendingInteraction);
      return;
    }
    this.publishState();
    this.syncActorDecorations(actor);
  }

  publishState() {
    const characters = Array.from(this.actors.values(), (actor) => (
      JSON.parse(JSON.stringify(actor.state))
    ));
    const furniture = Array.from(this.furniture.values(), (entry) => (
      JSON.parse(JSON.stringify(entry.state))
    ));
    window.dispatchEvent(new CustomEvent("room:state", { detail: { characters, furniture } }));
  }

  publishNotice(message) {
    window.dispatchEvent(new CustomEvent("room:notice", { detail: { message } }));
  }

  syncActorDecorations(actor = null) {
    const actors = actor ? [actor] : this.actors.values();
    for (const current of actors) {
      current.sprite.setDepth(current.actionDepth ?? Math.round(current.sprite.y));
      current.label.setPosition(current.sprite.x, current.sprite.y - current.sprite.displayHeight - 4);
      current.actionBadge.setPosition(current.sprite.x, current.sprite.y + 5);
    }
  }

  // ─────────────────────────────────────────────────────────────
  // 头顶气泡 (speech bubble) —— 粉白相间
  // 2026-12-07
  //
  // 谁说话 → 谁头顶冒泡。330 的 AI 说话时走 speakAs()。
  // 同一个角色再次说话 = 换内容并重新计时 (旧的立刻收掉, 不叠泡)。
  // ─────────────────────────────────────────────────────────────

  /**
   * 让某个角色冒一句话气泡。
   *
   * @param {string} characterId  角色 id (owner / companion)
   * @param {string} text         要说的话
   * @param {{lifeMs?:number}} options  lifeMs = 停留毫秒数 (默认 4.5s)
   * @returns {boolean} 有没有真的冒出来
   */
  showSpeechBubble(characterId, text, options = {}) {
    const actor = this.actors?.get(characterId);
    const body = String(text == null ? "" : text).trim();
    if (!actor || !body) return false;

    this.hideSpeechBubble(characterId);   // 重新说话 = 换内容重计时

    // 2026-12-12: 允许换一套配色 (渺渺的对话气泡 = 白→淡黄, 几何一个字不改)。
    //   options.palette 不传就还是男娃那套粉白。
    const cfg = options.palette || SPEECH_BUBBLE;
    const fontSize = bubbleFontSize(body.length, cfg);
    const label = this.add.text(0, 0, body, {
      fontFamily: '"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif',
      fontSize: `${fontSize}px`,
      color: cfg.text,
      align: "center",
      lineSpacing: 4,
    });
    label.setWordWrapWidth(cfg.maxTextWidth, true);
    label.setOrigin(0.5, 0.5);

    const width = Math.max(label.width + cfg.padX * 2, 90);
    const height = label.height + cfg.padY * 2;
    // 容器原点落在【尾巴尖】, 整块往上挪 —— 尾巴正好指着角色头顶。
    const offsetY = -(height / 2 + cfg.tailSize);
    const top = offsetY - height / 2;

    const graphics = this.add.graphics();
    // 影子 (往下偏一点, 让气泡有浮起来的感觉)
    graphics.fillStyle(cfg.shadow, 0.14);
    graphics.fillRoundedRect(-width / 2 + 3, top + 5, width, height, cfg.radius);
    // 底色: 淡粉
    graphics.fillStyle(cfg.fillBottom, 1);
    graphics.fillRoundedRect(-width / 2, top, width, height, cfg.radius);
    // 上半盖一层白 (做出「白 → 粉」的过渡)
    graphics.fillStyle(cfg.fillTop, 0.95);
    graphics.fillRoundedRect(-width / 2, top, width, height * 0.56, cfg.radius);
    // 尾巴: 白填充 + 粉边
    const tailTop = offsetY + height / 2 - 2;
    const tailTip = offsetY + height / 2 + cfg.tailSize;
    graphics.fillStyle(cfg.fillTop, 1);
    graphics.fillTriangle(-cfg.tailSize / 2, tailTop, cfg.tailSize / 2, tailTop, 0, tailTip);
    // 描边
    graphics.lineStyle(3, cfg.border, 0.95);
    graphics.strokeRoundedRect(-width / 2, top, width, height, cfg.radius);
    graphics.strokeTriangle(-cfg.tailSize / 2, tailTop, cfg.tailSize / 2, tailTop, 0, tailTip);

    label.setPosition(0, offsetY);
    const container = this.add.container(0, 0, [graphics, label]);
    container.setDepth(cfg.depth);

    const bubble = {
      container, timer: null, characterId,
      totalHeight: height + cfg.tailSize, boxWidth: width,
      // 宠物贴图上方有一大片透明 (为了跟人脚底线对齐), 气泡要按【内容顶】挂
      contentAware: options.palette === PET_CHAT_BUBBLE,
    };
    this.speechBubbles.set(characterId, bubble);
    this.updateSpeechBubble(characterId);

    // 停留时长: 字多就多停一会儿 (长回复 4.5s 看不完)
    const life = Number(options.lifeMs) > 0
      ? Number(options.lifeMs)
      : Math.min(12000, cfg.lifeMs + Math.max(0, body.length - 20) * 120);
    bubble.timer = this.time.delayedCall(life, () => {
      this.hideSpeechBubble(characterId, true);
    });
    return true;
  }

  /**
   * 让宠物冒一个【宠物名气泡】(2026-12-12)。
   *
   * 跟 showSpeechBubble 的区别: 那是男娃的粉白相间大气泡, 这个是奶油白药丸 +
   * 宠物名在前 —— 跟以前主聊天框那只桌宠气泡一个造型 (心里话从聊天框搬进屋以后,
   * 造型跟着一起搬)。
   *
   * @param {string} characterId  角色 id (pet)
   * @param {string} name         宠物名 (渺渺)
   * @param {string} text         要说的话
   * @param {{lifeMs?:number}} options
   * @returns {boolean} 有没有真的冒出来
   */
  showPetBubble(characterId, name, text, options = {}) {
    const actor = this.actors?.get(characterId);
    const body = String(text == null ? "" : text).trim();
    if (!actor || !body) return false;

    this.hideSpeechBubble(characterId);

    const cfg = PET_BUBBLE;
    const fontFamily = '"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif';

    const nameText = this.add.text(0, 0, `${String(name || "宠物")}：`, {
      fontFamily,
      fontSize: `${cfg.fontSize}px`,
      color: cfg.nameColor,
      // 桌面气泡的 .pet-say-name 是 font-weight: 600 —— 名字要压得住正文
      fontStyle: "bold",
    });
    nameText.setOrigin(0, 0.5);

    const bodyText = this.add.text(0, 0, body, {
      fontFamily,
      fontSize: `${cfg.fontSize}px`,
      color: cfg.text,
      align: "left",
      lineSpacing: 4,
    });
    bodyText.setWordWrapWidth(cfg.maxTextWidth, true);
    bodyText.setOrigin(0, 0.5);

    const gap = 2;
    const width = Math.max(cfg.padX * 2 + nameText.width + gap + bodyText.width, 90);
    const height = Math.max(nameText.height, bodyText.height) + cfg.padY * 2;
    const offsetY = -(height / 2 + cfg.tailSize);
    const top = offsetY - height / 2;

    // 🔴 圆角半径必须 ≤ 高度的一半。cfg.radius 是 999 (照桌面气泡的 border-radius: 999px),
    //    Phaser 的 fillRoundedRect 收到比高度还大的半径会【退化成几乎画不出东西】——
    //    实测 28000 个像素里只有 147 个是气泡底色, 看着就像一个透明框。
    const radius = Math.min(cfg.radius, height / 2);
    const graphics = this.add.graphics();
    graphics.fillStyle(cfg.shadow, 0.24);
    graphics.fillRoundedRect(-width / 2 + 3, top + 5, width, height, radius);
    graphics.fillStyle(cfg.fill, 1);
    graphics.fillRoundedRect(-width / 2, top, width, height, radius);
    const tailTop = offsetY + height / 2 - 2;
    const tailTip = offsetY + height / 2 + cfg.tailSize;
    graphics.fillStyle(cfg.fill, 1);
    graphics.fillTriangle(-cfg.tailSize / 2, tailTop, cfg.tailSize / 2, tailTop, 0, tailTip);
    graphics.lineStyle(2.5, cfg.border, 0.9);
    graphics.strokeRoundedRect(-width / 2, top, width, height, radius);
    graphics.strokeTriangle(-cfg.tailSize / 2, tailTop, cfg.tailSize / 2, tailTop, 0, tailTip);

    nameText.setPosition(-width / 2 + cfg.padX, offsetY);
    bodyText.setPosition(nameText.x + nameText.width + gap, offsetY);

    const container = this.add.container(0, 0, [graphics, nameText, bodyText]);
    container.setDepth(cfg.depth);

    // contentAware: 按【内容顶】挂, 不按【画布顶】—— 猫的贴图上方有一大片透明区
    const bubble = {
      container, timer: null, characterId,
      totalHeight: height + cfg.tailSize, boxWidth: width, contentAware: true,
    };
    this.speechBubbles.set(characterId, bubble);
    this.updateSpeechBubble(characterId);

    const life = Number(options.lifeMs) > 0 ? Number(options.lifeMs) : cfg.lifeMs;
    bubble.timer = this.time.delayedCall(life, () => {
      this.hideSpeechBubble(characterId, true);
    });
    return true;
  }

  /**
   * 公共入口: 让宠物说一句 (冒宠物名气泡)。RoomServiceClient / embed-bridge 都调这个。
   */
  sayPetBubble(characterId, name, text, options = {}) {
    return this.showPetBubble(characterId, name, text, options);
  }

  /**
   * 宠物的【对话】气泡 —— 你点它跟它说话、它回你的那一句 (2026-12-12)。
   * 造型跟男娃那个粉白气泡一模一样 (同一个 showSpeechBubble), 只把颜色换成白→淡黄。
   */
  sayPetChatBubble(characterId, text, options = {}) {
    return this.showSpeechBubble(characterId, text, Object.assign({}, options, {
      palette: PET_CHAT_BUBBLE,
    }));
  }

  /**
   * 收掉气泡。animate=true 时淡出上浮, false 时直接销毁。
   */
  hideSpeechBubble(characterId, animate = false) {
    const bubble = this.speechBubbles?.get(characterId);
    if (!bubble) return false;
    this.speechBubbles.delete(characterId);
    if (bubble.timer) {
      bubble.timer.remove(false);
      bubble.timer = null;
    }
    const container = bubble.container;
    if (!animate) {
      container.destroy();
      return true;
    }
    this.tweens.add({
      targets: container,
      alpha: 0,
      y: container.y - 14,
      duration: SPEECH_BUBBLE.fadeMs,
      ease: "Quad.easeOut",
      onComplete: () => container.destroy(),
    });
    return true;
  }

  /**
   * 量一张贴图里【真正有内容】的那一截 (alpha 包围盒), 结果缓存。
   *
   * 【为什么需要】
   *   角色帧是统一画布 (192×304), 内容只占中间一段 —— 是为了让所有角色共用
   *   同一个脚底锚点。气泡如果按【画布顶】算高度, 就会飘到画布上方那片透明区里。
   *   渺渺最明显: 画布 304 高、内容只有 90px, 按画布算气泡高出去 300 多世界像素。
   *
   * @param {string} textureKey Phaser 贴图键
   * @returns {{width:number,height:number,top:number,bottom:number}|null}
   *   top/bottom 是内容上下沿在【图内】的像素行号 (从图顶往下数)
   */
  textureContentBox(textureKey) {
    if (!this._contentBoxCache) this._contentBoxCache = new Map();
    if (this._contentBoxCache.has(textureKey)) return this._contentBoxCache.get(textureKey);
    let box = null;
    try {
      const texture = this.textures.get(textureKey);
      const src = texture && typeof texture.getSourceImage === "function"
        ? texture.getSourceImage()
        : null;
      const w = src ? (src.width || src.naturalWidth || 0) : 0;
      const h = src ? (src.height || src.naturalHeight || 0) : 0;
      // 太大的不扫 (气泡只要角色帧, 最多 224×336; 超过 2048 的一定是别的贴图)
      if (w > 0 && h > 0 && w <= 2048 && h <= 2048) {
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        ctx.clearRect(0, 0, w, h);
        ctx.drawImage(src, 0, 0);
        const data = ctx.getImageData(0, 0, w, h).data;
        let top = -1;
        let bottom = -1;
        for (let y = 0; y < h; y += 1) {
          let hit = false;
          const rowStart = y * w * 4;
          for (let x = 0; x < w; x += 1) {
            // 阈值 32 跟切图脚本一致 (1~2 的压缩噪点不算内容)
            if (data[rowStart + x * 4 + 3] >= 32) { hit = true; break; }
          }
          if (hit) {
            if (top < 0) top = y;
            bottom = y;
          }
        }
        if (top >= 0) box = { width: w, height: h, top, bottom };
      }
    } catch (e) {
      box = null;
    }
    this._contentBoxCache.set(textureKey, box);
    return box;
  }

  /**
   * 气泡该挂在哪个世界高度 (尾巴尖的 y)。
   *
   * 老规矩 = 画布顶 (sprite.y - displayHeight) —— 男娃/用户还是这条, 一个字没改。
   * 宠物名气泡 = 内容顶 —— 猫的贴图上方有 200 多像素透明区, 按画布算会飘上去。
   */
  bubbleHeadY(actor, bubble) {
    const sprite = actor.sprite;
    const base = sprite.y - sprite.displayHeight - 4;
    if (!bubble || !bubble.contentAware) return base;
    const box = this.textureContentBox(sprite.texture.key);
    if (!box || !box.height) return base;
    // 「画布底 → 内容顶」在画布里的占比 × 当场显示高度。
    // 用当场 displayHeight 而不是写死像素 —— 走路帧是 setScale 过的, 会变。
    const lift = ((box.height - box.top) / box.height) * sprite.displayHeight;
    return sprite.y - lift - 4;
  }

  /**
   * 每帧把气泡挪到角色头顶 (角色会走动, 气泡要跟着走)。
   *
   * ⚠️ 还要做【屏幕边界避让】: 角色站在画面上缘时, 头顶气泡会被屏幕顶裁掉一半
   *    —— 用户就看不见 AI 说了什么。所以气泡整体往下/往里挪, 保证完整可见。
   *    (尾巴仍朝下, 气泡在角色正上方, 视觉上还是连着的。)
   */
  updateSpeechBubble(characterId) {
    const bubble = this.speechBubbles?.get(characterId);
    if (!bubble) return;
    const actor = this.actors?.get(characterId);
    if (!actor) return;

    const camera = this.cameras?.main;
    const view = camera?.worldView;
    const margin = 22;

    let x = actor.sprite.x;
    let y = this.bubbleHeadY(actor, bubble);

    if (view) {
      const halfW = (bubble.boxWidth || 0) / 2;
      const minX = view.left + halfW + margin;
      const maxX = view.right - halfW - margin;
      if (minX <= maxX) {
        if (x < minX) x = minX;
        if (x > maxX) x = maxX;
      }
      // 气泡顶边不许高过视野上沿
      const minY = view.top + (bubble.totalHeight || 0) + margin;
      if (y < minY) y = minY;
    }

    bubble.container.setPosition(x, y);
  }

  /**
   * 公共入口: 让某个角色说一句话 (冒气泡)。
   * RoomServiceClient / embed-bridge 都调这个。
   */
  sayAs(characterId, text, options = {}) {
    return this.showSpeechBubble(characterId, text, options);
  }

  /**
   * 描述当前房间: 家具 / 门 / 角色。
   *
   * 2026-12-07: 330 的 AI 要知道「这屋里有啥」才可能下出有效的指令
   * (走到沙发 / 坐在床上), 所以把这个信息开放出去。
   *
   * @returns {{room:string, furniture:Array, doors:Array}}
   */
  describeRoom() {
    const furniture = [];
    for (const entry of this.furniture.values()) {
      const st = entry.state || {};
      const id = st.id || entry.id || "";
      // 中文名按【asset】查 (家具类型), 查不到再按 id 查 (老家具 id 直接就是类型名)。
      // 例: id='home-stool-1' asset='stool' → 「吧凳」, 不是「home-stool-1」。
      const asset = st.asset || "";
      const label = (asset && FURNITURE_NAMES[asset]) || FURNITURE_NAMES[id] || id;
      // 2026-12-11: 家具坐标以前取 st.x / st.y —— 但家具 state 里【从来没有】这两个字段
      //   (位置在 state.position = 贴图底边中点的【世界像素】, state.footprint = 16px 一格的【格子坐标】),
      //   所以 x / y 永远是 null → 宿主拼给主 API 的上下文里「家具位置」一直是空的。
      //   现在改成报格子坐标 (footprint 左上角那一格), 和角色位置 (state.position = 格子) 同一套单位。
      const fp = st.footprint || null;
      furniture.push({
        id: id,
        label: label,
        interactions: Array.isArray(st.interactions) ? st.interactions.slice() : [],
        x: fp && Number.isFinite(Number(fp.x)) ? Number(fp.x) : (st.x ?? null),
        y: fp && Number.isFinite(Number(fp.y)) ? Number(fp.y) : (st.y ?? null),
      });
    }
    const doors = [];
    for (const door of (this.currentDoors || [])) {
      doors.push({
        id: door.id,
        label: door.label || door.id,
        targetRoom: door.targetRoom ?? door.to ?? null,
      });
    }
    const characters = [];
    for (const actor of this.actors.values()) {
      characters.push({
        id: actor.state?.id,
        name: actor.state?.displayName || actor.state?.id,
        x: actor.sprite?.x ?? null,
        y: actor.sprite?.y ?? null,
      });
    }
    return {
      room: this.currentRoomId,
      furniture: furniture,
      doors: doors,
      characters: characters,
    };
  }

  /**
   * 「跳转类」家具: 点了直接去别的地方 (2026-12-12)。
   *
   * 【为什么不走 showFurnitureActions 那套菜单 + 走过去】
   *   电视不是让人「坐上去」的东西 —— 用户要的是「点电视就进影院」。
   *   弹个菜单再点一下 = 多一步; 让角色先走过去再跳 = 更怪。
   *
   * 【沙盒自己开不了影院】
   *   影院沙盒是宿主那边的页面 (cinema-sandbox/index.html), 聊天数据 /
   *   API 预设 / 影院设置都在宿主手里 —— 所以这里只发一个事件,
   *   由 embed-bridge 转给宿主去开。
   *
   * @param {string} furnitureId 家具 id
   * @param {string} target      跳转目标 (例: 'cinema')
   */
  openFurnitureTarget(furnitureId, target) {
    this.closeFurnitureActions();
    const entry = this.furniture.get(furnitureId);
    const label = this.furnitureLabel(entry ? entry.state : null) || "它";
    this.publishNotice(`正在打开${label}…`);
    window.dispatchEvent(new CustomEvent("room:open-target", {
      detail: { furnitureId, target },
    }));
  }

  /**
   * 「弹窗类」家具 (2026-12-16: 卧室衣柜) —— 点了直接弹对应面板 (HTML 浮层, 由 room-wardrobe.js 画)。
   * 跟「跳转类」(openFurnitureTarget) 一个思路: 不让角色走过去演动作, 也不弹操作菜单。
   * 种子 initial-state.json 里给家具写 openPanel: "wardrobe" 即可。
   */
  openFurniturePanel(furnitureId, panel) {
    this.closeFurnitureActions();
    window.dispatchEvent(new CustomEvent("room:open-panel", {
      detail: { furnitureId, panel },
    }));
  }

  showFurnitureActions(furnitureId) {
    this.lastShowFurnitureActionsAt = performance.now();   // 标记最近弹过菜单, endCameraGesture 短期内不关
    const entry = this.furniture.get(furnitureId);
    if (!entry || entry.state.interactions.length === 0) {
      this.closeFurnitureActions();
      return;
    }
    const camera = this.cameras.main;
    camera.preRender();
    // 挂点 = 家具贴图的**视觉顶边**(床头), 而不是 footprint 高度。
    //
    // 为什么不用 footprint: footprint 是「地面占用区」, 床只有 8 格(128px),
    // 943 - 128 = 815 正好落在床中间, 按钮压在躺在床上的角色身上,
    // 既挡视线又挡住摆位手柄 (2026-10-12)。
    //
    // 为什么用 sprite.y - sprite.displayHeight: 层 sprite 的 origin 是 (0.5, 1),
    // position 已经被 positionFurnitureLayers 加过 layer.transform 的偏移,
    // 所以 displayHeight 就是这张层在世界里的实际渲染高度, 顶边即床头。
    // 取所有层的最小值: 床的 blanket-front 层带 y+280 偏移 (顶边 600),
    // back 层顶边 474 —— 最小值自然落在床头, 不会被 front 层带偏。
    //
    // (旧代码担心的「贴图大片透明留白」对这张床不成立: back.png 的 alpha 包围盒
    //  是 (0,0,1285,1172), 上下左右都没留白, displayHeight 就是视觉高度。)
    let topWorld = entry.state.position.y
      - (entry.state.footprint?.height ?? 0) * TILE_SIZE;
    for (const sprite of this.furnitureSprites(entry)) {
      if (!sprite.visible) continue;
      topWorld = Math.min(topWorld, sprite.y - sprite.displayHeight);
    }
    // 🔴 2026-10-12 用户实测: 地毯的「坐下」按钮正好压住坐着的人的脸。
    //
    // 原因: 地毯是「贴地」家具 (layer.role === "floor"), 它本身没有高度 ——
    //   它的贴图顶边正是人坐着的地方, 挂点算下来就落在人脸上
    //   (菜单用 translate(-50%,-100%), 盒子整体悬在挂点之上, 底边贴挂点)。
    //
    // 修法: 这类家具只要有动作视觉 (双人合成图 / 坐在上面的角色),
    //   就把挂点抬到【它们顶边】之上; 没人坐时保持原样 (挂在地毯上沿)。
    //   只对 floor 层生效 —— 床/沙发这些有高度的家具维持现状, 不动已满意的手感。
    const floorLevelFurniture = entry.state.layers?.some((layer) => layer.role === "floor");
    if (floorLevelFurniture) {
      if (entry.actionSprite?.visible) {
        topWorld = Math.min(topWorld, entry.actionSprite.y - entry.actionSprite.displayHeight);
      }
      for (const actor of this.actors.values()) {
        if (!actor.sprite?.visible) continue;
        if (actor.activeFurnitureAction?.furnitureId !== entry.state.id) continue;
        topWorld = Math.min(topWorld, actor.sprite.y - actor.sprite.displayHeight);
      }
    }
    // 贴地家具比别家多留一段空隙: 动作贴图顶上还有透明留白, 菜单自身也带阴影,
    // 只留 12px 视觉上仍然"贴着头发" (2026-10-12 用户反馈「还有点挡头」)。
    const anchorWorld = {
      x: entry.state.position.x,
      y: Math.max(24, topWorld - (floorLevelFurniture ? 44 : 12)),
    };
    // ⚠️ 2026-12-10 高 DPI: 现在 scale.width/height 和 camera.zoom 都是【画布像素】口径
    //    (画布 backing = CSS 尺寸 × dpr), 而这个 anchor 是用来摆 HTML 按钮的 (CSS 像素)
    //    → 全部除以像素比, 否则家具操作面板会飞到屏幕外面去。
    const pixelRatio = globalThis.ROOM_PIXEL_RATIO || 1;
    const viewport = { width: this.scale.width / pixelRatio, height: this.scale.height / pixelRatio };
    const screenAnchor = {
      x: (anchorWorld.x - camera.worldView.x) * camera.zoom / pixelRatio,
      y: (anchorWorld.y - camera.worldView.y) * camera.zoom / pixelRatio,
    };
    window.dispatchEvent(new CustomEvent("room:interaction", {
      detail: {
        furniture: JSON.parse(JSON.stringify(entry.state)),
        anchor: {
          // clamp 下限 (132, 84) 是刻意避开左上角「返回客厅」浮动按钮的占地。
          // 旧值 (80, 48) 正好压在它身上, 两个按钮重叠, 点不动。
          x: Phaser.Math.Clamp(screenAnchor.x, 132, viewport.width - 132),
          y: Phaser.Math.Clamp(screenAnchor.y, 84, viewport.height - 24),
        },
        viewport,
      },
    }));
  }

  closeFurnitureActions() {
    window.dispatchEvent(new CustomEvent("room:interaction", {
      detail: { furniture: null, anchor: null },
    }));
  }

  /**
   * 这个角色有没有这个交互所需要的姿势贴图?
   *
   * 2026-12-12: 宠物「渺渺」只画了 抬手打招呼/笑/吃饭/睡觉/趴地上,
   *   不会「坐吧台」「泡澡」「搓泡泡」—— 猫不搓泡泡。
   *   以前没有这道检查: 走到 placeActorAtFurnitureAction 时去取一张根本不存在的贴图,
   *   整间房直接白屏。现在这里先挡住, 只回一句「它不会这个动作」。
   *
   * @param {object} actor          场景里的角色
   * @param {object} entry          家具条目
   * @param {string} interaction    交互名 (sit / sleep / bathe / ...)
   * @returns {boolean}
   */
  /**
   * 这个角色有没有这个姿势的贴图?
   * (权威 = character-pack 里这个角色的 actions —— 缺图就是没有)
   */
  actorHasActionPose(actor, pose) {
    if (!pose) return false;
    try {
      const role = this.characterPack.roles?.[actor?.state?.id];
      const outfit = role?.outfits?.[this.characterOutfitId(actor.state.id)];
      const actions = outfit?.frames?.actions;
      if (!actions) return false;
      const value = actions[pose];
      if (typeof value === "string") return !!value;
      return !!value && typeof value === "object" && Object.keys(value).length > 0;
    } catch (e) {
      return false;
    }
  }

  /**
   * 角色没有某个姿势的贴图 → 退到它自己有的那一张 (只给宠物用)。
   *
   * 2026-12-14 用户原话:「没指定的就随便用它的动作图, 反正宠物什么动作都正常」
   * → 宠物画的只有 坐/坐地/趴地上/睡觉 四张, 别的家具就拿「坐」顶上。
   */
  fallbackActionDefinition(actor) {
    const table = [
      { pose: "sit", anchor: "hipAnchor", canvas: "seated" },
      { pose: "sit_floor", anchor: "hipAnchor", canvas: "seated" },
      { pose: "rest", anchor: "pillowAnchor", canvas: "lying" },
      { pose: "sleep", anchor: "pillowAnchor", canvas: "lying" },
    ];
    for (const def of table) {
      if (this.actorHasActionPose(actor, def.pose)) return { ...def, free: false };
    }
    return null;
  }

  /**
   * 这个角色有没有这个姿势的贴图?
   * (权威 = character-pack 里这个角色的 actions —— 缺图就是没有)
   */
  actorHasActionPose(actor, pose) {
    if (!pose) return false;
    try {
      const role = this.characterPack.roles?.[actor?.state?.id];
      const outfit = role?.outfits?.[this.characterOutfitId(actor.state.id)];
      const actions = outfit?.frames?.actions;
      if (!actions) return false;
      const value = actions[pose];
      if (typeof value === "string") return !!value;
      return !!value && typeof value === "object" && Object.keys(value).length > 0;
    } catch (e) {
      return false;
    }
  }

  /**
   * 角色没有某个姿势的贴图 → 退到它自己有的那一张 (只给宠物用)。
   *
   * 2026-12-14 用户原话:「没指定的就随便用它的动作图, 反正宠物什么动作都正常」
   * → 宠物画的只有 坐/坐地/趴地上/睡觉 四张, 别的家具就拿「坐」顶上。
   */
  fallbackActionDefinition(actor) {
    const table = [
      { pose: "sit", anchor: "hipAnchor", canvas: "seated" },
      { pose: "sit_floor", anchor: "hipAnchor", canvas: "seated" },
      { pose: "rest", anchor: "pillowAnchor", canvas: "lying" },
      { pose: "sleep", anchor: "pillowAnchor", canvas: "lying" },
    ];
    for (const def of table) {
      if (this.actorHasActionPose(actor, def.pose)) return { ...def, free: false };
    }
    return null;
  }

  /**
   * 这个角色有没有这个姿势的贴图?
   * (权威 = character-pack 里这个角色的 actions —— 缺图就是没有)
   */
  actorHasActionPose(actor, pose) {
    if (!pose) return false;
    try {
      const role = this.characterPack.roles?.[actor?.state?.id];
      const outfit = role?.outfits?.[this.characterOutfitId(actor.state.id)];
      const actions = outfit?.frames?.actions;
      if (!actions) return false;
      const value = actions[pose];
      if (typeof value === "string") return !!value;
      return !!value && typeof value === "object" && Object.keys(value).length > 0;
    } catch (e) {
      return false;
    }
  }

  /**
   * 角色没有某个姿势的贴图 → 退到它自己有的那一张 (只给宠物用)。
   *
   * 2026-12-14 用户原话:「没指定的就随便用它的动作图, 反正宠物什么动作都正常」
   * → 宠物画的只有 坐/坐地/趴地上/睡觉 四张, 别的家具就拿「坐」顶上。
   */
  fallbackActionDefinition(actor) {
    const table = [
      { pose: "sit", anchor: "hipAnchor", canvas: "seated" },
      { pose: "sit_floor", anchor: "hipAnchor", canvas: "seated" },
      { pose: "rest", anchor: "pillowAnchor", canvas: "lying" },
      { pose: "sleep", anchor: "pillowAnchor", canvas: "lying" },
    ];
    for (const def of table) {
      if (this.actorHasActionPose(actor, def.pose)) return { ...def, free: false };
    }
    return null;
  }

  actorSupportsInteraction(actor, entry, interaction) {
    const definition = ACTION_POSES[interaction];
    if (!definition) return true;          // 不需要姿势贴图的交互 (例: toggle_tv 开关电视)
    // 🔴 2026-12-14 用户原话:「反正它很小一坨, 宠物什么动作都正常」
    //   → 宠物不再被「没画这个姿势」挡住: 它用自己有的动作图顶上 (见 placeActorAtFurnitureAction)。
    //   唯一例外: 吧凳 (sit_bar) —— 用户原话「好像只有吧凳放不下它, 吧凳就算了」。
    if (actor?.state?.id === "pet") {
      if (interaction === "sit_bar") return false;
      return true;
    }

    const role = this.characterPack.roles?.[actor.state.id];
    const outfit = role?.outfits?.[this.characterOutfitId(actor.state.id)];
    const actions = outfit?.frames?.actions;
    if (!actions) return false;
    const has = (pose) => {
      const value = actions[pose];
      if (typeof value === "string") return !!value;
      return !!value && typeof value === "object" && Object.keys(value).length > 0;
    };
    if (definition.pose === "work") return has("work");
    if (!has(definition.pose)) return false;
    // 坐【贴地】家具时姿势会换成 sit_floor, 那张也得有
    const onFloorLayer = entry.state.layers?.some((layer) => layer.role === "floor");
    if (definition.pose === "sit" && onFloorLayer) return has("sit_floor");
    return true;
  }

  performInteraction({ furnitureId, interaction, actorId = "owner", slotId = null }) {
    const entry = this.furniture.get(furnitureId);
    const actor = this.actors.get(actorId);
    const action = INTERACTION_ACTIONS[interaction];
    if (this.buildMode || !actor || !entry || !action) return false;
    if (!entry.state.interactions.includes(interaction)) return false;

    // 2026-12-12: 角色没画这个姿势就别硬上 (例: 渺渺坐吧台 / 搓泡泡)。
    if (!this.actorSupportsInteraction(actor, entry, interaction)) {
      this.publishNotice(`${actor.state.displayName || "它"}不会这个动作`);
      return false;
    }

    this.restoreActorFootAnchor(actor);
    const slot = this.selectInteractionSlot(entry, interaction, actor, slotId);
    this.closeFurnitureActions();
    if (!slot) {
      this.publishNotice(`${this.furnitureLabel(entry.state)}暂时没有空位`);
      return false;
    }

    const approach = this.findNearestFurnitureApproach(actor, entry.state);
    if (!approach) {
      this.publishNotice(`${this.furnitureLabel(entry.state)}被挡住了`);
      return false;
    }

    this.reserveFurnitureSlot(actor, furnitureId, slot);
    actor.pendingInteraction = { furnitureId, interaction, slot };
    const moving = this.moveCharacter(actorId, approach.target, {
      showTarget: actorId === "owner",
      forInteraction: true,
    });
    if (!moving) this.releaseActorSlot(actor);
    return moving;
  }

  selectInteractionSlot(entry, interaction, actor, requestedSlotId) {
    // 2026-12-14: 宠物的槽位单独放在 petSlots 里 (人类那边一个字没动),
    //   这里把两边的槽位合起来 —— 谁能用哪个, 由槽位自己的 actorIds 决定。
    const configured = [
      ...(Array.isArray(entry.state.interactionSlots?.[interaction]) ? entry.state.interactionSlots[interaction] : []),
      ...(Array.isArray(entry.state.petSlots?.[interaction]) ? entry.state.petSlots[interaction] : []),
    ];
    if (configured.length === 0) {
      return {
        id: interaction,
        anchor: entry.state.actionAnchors?.[interaction] ?? null,
        reservable: false,
      };
    }

    const available = configured.filter((slot) => {
      if (requestedSlotId && slot.id !== requestedSlotId) return false;
      if (Array.isArray(slot.actorIds) && !slot.actorIds.includes(actor.state.id)) return false;
      const occupant = this.furnitureSlotOccupancy.get(`${entry.state.id}:${slot.id}`);
      return !occupant || occupant === actor.state.id;
    });
    available.sort((first, second) => {
      const firstX = entry.state.position.x + first.anchor.x;
      const firstY = entry.state.position.y + first.anchor.y;
      const secondX = entry.state.position.x + second.anchor.x;
      const secondY = entry.state.position.y + second.anchor.y;
      return Math.hypot(actor.sprite.x - firstX, actor.sprite.y - firstY)
        - Math.hypot(actor.sprite.x - secondX, actor.sprite.y - secondY);
    });
    return available[0] ? { ...available[0], reservable: true } : null;
  }

  reserveFurnitureSlot(actor, furnitureId, slot) {
    if (!slot.reservable) return;
    this.releaseActorSlot(actor);
    const key = `${furnitureId}:${slot.id}`;
    this.furnitureSlotOccupancy.set(key, actor.state.id);
    actor.activeFurnitureSlot = key;
  }

  releaseActorSlot(actor) {
    const previousFurnitureId = actor.activeFurnitureAction?.furnitureId
      ?? actor.activeFurnitureSlot?.split(":", 1)[0];
    if (actor.activeFurnitureSlot
      && this.furnitureSlotOccupancy.get(actor.activeFurnitureSlot) === actor.state.id) {
      this.furnitureSlotOccupancy.delete(actor.activeFurnitureSlot);
    }
    delete actor.activeFurnitureSlot;
    delete actor.activeFurnitureAction;
    this.clearActorActionVisual(actor);
    if (previousFurnitureId) this.refreshFurnitureActionVisual(previousFurnitureId);
  }

  findNearestFurnitureApproach(actor, furniture) {
    const { x, y, width, height } = furniture.footprint;
    const candidates = [];
    for (let tileX = x - 1; tileX <= x + width; tileX += 1) {
      candidates.push({ x: tileX, y: y - 1 }, { x: tileX, y: y + height });
    }
    for (let tileY = y; tileY < y + height; tileY += 1) {
      candidates.push({ x: x - 1, y: tileY }, { x: x + width, y: tileY });
    }

    const start = { ...actor.state.position };
    let nearest = null;
    for (const target of candidates) {
      if (!this.isWalkable(target.x, target.y)) continue;
      const path = this.findPath(start, target);
      if (path.length === 0) continue;
      if (!nearest || path.length < nearest.path.length) nearest = { target, path };
    }
    return nearest;
  }

  /**
   * 相机横向对准这件家具 —— 只在【它现在看不全】的时候才动。
   *
   * 背景 (2026-12-10): 浴缸在浴室最右边 (世界 x 579..1263), 而房间只有 1200 宽,
   *   默认视野 (固定 864 世界px 宽) 是 x 168..1032 —— 缸的右半边在画面外。
   *   点「泡澡」后人确实进了缸, 但用户只看得见半个人, 等于白做。
   *
   * 规矩:
   *   · 只在「看不全」时才动 —— 家具本来就在画面里的老交互 (坐沙发/开电视…)
   *     相机纹丝不动, 不会把人正在看的别处拽走。
   *   · 只挪横向, 纵向不动 —— 别把用户正在看的上下位置也拽走。
   *   · 横向挪到哪由 Phaser 的 clamp 决定 —— 房间右边没那么多地方时自动挪到最右。
   *
   * centerOn() 用的是 Phaser 原版 (见 installZoomAwareCameraClamp 的注释:
   *   原版 centerOnX = x - this.width * 0.5 看着像漏了 zoom, 其实是对的 ——
   *   它算的正是「让 x 落在屏幕正中央」)。别自己再覆盖一遍。
   */
  focusCameraOnFurniture(entry) {
    const camera = this.cameras.main;
    if (!camera || !entry) return;
    const sprite = entry.layerSprites?.get(entry.state.interactiveLayer) ?? entry.sprite;
    if (!sprite) return;
    camera.preRender();
    const view = camera.worldView;
    const left = sprite.x - sprite.displayWidth / 2;
    const right = sprite.x + sprite.displayWidth / 2;
    const fullyVisible = left >= view.x && right <= view.x + view.width;
    if (fullyVisible) return;
    camera.centerOn(sprite.x, view.centerY);
    camera.preRender();
    this.publishCameraState();
  }

  executeFurnitureAction(actor, { furnitureId, interaction, slot }, options = {}) {
    const entry = this.furniture.get(furnitureId);
    const action = INTERACTION_ACTIONS[interaction];
    if (!entry || !action) return;

    actor.state.action = action;
    // 纯前端化 (2026-12-06): 把「正坐在哪件家具的哪个槽位」写进 actor.state。
    // 以前这些只存在后端 DB 的 characters.state_json 里, 刷新后靠后端快照还原;
    // 现在没有后端了, 必须由场景自己带出来 —— RoomScene.publishState 会把
    // actor.state 整个派发出去, 本地仓库据此记住, 刷新时才能还原「坐着」。
    actor.state.active_furniture_id = furnitureId;
    actor.state.interaction = interaction;
    actor.state.slot_id = slot?.id ?? interaction;
    actor.actionFrame = 0;
    actor.actionFrameElapsed = 0;
    const anchor = slot?.anchor ?? entry.state.actionAnchors?.[interaction];
    actor.activeFurnitureAction = anchor ? {
      furnitureId,
      interaction,
      slotId: slot?.id ?? interaction,
      anchor: { ...anchor },
      scale: Number(slot?.scale) || Number(entry.state.actionScale) || 1,
      // 2026-12-14: 槽位上写了 pose → 用那张贴图
      //   (用户原话「如果我后续指定了贴图就用指定的贴图, 没指定的就随便用它的动作图」)
      pose: slot?.pose ?? null,
      // 2026-12-14: 槽位上写了 pose → 用那张贴图
      //   (用户原话「如果我后续指定了贴图就用指定的贴图, 没指定的就随便用它的动作图」)
      pose: slot?.pose ?? null,
      // 2026-12-14: 槽位上写了 pose → 用那张贴图
      //   (用户原话「如果我后续指定了贴图就用指定的贴图, 没指定的就随便用它的动作图」)
      pose: slot?.pose ?? null,
      // 摆位工具 (2026-10-11): slot 级深度覆盖。没配就回退 ACTION_POSES 写死的
      // depthBoost (sleep=0 / rest=5), 老数据不写这个字段也照常工作。
      depthOffset: optionalNumber(slot?.depthOffset),
    } : null;
    if (slot?.facing) {
      actor.state.direction = slot.facing;
      this.setActorTexture(actor, this.characterTextureKey(
        actor.state.id,
        slot.facing,
        "idle",
      ), false);
    }
    if (interaction === "toggle_tv" && options.toggleTexture !== false) {
      this.toggleFurnitureState(entry);
    }
    actor.actionDepth = this.actionDepthFor(entry, interaction, slot?.depthOffset);
    actor.sprite.clearTint();
    actor.actionBadge.setText(ACTION_BADGES[action]).setVisible(true);
    // 动作刚开始时, 如果这件家具没被完整看到, 把相机横向挪过去 (不然只看得见半个人)。
    // publish === false 的是【读档还原】, 那时不要动用户的相机。
    if (options.publish !== false) this.focusCameraOnFurniture(entry);
    this.refreshFurnitureActionVisual(furnitureId);
    if (!actor.activeFurnitureAction) actor.sprite.setTint(0xffedcf);
    this.syncActorDecorations(actor);
    if (options.publish !== false) this.publishState();
    const style = this.characterPack.roles[actor.state.id];
    const actorName = actor.state.displayName || style?.displayName || actor.state.id;
    if (options.notice !== false) {
      this.publishNotice(`${actorName} 正在使用${this.furnitureLabel(entry.state)}`);
    }
  }

  toggleFurnitureState(entry) {
    const nextState = entry.state.textureState === "on" ? "off" : "on";
    if (!entry.state.layers.some((layer) => layer.textures?.[nextState])) return false;
    entry.state.textureState = nextState;
    for (const layer of entry.state.layers) {
      if (!layer.textures) continue;
      entry.layerSprites.get(layer.id)?.setTexture(
        this.furnitureLayerTextureKey(entry.state, layer),
      );
    }
    return true;
  }

  /**
   * 角色在家具上做动作时, 贴图可能落在房间边界【之外】——
   * 2026-12-15 的实例: 客厅宠物窝被摆到最下面一排 (position.y 1572),
   * 猫趴进去时贴图底边要落到 y≈1731, 而房间世界边界只有 1600 高。
   * Arcade 物理体的【世界边界碰撞】会在下一帧把 sprite 拉回边界,
   * 于是猫被钉在原地不动 —— 窝往下挪多少, 猫就浮在帘子前面多少。
   *
   * 修法: 做动作期间关掉世界边界碰撞, 并把 body 同步到落位后的位置
   * (body 不跟着 sprite 走的话, 物理照样会把它拽回去)。
   * 离开家具时由 reattachActorToWorldBounds() 装回去。
   */
  detachActorFromWorldBounds(actor) {
    const body = actor.sprite.body;
    if (!body) return;
    body.setCollideWorldBounds(false);
    body.reset(actor.sprite.x, actor.sprite.y);
  }

  /** 离开家具: 装回世界边界碰撞, 并把 body 放回角色的脚下。 */
  reattachActorToWorldBounds(actor) {
    const body = actor.sprite.body;
    if (!body) return;
    body.setCollideWorldBounds(true);
    body.reset(actor.sprite.x, actor.sprite.y);
  }

  restoreActorFootAnchor(actor) {
    if (actor.state.action === "idle" || actor.state.action === "walking") return;
    this.releaseActorSlot(actor);
    delete actor.actionDepth;
    const foot = this.tileCenter(actor.state.position);
    this.setActorPosition(actor, foot.x, foot.y);
    // 2026-12-15: 离开家具 → 把世界边界碰撞装回去 (做动作期间是关掉的)。
    this.reattachActorToWorldBounds(actor);
    actor.state.action = "idle";
    // 纯前端化 (2026-12-06): 动作结束 -> 清掉「正坐在哪件家具上」。
    // 本地仓库靠这三个字段在刷新后还原坐姿, 不清就会一直挂着旧家具。
    actor.state.active_furniture_id = null;
    actor.state.interaction = null;
    actor.state.slot_id = null;
    this.setActorTexture(actor, this.characterTextureKey(
      actor.state.id,
      actor.state.direction,
      "idle",
    ), false);
    actor.sprite.setVisible(true);
    actor.label.setVisible(false);
    this.clearActionFeedback(actor);
    this.syncActorDecorations(actor);
  }

  clearActionFeedback(actor) {
    actor.sprite.clearTint();
    actor.actionBadge.setVisible(false).setText("");
  }

  clearActorActionVisual(actor) {
    actor.actionSprite?.destroy();
    actor.actionSprite = null;
    actor.sprite.setVisible(true);
    if (actor.baseDisplay) {
      const L = this.layoutForActor(actor); actor.sprite.setDisplaySize(actor.baseDisplay.width * L.scale, actor.baseDisplay.height * L.scale);
    } else {
      actor.sprite.setScale(1);
    }
    actor.label.setVisible(false);
  }

  clearFurnitureActionVisual(entry) {
    entry.actionSprite?.destroy();
    entry.actionSprite = null;
  }

  duoActionDefinition(entry, actors) {
    if (actors.length !== 2) return null;
    const ids = new Set(actors.map((actor) => actor.state.id));
    if (!ids.has("owner") || !ids.has("companion")) return null;
    const interactions = new Set(
      actors.map((actor) => actor.activeFurnitureAction?.interaction),
    );
    if (interactions.size !== 1) return null;
    const [interaction] = interactions;
    return (this.actionPack.duoActions ?? []).find(
      (item) => item.id === interaction && item.furniture === entry.state.asset,
    ) ?? null;
  }

  placeDuoAtFurnitureAction(entry, definition, actors) {
    const textureKey = this.duoActionTextureKey(definition.furniture, definition.id);
    if (definition.sprite?.frameWidth) {
      this.placeAnimatedDuoAction(entry, definition, actors, textureKey);
      return;
    }
    if (!entry.actionSprite) {
      entry.actionSprite = this.add.image(0, 0, textureKey).setOrigin(0.5, 1);
    } else {
      entry.actionSprite.setTexture(textureKey);
    }
    // 🔴 2026-10-12 用户要求「双人睡觉图要盖在被子上面, 不盖被子」。
    // 原来这里写死 furnitureSortY(entry) = back 层深度 (sortY-2), 于是床的
    // blanket-front (front 层 = sortY+2.01) 永远压在这张图上面。
    // 改成支持 transform.depthOffset 覆盖: 双人图按 sortY + 偏移 落层,
    // 偏移给够就浮到所有层之上。缺省 0 = 老行为 (地毯那张照旧, 不受影响)。
    const depthOffset = Number(definition.transform.depthOffset) || 0;
    // 2026-12-16: 用户在「在屋里调」里调过这张双人图 → 套上。
    //   以前双人图完全不理 slotLayouts → 放大了还是小小的一张 (用户原话)。
    const duoLayout = this.duoLayoutFor(definition);
    const duoScale = (Number(definition.transform.scale) || 1) * duoLayout.scale;
    entry.actionSprite
      .setPosition(
        entry.state.position.x + (Number(definition.transform.x) || 0) + duoLayout.dx,
        entry.state.position.y + (Number(definition.transform.y) || 0) + duoLayout.dy,
      )
      .setScale(duoScale)
      .setDepth(this.furnitureSortY(entry) + depthOffset)
      .setVisible(true);
    for (const actor of actors) {
      actor.sprite.setVisible(false);
      actor.label.setVisible(false);
      actor.actionBadge.setVisible(false);
    }
  }

  /**
   * 2026-12-10: 双人动作的「动画版」。
   * 静态 duo 贴图用 add.image, 这条走 add.sprite + anims.create, 播 spritesheet 的每一帧。
   * 帧数/帧率/循环次数都来自 action-pack.json 里这条 duoAction 的 sprite 字段,
   * 不想动代码就能改速度。
   */
  placeAnimatedDuoAction(entry, definition, actors, textureKey) {
    const cfg = definition.sprite;
    const animKey = `duo-anim-${definition.furniture}-${definition.id}`;
    if (!this.anims.exists(animKey)) {
      const frames = [];
      for (let i = 0; i < (cfg.frameCount ?? 1); i += 1) {
        // 帧名是 configureDuoActionTextures 里 texture.add(String(i), ...) 建的
        frames.push({ key: textureKey, frame: String(i) });
      }
      this.anims.create({
        key: animKey,
        frames,
        frameRate: cfg.frameRate ?? 4,
        repeat: cfg.repeat ?? -1,
      });
    }
    if (!entry.actionSprite) {
      entry.actionSprite = this.add.sprite(0, 0, textureKey, "0").setOrigin(0.5, 1);
    }
    // ignoreIfPlaying = true: refreshFurnitureActionVisual 会被频繁调用,
    // 不加这个每次刷新都会从头播, 动画永远停在第一帧。
    entry.actionSprite.play(animKey, true);
    const depthOffset = Number(definition.transform.depthOffset) || 0;
    // 2026-12-16: 用户在「在屋里调」里调过这张双人图 → 套上。
    //   以前双人图完全不理 slotLayouts → 放大了还是小小的一张 (用户原话)。
    const duoLayout = this.duoLayoutFor(definition);
    const duoScale = (Number(definition.transform.scale) || 1) * duoLayout.scale;
    entry.actionSprite
      .setPosition(
        entry.state.position.x + (Number(definition.transform.x) || 0) + duoLayout.dx,
        entry.state.position.y + (Number(definition.transform.y) || 0) + duoLayout.dy,
      )
      .setScale(duoScale)
      .setDepth(this.furnitureSortY(entry) + depthOffset)
      .setVisible(true);
    for (const actor of actors) {
      actor.sprite.setVisible(false);
      actor.label.setVisible(false);
      actor.actionBadge.setVisible(false);
    }
  }

  placeActorAtFurnitureAction(actor, entry) {
    const active = actor.activeFurnitureAction;
    if (!active) return false;
    // 2026-12-15: 摆位算法抽到 actionPlacementFor —— 「在屋里调」的预览要用同一套,
    //   不然用户照着预览拖, AI 真正上床时就不是那个位置 (见 charAdjustActionPlacement)。
    const place = this.actionPlacementFor(actor, entry, active);
    if (!place) return false;
    // 2026-12-14: 这张动作图自己调过的大小
    const layoutScale = this.textureLayoutFor(place.textureKey).scale;
    actor.sprite.setTexture(place.textureKey).setScale(place.scale * layoutScale).clearTint().setVisible(true);
    this.setActorPosition(actor, place.x, place.y);
    // 2026-12-15: 贴图落位后把物理体也带过去 (为什么必须做见 detachActorFromWorldBounds 的注释)。
    this.detachActorFromWorldBounds(actor);
    actor.actionDepth = this.actionDepthFor(entry, active.interaction, active.depthOffset);
    actor.label.setVisible(false);
    actor.actionBadge.setVisible(false);
    this.syncActorDecorations(actor);
    return true;
  }

  /**
   * 角色在某件家具的槽位上摆成动作姿势时, 会落在哪 + 显示多大 (2026-12-15)。
   *
   * 【为什么要抽出来】
   *   真的摆上去 (placeActorAtFurnitureAction) 和「在屋里调」给预览找基准
   *   必须是【同一套算法】—— 不然用户照着预览拖, AI 真正上床时就不是那个位置。
   *
   * ⚠️ 摆位规则一个字都没改, 只是搬到了这里:
   *   坐在地上 vs 坐在有高度的家具上 (2026-10-12 那条判定)、
   *   宠物缺图时的兜底、free 姿势走原图像素 —— 都原样保留。
   */
  actionPlacementFor(actor, entry, active, options = {}) {
    let definition = ACTION_POSES[active?.interaction];
    if (!active || !definition) return null;
    const scale = Number(active.scale) || Number(entry.state.actionScale) || 1;
    // 🔴 2026-10-12 用户指出: 坐在地上和坐在有高度的家具上不是同一个姿势。
    // 贴在地板层 (地毯) 上时人是直接坐地上的, 用 sit 会看起来像悬在半空的椅子姿势。
    // 判定沿用 showFurnitureActions 里那套 (layer.role === "floor"), 两处必须一致。
    // 不改 interaction 名 / 不动 DB —— 只是同一个 sit 在贴地家具上换一张贴图,
    // 所以后端槽位、菜单文案、双人合成图全都原样工作。
    const onFloorLayer = entry.state.layers?.some((layer) => layer.role === "floor");
    // 2026-12-14: 槽位上指定了贴图 → 用那张; 没指定 → 按交互的默认姿势。
    let pose = active.pose || (definition.pose === "sit" && onFloorLayer ? "sit_floor" : definition.pose);
    // 2026-12-14: 宠物没有这个姿势的贴图 → 退到它自己有的动作图 (它很小, 什么动作都正常)。
    if (!this.actorHasActionPose(actor, pose)) {
      const fallback = this.fallbackActionDefinition(actor);
      if (!fallback) return false;
      definition = fallback;
      pose = fallback.pose;
    }
    const frame = definition.pose === "work" ? actor.actionFrame : null;
    const textureKey = this.characterActionTextureKey(actor.state.id, pose, frame);
    const anchor = active.anchor || entry.state.actionAnchors?.[active.interaction];
    if (!anchor) return null;
    const target = {
      x: entry.state.position.x + anchor.x,
      y: entry.state.position.y + anchor.y,
    };
    let x = target.x;
    let y = target.y;
    if (!definition.free) {
      // 老约定: 仓库里按 character-pack 规格切好的统一画布 (192x280 等) + 固定锚点。
      const canvas = this.characterPack.canvases[definition.canvas].size;
      const anchorSpec = this.characterPack.anchors[definition.anchor];
      x = target.x + (canvas[0] / 2 - anchorSpec.x) * scale;
      y = target.y + (canvas[1] - anchorSpec.y) * scale;
    }
    // 「原图尺寸」姿势 (free): 贴图按【原始像素】画, 不套 canvases/anchors 约定。
    //   锚点 = 图片底边中点 (角色脚下), 因为 sprite 的 origin 是 (0.5, 1)。
    //   素材以后是用户上传的原图, 尺寸/比例每次都不同, 所以位置和大小全靠摆位工具拖。
    const natural = this.actionPoseNaturalSize(pose, definition, options.naturalW, options.naturalH, textureKey);
    return {
      x,
      y,
      scale,
      pose,
      textureKey,
      definition,
      // 显示大小 = 贴图自然尺寸 × 槽位倍数 (真正摆上去时就是这个大小)
      worldW: natural.w * scale,
      worldH: natural.h * scale,
    };
  }

  /**
   * 这张动作图的自然尺寸 (标准姿势 = 画布尺寸; 原图尺寸姿势 = 贴图自己的像素)。
   *
   * ⚠️ 原图尺寸姿势 (free: 做饭/坐吧台/泡澡/搓泡泡) 的图是用户上传的原图,
   *   尺寸每次都不同, 没有固定值 —— 得从屋里那张贴图本身取,
   *   才跟 placeActorAtFurnitureAction 摆出来的尺寸一致。
   */
  actionPoseNaturalSize(pose, definition, naturalW, naturalH, textureKey = null) {
    if (!definition.free) {
      const canvasName = this.characterPack?.actionCanvases?.[pose];
      const c = canvasName && canvasName !== "free" ? this.characterPack?.canvases?.[canvasName] : null;
      if (c && Array.isArray(c.size)) return { w: c.size[0], h: c.size[1] };
    }
    // 原图尺寸姿势 → 先问屋里那张贴图
    if (textureKey) {
      try {
        const tex = this.textures?.get?.(textureKey);
        const src = tex && tex.getSourceImage ? tex.getSourceImage() : null;
        if (src && src.width && src.height) return { w: src.width, h: src.height };
      } catch (e) { /* ignore */ }
    }
    if (naturalW && naturalH) return { w: naturalW, h: naturalH };
    return { w: CHARACTER_FRAME_WIDTH, h: CHARACTER_FRAME_HEIGHT };
  }

  /**
   * 「在屋里调」调动作图时, 这张图真正会出现在哪 (2026-12-15)。
   *
   * 【为什么必须有】
   *   动作图是【摆在床/沙发上】的, 基准以前取的是【角色站着的脚边】——
   *   用户照着站着的预览拖出来的偏移, 等 AI 上床时就把床上那张图挪到别处去了
   *   (用户原话「调整过后的休息应该出现啊, 但就是消失了」)。
   *
   * @returns {{known:boolean,x:number,y:number,worldW:number,worldH:number,scale:number,note:string}}
   *   known=false → 这间房里摆不下这个姿势 (比如床在卧室, 而现在在客厅)
   *   → 位置由家具决定, 只能改大小 (见 charAdjustBaseline 的 offsetAllowed)。
   */
  charAdjustActionPlacement(roleId, pose, naturalW, naturalH) {
    const unknown = { known: false, x: 0, y: 0, worldW: 0, worldH: 0, scale: 1, note: "位置由床/沙发决定" };

    // ① 这个角色现在就在某件家具上做动作 → 用它那个槽位 (位置最准)
    const actor = this.actors.get(roleId);
    if (actor && actor.activeFurnitureAction) {
      const entry = this.furniture.get(actor.activeFurnitureAction.furnitureId);
      if (entry) {
        const place = this.actionPlacementFor(actor, entry, actor.activeFurnitureAction, { naturalW, naturalH });
        if (place && (!pose || place.pose === pose)) {
          return { known: true, x: place.x, y: place.y, worldW: place.worldW, worldH: place.worldH, scale: place.scale, note: "" };
        }
      }
    }

    // ② 当前这间房里有能摆这个姿势的家具 → 用那个槽位
    for (const entry of this.furniture.values()) {
      const found = this.findActionSlot(entry, roleId, pose);
      if (!found) continue;
      const place = this.actionSlotPlacement(entry, found, naturalW, naturalH, roleId);
      if (place) return { known: true, ...place, note: "" };
    }

    // ③ 这间房里没有 → 去别的房间找同款槽位, 只借它的【倍数】
    //    (位置不能跨房间用, 但「100% = 原样大小」要知道倍数)
    const scale = this.actionSlotScaleElsewhere(roleId, pose);
    if (scale > 0) unknown.scale = scale;
    return unknown;
  }

  /**
   * 这件家具上某个交互的【全部槽位】(人类的 + 宠物的合并) (2026-12-16)。
   *
   * ⚠ 宠物的槽位**分散在两个键里**: petSlots (浴缸泡澡 / 浴垫搓泡泡 / 床上睡 / 客厅沙发坐)
   *   和 interactionSlots (卧室地毯坐 / 卧室床趴 / 客厅宠物窝趴 / 书房沙发坐)。
   *   引擎摆位用的是【合并后的】(见 selectInteractionSlot),
   *   但「在屋里调」找基准/找房间以前只扫 interactionSlots → 宠物的图:
   *     · 基准落在【角色站的地方】, 不是它真趴的地方 (客厅沙发 / 宠物窝 / 浴缸)
   *     · 自动切房一间房都找不到 (bathe / scrub 的宠物槽位全在 petSlots 里)
   *   → 少一个字, 预览就跟真实摆位对不上 (用户原话「它没趴对地方」)。
   *
   * entry 可以传家具 entry (有 .state), 也可以直接传 state 本体。
   */
  slotsForInteraction(entry, interaction) {
    const state = entry?.state || entry || null;
    const list = [];
    const human = state?.interactionSlots?.[interaction];
    const pet = state?.petSlots?.[interaction];
    if (Array.isArray(human)) list.push(...human);
    if (Array.isArray(pet)) list.push(...pet);
    return list;
  }

  /** 这件家具上【有哪些交互】(人类的 + 宠物的)。 */
  interactionsOf(entry) {
    const state = entry?.state || entry || null;
    const out = new Set();
    for (const key of Object.keys(state?.interactionSlots || {})) out.add(key);
    for (const key of Object.keys(state?.petSlots || {})) out.add(key);
    return Array.from(out);
  }

  /** 这件家具上有没有能摆这个角色这个姿势的槽位。 */
  findActionSlot(entry, roleId, pose) {
    for (const interaction of this.interactionsOf(entry)) {
      const definition = ACTION_POSES[interaction];
      if (!definition) continue;
      const onFloorLayer = entry.state.layers?.some((layer) => layer.role === "floor");
      let usePose = definition.pose;
      if (definition.pose === "sit" && onFloorLayer) usePose = "sit_floor";
      if (pose && usePose !== pose) continue;
      const list = this.slotsForInteraction(entry, interaction);
      const slot = list.find((s) => (s.actorIds || []).includes(roleId)) || list[0];
      if (!slot) continue;
      const anchor = slot.anchor || entry.state.actionAnchors?.[interaction];
      if (!anchor) continue;
      return { interaction, slot, usePose, definition };
    }
    return null;
  }

  /** 槽位上的摆位 (位置 + 大小), 跟 actionPlacementFor 同一套算法。 */
  actionSlotPlacement(entry, found, naturalW, naturalH, roleId) {
    const { interaction, slot, usePose, definition } = found;
    const anchor = slot.anchor || entry.state.actionAnchors?.[interaction];
    const scale = Number(slot.scale) || Number(entry.state.actionScale) || 1;
    const target = { x: entry.state.position.x + anchor.x, y: entry.state.position.y + anchor.y };
    let x = target.x;
    let y = target.y;
    if (!definition.free) {
      const canvas = this.characterPack.canvases[definition.canvas]?.size;
      const anchorSpec = this.characterPack.anchors[definition.anchor];
      if (canvas && anchorSpec) {
        x = target.x + (canvas[0] / 2 - anchorSpec.x) * scale;
        y = target.y + (canvas[1] - anchorSpec.y) * scale;
      }
    }
    const textureKey = this.characterActionTextureKey(roleId, usePose, null);
    const natural = this.actionPoseNaturalSize(usePose, definition, naturalW, naturalH, textureKey);
    return {
      x,
      y,
      scale,
      pose: usePose,
      worldW: natural.w * scale,
      worldH: natural.h * scale,
    };
  }

  /** 别的房间里同款槽位的倍数 (只借大小, 位置不能跨房间用)。 */
  actionSlotScaleElsewhere(roleId, pose) {
    const rooms = this.roomBundle?.rooms || [];
    for (const room of rooms) {
      const roomId = room.roomId;
      if (!roomId || roomId === this.currentRoomId) continue;
      let state = null;
      try { state = this.cache?.json?.get(`room-${roomId}-initial`); } catch (e) { state = null; }
      if (!state) continue;
      const list = state.furniture || [];
      for (const item of list) {
        for (const interaction of this.interactionsOf(item)) {
          const definition = ACTION_POSES[interaction];
          if (!definition) continue;
          const onFloorLayer = item.layers?.some((layer) => layer.role === "floor");
          let usePose = definition.pose;
          if (definition.pose === "sit" && onFloorLayer) usePose = "sit_floor";
          if (pose && usePose !== pose) continue;
          const slotList = this.slotsForInteraction(item, interaction);
          const slot = slotList.find((s) => (s.actorIds || []).includes(roleId)) || slotList[0];
          if (!slot) continue;
          const scale = Number(slot.scale) || Number(item.actionScale) || 1;
          if (scale > 0) return scale;
        }
      }
    }
    return 0;
  }

  refreshFurnitureActionVisual(furnitureId) {
    const entry = this.furniture.get(furnitureId);
    if (!entry) return;

    const actors = Array.from(this.actors.values()).filter(
      (actor) => actor.activeFurnitureAction?.furnitureId === furnitureId,
    );
    const duoAction = this.duoActionDefinition(entry, actors);
    if (duoAction) {
      this.placeDuoAtFurnitureAction(entry, duoAction, actors);
      return;
    }
    this.clearFurnitureActionVisual(entry);
    for (const actor of actors) {
      this.placeActorAtFurnitureAction(actor, entry);
    }
  }

  refreshAllFurnitureActionVisuals() {
    for (const furnitureId of this.furniture.keys()) {
      this.refreshFurnitureActionVisual(furnitureId);
    }
  }

  setBuildMode(enabled) {
    this.buildMode = Boolean(enabled);
    this.targetMarker?.setVisible(false);

    if (this.buildMode) {
      // 2026-12-16: 进建造模式先把弹窗 (衣柜…) 收掉, 免得挡住拖家具
      try {
        window.dispatchEvent(new CustomEvent("room:close-panel", { detail: { reason: "build-mode" } }));
      } catch (e) { /* ignore */ }
      for (const actor of this.actors.values()) {
        actor.pendingInteraction = null;
        this.releaseActorSlot(actor);
        this.restoreActorFootAnchor(actor);
        this.stopActorForBuilding(actor);
      }
      this.publishState();
    }

    for (const { state, sprite } of this.furniture.values()) {
      if (sprite.input) {
        sprite.input.cursor = this.buildMode
          ? "grab"
          : (state.pointerPassthrough ? "default" : "pointer");
      }
    }

    this.closeFurnitureActions();
    this.publishNotice(this.buildMode
      ? "建造模式已开启：拖动家具来重新布置房间"
      : "布局已经保存，可以继续和房间互动了");
  }

  stopActorForBuilding(actor) {
    if (actor.path.length === 0) return;
    const tile = this.map.worldToTileXY(actor.sprite.x, actor.sprite.y, true);
    const center = this.tileCenter(tile);
    actor.path = [];
    actor.sprite.setVelocity(0, 0).setPosition(center.x, center.y);
    actor.state.position = { x: tile.x, y: tile.y };
    actor.state.action = "idle";
    actor.state.active_furniture_id = null;
    actor.state.interaction = null;
    actor.state.slot_id = null;
    this.setActorTexture(actor, this.characterTextureKey(
      actor.state.id,
      actor.state.direction,
      "idle",
    ), false);
    this.clearActionFeedback(actor);
    this.syncActorDecorations(actor);
    this.publishState();
  }

  /**
   * 公开入口: 让某个角色停下 (取消走动 / 取消动作 / 释放家具槽位 / 回到 idle)。
   *
   * 纯前端化 (2026-12-06): 代替以前后端的 POST /characters/{actor}/stop。
   * 建造模式那套清理逻辑 (stopActorForBuilding) 只管「走动中」的角色,
   * 坐在家具上的角色得另外处理 —— 所以这里两种都收。
   */
  stopActor(characterId) {
    const actor = this.actors.get(characterId);
    if (!actor) return false;
    actor.pendingInteraction = null;
    this.releaseActorSlot(actor);
    delete actor.actionDepth;
    actor.path = [];
    actor.sprite.setVelocity(0, 0);
    if (actor.state.action === "idle" || actor.state.action === "walking") {
      // 站着或走着: 位置归到当前所在的格 (可能停在两格中间)。
      const layout = this.layoutForActor(actor);
      const tile = this.map.worldToTileXY(
        actor.sprite.x - layout.dx,
        actor.sprite.y - layout.dy,
        true,
      );
      const center = this.tileCenter(tile);
      this.setActorPosition(actor, center.x, center.y);
      actor.state.position = { x: tile.x, y: tile.y };
      actor.state.action = "idle";
    } else {
      // 坐着 / 躺着: 脚要归到格子上, 否则小人停在半空。
      this.restoreActorFootAnchor(actor);
    }
    actor.walkFrame = 0;
    actor.walkFrameElapsed = 0;
    actor.state.active_furniture_id = null;
    actor.state.interaction = null;
    actor.state.slot_id = null;
    this.setActorTexture(actor, this.characterTextureKey(
      actor.state.id,
      actor.state.direction,
      "idle",
    ), false);
    actor.sprite.setVisible(true);
    actor.label.setVisible(false);
    this.clearActionFeedback(actor);
    this.syncActorDecorations(actor);
    this.publishState();
    return true;
  }

  startFurnitureDrag(gameObject) {
    if (!this.buildMode) return;
    const entry = this.furniture.get(gameObject.getData("furnitureId"));
    if (!entry) return;
    this.draggedFurniture = entry;
    entry.dragStart = {
      position: { ...entry.state.position },
      footprint: { ...entry.state.footprint },
    };
    this.furnitureSprites(entry).forEach((sprite, index) => {
      sprite.setDepth(9000 + index).setTint(0xfff0d2);
    });
    this.showFootprintPreview(entry.state.footprint, true);
  }

  dragFurniture(gameObject, dragX, dragY) {
    if (!this.buildMode || this.draggedFurniture?.sprite !== gameObject) return;
    const entry = this.draggedFurniture;
    const interactiveLayer = entry.state.layers.find(
      (layer) => layer.id === entry.state.interactiveLayer,
    ) ?? entry.state.layers[0];
    const transform = this.furnitureLayerTransform(interactiveLayer);
    entry.dragPosition = { x: dragX - transform.x, y: dragY - transform.y };
    this.positionFurnitureLayers(entry, entry.dragPosition);
    const footprint = this.dragFootprint(entry, entry.dragPosition.x, entry.dragPosition.y);
    this.showFootprintPreview(
      footprint,
      this.canPlaceFurniture(this.draggedFurniture, footprint),
    );
  }

  finishFurnitureDrag(gameObject) {
    if (!this.buildMode || this.draggedFurniture?.sprite !== gameObject) return;
    const entry = this.draggedFurniture;
    const position = entry.dragPosition ?? { x: gameObject.x, y: gameObject.y };
    const footprint = this.dragFootprint(entry, position.x, position.y);
    this.furnitureSprites(entry).forEach((sprite) => sprite.clearTint());

    if (this.canPlaceFurniture(entry, footprint)) {
      entry.state.position = { x: Math.round(position.x), y: Math.round(position.y) };
      entry.state.footprint = { ...footprint };
      this.syncFurnitureSprite(entry);
      this.rebuildFurnitureTiles();
      const saved = this.saveFurnitureLayout();
      this.publishState();
      this.publishNotice(saved
        ? `${this.furnitureLabel(entry.state)}已摆好并保存`
        : `${this.furnitureLabel(entry.state)}已摆好，但浏览器没有允许本地保存`);
    } else {
      entry.state.position = { ...entry.dragStart.position };
      entry.state.footprint = { ...entry.dragStart.footprint };
      this.syncFurnitureSprite(entry);
      this.publishNotice("这里放不下：请避开墙壁、角色和其他家具");
    }

    delete entry.dragStart;
    delete entry.dragPosition;
    this.draggedFurniture = null;
    this.footprintPreview?.clear().setVisible(false);
  }

  dragFootprint(entry, x, y) {
    const deltaX = x - entry.dragStart.position.x;
    const deltaY = y - entry.dragStart.position.y;
    return {
      ...entry.dragStart.footprint,
      x: entry.dragStart.footprint.x + Math.round(deltaX / TILE_SIZE),
      y: entry.dragStart.footprint.y + Math.round(deltaY / TILE_SIZE),
    };
  }

  canPlaceFurniture(entry, footprint) {
    return this.isFurniturePlacementValid(entry, footprint, this.currentActorTiles());
  }

  isFurniturePlacementValid(entry, footprint, actorTiles = []) {
    if (!footprint
      || ![footprint.x, footprint.y, footprint.width, footprint.height].every(Number.isInteger)
      || footprint.width < 1
      || footprint.height < 1) {
      return false;
    }

    if (entry.state.layer === "wall") {
      return footprint.x >= 0
        && footprint.y >= 0
        && footprint.x + footprint.width <= this.map.width
        && footprint.y + footprint.height <= this.map.height;
    }

    const actors = new Set(actorTiles.map(({ x, y }) => this.tileKey(x, y)));
    // 2026-10-30 (用户要求「这些家具都不能完全靠边摆放」): footprint 允许压到房间
    // **四周的墙带**上, 但整体不能出界, 且至少要有一格落在地板上。
    //
    // 为什么必须放开: room-map 的四周是 2~3 格厚的墙带 (home 是左 2 列 / 右 2 列 /
    // 底 2 行 + 顶部一整条), 而地面美术 (floor 1600x981 铺在 y=619) 是铺到房间边缘的。
    // 旧规则要求 footprint 每一格都是地板, 于是家具永远离房间边缘差 16~32px ——
    // 拖到底就是「差一点点靠不上去」。
    //
    // 压墙不是无限的: 出界 (房间外面) 仍然禁止; 整块 footprint 都落在墙带上也不允许
    // (那不是「摆进房间」, 是浮在墙里)。
    if (footprint.x < 0
      || footprint.y < 0
      || footprint.x + footprint.width > this.map.width
      || footprint.y + footprint.height > this.map.height) {
      return false;
    }
    let floorTiles = 0;
    // 只有「实心」格才算被家具占住 —— 角色站在贴图的透明区里是可以的
    // (见 furnitureSolidOffsets 的注释: 以前整块矩形都算占位, 角色会被埋进去卡死)。
    const solidKeys = new Set(this.furnitureSolidOffsets(entry.state)
      .map((offset) => this.tileKey(footprint.x + offset.x, footprint.y + offset.y)));
    for (let y = footprint.y; y < footprint.y + footprint.height; y += 1) {
      for (let x = footprint.x; x < footprint.x + footprint.width; x += 1) {
        if (this.isFloorTile(x, y)) floorTiles += 1;
        if (entry.state.blocking !== false
          && solidKeys.has(this.tileKey(x, y))
          && actors.has(this.tileKey(x, y))) return false;
      }
    }
    if (floorTiles === 0) return false;

    // 2026-10-22: 家具与家具之间**允许** footprint 重叠, 只保留「不能穿墙 / 不能压角色」。
    // 原来这里还有一段遍历 this.furniture 做 footprintsOverlap 的排斥, 用户在建造模式
    // 想把橱柜和吧台紧挨着摆, 结果永远被标红弹回去。三个原因让它显得很荒谬:
    //   1. footprint 是 16px 格的**矩形**碰撞盒, 不看家具实际轮廓。斜 45° 视角画的
    //      吧台轮廓是不规则梯形, 矩形外接框必然比家具本身大, 于是视觉上还没碰到也判重叠;
    //   2. 这条规则跟后端 update_layout 已经不一致了 (后端 2026-10-22 同样放开了重叠),
    //      两边判定不同, 用户看到的就是「能拖回来却被拒」;
    //   3. 家具挨着、前后摆开本来就是正常摆法, 硬约束只有墙。
    // 墙和角色仍然拦: 墙是走不过去的, 角色不能被埋进家具里。
    return true;
  }

  footprintsOverlap(first, second) {
    return first.x < second.x + second.width
      && first.x + first.width > second.x
      && first.y < second.y + second.height
      && first.y + first.height > second.y;
  }

  isLayoutValid(layouts, actorTiles = []) {
    const occupied = new Map();
    const actors = new Set(actorTiles.map(({ x, y }) => this.tileKey(x, y)));
    for (const [id, entry] of this.furniture) {
      const layout = layouts.get(id);
      const footprint = layout?.footprint;
      if (!layout || !Number.isFinite(layout.position?.x) || !Number.isFinite(layout.position?.y)
        || !footprint || ![footprint.x, footprint.y, footprint.width, footprint.height].every(Number.isInteger)
        || footprint.width < 1 || footprint.height < 1) {
        return false;
      }
      if (entry.state.layer === "wall") {
        if (footprint.x < 0 || footprint.y < 0
          || footprint.x + footprint.width > this.map.width
          || footprint.y + footprint.height > this.map.height) {
          return false;
        }
        continue;
      }
      // 与 isFurniturePlacementValid 同一套规则 (2026-10-30 放开四周墙带):
      // 不能出界, 但允许压墙; 整块浮在墙上不行。
      if (footprint.x < 0 || footprint.y < 0
        || footprint.x + footprint.width > this.map.width
        || footprint.y + footprint.height > this.map.height) {
        return false;
      }
      let floorTiles = 0;
      // 与 isFurniturePlacementValid 一致: 只有实心格才算被家具占住。
      const solidKeys = new Set(this.furnitureSolidOffsets(entry.state)
        .map((offset) => this.tileKey(footprint.x + offset.x, footprint.y + offset.y)));
      for (let y = footprint.y; y < footprint.y + footprint.height; y += 1) {
        for (let x = footprint.x; x < footprint.x + footprint.width; x += 1) {
          if (this.isFloorTile(x, y)) floorTiles += 1;
          if (entry.state.blocking === false) continue;
          if (solidKeys.has(this.tileKey(x, y)) && actors.has(this.tileKey(x, y))) return false;
          // 同上: 家具互相重叠不再判失败, 与 isFurniturePlacementValid 和后端保持一致。
        }
      }
      if (floorTiles === 0) return false;
    }

    return true;
  }

  showFootprintPreview(footprint, valid) {
    if (!this.footprintPreview) this.footprintPreview = this.add.graphics().setDepth(10000);
    const graphics = this.footprintPreview.setVisible(true).clear();
    const color = valid ? 0x86b69a : 0xd98282;
    const x = footprint.x * TILE_SIZE;
    const y = footprint.y * TILE_SIZE;
    const width = footprint.width * TILE_SIZE;
    const height = footprint.height * TILE_SIZE;
    graphics.fillStyle(color, 0.22).fillRect(x, y, width, height);
    graphics.lineStyle(1, color, 0.78).strokeRect(x, y, width, height);
    for (let column = 1; column < footprint.width; column += 1) {
      graphics.lineBetween(x + column * TILE_SIZE, y, x + column * TILE_SIZE, y + height);
    }
    for (let row = 1; row < footprint.height; row += 1) {
      graphics.lineBetween(x, y + row * TILE_SIZE, x + width, y + row * TILE_SIZE);
    }
  }

  isFloorTile(x, y) {
    if (x < 0 || y < 0 || x >= this.map.width || y >= this.map.height) return false;
    const wall = this.wallLayer.getTileAt(x, y);
    return !wall || wall.index < 0;
  }

  currentActorTiles() {
    return Array.from(this.actors.values(), (actor) => {
      return { ...actor.state.position };
    });
  }

  syncFurnitureSprite(entry) {
    const sortY = this.furnitureSortY(entry);
    this.positionFurnitureLayers(entry, entry.state.position);
    for (const [index, layer] of entry.state.layers.entries()) {
      const sprite = entry.layerSprites.get(layer.id);
      if (!sprite) continue;
      if (entry.state.layer === "wall" || layer.role === "wall") {
        sprite.setDepth(1 + index * 0.01);
      } else if (entry.state.layer === "floor" || layer.role === "floor") {
        sprite.setDepth(2 + index * 0.01);
      } else if (layer.role === "front") {
        sprite.setDepth(sortY + 2 + index * 0.01);
      } else {
        sprite.setDepth(sortY - 2 + index * 0.01);
      }
    }
  }

  furnitureSortY(entry) {
    return (entry.state.footprint.y + entry.state.footprint.height) * TILE_SIZE;
  }

  /**
   * 角色做动作时的渲染深度 (2026-10-11)。
   *
   * 优先级: 槽位自带 depthOffset > ACTION_POSES 写死的 depthBoost > 0。
   * 床有两层 (back = sortY-2, blanket-front = sortY+2), 而旧写法让 sleep 的
   * 角色正好落在 sortY, 被夹在两层中间, 位置不对时就表现成「人消失」。
   * 摆位工具正是靠这个值把角色抬到被子之上 / 压到被子之下。
   */
  actionDepthFor(entry, interaction, depthOffset) {
    const offset = optionalNumber(depthOffset);
    const base = offset === null
      ? (ACTION_POSES[interaction]?.depthBoost || 0)
      : offset;
    return this.furnitureSortY(entry) + base;
  }

  rebuildFurnitureTiles() {
    this.furnitureTiles.clear();
    for (const { state } of this.furniture.values()) {
      if (state.blocking === false) continue;
      const footprint = state.footprint;
      for (const offset of this.furnitureSolidOffsets(state)) {
        this.furnitureTiles.add(this.tileKey(footprint.x + offset.x, footprint.y + offset.y));
      }
    }
  }

  /**
   * 家具「实心格」在 **footprint 局部坐标**里的偏移集合。
   *
   * 2026-10-30 (用户提出「人物踩在家具上也没问题, 除非是实心家具,
   * 只给素材视觉范围算占地」): 以前所有家具的占地都是**贴图外接矩形**,
   * 于是贴图里透明的地方也算占位, 出了两个问题:
   *   1. 看着是空地却点不了, 人走不过去 (宠物区左上那一大片空白);
   *   2. 角色一旦站进透明区, 那一格被算成「被家具占住」-> 四邻也全在矩形里
   *      -> BFS 一步都走不出去 -> **小人彻底卡死**
   *      (2026-10-30 实测 owner 卡在咖啡台里, move 直接 target_unreachable)。
   *
   * 现在每件家具带一张 `solid` 遮罩 (tools/build_solid_grids.py 按贴图不透明度
   * 逐格算的, footprint 局部坐标系的 0/1 网格), 只有「实心」格才挡路。
   * 没有 solid 的老数据一律按「整块占地都挡」处理 (行为不变)。
   */
  furnitureSolidOffsets(state) {
    const offsets = [];
    const solid = state?.solid;
    if (typeof solid === "string" && solid.length) {
      const rows = solid.split("/");
      for (let i = 0; i < rows.length; i += 1) {
        for (let j = 0; j < rows[i].length; j += 1) {
          if (rows[i][j] === "1") offsets.push({ x: j, y: i });
        }
      }
      return offsets;
    }
    const footprint = state?.footprint ?? {};
    for (let y = 0; y < (footprint.height ?? 0); y += 1) {
      for (let x = 0; x < (footprint.width ?? 0); x += 1) offsets.push({ x, y });
    }
    return offsets;
  }

  /**
   * 落点在这件家具的「实心」部分吗?
   *
   * 2026-10-30 (用户报「宠物屋左上角那一大片空白地板还是无法行走」):
   * 家具 sprite 的命中区是**整个矩形**, 贴图里透明的像素照样点得到 sprite。
   * 所以点击处理里必须自己再判一次「落点是不是实心的」, 否则点空白会弹出
   * 家具动作菜单、小人走不过去 (点空白 = 点家具)。
   *
   * 判据用 solid 遮罩 (footprint 局部坐标系的 0/1 网格) —— 和 rebuildFurnitureTiles
   * 用的是同一份数据, 所以「点得到家具」与「走得过去」永远一致。
   * 没有 solid 的老数据一律整块都算实心 (行为不变)。
   */
  furniturePointIsSolid(state, worldPoint) {
    const solid = state?.solid;
    if (typeof solid !== "string" || !solid.length) return true;
    if (!worldPoint) return true;
    const footprint = state?.footprint ?? {};
    const tile = this.map.worldToTileXY(worldPoint.x, worldPoint.y, true);
    if (!tile) return true;
    const column = tile.x - (footprint.x ?? 0);
    const row = tile.y - (footprint.y ?? 0);
    if (column < 0 || row < 0
      || column >= (footprint.width ?? 0) || row >= (footprint.height ?? 0)) {
      return true;    // 落在 footprint 之外 -> 不属于这件家具
    }
    const rows = solid.split("/");
    const cell = rows[row]?.[column];
    if (cell === undefined) return true;
    return cell === "1";
  }

  /**
   * 家具的【点击热区】换算成世界坐标矩形 (2026-12-17)。
   *
   * 【为什么要有】
   *   家具 sprite 的命中区是**整个矩形**: 贴图里透明的像素、以及贴图画到
   *   footprint 之外的部分, 全都点得到。所以一大块地毯铺在地上, 点哪都像
   *   点家具 —— 家具菜单弹出来, 小人就“没地方下脚”了 (用户 2026-12-17 报)。
   *
   * 【怎么定】
   *   种子 initial-state.json 里给家具写 hitRect = 交互层贴图的**像素矩形**
   *   (左上角原点, 单位=贴图像素): {x, y, width, height}。
   *   床只写床头那一块, 地毯只写中间花徽章那一块。
   *   没写 hitRect 的家具 -> 沿用原来的 solid 遮罩判据 (行为不变)。
   *
   * 【和 solid 的分工】
   *   solid  = 哪里是实心的 (碰撞 / 占地 / 寻路), 改它会改玩法;
   *   hitRect = 哪里能点 (纯交互), 两者互不干扰。
   *   所以这里 hitRect 是【替代】判据, 不是和 solid 求交 ——
   *   床的床头在 footprint 之外, 求交的话床头永远点不到。
   *
   * @param {object} state 家具状态 (种子 initial-state.json 里的那一件)
   * @param {Phaser.GameObjects.Image} sprite 交互层 sprite
   * @returns {{left:number,right:number,top:number,bottom:number}|null}
   */
  furnitureHitRectWorld(state, sprite) {
    const rect = state?.hitRect;
    if (!rect || typeof rect !== "object") return null;
    const rx = Number(rect.x);
    const ry = Number(rect.y);
    const rw = Number(rect.width);
    const rh = Number(rect.height);
    if (!Number.isFinite(rx) || !Number.isFinite(ry)) return null;
    if (!Number.isFinite(rw) || !Number.isFinite(rh) || rw <= 0 || rh <= 0) return null;
    if (!sprite) return null;

    // 贴图原始尺寸 (像素) —— hitRect 是照着贴图像素量的。
    const source = sprite.texture && typeof sprite.texture.getSourceImage === "function"
      ? sprite.texture.getSourceImage()
      : null;
    const texW = (sprite.frame && sprite.frame.width) || (source && source.width) || 0;
    const texH = (sprite.frame && sprite.frame.height) || (source && source.height) || 0;
    if (!texW || !texH) return null;

    // 层 sprite 的 origin 是 (0.5, 1) = 底边中点。贴图像素 (u,v) -> 世界坐标:
    //   x = sprite.x + (u - texW/2) * scaleX
    //   y = sprite.y - displayHeight/2 + (v - texH/2) * scaleY
    // scaleX/scaleY 可能是负数 (左右/上下镜像), 所以最后统一取 min/max。
    const scaleX = sprite.scaleX || 1;
    const scaleY = sprite.scaleY || 1;
    const halfH = sprite.displayHeight / 2;
    const left = sprite.x + (rx - texW / 2) * scaleX;
    const right = sprite.x + (rx + rw - texW / 2) * scaleX;
    const top = sprite.y - halfH + (ry - texH / 2) * scaleY;
    const bottom = sprite.y - halfH + (ry + rh - texH / 2) * scaleY;
    return {
      left: Math.min(left, right),
      right: Math.max(left, right),
      top: Math.min(top, bottom),
      bottom: Math.max(top, bottom),
    };
  }

  /**
   * 落点在这件家具的【可点区域】里吗?
   *
   * 有 hitRect -> 按热区矩形判 (furnitureHitRectWorld);
   * 没有 hitRect -> 按 solid 遮罩判 (furniturePointIsSolid, 行为不变)。
   */
  furniturePointIsInteractive(state, worldPoint, sprite) {
    if (!worldPoint) return true;
    const rect = this.furnitureHitRectWorld(state, sprite);
    if (rect) {
      return worldPoint.x >= rect.left && worldPoint.x <= rect.right
        && worldPoint.y >= rect.top && worldPoint.y <= rect.bottom;
    }
    return this.furniturePointIsSolid(state, worldPoint);
  }

  loadSavedLayout() {
    if (!this.currentRoomId) return null;
    try {
      const saved = JSON.parse(localStorage.getItem(this.layoutStorageKey()));
      if (saved?.sceneId !== this.currentRoomId) return null;
      if (saved.positions) return saved.positions;
      if (!saved.items) return null;
      return Object.fromEntries(Object.entries(saved.items).flatMap(([id, item]) => {
        const position = item?.position ?? item;
        return this.isVisualPosition(position) ? [[id, position]] : [];
      }));
    } catch (_error) {
      return null;
    }
  }

  applySavedLayout() {
    const saved = this.loadSavedLayout();
    if (!saved) return;
    const layouts = new Map(Array.from(this.furniture.entries(), ([id, entry]) => (
      [id, this.layoutFromDefinition(
        entry.defaultPosition,
        entry.defaultFootprint,
        this.isVisualPosition(saved[id]) ? saved[id] : entry.defaultPosition,
      )]
    )));

    for (const [id, layout] of layouts) {
      const entry = this.furniture.get(id);
      entry.state.position = { ...layout.position };
      entry.state.footprint = { ...layout.footprint };
      this.syncFurnitureSprite(entry);
    }
  }

  /**
   * 重建「建造模式新增」的家具实例 (纯前端化, 2026-11)。
   *
   * 种子 initial-state.json 里放的是**家具定义**, 实例(实例 id + 落点)是用户
   * 在这间房里加出来的 —— 所以实例必须存在浏览器本地, 否则刷新就没了。
   * 以前实例落在后端 SQLite, 于是加一件家具要先停服 → 写库 → 起服。
   */
  applyLocalInstances(roomId = this.currentRoomId) {
    const instances = this.loadLocalEdit(roomId)?.instances ?? {};
    let created = 0;
    for (const [id, record] of Object.entries(instances)) {
      if (!record?.definition || this.furniture.has(id)) continue;
      const definition = record.definition;
      const position = record.position ?? definition.position;
      const footprint = record.footprint ?? definition.footprint;
      if (!this.isVisualPosition(position)) continue;
      let state = null;
      try {
        state = this.furnitureStateFrom(definition, {
          id,
          runtime_id: id,
          position,
          footprint,
          default_position: position,
          default_footprint: footprint,
        });
      } catch (_error) {
        continue;
      }
      // 贴图必须真的在 (换素材后老实例的贴图可能没了) —— 建不出来就跳过, 别留空壳。
      if (!state.layers.some((layer) => this.textures.exists(
        this.furnitureLayerTextureKey(state, layer),
      ))) continue;
      this.createFurniture(state);
      created += 1;
    }
    return created;
  }

  /** 套用本地保存的摆位槽位 (anchor / scale / depthOffset)。 */
  applyLocalSlots(roomId = this.currentRoomId) {
    const slots = this.loadLocalEdit(roomId)?.slots ?? {};
    let applied = 0;
    for (const [id, record] of Object.entries(slots)) {
      const entry = this.furniture.get(id);
      if (!entry || !record) continue;
      if (record.interactionSlots) {
        entry.state.interactionSlots = JSON.parse(JSON.stringify(record.interactionSlots));
        applied += 1;
      }
      if (record.actionAnchors) {
        entry.state.actionAnchors = JSON.parse(JSON.stringify(record.actionAnchors));
      }
      if (Number.isFinite(Number(record.actionScale))) {
        entry.state.actionScale = Number(record.actionScale);
      }
    }
    return applied;
  }

  /**
   * 摆位面板「保存」的唯一入口 (纯前端化, 2026-11): 只写本地, 不问后端。
   *
   * record 形如 { interactionSlots: { "<interaction>": [{id, anchor, scale, depthOffset}] } }。
   */
  saveFurnitureSlots(furnitureId, record) {
    if (!furnitureId || !record) return false;
    const slots = { [furnitureId]: JSON.parse(JSON.stringify(record)) };
    const ok = this.saveLocalEdit({ slots });
    // 立刻套用, 免得面板关了画面还没跟上。
    if (ok) this.applyLocalSlots();
    return ok;
  }

  /**
   * 某件家具当前的**完整**槽位快照 (纯前端化, 2026-11)。
   *
   * 摆位面板的「保存」必须存这一份, 不能从面板行重新拼 ——
   * 面板行是显示用的视图, 重建会丢字段 (scale / scaleSet),
   * 存回去等于把槽位改残 (实测: 主人坐姿贴图直接坏掉)。
   */
  furnitureSlotsSnapshot(furnitureId) {
    const entry = this.furniture.get(furnitureId);
    const slots = entry?.state?.interactionSlots;
    if (!slots || typeof slots !== "object") return null;
    return JSON.parse(JSON.stringify(slots));
  }

  /** 本地新增实例的 id 分配 (纯前端化, 2026-11): 同一房间内不重名即可。 */
  allocateLocalFurnitureId(definition, roomId = this.currentRoomId) {
    const base = String(definition?.id ?? "furniture").trim() || "furniture";
    const used = new Set(this.furniture.keys());
    for (const id of Object.keys(this.loadLocalEdit(roomId)?.instances ?? {})) used.add(id);
    let n = 1;
    let candidate = `${base}-local-${n}`;
    while (used.has(candidate)) {
      n += 1;
      candidate = `${base}-local-${n}`;
    }
    return candidate;
  }

  /**
   * 本地已经接管编辑的家具 id 集合 (纯前端化, 2026-11)。
   *
   * 判定 = localStorage 里存过它的位置 / 槽位 / 实例。
   * 这类家具的 position / footprint / solid / interactionSlots 一律以本地为准:
   * 后端那份是旧快照, 覆盖回来等于「用户刚拖完, 画面自己跳回去」。
   */
  localEditedFurnitureIds(roomId = this.currentRoomId) {
    const ids = new Set();
    for (const id of Object.keys(this.loadSavedLayout() ?? {})) ids.add(id);
    const edit = this.loadLocalEdit(roomId) ?? {};
    for (const id of Object.keys(edit.slots ?? {})) ids.add(id);
    for (const id of Object.keys(edit.instances ?? {})) ids.add(id);
    return ids;
  }

  saveFurnitureLayout() {
    if (!this.currentRoomId) return false;
    const positions = Object.fromEntries(Array.from(this.furniture.entries(), ([id, entry]) => (
      [id, { ...entry.state.position }]
    )));
    try {
      localStorage.setItem(this.layoutStorageKey(), JSON.stringify({ sceneId: this.currentRoomId, positions }));
      this.publishLayoutSnapshot("saved", positions);
      return true;
    } catch (_error) {
      return false;
    }
  }

  publishLayoutSnapshot(reason, positions = null) {
    const sceneId = this.currentRoomId ?? "home";
    const current = positions ?? Object.fromEntries(Array.from(this.furniture.entries(), ([id, entry]) => (
      [id, { ...entry.state.position }]
    )));
    window.dispatchEvent(new CustomEvent("room:layout-snapshot", {
      detail: { sceneId, reason, positions: current },
    }));
  }

  runtimeFurnitureId(serviceFurniture) {
    return serviceFurniture?.runtime_id
      ?? (serviceFurniture?.id === "workstation" ? "computer" : serviceFurniture?.id);
  }

  visualActionForActivity(activity) {
    if (activity === "moving") return "walking";
    if (activity === "watch_tv") return "watching_tv";
    if (String(activity).startsWith("sleep")) return "sleeping";
    if (String(activity).startsWith("rest")) return "resting";
    if (String(activity).startsWith("scrub")) return "scrubbing";
    if (String(activity).startsWith("sit")) return "sitting";
    if (String(activity).startsWith("work")) return "working";
    if (String(activity).startsWith("read")) return "reading";
    return "idle";
  }

  /**
   * 页面首次加载时, 从 backend 的 runtime_current_scene 决定起始房间。
   *
   * 2026-09-29 产品规则: scene.id **就是用户当前视野**, 不做任何一致性回落。
   * 上一版这里有个 resolveConsistentSceneId 兜底 (「scene 里没角色就回落到角色
   * 所在房间」), 它建立在已废弃的 split-room 假设上, 现在必须去掉:
   *   - scene=home / owner.current_room=bedroom 时, 那个兜底会把用户视野强行拉到
   *     bedroom, 违反「用户看到 home, 糖糖就必须�� home」;
   *   - owner 是用户化身, 它的 current_room 落后时该被**纠正**, 而不是让视野迁就它。
   * 糖糖的显示由 loadRoomData / applyAuthorityState 里「owner 不参与 current_room
   * 过滤」保证, 不需要在这里换房间。
   *
   * @returns {string|null} 房间 id; backend 尚未连接 / snapshot 不可用时返回 null
   */
  initialRoomFromAuthority() {
    // 纯前端化 (2026-12-06): 后端没了, runtime_current_scene 也没了。
    // 起始房间改成「本地仓库里 owner 所在的那间房」——
    // 这样刷新页面后糖糖还在卧室, 而不是被硬拉回 home。
    //
    // 两个来源依次问:
    //   1. latestAuthorityState  —— 已经在跑的权威快照 (切房后再刷新时用得上)
    //   2. 本地仓库的 owner.room —— 浏览器本地记着的「上次在哪间房」
    const candidates = [
      this.latestAuthorityState?.scene?.id,
      globalThis.__roomServiceClient?.startRoomId,
    ];
    for (const sceneId of candidates) {
      if (!sceneId) continue;
      const known = this.roomBundle?.rooms?.some((room) => room.roomId === sceneId);
      if (known) return sceneId;
    }
    return null;
  }

  /**
   * v3 Step 8: 取 backend authority 告诉我们的「角色真实所在房间」。
   * 返回 null 表示 authority 还没给出该角色的 current_room（此时用 seed 兜底）。
   *
   * 2026-09-29 产品规则修正 —— **只对 companion 有意义**:
   *   companion 是独立 NPC, current_room 是 MCP 权威位置, 用它决定显示/销毁。
   *   owner 是用户化身, 它的房间恒等于 currentRoomId, 所以 loadRoomData 与
   *   applyAuthorityState 都对 owner 跳过这个判断, 不会调用到 owner 的分支。
   *   这里保留 owner 的读数只是为了让调试/日志能看到, 不参与决策。
   */
  authorityCharacterRoom(characterId) {
    const cached = this.authorityCharacterRooms?.[characterId];
    if (cached) return cached;
    // fallback: 最近一次 authority snapshot 里直接找 (覆盖 scene 刚建好还没跑过 applyAuthorityState 的窗口)
    const fromSnapshot = this.latestAuthorityState?.characters
      ?.find((c) => c.id === characterId)?.current_room;
    return fromSnapshot || null;
  }

  /**
   * 从当前房间返回 home —— 与「点门进房」对称的 owner 状态迁移。
   *
   * 复用同一套能力, 不重复实现:
   *   - ownerEnterDoor  -> backend RoomStore.owner_enter_door
   *   - _roomSwitchInProgress 切房门闩 (authority 只缓存不应用)
   *   - replayLatestAuthority 切完补应用
   *
   * 回程 door 由当前房间决定 (bedroom -> bedroom-home-door ...),
   * 数据来自 Step 9 已 seed 进 scenes 的 doors_json。
   *
   * 失败时不切房、不动 owner 本地位置, 只 console.error。
   */
  async returnOwnerToHome() {
    const roomService = globalThis.__roomServiceClient;
    const fromRoom = this.currentRoomId;
    if (fromRoom === "home") return false;
    if (!roomService?.ownerEnterDoor) {
      // 没有 service (未连接) 时退化: 只切房, 不改权威状态。
      this.switchRoom("home");
      return false;
    }
    // 从当前房间的 initial-state.doors 里找指向 home 的那一扇。
    // 这里读 currentDoors 而不是硬编码 door_id, 房间增删门时无需改这里。
    const backDoor = (this.currentDoors ?? []).find(
      (door) => (door.to ?? door.targetRoom) === "home",
    );
    if (!backDoor?.id) {
      console.error(`No return door from ${fromRoom} to home`);
      return false;
    }
    if (this._returnDoorPending) return false;   // 防重复点击
    this._returnDoorPending = true;
    try {
      await roomService.ownerEnterDoor(backDoor.id, this.currentRoomId);
      this._userSwitchedRoom = true;
      this._roomSwitchInProgress = true;
      try {
        this.switchRoom("home");
      } finally {
        this._roomSwitchInProgress = false;
      }
      this.replayLatestAuthority();
      // 纯前端化 (2026-12-06): 同 enterDoorAsOwner —— 还原完落点要广播一次,
      // 本地仓库才知道 owner 现在站在哪 (否则记住的还是旧房间的种子位置)。
      this.publishState();
      return true;
    } catch (error) {
      console.error(`Failed to return ${fromRoom} to home via ${backDoor.id}`, error);
      return false;
    } finally {
      this._returnDoorPending = false;
    }
  }

  /**
   * 页面刚加载完、authority 首次到达时, 若 backend 的 runtime_current_scene
   * 与前端当前显示的房间不同, 就切过去。
   *
   * 目的: owner 点门进房后 runtime_current_scene 会变成目标房间, 用户刷新页面时
   * 不应该又被拉回 defaultRoom (那会导致点门被后端拒绝 owner_not_in_scene)。
   *
   * 只在「还没有任何用户主动切房」时执行 —— 用 _userSwitchedRoom 标记,
   * 用户一旦自己点过门/点过返回, 就不再被 backend 拉着切。
   *
   * 2026-09-29: scene.id 就是用户视野, 直接跟随, 不做一致性回落
   * (详见 initialRoomFromAuthority 的说明)。
   */
  syncRoomToAuthority(snapshot) {
    if (this._userSwitchedRoom) return false;
    if (this._roomSwitchInProgress) return false;
    const target = snapshot?.scene?.id;
    if (!target || target === this.currentRoomId) return false;
    if (!this.roomBundle?.rooms?.some((room) => room.roomId === target)) return false;
    this._roomSwitchInProgress = true;
    try {
      this.switchRoom(target);
    } catch (error) {
      console.error(`Failed to follow backend scene ${target}`, error);
      return false;
    } finally {
      this._roomSwitchInProgress = false;
    }
    return true;
  }

  /**
   * v3 Step 8: 用最近一次 authority snapshot 重新校正当前场景的角色显示。
   * 幂等: 已在位的角色原地更新, 不在当前房间的销毁, 缺的补建。
   */
  replayLatestAuthority() {
    if (!this.latestAuthorityState) return false;
    this.applyAuthorityState(this.latestAuthorityState);
    return true;
  }

  applyAuthorityState(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.characters)) return;
    // v3 Step 8: 缓存最近一次 authority snapshot。
    // 时序原因: RoomServiceClient.connect() 可能在 Phaser scene 建好 actor 之前就 applyState,
    // 那时 this.actors 还是空的, 销毁/补建都作用不到; 之后 scene 用 seed 建完 actor 没人纠正。
    // 缓存让后续 loadRoomData 建 actor 时也能读到真实 current_room。
    this.latestAuthorityState = snapshot;
    // 切房进行中 (owner 点门 -> owner_enter_door 成功 -> switchRoom 尚未完成):
    // 此时 this.currentRoomId 还是旧房间, 若继续按 current_room 过滤就会把
    // 「刚进新房间的 owner」当成在别处而销毁, 破坏随后的 loadRoomData。
    // 所以这里只缓存 (上面已存), 切房完成后由 enterDoorAsOwner 调 replayLatestAuthority 补应用。
    if (this._roomSwitchInProgress) return;
    // 页面刷新后跟随 backend 当前房间。
    // 只在「还没进入过任何切房流程」且房间确实不同时才切, 避免和用户主动切房打架。
    // runtime_current_scene 只用于决定「该显示哪间房」, 不参与下面的角色归属判断。
    this.syncRoomToAuthority(snapshot);
    // v3 Step 8 (2026-09-27): 删掉「snapshot.scene.id !== currentRoomId 就整段 return」的 guard。
    // 那个 guard 属于 Phase 1 单场景时代(backend 只有 home),在多房间下会误伤:
    // 前端切到 bedroom、backend 仍是 home 时,整份 snapshot 被丢弃,
    // 导致 companion 进了 bedroom 也无法在 bedroom 显示。
    //
    // 现在的判据是**角色自己的 current_room**,与 snapshot.scene.id 无关:
    //   current_room === currentRoomId -> 该角色属于当前场景,应用状态
    //   current_room !== currentRoomId -> 该角色在别处,当前场景不显示
    //
    // snapshot.scene.id 只表示 backend 当前服务的 scene(runtime_current_scene),
    // 与「角色在哪」是两件事,两者绝不能混用。
    this.authorityCharacterRooms = {};
    for (const remoteCharacter of snapshot.characters) {
      if (remoteCharacter?.id && remoteCharacter.current_room) {
        this.authorityCharacterRooms[remoteCharacter.id] = remoteCharacter.current_room;
      }
    }
    this.remoteMode = true;
    // v3 Step 11 (2026-10-01): snapshot.furniture 属于 **backend 当前 scene**
    // (runtime_current_scene), 不一定是用户视野房间 —— 上面的 v3 Step 8 已经
    // 刻意删掉了 scene.id !== currentRoomId 的整段拦截。所以只有在两者一致时
    // 才允许「按后端状态补建家具」, 否则会把别的房间的家具画进当前房间。
    const snapshotRoom = snapshot.scene?.id ?? null;
    const canMaterialise = snapshotRoom === this.currentRoomId;
    // 纯前端化 (2026-11): 本地接管过编辑的家具, 后端那份旧快照不许覆盖回来。
    const locallyOwnedIds = this.localEditedFurnitureIds();
    for (const remoteFurniture of snapshot.furniture ?? []) {
      let entry = this.furniture.get(this.runtimeFurnitureId(remoteFurniture));
      if (!entry) {
        // 运行时新增的家具不在任何 initial-state.json 里, 前端没有 seed。
        // 以前这里直接 continue, 结果是「后端有、浏览器刷新后消失」的双状态。
        // 现在按后端权威 payload 补建 —— 与 addFurniture 共用 furnitureStateFrom。
        if (!canMaterialise) continue;
        if (!Array.isArray(remoteFurniture.layers) || !remoteFurniture.layers.length) continue;
        const state = this.furnitureStateFrom(remoteFurniture);
        // 至少要有一层贴图真的在, 否则 createFurniture() 建不出东西。
        // 以前是 every() 全有才建 —— 一层缺失就整件消失, 连带角色没法上床,
        // 症状是「休息模式切换不了」(2026-10-12)。createFurniture 现在会自己跳缺失层。
        if (!state.layers.some((layer) => this.textures.exists(
          this.furnitureLayerTextureKey(state, layer),
        ))) continue;
        this.createFurniture(state);
        entry = this.furniture.get(state.id);
      }
      if (!entry) continue;
      // 纯前端化 (2026-11): 本地存过位置/槽位/实例的家具, 编辑权归本地 ——
      // 后端那份是旧快照, 覆盖回来等于「用户刚拖完, 画面自己跳回去」。
      const locallyOwned = locallyOwnedIds.has(this.runtimeFurnitureId(remoteFurniture));
      const remotePosition = locallyOwned ? null : remoteFurniture.position;
      const remoteFootprint = locallyOwned ? null : remoteFurniture.footprint;
      if (remotePosition) entry.state.position = { ...remotePosition };
      if (remoteFootprint) entry.state.footprint = { ...remoteFootprint };
      // solid (2026-10-30): 实心遮罩必须跟着后端走。
      //
      // 之前只同步了 position / footprint, 漏了 solid, 于是:
      //   - 运行时新增的家具 (不在 initial-state.json 里) 走 createFurniture 分支,
      //     furnitureStateFrom 会把 payload 里的 solid 整份复制过来 -> 有遮罩;
      //   - 种子家具 (sofa / coffee-table) 是从 initial-state.json 建的, entry 已存在,
      //     走的是上面这个「补字段」分支 -> solid 永远补不上 -> 前端退回「整块矩形都挡」,
      //     而后端按遮罩只挡实心格 -> **两边判定不一致** (看着是空地, 点不了也走不过去)。
      // 后端 payload 才是权威: 有就覆盖, 没有就删掉 (让它退回整块, 和后端一致)。
      if (!locallyOwned) {
        if (typeof remoteFurniture.solid === "string" && remoteFurniture.solid.length) {
          entry.state.solid = remoteFurniture.solid;
        } else {
          delete entry.state.solid;
        }
      }
      // blocking 同理: 是否挡路也是权威字段, 不跟着后端走就会出现
      // 「后端不挡 / 前端挡」的反向不一致。
      if (!locallyOwned) {
        if (typeof remoteFurniture.blocking === "boolean") {
          entry.state.blocking = remoteFurniture.blocking;
        }
      }
      // interactionSlots / actionAnchors / actionScale (2026-10-30): 摆位槽位也是权威字段。
      //
      // 不跟着后端走会出双向不一致:
      //   前端显示/使用的是种子 initial-state.json 里的槽位值, 后端权威(DB)里可能是用户
      //   在 App 里调过的另一个值 —— 实测沙发 seatLeft: DB 1.45 / 种子 1.4。
      //   而摆位面板的「保存」是**把前端手里的值整份写回后端** ->
      //   用户调好的数值一保存就被种子的旧值覆盖掉 (而且界面上看不出任何异常)。
      //
      // ⚠️ 但摆位模式开着的时候**不能**同步: 用户正在拖手柄, 本地值是「还没保存的
      //    草稿」, 被权威状态冲掉就等于拖一下白拖。所以只在没在摆位时跟随后端。
      //
      // ⚠️ 纯前端化 (2026-11): 还要排除「本地接管过编辑」的家具 ——
      //    槽位现在存在浏览器本地, 后端那份是旧快照, 覆盖回来等于「刚调完, 自己跳回去」。
      if (!locallyOwned) {
        if (remoteFurniture.interactionSlots
          && typeof remoteFurniture.interactionSlots === "object") {
          entry.state.interactionSlots = JSON.parse(
            JSON.stringify(remoteFurniture.interactionSlots),
          );
        }
        if (remoteFurniture.actionAnchors
          && typeof remoteFurniture.actionAnchors === "object") {
          entry.state.actionAnchors = JSON.parse(
            JSON.stringify(remoteFurniture.actionAnchors),
          );
        }
        if (Number.isFinite(Number(remoteFurniture.actionScale))) {
          entry.state.actionScale = Number(remoteFurniture.actionScale);
        }
        if (Array.isArray(remoteFurniture.interactions)) {
          entry.state.interactions = [...remoteFurniture.interactions];
        }
      }
      // visible 也要同步 —— 否则「initial-state 里本来就有的家具」走的是上面 entry 已存在的
      // 分支, createFurniture 的隐藏逻辑不会再跑, 后端改 visible 前端永远收不到。
      // 2026-10-10: 客厅旧床就是卡在这儿, DB 写了 visible=false 但画面不变。
      if (remoteFurniture.visible === false) {
        entry.state.visible = false;
        this.hideFurnitureSprites(entry);
      } else if (entry.state.visible === false) {
        entry.state.visible = true;
        if (!this.hideFurnitureRequested) {
          this.furnitureSprites(entry).forEach((sprite) => sprite.setVisible(true));
        }
      }
      if (remoteFurniture.textureState) {
        entry.state.textureState = remoteFurniture.textureState;
        for (const layer of entry.state.layers) {
          if (!layer.textures) continue;
          entry.layerSprites.get(layer.id)?.setTexture(
            this.furnitureLayerTextureKey(entry.state, layer),
          );
        }
      }
      this.syncFurnitureSprite(entry);
    }
    this.rebuildFurnitureTiles();
    for (const remoteCharacter of snapshot.characters) {
      // 2026-09-29 产品规则: owner 与 companion 的归属判定不对称。
      //
      //   owner (糖糖) 是用户化身, 它的房间恒等于 currentRoomId (用户视野),
      //   所以**不按 current_room 销毁**。否则每来一次 SSE 推送就会因为
      //   owner.current_room 落后于用户视野而把糖糖删掉 (表现为「糖糖消失」)。
      //
      //   companion (屌哥) 是独立 NPC, current_room 是 MCP 权威位置,
      //   继续按它决定显示/销毁 (人在卧室时客厅不留分身)。
      const roleRoom = remoteCharacter.current_room;
      const isOwnerAvatar = remoteCharacter.id === "owner";
      // 2026-12-12: 渺渺会自己巡视全屋 -> 跟 companion 一样按 current_room 销毁/显示。
      if (!isOwnerAvatar && roleRoom && roleRoom !== this.currentRoomId) {
        this.destroyActorIfPresent(remoteCharacter.id);
        continue;
      }
      // 角色属于本房间但还没有 actor(切房时因 authority 未到而没建) -> 现在补建。
      // seed 来自 initial-state 的同名角色,位置随后会被 authority 覆盖。
      if (!this.actors.has(remoteCharacter.id)) {
        this.ensureActorFromSeed(remoteCharacter);
      }
      this.applyAuthorityCharacter(remoteCharacter);
    }
    this.refreshAllFurnitureActionVisuals();
    this.syncActorDecorations();
  }

  /**
   * v3 Step 8: authority 说角色属于当前房间但 Phaser 里没有 actor 时,补建一个。
   * 位置先用 initial-state 的 seed,紧接着 applyAuthorityCharacter 会用 backend 真实坐标覆盖。
   * 找不到 seed 就跳过(不凭空造角色, 角色只能来自 initial-state + backend 两个来源)。
   */
  ensureActorFromSeed(remoteCharacter) {
    const seed = this.actorSeedById?.get(remoteCharacter.id);
    if (!seed || !seed.position) return false;
    this.createActor(JSON.parse(JSON.stringify(seed)));
    return this.actors.has(remoteCharacter.id);
  }

  /**
   * v3 Step 8: 销毁不在当前场景的 actor。
   * 复用 cleanupRoom 里同一套销毁步骤(collider -> sprite -> label -> actionBadge),
   * 并从 this.actors 里删除,避免出现幽灵角色。
   */
  destroyActorIfPresent(characterId) {
    const actor = this.actors.get(characterId);
    if (!actor) return false;
    if (actor.wallCollider) {
      try { actor.wallCollider.destroy(); } catch (_e) { /* ignore */ }
      actor.wallCollider = null;
    }
    if (actor.sprite) actor.sprite.destroy();
    if (actor.label) actor.label.destroy();
    if (actor.actionBadge) actor.actionBadge.destroy();
    this.actors.delete(characterId);
    // targetMarker 是 owner 专属 (loadRoomData 里只给 owner 建),owner 离开本房间时一并清掉。
    if (characterId === "owner" && this.targetMarker) {
      this.targetMarker.destroy();
      this.targetMarker = null;
    }
    return true;
  }

  applyAuthorityCharacter(remote) {
    const actor = this.actors.get(remote.id);
    if (!actor || !remote.position) return;
    // 权威状态随时可能改步速, 每次快照都同步, 避免前端留着旧速度
    if (remote.speed != null) actor.walkSpeed = Number(remote.speed) || 1;
    const movement = remote.movement;
    if (movement?.target) {
      const movementKey = `${movement.started_at}:${movement.target.x},${movement.target.y}`;
      if (actor.remoteMovementKey === movementKey && actor.path.length > 0) return;
      actor.remoteMovementKey = movementKey;
      this.releaseActorSlot(actor);
      actor.path = [];
      actor.sprite.setVelocity(0, 0);
      actor.state.position = { ...remote.position };
      actor.state.direction = remote.direction ?? actor.state.direction;
      const center = this.tileCenter(actor.state.position);
      this.setActorPosition(actor, center.x, center.y);
      const pending = movement.pending;
      actor.pendingInteraction = null;
      if (pending?.kind === "use") {
        const entry = this.furniture.get(
          pending.furniture_id === "workstation" ? "computer" : pending.furniture_id,
        );
        const slots = entry?.state.interactionSlots?.[pending.interaction] ?? [];
        const configured = slots.find((slot) => slot.id === pending.slot_id);
        const slot = configured
          ? { ...configured, reservable: true }
          : {
              id: pending.slot_id ?? pending.interaction,
              anchor: entry?.state.actionAnchors?.[pending.interaction] ?? null,
              reservable: false,
            };
        if (entry) {
          this.reserveFurnitureSlot(actor, entry.state.id, slot);
          actor.pendingInteraction = {
            furnitureId: entry.state.id,
            interaction: pending.interaction,
            slot,
          };
        }
      }
      this.moveCharacter(remote.id, movement.target, {
        showTarget: remote.id === "owner",
        forInteraction: true,
      });
      // backend enter_door 完成时 movement.path 已走完,这里检测 pending.kind === "enter"
      // + path 已尽。movement.path 未尽时只走 moveCharacter,等下一次 SSE 再判断。
      //
      // 2026-10-01 房间权威规则: **scene 是用户视野, companion 过门不得把用户带走。**
      //
      // 完整链路 (改之前):
      //   MCP room_enter_door(companion)
      //     → backend enter_door: companion 走到门前, pending.kind="enter"
      //     → 走完 → _finish_character_movement 产出 door_crossed
      //          {actor_id, door_id, from_room, to_room, spawn}
      //     → snapshot() 发 SSE "door_crossed"
      //     → RoomServiceClient.addEventListener("door_crossed") → scheduleRefresh
      //     → applyAuthorityState → applyAuthorityCharacter ← 这里原来无条件 switchRoom
      //   结果: 用户正看着 home, 屌哥自己走进 bedroom, 视野被强行带到 bedroom。
      //
      // 现在按 actor 区分:
      //   owner      —— 用户化身。他过门 = 用户进房, 才切视野。
      //                 (注: owner 实际走 owner_enter_door 瞬移, movement 为空,
      //                  根本到不了这个分支; 这里保留是为将来 owner 也走
      //                  「走到门前再进」时行为正确, 不要因为现在不触发就删掉。)
      //   companion  —— 独立 NPC, 只更新它自己的房间, 用户视野保持不变。
      //                 「屌哥从旧房间消失」由 applyAuthorityState 里
      //                 roleRoom !== currentRoomId → destroyActorIfPresent 完成,
      //                 不需要靠切房间来实现。
      const enterPending = movement.pending;
      const pathDone = Array.isArray(movement.path) && movement.path.length <= 1;
      const crossedIntoRoom = enterPending?.kind === "enter"
        && enterPending.target_room
        && pathDone;
      if (crossedIntoRoom && !actor.pendingEnterDoor) {
        if (remote.id === "owner") {
          actor.pendingEnterDoor = enterPending;
          try {
            this.switchRoom(enterPending.target_room);
          } catch (error) {
            console.error(`Failed to enter ${enterPending.target_room}`, error);
          }
        } else {
          // 独立 NPC 换房: 刻意不动 currentRoomId / runtime scene / owner。
          console.info(
            `[room] ${remote.id} 进入 ${enterPending.target_room} (独立 NPC), `
            + `用户视野保持 ${this.currentRoomId}`,
          );
        }
      }
      return;
    }

    delete actor.remoteMovementKey;
    // 2026-12-12: 宠物渺渺跟着用户走, 它的坐标由【当前这间房】说了算。
    //   权威记录里的 current_room 跟当前场景不是同一间时, 那条坐标是别的房间的 ——
    //   套过来会让它瞬移到奇怪的地方, 所以直接不套 (让它留在本房的种子位置)。
    if (remote.id === "pet" && remote.current_room && remote.current_room !== this.currentRoomId) {
      return;
    }
    actor.pendingInteraction = null;
    actor.path = [];
    actor.sprite.setVelocity(0, 0);
    this.releaseActorSlot(actor);
    actor.state.position = { ...remote.position };
    actor.state.direction = remote.direction ?? actor.state.direction;
    const center = this.tileCenter(actor.state.position);
    this.setActorPosition(actor, center.x, center.y);
    // 阶段 9 (2026-09-23): enter 分支检测已搬到 main 分支 (movement?.target 为真时也覆盖 enter),
    // 这里不再重复 switchRoom。
    const serviceFurnitureId = remote.active_furniture_id;
    if (serviceFurnitureId && remote.interaction) {
      const runtimeId = serviceFurnitureId === "workstation" ? "computer" : serviceFurnitureId;
      const entry = this.furniture.get(runtimeId);
      if (entry) {
        const configured = (entry.state.interactionSlots?.[remote.interaction] ?? [])
          .find((slot) => slot.id === remote.slot_id);
        const slot = configured
          ? { ...configured, reservable: true }
          : {
              id: remote.slot_id ?? remote.interaction,
              anchor: entry.state.actionAnchors?.[remote.interaction] ?? null,
              reservable: false,
            };
        this.reserveFurnitureSlot(actor, runtimeId, slot);
        this.executeFurnitureAction(actor, {
          furnitureId: runtimeId,
          interaction: remote.interaction,
          slot,
        }, { publish: false, notice: false, toggleTexture: false });
        return;
      }
    }
    actor.state.action = this.visualActionForActivity(remote.activity);
    this.setActorTexture(actor, this.characterTextureKey(
      actor.state.id,
      actor.state.direction,
      "idle",
    ), false);
    actor.sprite.setVisible(true).clearTint();
    actor.label.setVisible(false);
    this.clearActionFeedback(actor);
  }

  layoutFromDefinition(defaultPosition, defaultFootprint, position) {
    return {
      position: { x: position.x, y: position.y },
      footprint: {
        ...defaultFootprint,
        x: defaultFootprint.x + Math.round((position.x - defaultPosition.x) / TILE_SIZE),
        y: defaultFootprint.y + Math.round((position.y - defaultPosition.y) / TILE_SIZE),
      },
    };
  }

  isVisualPosition(position) {
    return Number.isFinite(position?.x) && Number.isFinite(position?.y);
  }

  async refreshFurnitureDefinitions() {
    if (this.refreshingDefinitions) return;
    this.refreshingDefinitions = true;
    try {
      // 阶段 11 (2026-10-01): 家具定义源必须按房间读**当前房间自己的** initial-state。
      //
      // 为什么不能读旧的单房间遗留文件 `room/data/initial-state.json`:
      // 那是 home 时代的 5 件家具快照。把它当全房间定义源, layoutFromDefinition()
      // 就会用 **home 的** defaultFootprint/defaultPosition 去反推当前房间的 footprint:
      //   bedroom bed: x = 8 + round((240-288)/16) = 5   ← 每次刷新 x 漂 3 格
      //               y = 36 + round((830-832)/16) = 36 ← y 锁死在 home 的地板线,
      //                                                    而 bedroom 地板线是 y=47
      // 结果 bedroom 的家具占地整片压进手绘墙面上。
      //
      // 与后端 _get_room_map() 的规则一致: **绝不 fallback 到 home**。
      // 拿不到当前房间的定义就直接抛错, 让布局保持原样, 而不是拿别家的几何来覆盖。
      const roomId = this.currentRoomId;
      if (!roomId) throw new Error("Room definition refresh requires a current room");
      const response = await fetch(
        `room/data/rooms/${roomId}/initial-state.json?refresh=${Date.now()}`,
        { cache: "no-store" },
      );
      if (!response.ok) {
        throw new Error(`Room definition refresh failed for ${roomId}: ${response.status}`);
      }
      const freshState = await response.json();
      const definitions = new Map(
        (Array.isArray(freshState.furniture) ? freshState.furniture : []).map((item) => [item.id, item]),
      );
      const layouts = new Map();

      for (const [id, entry] of this.furniture) {
        const definition = definitions.get(id);
        if (!definition?.footprint || !this.isVisualPosition(definition.position)) {
          layouts.set(id, {
            position: { ...entry.state.position },
            footprint: { ...entry.state.footprint },
          });
          continue;
        }

        const position = { ...entry.state.position };
        const layout = this.layoutFromDefinition(
          definition.position,
          definition.footprint,
          position,
        );
        entry.state = {
          ...JSON.parse(JSON.stringify(definition)),
          position,
          footprint: { ...layout.footprint },
        };
        entry.defaultPosition = { ...definition.position };
        entry.defaultFootprint = { ...definition.footprint };
        for (const layer of entry.state.layers) {
          const sprite = entry.layerSprites.get(layer.id);
          const textureKey = this.furnitureLayerTextureKey(entry.state, layer);
          if (sprite && this.textures.exists(textureKey)) sprite.setTexture(textureKey);
        }
        this.syncFurnitureSprite(entry);
        layouts.set(id, layout);
      }

      // 纯前端化 (2026-11): 上面把 entry.state 整份换成了种子定义 ——
      // 本地保存的摆位槽位会被冲掉, 必须重新套一遍。
      this.applyLocalSlots();
      this.rebuildFurnitureTiles();
      this.refreshAllFurnitureActionVisuals();
      const layoutValid = this.isLayoutValid(layouts, this.currentActorTiles());
      const saved = this.saveFurnitureLayout();
      this.publishState();
      if (!layoutValid) {
        this.publishNotice("房间已刷新并保留位置；发现占地冲突，请继续调整家具");
      } else if (!saved) {
        this.publishNotice("房间已刷新，但浏览器没有允许保存当前位置");
      } else {
        this.publishNotice("房间已刷新：位置保留，占地与动作锚点已更新");
      }
      window.dispatchEvent(new CustomEvent("room:layout-refreshed", {
        detail: { ok: true, layoutValid, saved },
      }));
    } catch (_error) {
      this.publishNotice("房间刷新失败，当前布局已保留");
      window.dispatchEvent(new CustomEvent("room:layout-refreshed", {
        detail: { ok: false },
      }));
    } finally {
      this.refreshingDefinitions = false;
    }
  }

  directionForDelta(dx, dy) {
    if (Math.abs(dx) >= Math.abs(dy)) return dx < 0 ? "left" : "right";
    return dy < 0 ? "up" : "down";
  }

  tileCenter(tile) {
    return {
      x: tile.x * TILE_SIZE + TILE_SIZE / 2,
      y: tile.y * TILE_SIZE + TILE_SIZE / 2,
    };
  }

  tileKey(x, y) {
    return `${x},${y}`;
  }

  characterClothes(state) {
    const role = this.characterPack.roles[state.id];
    if (role?.outfits?.[state.clothes]) return state.clothes;
    return role?.defaultOutfit || Object.keys(role?.outfits ?? {})[0];
  }

  characterOutfitId(id, requested = null) {
    const role = this.characterPack.roles[id];
    const active = requested || this.actors.get(id)?.state?.clothes;
    if (role?.outfits?.[active]) return active;
    return role?.defaultOutfit || Object.keys(role?.outfits ?? {})[0];
  }

  /**
   * 装扮表变了 (衣柜弹窗里新建 / 删除装扮) → 把角色包里的 outfits 跟装扮表对齐 (2026-12-16)。
   *   · 新装扮: 帧 = 克隆默认装扮 (没传图的格子 = 回落, 贴图 key 解析成默认那张);
   *   · 已经删掉的装扮: 从角色包移除; 身上还穿着它的角色退回默认装扮并立刻重刷贴图。
   * 不重新加载贴图: 回落格子的贴图 key 本来就用默认那张 (见 characterTextureKey)。
   */
  syncOutfitsFromMeta() {
    const store = globalThis.RoomCharacterStore;
    const pack = this.characterPack;
    if (!store || typeof store.outfitMeta !== "function" || !pack?.roles) return 0;
    const meta = store.outfitMeta() || {};
    let changed = 0;
    for (const [roleId, role] of Object.entries(pack.roles)) {
      if (!role || !role.outfits) continue;
      const defId = this.outfitDefaultId(roleId);
      const defOutfit = role.outfits[defId];
      if (!defOutfit) continue;
      const entry = meta[roleId];
      const list = (entry && Array.isArray(entry.list) && entry.list.length)
        ? entry.list : [{ id: defId }];
      const keep = new Set(list.map((item) => item && item.id).filter(Boolean));
      keep.add(defId);
      for (const outfitId of Object.keys(role.outfits)) {
        if (keep.has(outfitId)) continue;
        delete role.outfits[outfitId];
        changed += 1;
      }
      for (const outfitId of keep) {
        if (outfitId === defId || role.outfits[outfitId]) continue;
        const frames = typeof store.cloneOutfitFrames === "function"
          ? store.cloneOutfitFrames(roleId, outfitId, defOutfit.frames, null)
          : JSON.parse(JSON.stringify(defOutfit.frames));
        role.outfits[outfitId] = { frames };
        changed += 1;
      }
      for (const actor of this.actors.values()) {
        if (actor.state?.id !== roleId) continue;
        if (role.outfits[actor.state.clothes]) continue;
        actor.state.clothes = defId;
        this.applyActorOutfitVisual(actor);
      }
    }
    return changed;
  }

  /**
   * 换装 (2026-12-16): 衣柜里点一张卡片 → 立刻原地换掉, 不走过去、无动画。
   * 只改「当前这间房里这个角色」的贴图 + 把「穿哪套」记到装扮表 (meta.active,
   * 换房间 / 下次进小屋由 createActor 钩子接着穿上)。
   */
  setCharacterOutfit(roleId, outfitId) {
    const role = this.characterPack?.roles?.[roleId];
    if (!role?.outfits?.[outfitId]) return false;
    const store = globalThis.RoomCharacterStore;
    if (store && typeof store.setActiveOutfit === "function") {
      try {
        const p = store.setActiveOutfit(roleId, outfitId);
        if (p && typeof p.catch === "function") p.catch(() => {});
      } catch (e) { /* ignore */ }
    }
    const actor = this.actors.get(roleId);
    if (actor) {
      actor.state.clothes = outfitId;
      this.applyActorOutfitVisual(actor);
    }
    this.publishState();
    return true;
  }

  /** 按【当前穿的装扮】把角色的贴图重刷一遍 (站着 / 走着 / 在家具上做动作各管各的)。 */
  applyActorOutfitVisual(actor) {
    if (!actor || !actor.sprite) return;
    if (actor.activeFurnitureAction && actor.activeFurnitureAction.furnitureId) {
      this.refreshFurnitureActionVisual(actor.activeFurnitureAction.furnitureId);
      return;
    }
    const id = actor.state.id;
    const dir = actor.state.direction || "down";
    if (actor.path && actor.path.length > 0) {
      const seq = this.walkPlaySequence(id, dir);
      const idx = Math.max(0, Math.min(actor.walkFrame || 0, seq.length - 1));
      this.setActorTexture(actor, this.characterTextureKey(id, dir, seq[idx]), true);
    } else {
      this.setActorTexture(actor, this.characterTextureKey(id, dir, "idle"), false);
    }
    this.syncActorDecorations(actor);
  }

  /**
   * 2026-12-16: 装扮 —— 默认那套的 id (回落用它的贴图)。
   */
  outfitDefaultId(id) {
    const role = this.characterPack?.roles?.[id];
    return role?.defaultOutfit || Object.keys(role?.outfits ?? {})[0] || "default";
  }

  /**
   * 这一格在 outfitId 这套里是不是【回落】= 没传图、路径跟默认装扮那一格一模一样。
   * 是回落 → 贴图 key 解析成默认装扮那张 (不用给它单独加载/存一份贴图)。
   */
  outfitSlotFallsBack(id, outfitId, pathOf) {
    if (!outfitId) return false;
    const role = this.characterPack?.roles?.[id];
    const defId = this.outfitDefaultId(id);
    if (!role || outfitId === defId) return false;
    const a = role.outfits?.[outfitId];
    const b = role.outfits?.[defId];
    if (!a || !b) return false;
    const pa = pathOf(a);
    const pb = pathOf(b);
    return typeof pa === "string" && pa !== "" && pa === pb;
  }

  characterTextureKey(id, direction, frame, outfitId = null) {
    let outfit = this.characterOutfitId(id, outfitId);
    const isIdle = frame === "idle";
    // 2026-12-16: 新装扮没传图的格子 → 回落用默认装扮那张 (同一张贴图, 只是换装后显示原装图)
    if (this.outfitSlotFallsBack(id, outfit, (o) => {
      if (isIdle) return o?.frames?.idle?.[direction];
      const walk = o?.frames?.walk;
      if (typeof walk === "string") return walk;
      return walk?.[direction]?.[frame];
    })) {
      outfit = this.outfitDefaultId(id);
    }
    return `character-${id}-${outfit}-${direction}-${frame}`;
  }

  characterActionTextureKey(id, pose, frame = null, outfitId = null) {
    let outfit = this.characterOutfitId(id, outfitId);
    if (this.outfitSlotFallsBack(id, outfit, (o) => {
      const actions = o?.frames?.actions;
      if (typeof actions === "string") return actions;
      const value = actions?.[pose];
      if (typeof value === "string") return value;
      return (frame === null || frame === undefined) ? null : value?.[frame];
    })) {
      outfit = this.outfitDefaultId(id);
    }
    return `character-${id}-${outfit}-${pose}${frame === null ? "" : `-${frame}`}`;
  }

  /**
   * 双人动作贴图键。
   *
   * ⚠️ 必须带 furniture —— 只用 interaction 名会撞车:
   * 卧室地毯 (asset=carpet) 和客厅沙发 (asset=sofa) 的 interaction 都是 "sit",
   * 两张完全不同的双人图会抢同一个 `duo-action-sit` 键, 后加载的覆盖先加载的,
   * 而且 Phaser 不报错, 只是画面悄悄串了图。
   *
   * 注意这跟角色姿势的 `sit` / `sit_floor` 是**两套东西**:
   *   - 姿势区分: placeActorAtFurnitureAction 按 layer.role === "floor" 换贴图
   *   - 双人图区分: 本函数的键
   */
  duoActionTextureKey(furniture, id) {
    return `duo-action-${furniture}-${id}`;
  }

  characterFramePath(role, family, direction, frame = null) {
    const configured = role.frames?.[family];
    if (typeof configured === "string") return configured;
    const directional = configured?.[direction];
    const path = frame === null ? directional : directional?.[frame];
    if (path) return path;
    // fallback: frame 缺失时回落到 frame "0" 或 idle 同方向
    if (frame && directional && typeof directional === "object") {
      const fallback = directional["0"] ?? Object.values(directional)[0];
      if (fallback) return fallback;
    }
    throw new Error(`Missing ${family} path for ${direction}${frame === null ? "" : `:${frame}`}`);
    return path;
  }

  /**
   * 走路帧「有哪些」= character-pack.json 里
   * roles.<role>.outfits.<outfit>.frames.walk.<direction> 的键。
   *
   * pack 是唯一事实源: 2026-10-27 起素材只保留每方向实际播放的 3 帧,
   * 所以 preload / configureCharacterTextures 都按 pack 的键走, 没有第二份帧号表。
   */
  walkFrameKeysOf(outfit, direction) {
    const walk = outfit?.frames?.walk;
    if (typeof walk === "string") return ["0"];   // 单张图走所有方向的旧写法
    const directional = walk?.[direction];
    return directional && typeof directional === "object" ? Object.keys(directional) : [];
  }

  /**
   * 实际播放的走路帧顺序 = WALK_PLAY_SEQUENCE_BY_ROLE 过滤掉 pack 里不存在的帧。
   *
   * 这个过滤不能省: characterFramePath 对缺帧会**静默回落到 frame "0"**,
   * 那 preload 会把同一张图当成好几个帧加载, 画面悄悄串帧而且不报错。
   * 一帧都匹配不上时退回 pack 的全部键 (至少能动)。
   */
  walkPlaySequence(roleId, direction) {
    const outfitId = this.characterOutfitId(roleId);
    const outfit = this.characterPack.roles?.[roleId]?.outfits?.[outfitId];
    const available = this.walkFrameKeysOf(outfit, direction);
    const preferred = (WALK_PLAY_SEQUENCE_BY_ROLE[roleId]?.[direction] ?? [])
      .filter((frame) => available.includes(frame));
    const base = preferred.length ? preferred : available;
    // 🔴 2026-12-15 (别的用户上传走路帧 → 一点走就「原地打转」):
    //   用户换过的帧和内置帧【不能混在同一个步态循环里】——
    //   内置帧的内容高是 221px (站立 241 / 1.09), 用户帧按别的基准归一化过,
    //   混着播就是人物每 180ms 忽大忽小、两个角色来回换, 看着像原地打转。
    //   → 这个方向只要用户换过帧, 就只播用户那些帧 (不够就循环, 不拿内置的凑)。
    const userFrames = base.filter((frame) => this.isUserUploadedFrame(outfit, "walk", direction, frame));
    return userFrames.length ? userFrames : base;
  }

  /**
   * 这张贴图是不是【用户上传的】。
   * 角色包里用户换过的图, 路径已经被换成 blob: URL (见 room-character-store.js);
   * 内置的图走的是普通相对路径。
   */
  isUserUploadedFrame(outfit, family, direction, frame) {
    const path = outfit?.frames?.[family]?.[direction]?.[frame];
    return typeof path === "string" && path.startsWith("blob:");
  }

  characterActionPath(role, pose, frame = null) {
    const configured = role.frames?.actions;
    if (typeof configured === "string") return configured;
    const action = configured?.[pose];
    const path = frame === null ? action : action?.[frame];
    if (!path) throw new Error(`Missing action path for ${pose}${frame === null ? "" : `:${frame}`}`);
    return path;
  }

  /**
   * 取姿势贴图路径; 这个 outfit 没配这个姿势就返回 null (不抛)。
   *
   * ⚠️ characterActionPath() 缺图会 throw —— 预载循环里用不了:
   *   「泡澡」目前只有 companion 有, owner 没画, 抛了整间房都起不来 (2026-12-10 踩过)。
   */
  characterActionPathIfPresent(role, pose, frame = null) {
    const configured = role.frames?.actions;
    if (typeof configured === "string") return configured;
    const action = configured?.[pose];
    const path = frame === null ? action : action?.[frame];
    return typeof path === "string" && path ? path : null;
  }

  createPlaceholderTileset() {
    const texture = this.textures.createCanvas("room-placeholder-tiles", TILE_SIZE * 3, TILE_SIZE);
    texture.context.clearRect(0, 0, TILE_SIZE * 3, TILE_SIZE);
    texture.refresh();
  }

  configureCharacterTextures() {
    // 2026-10-12: 像素风全关, 角色一律 LINEAR。
    // 原注释「owner 用 LINEAR (手绘非像素), companion 用 NEAREST (像素 SVG)」
    // 是按素材来源分的, 用户不要像素风了, 所以不再区分。
    // 备份在 RoomScene.js.bak_nopixel。
    for (const [id, role] of Object.entries(this.characterPack.roles)) {
      for (const outfitId of Object.keys(role.outfits)) {
        const outfit = role.outfits[outfitId];
        for (const direction of DIRECTIONS) {
          for (const frame of this.walkFrameKeysOf(outfit, direction)) {
            const key = this.characterTextureKey(id, direction, frame, outfitId);
            if (this.textures.exists(key)) {
              this.textures.get(key).setFilter(Phaser.Textures.FilterMode.LINEAR);
            }
          }
        }
        // 🔴 2026-12-12: 缺姿势【跳过】, 不再 throw。
        //   preload 那个循环早就用 characterActionPathIfPresent 跳过了 (见本文件 preload),
        //   这两处自相矛盾 —— 一个跳过一个 throw, 结果就是「preload 过去了, configure 炸了」,
        //   整间房直接白屏。
        //   宠物「渺渺」只画了 抬手打招呼/笑/吃饭/睡觉/趴地上 (猫不搓泡泡、不泡澡、不坐吧台),
        //   少几个姿势是正常情况, 不该把整间房弄白屏。
        for (const pose of ["sit", "sit_floor", "sit_bar", "sleep", "rest", "read", "scrub"]) {
          const key = this.characterActionTextureKey(id, pose, null, outfitId);
          if (!this.textures.exists(key)) continue;
          this.textures.get(key).setFilter(Phaser.Textures.FilterMode.LINEAR);
        }
        for (const frame of [0, 1]) {
          const key = this.characterActionTextureKey(id, "work", frame, outfitId);
          if (!this.textures.exists(key)) continue;
          this.textures.get(key).setFilter(Phaser.Textures.FilterMode.LINEAR);
        }
      }
    }
  }

  configureFurnitureTextures() {
    for (const key of Object.keys(this.furnitureManifest.textures)) {
      const textureKey = `furniture-${key}`;
      if (!this.textures.exists(textureKey)) {
        throw new Error(`Missing Room furniture texture: ${textureKey}`);
      }
      // 2026-10-12: NEAREST -> LINEAR。手绘家具图缩放时最近邻会丢细节。
      this.textures.get(textureKey).setFilter(Phaser.Textures.FilterMode.LINEAR);
    }
  }

  configureDuoActionTextures() {
    for (const item of this.actionPack.duoActions ?? []) {
      const textureKey = this.duoActionTextureKey(item.furniture, item.id);
      if (!this.textures.exists(textureKey)) {
        throw new Error(`Missing Room duo action texture: ${textureKey}`);
      }
      const texture = this.textures.get(textureKey);
      texture.setFilter(Phaser.Textures.FilterMode.LINEAR);
    }
  }

}
