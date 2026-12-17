/**
 * 花园小屋 —— 本地状态仓库 (纯前端化, 2026-12-06)
 * ============================================================================
 *
 * ⚠️ 这个文件以前是「后端 REST / SSE 客户端」。现在**不再发任何网络请求**。
 *    文件名和类名保持不变是刻意的: RoomScene.js 和 main.js 依赖它的
 *    11 个方法名 + 8 个 `room:*` 事件契约, 契约不变才能让下游几乎不用改。
 *    等前端化彻底完工 (切片 D) 再考虑改名, 现在改名纯属无谓的 diff。
 *
 * ── 现在它管三件事 ──────────────────────────────────────────────────────
 *
 * 1) 角色状态 (owner / companion): 位置、所在房间、当前动作、坐着哪件家具。
 *    以前这些只存在后端 SQLite 的 `characters` 表里, 刷新就没了 (或者要
 *    停服才能存)。现在存在浏览器本地:
 *        localStorage["room-mcp-kit:characters:v1"]
 *    结构:
 *        {
 *          version: 1,
 *          characters: [{
 *            id, display_name,
 *            room,                        // 这个角色现在在哪间房
 *            positions: { <roomId>: {x,y} },   // 每间房各记一个落点
 *            direction, activity,
 *            active_furniture_id, interaction, slot_id,
 *            mood,
 *          }]
 *        }
 *
 *    ⚠️ 为什么位置要**按房间分开记**: 角色从客厅走进卧室, 卧室的落点和
 *    客厅的落点是两个不同的坐标。记成一份的话, 切房时会把上一个房间的
 *    坐标搬过来, 小人就站在新房间的墙里。
 *
 * 2) 家具: **不归这里管**。
 *    纯前端化之后家具的唯一权威是
 *        「各房 initial-state.json 种子 + 浏览器本地的布局/槽位/实例」
 *    RoomScene.loadRoomData() 加载房间时就已经全量套好了
 *    (createFurniture → applyLocalInstances → applySavedLayout → applyLocalSlots),
 *    所以这里**不需要**再下发一份家具快照覆盖回去 ——
 *    以前后端那份快照覆盖回来, 正是「用户刚拖完家具, 画面自己跳回去」的
 *    根源 (RoomScene.applyAuthorityState 里的 locallyOwned 保护就是在挡这个)。
 *
 * 3) 对外提供 330 可以直接调的 JS 接口 (companion 的移动 / 坐下 / 进房),
 *    代替以前那 5 个 MCP 工具 (room_get_state / room_move / room_use_furniture
 *    / room_stop / room_enter_door)。见本文件底部「companion 控制层」。
 *
 * ── 事件契约 (不变) ─────────────────────────────────────────────────────
 *    room:authority-state  本地权威快照 (替代后端 SSE 推送)
 *    room:service          服务状态 (纯前端下恒为 connected=true)
 *    room:state            场景实时状态 (由 RoomScene.publishState 派发)
 *    room:interact / room:notice / room:pose-state / room:layout-snapshot ...
 *                          这些本来就由 RoomScene / main.js 派发, 不变。
 * ============================================================================
 */

const CHARACTERS_STORAGE_KEY = "room-mcp-kit:characters:v1";
const CHARACTERS_STORAGE_VERSION = 1;
const SAVE_DEBOUNCE_MS = 250;
const WALK_TIMEOUT_MS = 15000;
const WALK_POLL_MS = 60;

/**
 * 场景动作 -> 对外活动名。
 *
 * 以前活动名是后端发的 ("sit" / "sleep" / "moving"), 界面上按这套词翻译
 * (main.js 的 ACTIVITY_LABELS)。现在活动名由前端自己定, 必须在场景动作
 * ("sitting" / "sleeping" / "walking") 和界面词表之间做一次翻译,
 * 否则角色卡上会直接显示英文 "sitting"。
 */
const ACTIVITY_BY_ACTION = {
  idle: "idle",
  walking: "moving",
  sitting: "sit",
  sleeping: "sleep",
  resting: "rest",
  working: "work",
  reading: "read",
  watching_tv: "watch_tv",
  scrubbing: "scrub",
  cooking: "cook",
};

export class RoomServiceClient {
  constructor() {
    // 纯前端: 没有后端可连, 永远是「已连接」的本地模式。
    this.connected = true;
    this._currentRoomId = null;
    this.revision = 0;
    this.eventCursor = 0;
    this.refreshTimer = null;
    this.saveTimer = null;
    this.characterRecords = new Map();
    this.lastSceneState = null;
    this.closed = false;
    // ⚠️ 关键: 连上场景之前**不许**采集位置。
    // 场景建好角色时用的是 initial-state 里的**种子位置**, 那一次 publishState
    // 如果被采下来, 就会把浏览器本地记着的「上次站的位置」覆盖掉 ——
    // 于是「刷新后回到上次的位置」永远不成立 (刷新->种子->写回种子->死循环)。
    // connect() 里先把种子位置还原成上次的位置, 然后才打开采集。
    this.capturing = false;

    // 把单例挂到 globalThis, 让 RoomScene 能拿到同一个 client 实例。
    globalThis.__roomServiceClient = this;

    // 场景状态 -> 本地仓库 (角色位置/动作的来源)。
    this.roomStateHandler = (event) => this.captureSceneState(event.detail);
    window.addEventListener("room:state", this.roomStateHandler);

    this.loadCharacters();
  }

  /**
   * 当前视野房间。
   *
   * 优先问场景: 切房是场景干的 (RoomScene.loadRoomData 设 currentRoomId),
   * 仓库自己记一份反而会跟场景走散。场景还没建好时退回仓库记的值。
   */
  get currentRoomId() {
    return globalThis.__roomScene?.currentRoomId ?? this._currentRoomId ?? null;
  }

  set currentRoomId(value) {
    this._currentRoomId = value ?? null;
  }

  // ==========================================================================
  // 持久化
  // ==========================================================================

  loadCharacters() {
    try {
      const raw = localStorage.getItem(CHARACTERS_STORAGE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (!saved || saved.version !== CHARACTERS_STORAGE_VERSION) return;
      for (const record of saved.characters ?? []) {
        if (!record?.id) continue;
        this.characterRecords.set(record.id, {
          id: record.id,
          display_name: record.display_name ?? record.id,
          room: record.room ?? null,
          positions: { ...(record.positions ?? {}) },
          direction: record.direction ?? "up",
          activity: record.activity ?? "idle",
          active_furniture_id: record.active_furniture_id ?? null,
          interaction: record.interaction ?? null,
          slot_id: record.slot_id ?? null,
          mood: record.mood ?? null,
        });
      }
    } catch (_error) {
      // 本地数据坏了就当没有, 别让房间整个起不来。
    }
  }

  saveCharacters() {
    if (this.closed) return false;
    try {
      localStorage.setItem(CHARACTERS_STORAGE_KEY, JSON.stringify({
        version: CHARACTERS_STORAGE_VERSION,
        characters: Array.from(this.characterRecords.values()),
      }));
      return true;
    } catch (_error) {
      return false;
    }
  }

  scheduleSave() {
    if (this.closed) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.saveCharacters(), SAVE_DEBOUNCE_MS);
  }

  // ==========================================================================
  // 角色记录
  // ==========================================================================

  characterRecord(id) {
    return this.characterRecords.get(id) ?? null;
  }

  ensureCharacterRecord(id, seed = null) {
    let record = this.characterRecords.get(id);
    if (!record) {
      record = {
        id,
        display_name: seed?.displayName ?? seed?.display_name ?? id,
        room: null,
        positions: {},
        direction: seed?.direction ?? "up",
        activity: "idle",
        active_furniture_id: null,
        interaction: null,
        slot_id: null,
        mood: null,
      };
      this.characterRecords.set(id, record);
    }
    return record;
  }

  ownerRecord() {
    return this.characterRecord("owner");
  }

  /** 刷新页面后从哪间房开始 —— owner 在哪间就从哪间开始。 */
  get startRoomId() {
    return this.ownerRecord()?.room ?? null;
  }

  // ==========================================================================
  // 场景 -> 仓库 (RoomScene.publishState 的监听)
  // ==========================================================================

  captureSceneState(detail) {
    if (!detail) return;
    this.lastSceneState = detail;
    const roomId = this.currentRoomId;
    let changed = false;

    for (const character of detail.characters ?? []) {
      if (!character?.id) continue;
      const record = this.ensureCharacterRecord(character.id, character);
      if (character.displayName && record.display_name !== character.displayName) {
        record.display_name = character.displayName;
        changed = true;
      }
      if (roomId && this.capturing) {
        if (record.room !== roomId) {
          record.room = roomId;
          changed = true;
        }
        const position = character.position;
        if (position
          && Number.isFinite(Number(position.x))
          && Number.isFinite(Number(position.y))) {
          const x = Number(position.x);
          const y = Number(position.y);
          const previous = record.positions[roomId];
          if (!previous || previous.x !== x || previous.y !== y) {
            record.positions[roomId] = { x, y };
            changed = true;
          }
        }
      }
      if (character.direction && record.direction !== character.direction) {
        record.direction = character.direction;
        changed = true;
      }
      // ⚠️ 2026-12-17: 【动作 + 正坐在哪件家具上】也必须等 capturing 打开才采 ——
      //   场景刚建好时角色站在种子位置、动作是 idle, 那一次 publishState 如果被采下来,
      //   就会把本地记着的「正在睡觉 / 坐着」覆盖成 idle ——
      //   → 后面 connect() 拿 authority 快照时已经没有「坐哪件家具」可还原了,
      //     表现就是用户说的「明明之前是睡床上的, 刷新进来就呆站着了」。
      //   位置那层本来就有这个保护 (上面的 if (roomId && this.capturing)), 动作这层以前漏了。
      //   巡视 AI 下命令改状态走正常路径 (capturing 早就开着) → 行为一个字没变。
      if (this.capturing) {
        const activity = ACTIVITY_BY_ACTION[character.action] ?? character.action ?? "idle";
        if (record.activity !== activity) {
          record.activity = activity;
          changed = true;
        }
        // 角色正坐在哪件家具上 (RoomScene.executeFurnitureAction 写进 actor.state)。
        // 刷新后要靠它把「坐着」这个动作还原出来。
        const furnitureId = character.active_furniture_id ?? null;
        const interaction = character.interaction ?? null;
        const slotId = character.slot_id ?? null;
        if (furnitureId !== record.active_furniture_id
          || interaction !== record.interaction
          || slotId !== record.slot_id) {
          record.active_furniture_id = furnitureId;
          record.interaction = interaction;
          record.slot_id = slotId;
          changed = true;
        }
      }
    }

    if (changed) this.scheduleSave();
  }

  /**
   * 直接从场景里读**活着的**角色位置, 写回本地。
   *
   * 为什么不能只靠 captureSceneState: 场景刚建好时角色站在种子位置,
   * 那次 publishState 会把「上次站的位置」覆盖掉。正确的顺序是
   *   1) connect() 把种子位置还原成本地记着的上次位置 (applyAuthorityCharacter)
   *   2) 再把还原后的真实位置采集下来 (就是这个方法)
   */
  captureLivePositions() {
    if (!this.capturing) return;
    const scene = this.scene();
    const roomId = this.currentRoomId;
    if (!scene?.actors || !roomId) return;
    let changed = false;
    for (const actor of scene.actors.values()) {
      const id = actor.state?.id;
      const position = actor.state?.position;
      if (!id || !position) continue;
      const record = this.ensureCharacterRecord(id, actor.state);
      if (record.room !== roomId) {
        record.room = roomId;
        changed = true;
      }
      const x = Number(position.x);
      const y = Number(position.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      const previous = record.positions[roomId];
      if (!previous || previous.x !== x || previous.y !== y) {
        record.positions[roomId] = { x, y };
        changed = true;
      }
    }
    if (changed) this.scheduleSave();
  }

  // ==========================================================================
  // 仓库 -> 场景 (权威快照)
  // ==========================================================================

  /**
   * 拼一份「后端形状」的快照。
   *
   * furniture 故意是空数组: 家具的权威是「种子 + 本地布局」, RoomScene
   * 加载房间时已经全量套好, 这里再下发一份只会把用户刚拖的位置盖回去。
   */
  buildSnapshot() {
    const roomId = this.currentRoomId;
    const characters = [];

    for (const record of this.characterRecords.values()) {
      const position = record.room ? (record.positions[record.room] ?? null) : null;
      characters.push({
        id: record.id,
        display_name: record.display_name,
        current_room: record.room,
        // null = 这间房还没记过落点 -> RoomScene.applyAuthorityCharacter 会
        // 直接 return, 保留种子里的初始位置 (不强行摆到别处)。
        position: position ? { ...position } : null,
        direction: record.direction,
        activity: record.activity,
        active_furniture_id: record.active_furniture_id,
        interaction: record.interaction,
        slot_id: record.slot_id,
        mood: record.mood,
        // 步速以前由后端下发 (owner 1.0 / companion 0.5), 现在前端自己定。
        speed: record.id === "companion" ? 0.5 : 1,
      });
    }

    this.revision += 1;
    return {
      scene: { id: roomId },
      characters,
      furniture: [],
      revision: this.revision,
      event_cursor: this.eventCursor,
      local: true,
    };
  }

  /** 派发权威快照 (替代后端 SSE 推送)。 */
  applyState(snapshot, options = {}) {
    window.dispatchEvent(new CustomEvent("room:authority-state", { detail: snapshot }));
    // 快照应用完, 场景里的角色位置可能已经被还原/改过 -> 采集一次。
    // capture=false 用于「切房前的那一次下发」: 那时候场景还没切房,
    // 采到的是旧房间的坐标, 写进去会污染旧房间的落点。
    if (options.capture !== false) this.captureLivePositions();
  }

  async connect() {
    // 打开采集 —— 从这一刻起, 场景里的一切位置变化都会被记下来。
    // 顺序很关键: 先 capturing=true, 再下发快照 (快照会把种子位置还原成
    // 上次的位置), 快照应用完立刻采集, 于是本地记的就是「还原后的位置」。
    this.capturing = true;
    const snapshot = this.buildSnapshot();
    this.applyState(snapshot);
    window.dispatchEvent(new CustomEvent("room:service", {
      detail: { connected: true, local: true },
    }));
    return snapshot;
  }

  async refresh() {
    if (!this.connected) return null;
    const snapshot = this.buildSnapshot();
    this.applyState(snapshot);
    return snapshot;
  }

  // ==========================================================================
  // owner 操作
  // ==========================================================================

  /**
   * owner 走到某个格子。
   * 以前是 POST /characters/owner/move, 后端 BFS 算完路径再回快照,
   * 前端把后端的路径插值播放。现在寻路在前端 (RoomScene.findPath),
   * 这里直接调它 —— 少一次往返, 也不会出现「后端先走完、前端瞬移」。
   */
  async moveOwner(target) {
    const scene = this.scene();
    if (!scene) throw new Error("room_scene_not_ready");
    const tile = this.resolveTileTarget(target);
    if (!tile) throw new Error("invalid_move_target");
    const moved = scene.moveCharacter("owner", tile, { showTarget: true });
    if (!moved) throw new Error("这里暂时走不过去");
    return this.buildSnapshot();
  }

  /** 使用家具 (坐下 / 睡觉 / 开关电视 / 泡澡 ...)。 */
  //
  // 🔴 2026-12-10: actorId 不再写死 owner ——
  //   家具的 interactionSlots 可以给不同角色配不同槽位 (例: 浴缸的「泡澡」
  //   owner=糖糖 一个、companion=沈清越 一个, 两张贴图不一样)。
  //   写死 owner 的话, 给别的角色留的槽位永远用不上。
  //   默认值仍是 owner, 老交互 (坐/睡/开关电视) 行为不变。
  async useFurniture(furnitureId, interaction, actorId = "owner") {
    const scene = this.scene();
    if (!scene) throw new Error("room_scene_not_ready");
    const ok = scene.performInteraction({
      furnitureId,
      interaction,
      actorId,
    });
    if (!ok) throw new Error("家具暂时不能使用");
    return this.buildSnapshot();
  }

  async stopOwner() {
    const scene = this.scene();
    if (!scene) throw new Error("room_scene_not_ready");
    scene.stopActor?.("owner");
    return this.buildSnapshot();
  }

  /**
   * 摆位面板保存。
   * 布局/槽位早就写进浏览器本地了 (RoomScene.saveFurnitureSlots /
   * saveFurnitureLayout), 这里只是**契约占位**: main.js 旧代码会调它,
   * 纯前端下不需要任何后端往返。
   */
  async updateFurnitureSlots(room, furnitureId, slots) {
    const scene = this.scene();
    if (scene?.saveFurnitureSlots) {
      scene.saveFurnitureSlots(furnitureId, { interactionSlots: slots });
    }
    return this.buildSnapshot();
  }

  /** 布局保存 —— 同样已经在本地做完了, 这里只回一个快照。 */
  async saveLayout(positions) {
    return this.buildSnapshot();
  }

  /**
   * 新增家具实例。
   * RoomScene.addFurniture() 自己就完成了「分配 id + 存本地 + 建出来」,
   * 所以这里只做转发, 不重复实现 (重复实现就会出现两份实例)。
   */
  async addFurniture(room, furniture, position) {
    const scene = this.scene();
    if (!scene?.addFurniture) throw new Error("room_scene_not_ready");
    return scene.addFurniture(furniture, room, position);
  }

  /**
   * owner 点门进房。
   *
   * 以前是 POST /owner_enter_door: 后端瞬移 owner, 更新 owner.current_room
   * 和 runtime_current_scene, 前端再据此切房。
   * 现在没有后端, 由本仓库改 owner 的房间, RoomScene.enterDoorAsOwner
   * 照旧负责「切房」那一步 (顺序很重要: 先改房间, 再切, 否则新房间读不到
   * owner, 表现为「糖糖不见了」)。
   */
  async ownerEnterDoor(doorId, roomId = "") {
    const scene = this.scene();
    const door = this.findDoor(doorId);
    if (!door) throw new Error(`door_not_found: ${doorId}`);
    const targetRoom = door.targetRoom ?? door.to ?? null;
    if (!targetRoom) throw new Error(`door_missing_target: ${doorId}`);

    const record = this.ensureCharacterRecord("owner");
    record.room = targetRoom;
    // 门定义里的 spawn = 目标房间里 owner 该出现的位置。
    if (door.spawn) {
      record.positions[targetRoom] = {
        x: Number(door.spawn.x),
        y: Number(door.spawn.y),
      };
    } else {
      delete record.positions[targetRoom];
    }
    // 出门 = 离开家具, 别把「正坐在沙发上」带到新房间去。
    record.active_furniture_id = null;
    record.interaction = null;
    record.slot_id = null;
    this.scheduleSave();

    // 🔴 2026-12-13: 宠物【不再跟着用户走】。
    //   用户原话: 「3是只要用户女娃和宠物同时出现在同一间房以后, 就绑定了,
    //     用户去哪宠物就会出现在那间房, 要求是它自己决定它去哪, 跟用户不要绑定」
    //   → 以前用户进门就把猫的记录改成那间房 —— 猫就永远跟着用户跑,
    //     它自己想去花园/书房的巡视也就没意义了。
    //   → 现在: 猫有自己唯一的房间 (current_room), 用户去哪它都不动。
    //     它换房只有两条路: ① 自己巡视 (travelPet) ② 用户命令它去 (travelPet)。

    const snapshot = this.buildSnapshot();
    // capture=false: 现在场景还站在**旧房间**里, 采到的是旧坐标,
    // 写进旧房间的落点会污染它。等场景切完房, replayLatestAuthority
    // 还原完位置, 场景那边会再 publishState 一次 (RoomScene.enterDoorAsOwner)。
    this.applyState(snapshot, { capture: false });
    return {
      ok: true,
      actor: "owner",
      door_id: doorId,
      from_room: roomId || scene?.currentRoomId || null,
      to_room: targetRoom,
      spawn: door.spawn ?? null,
      revision: snapshot.revision,
    };
  }

  // ==========================================================================
  // companion 控制层 (替代 5 个 MCP 工具)
  // --------------------------------------------------------------------------
  // 以前这些能力全靠 MCP: room_get_state / room_move / room_use_furniture
  // / room_stop / room_enter_door。纯前端化后 MCP 整套删掉, 改成前端 JS
  // 接口, 由 330 那一侧直接调 (globalThis.__roomServiceClient)。
  // ==========================================================================

  /** room_get_state 的替代: 拿当前角色的紧凑状态。 */
  getState() {
    const characters = [];
    for (const record of this.characterRecords.values()) {
      const position = record.room ? (record.positions[record.room] ?? null) : null;
      characters.push({
        id: record.id,
        display_name: record.display_name,
        current_room: record.room,
        position: position ? { ...position } : null,
        direction: record.direction,
        activity: record.activity,
        active_furniture_id: record.active_furniture_id,
        interaction: record.interaction,
        slot_id: record.slot_id,
        mood: record.mood,
      });
    }
    return {
      scene: { id: this.currentRoomId },
      characters,
      revision: this.revision,
      local: true,
    };
  }

  /**
   * room_move 的替代。
   * target 形状沿用以前的 MCP 约定:
   *   { kind: "tile",      x, y }
   *   { kind: "furniture", furniture_id, interaction? }
   *   { kind: "character", character_id }
   */
  async moveCompanion(target) {
    const scene = this.scene();
    if (!scene) throw new Error("room_scene_not_ready");
    const kind = target?.kind ?? "tile";

    if (kind === "furniture") {
      const furnitureId = target.furniture_id;
      const interaction = target.interaction ?? null;
      return this.useCompanionFurniture(furnitureId, interaction);
    }

    if (kind === "character") {
      const other = scene.actors?.get(target.character_id);
      const position = other?.state?.position;
      if (!position) throw new Error("character_not_found");
      return this.walkCompanionTo({ x: position.x, y: position.y });
    }

    const tile = this.resolveTileTarget(target);
    if (!tile) throw new Error("invalid_move_target");
    return this.walkCompanionTo(tile);
  }

  /** room_use_furniture 的替代。 */
  async useCompanionFurniture(furnitureId, interaction) {
    const scene = this.scene();
    if (!scene) throw new Error("room_scene_not_ready");
    const entry = scene.furniture?.get(furnitureId);
    if (!entry) throw new Error(`furniture_not_found: ${furnitureId}`);
    const actions = entry.state.interactions ?? [];
    const action = interaction ?? (actions.length === 1 ? actions[0] : null);
    if (!action) throw new Error("interaction_not_supported");
    if (!actions.includes(action)) throw new Error("interaction_not_supported");

    const ok = scene.performInteraction({
      furnitureId,
      interaction: action,
      actorId: "companion",
    });
    if (!ok) throw new Error("furniture_no_available_slot");
    return this.buildSnapshot();
  }

  /**
   * 从 preload 缓存里取某间房某角色的【种子位置】。
   *
   * 【为什么必须有】2026-12-14: 换房/瞬移时如果不写落点, record.positions[target]
   *   就是空的 → actor 落在 (0,0) (那儿不可走) → findPath 从不可走的起点出发
   *   必然失败 → 他就永远走不到门口, 只能瞬移 (用户要走路动画)。
   *
   * @param {string} roomId
   * @param {string} characterId
   * @returns {{x:number,y:number}|null}
   */
  seedPositionFor(roomId, characterId) {
    try {
      const scene = this.scene();
      const initial = scene?.cache?.json?.get(`room-${roomId}-initial`);
      const chars = initial?.characters ?? [];
      for (const c of chars) {
        if (c && c.id === characterId && c.position) {
          return { x: Number(c.position.x), y: Number(c.position.y) };
        }
      }
    } catch (_e) { /* ignore */ }
    return null;
  }

  /** room_stop 的替代: 取消移动/动作, 释放槽位, 回到 idle。 */
  async stopCompanion() {
    const scene = this.scene();
    if (!scene) throw new Error("room_scene_not_ready");
    scene.stopActor?.("companion");
    return this.buildSnapshot();
  }

  /**
   * 全屋地图: 每个房间 + 那间房里【能交互】的家具。
   *
   * 【为什么必须有这个】
   *   宿主拿到的 gardenRoomContext() 只有**当前这间房**的家具 (RoomScene
   *   一次只装一间房, describeRoom 只报当前房)。AI 看不到别的房间有什么,
   *   「你自己挑一个房间做点什么」就无从谈起。
   *   这里把 preload 已经缓存好的 5 间房 initial-state 全扫一遍,
   *   只留带 interactions 的家具 (= 真能用的), 交给宿主拼进提示词。
   *
   * 【数据来源】
   *   preload 阶段就把 home/bedroom/study/bathroom/garden 的 initial-state
   *   全部 load.json 进了 cache (键 `room-<roomId>-initial`), 所以这里
   *   只是读缓存, 不发网络请求。
   */
  houseMap() {
    const scene = this.scene();
    if (!scene) throw new Error("room_scene_not_ready");
    const bundleRooms = scene.roomBundle?.rooms ?? [];
    const rooms = [];
    for (const bundleRoom of bundleRooms) {
      const roomId = bundleRoom.roomId;
      const initial = scene.cache?.json?.get(`room-${roomId}-initial`);
      if (!initial) continue;
      const furniture = [];
      for (const item of (initial.furniture ?? [])) {
        const interactions = Array.isArray(item.interactions)
          ? item.interactions.filter(Boolean)
          : [];
        // 2026-12-14: 宠物能待的交互 = 【宠物自己的槽位】(petSlots)
        //   + 【老 interactionSlots 里 actorIds 写了 pet 的那些】。
        //   ⚠ 只看 petSlots 会漏掉一半: 宠物角 / 卧室地毯 / 影院沙发 / 大床的宠物位
        //     一直写在 interactionSlots 里 → 宿主拿到 petInteractions=[] → 猫巡视不到它们。
        const petInteractions = [];
        for (const source of [item.petSlots || {}, item.interactionSlots || {}]) {
          for (const key of Object.keys(source)) {
            const list = source[key];
            if (!Array.isArray(list)) continue;
            if (!list.some((slot) => Array.isArray(slot.actorIds) && slot.actorIds.includes("pet"))) continue;
            if (!petInteractions.includes(key)) petInteractions.push(key);
          }
        }
        // 只报「能交互」的 —— 茶几、地毯这种摆着好看的家具对 AI 没意义
        //   (2026-12-14: 没有人类交互的家具, 宠物也不要 —— 用户原话「没有人类交互的家具就算了」)
        if (!interactions.length) continue;
        furniture.push({
          id: item.id,
          label: typeof scene.furnitureLabel === "function" ? scene.furnitureLabel(item) : item.id,
          interactions: interactions.slice(),
          petInteractions,
        });
      }
      const doors = (initial.doors ?? []).map((door) => ({
        id: door.id,
        targetRoom: door.targetRoom ?? door.to ?? null,
      }));
      rooms.push({ roomId, furniture, doors });
    }
    return { rooms };
  }

  /**
   * 把 companion 送到另一间房, **并且把画面切到那间房**。
   *
   * 【为什么必须切画面】
   *   小屋是「一次只装一间房」的单场景 (cleanupRoom + loadRoomData),
   *   家具表 scene.furniture 只有当前这间房的。
   *   所以 AI 想用别间房的家具, 必须先把画面切过去 ——
   *   否则 use 一定报 furniture_not_found: <id>。
   *
   * 【为什么 owner(糖糖) 也要跟着走】
   *   owner 的房间恒等于「用户当前视野」(RoomScene.applyAuthorityState 的
   *   不对称规则: owner 不参与 current_room 过滤)。画面切到卧室而 owner
   *   还记着客厅坐标的话, 糖糖就会出现在卧室的客厅坐标上 (人站在墙里)。
   *   所以 owner 跟着切 —— 用户人不在屋里时没人看见; 用户在屋里的时候
   *   宿主根本不会调这条命令 (见 modules/room-proactive.js)。
   *
   * 【顺序不能反】
   *   ① 先下发快照 → RoomScene.authorityCharacterRooms 更新 → 两个角色
   *      都被算作「属于 target 房」;
   *   ② 再 switchRoom → loadRoomData 才会把他们建在新房间里
   *      (companion 在别处时 loadRoomData 会直接跳过不建它);
   *   ③ 最后再补一次快照 → 把新房间里实际站的位置记回本地。
   */
  async travelCompanion(roomId) {
    const scene = this.scene();
    if (!scene) throw new Error("room_scene_not_ready");
    const target = String(roomId || "");
    if (!scene.roomBundle?.rooms.some((room) => room.roomId === target)) {
      throw new Error(`unknown_room: ${target}`);
    }
    const from = scene.currentRoomId;
    if (from === target) {
      return { ok: true, moved: false, from, to: target };
    }

    // 2026-12-12: 只带 owner + companion —— 渺渺会自己巡视全屋 (travelPet),
    //   不再跟着用户穿门, 否则它永远不可能出现在别的房间。
    for (const actorId of ["owner", "companion"]) {
      const record = this.ensureCharacterRecord(actorId);
      record.room = target;
      // 这间房没记过落点 → 留空, 让场景用 initial-state 的种子位置建人
      delete record.positions[target];
      if (actorId === "companion") {
        // 换房 = 离开原来那件家具 (别把「正坐在沙发上」带进新房间)
        record.active_furniture_id = null;
        record.interaction = null;
        record.slot_id = null;
      }
    }
    this.scheduleSave();

    // ① 让权威状态先知道「两个角色现在都属于 target」
    this.applyState(this.buildSnapshot(), { capture: false });
    // ② 切画面 (cleanupRoom + loadRoomData, 按种子位置重建两个角色)
    scene.switchRoom(target);
    // ③ 把新房间里实际站的位置记回本地
    this.applyState(this.buildSnapshot());

    return { ok: true, moved: true, from, to: target };
  }

  /**
   * 让 companion 说一句话 (头顶冒气泡)。
   * 2026-12-07: 330 的 AI 在小屋里说话走这条路 —— 气泡由 RoomScene.sayAs 画。
   */
  async sayCompanion(text, options = {}) {
    const scene = this.scene();
    if (!scene) throw new Error("room_scene_not_ready");
    const body = String(text == null ? "" : text).trim();
    if (!body) throw new Error("empty_text");
    if (typeof scene.sayAs !== "function") throw new Error("speech_unsupported");
    const ok = scene.sayAs("companion", body, options);
    if (!ok) throw new Error("speech_failed");
    return { ok: true, actor: "companion", text: body };
  }

  /**
   * 让 owner (用户自己) 说一句话 (头顶冒气泡)。
   * 2026-12-08: 用户在小屋输入框里打的字 → 从【自己头顶】冒泡, 不是 AI 头顶。
   */
  async sayOwner(text, options = {}) {
    const scene = this.scene();
    if (!scene) throw new Error("room_scene_not_ready");
    const body = String(text == null ? "" : text).trim();
    if (!body) throw new Error("empty_text");
    if (typeof scene.sayAs !== "function") throw new Error("speech_unsupported");
    const ok = scene.sayAs("owner", body, options);
    if (!ok) throw new Error("speech_failed");
    return { ok: true, actor: "owner", text: body };
  }

  /**
   * 把宠物 (渺渺) 送到另一间房 —— 【不动用户视野】(2026-12-12)。
   *
   * 跟 travelCompanion 的区别:
   *   travelCompanion 会 switchRoom (画面跟着换), 那是给"用户不在屋里"用的。
   *   petTravel 只改宠物自己记的房间: 用户正看着客厅, 猫自己溜去花园了 ——
   *   画面必须留在客厅, 只是猫不在了。
   *
   * 🔴 2026-12-13: 换房之前先【走到门口】。
   *   用户原话: 「好像它是会巡视, 就是瞬移, 眨眼就不见了, 根本看不到走路动画」
   *   → 以前只改一个记录字段, 猫在用户眼前直接蒸发。
   *   → 现在: 它先走到通向目标房间的那扇门 (走路动画), 再换房 ——
   *     看着就像它自己走出去了。
   */
  async travelPet(roomId) {
    const scene = this.scene();
    if (!scene) throw new Error("room_scene_not_ready");
    const target = String(roomId || "");
    if (!scene.roomBundle?.rooms.some((room) => room.roomId === target)) {
      throw new Error(`unknown_room: ${target}`);
    }
    const record = this.ensureCharacterRecord("pet");
    const from = record.room;
    if (from === target) return { ok: true, moved: false, from, to: target, walked: false };

    // 🔴 2026-12-16 第二版: 按房间图【逐跳】走。
    //   用户原话: 「卧室到书房让它先去客厅再去书房不就完了」
    //   房间图是【客厅做枢纽】: 卧室只有回客厅的门 → 卧室到书房 = 卧室 → 客厅 → 书房。
    //   每一跳:
    //     ① 猫就在用户正看的这间房 → 先走到那扇门 (看得见走路);
    //     ② record.room 改成这一跳的房间 → applyState (中途真的经过客厅)。
    //   客厅出发: hops = [target] → 一跳, 行为跟以前一样。
    const hops = this.petRoomPath(from, target);
    let walked = false;
    for (const next of hops) {
      // 只有猫就在眼前这间房时才演走路 (别的房间没有 actor, 演不了)
      if (record.room === this.currentRoomId) {
        if (await this.walkPetToDoor(next)) walked = true;
      }
      record.room = next;
      // 这间房没记过落点 -> 用【种子位置】, 别删成空。
      // (2026-12-14: 删成空的话 position 会变 null -> 宿主拿不到猫的坐标 ->
      //  巡视/提示词里「猫在哪」就缺了。同 travelCompanion 那天修过的同一个坑。)
      const seed = this.seedPositionFor(next, "pet");
      if (seed) record.positions[next] = seed;
      else delete record.positions[next];
      record.active_furniture_id = null;
      record.interaction = null;
      record.slot_id = null;
      this.scheduleSave();
      // 只改宠物自己的房间, 不动用户视野 / 不动画面
      this.applyState(this.buildSnapshot());
    }
    return { ok: true, moved: true, from, to: target, walked, hops };
  }

  /**
   * 房间图最短路 (按每间房 initial-state.doors): 从 from 到 to 要经过哪几间房 (不含 from)。
   *
   * 例: petRoomPath('bedroom', 'study') → ['home', 'study']
   *     (卧室只有回客厅的门, 所以必须先到客厅)
   * 找不到路 / 缓存缺失 → 退化成 [to]。
   */
  petRoomPath(from, to) {
    const scene = this.scene();
    const cache = scene?.cache?.json;
    const rooms = scene?.roomBundle?.rooms || [];
    if (!cache || !rooms.length) return [to];
    const adj = new Map();
    for (const r of rooms) {
      const init = cache.get(`room-${r.roomId}-initial`);
      const doors = (init && Array.isArray(init.doors)) ? init.doors : [];
      const out = [];
      for (const d of doors) {
        const t = d && (d.targetRoom ?? d.to);
        if (t) out.push(String(t));
      }
      adj.set(String(r.roomId), out);
    }
    const start = String(from || "");
    const goal = String(to || "");
    if (!adj.has(start) || !adj.has(goal)) return [goal];
    const prev = new Map([[start, null]]);
    const queue = [start];
    while (queue.length) {
      const cur = queue.shift();
      if (cur === goal) break;
      for (const nb of adj.get(cur) || []) {
        if (prev.has(nb)) continue;
        prev.set(nb, cur);
        queue.push(nb);
      }
    }
    if (!prev.has(goal)) return [goal];
    const path = [];
    for (let at = goal; at && at !== start; at = prev.get(at)) path.unshift(at);
    return path.length ? path : [goal];
  }

  /**
   * 让宠物走到通向某个房间的门边 (走路动画)。
   *
   * 它不在这间房 → 用户看不见 → 直接跳过 (false)。
   * 找不到门 / 走不过去 → 跳过 (false) —— 换房照旧, 不能因为演动画就卡住。
   *
   * @param {string} targetRoom 要去的那间房
   * @returns {Promise<boolean>} true = 走到了门口
   */
  async walkPetToDoor(targetRoom) {
    const scene = this.scene();
    const actor = scene?.actors?.get("pet");
    if (!actor) return false;
    const doors = scene.currentDoors || [];
    const goesTo = (d, room) => (d?.targetRoom ?? d?.to ?? null) === room;
    let door = null;
    for (const d of doors) {
      if (goesTo(d, targetRoom)) { door = d; break; }
    }
    // 🔴 2026-12-16: 房间图是【客厅做枢纽】—— 客厅有 4 扇门直达各侧房;
    //   侧房 (卧室/浴室/书房/花园) 只有【一扇回客厅】的门, 没有直达另一间侧房的门。
    //   用户原话: 「跟宠物说让它去哪间房, 它还是瞬移的, 一秒就不见了,
    //             至少在用户眼前走两步嘛」
    //   → 以前找不到直达门就 return false = 1 毫秒瞬移
    //     (探针实测: 卧室→书房 walked:false / 耗时 1ms)
    //   → 现在退一步走【回客厅那扇门】: 它先在用户眼前走到门口, 再换房。
    //   客厅出发仍然是直达门, 这条不变。
    if (!door && scene.currentRoomId !== "home") {
      door = doors.find((d) => goesTo(d, "home")) ?? null;
    }
    if (!door || !door.approach) return false;
    const x = Number(door.approach.x);
    const y = Number(door.approach.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
    let moved = false;
    try {
      moved = !!scene.moveCharacter("pet", { x, y }, {});
    } catch (_e) {
      moved = false;
    }
    if (!moved) return false;
    await this.waitForCharacterIdle("pet");
    return true;
  }

  /**
   * 让宠物 (渺渺) 在屋里自己动一动 (2026-12-12)。
   *
   * 【为什么这一步不调 AI】
   *   AI 那句心里话是在宿主那边问好的 (一次后台 API)。挪窝是【纯前端】的事 ——
   *   屋里自己挑一件猫能趴的家具, 或者自己走一格。不额外烧 API。
   *
   * 【规则】
   *   ① 优先去一件「猫能坐/能趴」的家具 (interactionSlots 里 actorIds 写了 pet 的那种):
   *      趴宠物区圆床 / 坐卧室地毯 / 睡粉色大床 / 坐影院沙发;
   *   ② 这间房没有猫能用的家具 → 自己溜达一格 (不能让它站着不动)。
   */
  async wanderPet(options) {
    const scene = this.scene();
    if (!scene) throw new Error("room_scene_not_ready");
    const opts = options || {};
    const actor = scene.actors?.get("pet");
    if (!actor) return { ok: false, error: "pet_not_here" };

    // ① 猫能用的家具
    const candidates = [];
    for (const entry of scene.furniture.values()) {
      // 2026-12-14: 宠物的槽位单独放在 petSlots 里 (人类那边一个字没动) —— 两边一起找。
      const humanSlots = entry.state.interactionSlots || {};
      const petSlots = entry.state.petSlots || {};
      const interactions = new Set([...Object.keys(humanSlots), ...Object.keys(petSlots)]);
      for (const interaction of interactions) {
        const list = [
          ...(Array.isArray(humanSlots[interaction]) ? humanSlots[interaction] : []),
          ...(Array.isArray(petSlots[interaction]) ? petSlots[interaction] : []),
        ];
        const usable = list.some((slot) => Array.isArray(slot.actorIds) && slot.actorIds.includes("pet"));
        if (!usable) continue;
        // 猫没画的姿势 (坐吧台/泡澡/搓泡泡) 直接跳过
        if (typeof scene.actorSupportsInteraction === "function"
          && !scene.actorSupportsInteraction(actor, entry, interaction)) continue;
        // 巡视挑好了具体的家具 -> 只干那一件
        if (opts.furnitureId && entry.state.id !== opts.furnitureId) continue;
        if (opts.interaction && interaction !== opts.interaction) continue;
        candidates.push({ furnitureId: entry.state.id, interaction });
      }
    }
    if (candidates.length) {
      const pick = candidates[Math.floor(Math.random() * candidates.length)];
      const ok = scene.performInteraction({
        furnitureId: pick.furnitureId,
        interaction: pick.interaction,
        actorId: "pet",
      });
      if (ok) {
        await this.waitForCharacterIdle("pet");
        return {
          ok: true,
          action: "furniture",
          furnitureId: pick.furnitureId,
          interaction: pick.interaction,
        };
      }
    }

    // ② 自己溜达一格
    const tile = this.randomWalkableTileNear(actor);
    if (!tile) return { ok: false, error: "nowhere_to_go" };
    const moved = scene.moveCharacter("pet", tile, {});
    if (!moved) return { ok: false, error: "move_failed" };
    await this.waitForCharacterIdle("pet");
    return { ok: true, action: "walk", tile };
  }

  /** 猫现在站的那格附近, 随便找一格能走的 (不走太远, 免得跑出画面)。 */
  randomWalkableTileNear(actor) {
    const scene = this.scene();
    if (!scene || typeof scene.isWalkable !== "function") return null;
    const cur = actor.state?.position || {};
    const cx = Number(cur.x);
    const cy = Number(cur.y);
    if (!Number.isFinite(cx) || !Number.isFinite(cy)) return null;
    for (let i = 0; i < 24; i += 1) {
      const dx = Math.round((Math.random() - 0.5) * 12);
      const dy = Math.round((Math.random() - 0.5) * 8);
      const x = cx + dx;
      const y = cy + dy;
      if (x === cx && y === cy) continue;
      if (scene.isWalkable(x, y)) return { x, y };
    }
    return null;
  }

  /**
   * 让宠物走到用户 (owner) 身边。
   *
   * 🔴 2026-12-14 用户原话:「刚才我让宠物去别的房间, 它都能去, 但让它到我这里来, 就不行它就没动」
   *   → 以前「到我这儿」一律走 petTravel(主人的房间): 宠物跟主人在同一间房时,
   *     travelPet 直接 return {moved:false} → 它压根不动 (用户看到的就是「没动」)。
   *   → 现在同房间就真的走过来。
   *
   * @returns {Promise<{ok:boolean, moved?:boolean, tile?:object, error?:string}>}
   */
  async comeToOwner() {
    const scene = this.scene();
    if (!scene) throw new Error("room_scene_not_ready");
    const pet = scene.actors?.get("pet");
    if (!pet) return { ok: false, error: "pet_not_here" };
    const owner = scene.actors?.get("owner");
    if (!owner) return { ok: false, error: "owner_not_here" };
    // 它正趴在哪件家具上 → 先把它放回地面 (家具槽位上的位置走不了)
    try { scene.restoreActorFootAnchor?.(pet); } catch (_e) { /* ignore */ }
    const tile = this.tileNearOwner(pet);
    if (!tile) return { ok: false, error: "no_free_tile" };
    const moved = scene.moveCharacter("pet", tile, {});
    if (!moved) return { ok: false, error: "move_failed" };
    await this.waitForCharacterIdle("pet");
    return { ok: true, moved: true, tile };
  }

  /** 用户身边一格能走的地方 (猫要站到那儿去) */
  tileNearOwner(pet) {
    const scene = this.scene();
    if (!scene || typeof scene.isWalkable !== "function") return null;
    const owner = scene.actors?.get("owner");
    const cur = owner?.state?.position || {};
    const cx = Number(cur.x);
    const cy = Number(cur.y);
    if (!Number.isFinite(cx) || !Number.isFinite(cy)) return null;
    const petPos = pet?.state?.position || {};
    const px = Number(petPos.x);
    const py = Number(petPos.y);
    // 2026-12-14: 半径从 [1,2,3] 放到 [1..8]。
    //   实测: owner 的种子位置 (32,70) 正好压在【厨房橱柜 + 吧凳】的 footprint 上,
    //   3 格内合法可走格 = 0 → 猫在 3 格里找不到落脚点 → no_free_tile → 猫压根不动。
    for (const r of [1, 2, 3, 4, 5, 6, 7, 8]) {
      for (let dy = -r; dy <= r; dy += 1) {
        for (let dx = -r; dx <= r; dx += 1) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
          const x = cx + dx;
          const y = cy + dy;
          if (!scene.isWalkable(x, y)) continue;
          if (Number.isFinite(px) && Number.isFinite(py) && x === px && y === py) continue;
          return { x, y };
        }
      }
    }
    // 兜底: 用户脚下就在家具里 → 退到全图离他最近的那格可走地 (实测能拿到 (32,66))
    if (typeof scene.nearestWalkableTile === "function") {
      const nearest = scene.nearestWalkableTile({ x: cx, y: cy });
      if (nearest && !(nearest.x === px && nearest.y === py)) return nearest;
    }
    return null;
  }

  /**
   * 宠物的【对话】回复 —— 淡黄白相间气泡 (2026-12-12)。
   * 跟 sayPet (心里话那个奶油白药丸) 不是同一套: 这个是"小人同款, 只换颜色"。
   */
  async sayPetChat(text, options = {}) {
    const scene = this.scene();
    if (!scene) throw new Error("room_scene_not_ready");
    const body = String(text == null ? "" : text).trim();
    if (!body) throw new Error("empty_text");
    if (typeof scene.sayPetChatBubble === "function") {
      const ok = scene.sayPetChatBubble("pet", body, options);
      if (!ok) throw new Error("speech_failed");
      return { ok: true, actor: "pet", text: body };
    }
    throw new Error("speech_unsupported");
  }

  /**
   * 让宠物 (渺渺) 说一句话 —— 用【宠物名气泡】渲染。
   *
   * 2026-12-12: 心里话从主聊天框搬进小屋以后, 造型跟以前主聊天框那只桌宠气泡一样
   *   (奶油白药丸 + 棕边 + 宠物名在前), 不是男娃那种粉白相间的大气泡。
   */
  async sayPet(text, options = {}) {
    const scene = this.scene();
    if (!scene) throw new Error("room_scene_not_ready");
    const body = String(text == null ? "" : text).trim();
    if (!body) throw new Error("empty_text");
    const name = String(options.name || "").trim();
    if (typeof scene.sayPetBubble === "function") {
      const ok = scene.sayPetBubble("pet", name, body, options);
      if (!ok) throw new Error("speech_failed");
      return { ok: true, actor: "pet", name, text: body };
    }
    if (typeof scene.sayAs !== "function") throw new Error("speech_unsupported");
    const ok = scene.sayAs("pet", body, options);
    if (!ok) throw new Error("speech_failed");
    return { ok: true, actor: "pet", name, text: body };
  }

  /**
   * 描述当前房间 (家具 / 门 / 角色)。
   * 2026-12-07: 330 的 AI 要靠它才知道「这屋里有啥」→ 才下得出有效指令。
   */
  async describeRoom() {
    const scene = this.scene();
    if (!scene) throw new Error("room_scene_not_ready");
    if (typeof scene.describeRoom !== "function") throw new Error("describe_unsupported");
    return scene.describeRoom();
  }

  /**
   * room_enter_door 的替代。
   *
   * 语义跟以前一致: companion 自己走到门边, 到了才跨房; **不带走用户视野**
   * (用户在客厅看着, companion 进了卧室, 画面必须留在客厅)。
   *
   * 🔴 2026-12-14 参数语义变了:
   *   doorId   —— 门 id。**可以为空** (为空时按 roomId 在当前房间里反查那扇门)。
   *   roomId   —— 【目标房间】(比如 "home" / "bedroom")。不是"当前房间"了!
   *   fromRoom —— 回报用的"从哪间房来", 不传就用场景当前房间。
   */
  /**
   * 让 companion 【瞬移】到另一间房 —— 不走路动画, 只改权威状态。
   *
   * 【什么时候用】沙盒一次只装一间房。companion 不在用户正在看的这间房时,
   *   他根本不在画面里, 走不到门口 (用户也看不见动画) —— 这时直接改记录。
   *   跟 travelPet (宠物) 一个路子。
   */
  async travelCompanion(roomId) {
    const scene = this.scene();
    const target = String(roomId || "");
    const record = this.ensureCharacterRecord("companion");
    const from = record.room;
    if (from === target) return { ok: true, moved: false, from, to: target, instant: true };

    record.room = target;
    // 落点写成【那间房的种子位置】—— 删成空的话 actor 会落在 (0,0) (不可走),
    // 之后 findPath 找不到路 → 他走不了任何地方 (2026-12-14 踩过)。
    const seed = this.seedPositionFor(target, "companion");
    if (seed) record.positions[target] = seed;
    else delete record.positions[target];
    record.active_furniture_id = null;
    record.interaction = null;
    record.slot_id = null;
    this.scheduleSave();
    this.applyState(this.buildSnapshot());
    return { ok: true, moved: true, instant: true, from, to: target, revision: this.lastRevision ?? null };
  }

  async enterDoor(doorId, roomId = "", fromRoom = "") {
    const scene = this.scene();
    // 🔴 2026-12-14: 宿主可能只知道【目标房间】, 不知道门 id。
    //   根因: 用户说「去客厅 / 回卧室」时, 规则层拿到的就是房间名, 不是门 id;
    //   而老代码只认门 id → 找不到门 → 整条指令失败 → AI 只会嘴上说「我出去了」。
    //   → 现在: 门 id 为空时, 在【当前房间】的门里找那扇通往目标房间的。
    let door = doorId ? this.findDoor(doorId) : null;
    if (!door && roomId) {
      const doors = scene?.currentDoors ?? [];
      door = doors.find((d) => (d?.targetRoom ?? d?.to ?? null) === roomId) ?? null;
    }
    if (!door) throw new Error(`door_not_found: ${doorId || roomId}`);
    const targetRoom = door.targetRoom ?? door.to ?? null;
    if (!targetRoom) throw new Error(`door_missing_target: ${doorId || roomId}`);

    // 走到门口。⚠️ 顺序很重要 (2026-12-14 踩过):
    //   ① 先【照常走】—— 不动他的状态。正常站着时这样能走到, 用户看得见他走出去。
    //   ② 走不通 → 说明他卡在家具槽位上 (泡澡/坐着, 那个位置不可走)
    //      → 先退出当前状态, 再把位置还原回【退出之前】的地方, 然后再走一次。
    //   ③ 还是走不通 → 把他【挪到门口】再跨房。宁可瞬移, 也不能卡住不动。
    //      (跟 travelPet 一个哲学, 见本文件 walkPetToDoor)
    let walked = false;
    let teleported = false;
    let stopped = false;
    if (door.approach) {
      const approach = { x: door.approach.x, y: door.approach.y };
      try {
        await this.walkCompanionTo(approach);
        walked = true;
      } catch (_e) {
        // 走不通 —— 多半是泡澡/坐着, 人卡在那个不可走的槽位上。
        //   用户原话: 「晚上我们在浴室泡了澡, 说要回卧室睡觉了」
        try {
          const actor0 = scene?.actors?.get("companion");
          const beforePos = (actor0 && actor0.state && actor0.state.position)
            ? { x: actor0.state.position.x, y: actor0.state.position.y }
            : null;
          if (typeof scene.stopActor === "function") { scene.stopActor("companion"); stopped = true; }
          // stopActor 会把位置归到「两格中间的半格」→ 还原回【stop 之前】的位置。
          if (beforePos) this.teleportCompanionTo(beforePos.x, beforePos.y);
          await this.walkCompanionTo(approach);
          walked = true;
        } catch (_e2) {
          walked = false;
          teleported = this.teleportCompanionTo(door.approach.x, door.approach.y);
        }
      }
    }

    const record = this.ensureCharacterRecord("companion");
    record.room = targetRoom;
    if (door.spawn) {
      record.positions[targetRoom] = {
        x: Number(door.spawn.x),
        y: Number(door.spawn.y),
      };
    } else {
      // 同 travelCompanion: 没有 spawn 就用那间房的种子位置, 别删成空
      const seed2 = this.seedPositionFor(targetRoom, "companion");
      if (seed2) record.positions[targetRoom] = seed2;
      else delete record.positions[targetRoom];
    }
    record.active_furniture_id = null;
    record.interaction = null;
    record.slot_id = null;
    this.scheduleSave();

    // 只改 companion 自己的房间, 不动用户视野。
    const snapshot = this.buildSnapshot();
    this.applyState(snapshot);
    return {
      ok: true,
      actor: "companion",
      door_id: door.id,
      walked,
      teleported,
      stopped,
      from_room: fromRoom || scene?.currentRoomId || null,
      to_room: targetRoom,
      spawn: door.spawn ?? null,
      revision: snapshot.revision,
    };
  }

  // ==========================================================================
  // 内部工具
  // ==========================================================================

  scene() {
    return globalThis.__roomScene ?? null;
  }

  findDoor(doorId) {
    const scene = this.scene();
    const doors = scene?.currentDoors ?? [];
    return doors.find((door) => door.id === doorId) ?? null;
  }

  /** 把 {kind:"tile",x,y} 之类的目标规整成 {x,y} 格子坐标。 */
  resolveTileTarget(target) {
    if (!target) return null;
    const x = Math.round(Number(target.x));
    const y = Math.round(Number(target.y));
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return { x, y };
  }

  /** 让 companion 走到目标格, 并等它真的走到 (前端的路径是逐帧跑的)。 */
  /**
   * 把 companion 直接挪到某个格子 (不走寻路) —— 走不过去时的兜底。
   *
   * 【为什么需要】2026-12-14: 用户原话「晚上我们在浴室泡了澡, 说要回卧室睡觉了」
   *   → 泡澡时人的位置在浴缸槽位上 (不可走), findPath 找不到路 → 永远出不去。
   *
   * @returns {boolean} 挪成功没
   */
  teleportCompanionTo(x, y) {
    const scene = this.scene();
    const actor = scene?.actors?.get("companion");
    if (!actor) return false;
    const tile = { x: Number(x), y: Number(y) };
    if (!Number.isFinite(tile.x) || !Number.isFinite(tile.y)) return false;
    try {
      const center = typeof scene.tileCenter === "function" ? scene.tileCenter(tile) : null;
      if (center && actor.sprite) actor.sprite.setPosition(center.x, center.y);
      actor.state.position = { x: tile.x, y: tile.y };
      if (Array.isArray(actor.path)) actor.path.length = 0;
      actor.state.action = "idle";
      return true;
    } catch (_e) {
      return false;
    }
  }

  async walkCompanionTo(tile) {
    const scene = this.scene();
    if (!scene) throw new Error("room_scene_not_ready");
    const moved = scene.moveCharacter("companion", tile, {});
    if (!moved) throw new Error("这里暂时走不过去");
    await this.waitForCharacterIdle("companion");
    return this.buildSnapshot();
  }

  /** 等角色走完 (path 空 + 动作不是 walking)。 */
  waitForCharacterIdle(characterId, timeoutMs = WALK_TIMEOUT_MS) {
    const scene = this.scene();
    if (!scene) return Promise.resolve(false);
    const startedAt = Date.now();
    return new Promise((resolve) => {
      const tick = () => {
        const actor = scene.actors?.get(characterId);
        if (!actor) {
          resolve(false);
          return;
        }
        const walking = (actor.path?.length ?? 0) > 0
          || actor.state?.action === "walking";
        if (!walking) {
          resolve(true);
          return;
        }
        if (Date.now() - startedAt > timeoutMs) {
          resolve(false);
          return;
        }
        setTimeout(tick, WALK_POLL_MS);
      };
      tick();
    });
  }

  close() {
    this.closed = true;
    clearTimeout(this.refreshTimer);
    clearTimeout(this.saveTimer);
    window.removeEventListener("room:state", this.roomStateHandler);
    this.saveCharacters();
  }
}
