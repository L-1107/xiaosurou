// ============================================================
// modules/room-proactive.js
// 花园小屋 · AI 自主生活巡视 (2026-12-07)
//
// 【用户原话】
//   「我希望PWA活着的时候AI能自己在里面生活,所以想做一个轮询,
//    330反正有轮询现成的,用户不在小屋里的时候,AI每10分钟轮询一次,
//    自主决定在屋里做什么」
//
// 【跟现有巡视的关系】
//   骨架照 modules/in-app-proactive-patrol.js (应用内主动消息巡视):
//     setInterval → 问 LLM 要干什么 → 执行
//   区别: 它决定的是「要不要发消息」, 这里决定的是「在屋里做什么」。
//
// 【两种场景】
//   ① 用户在小屋里  → AI 自主行动, 说的话冒在头顶气泡里 (用户直接看见)
//   ② 用户不在小屋里 → AI 自主行动, 说的话写进 330 聊天历史
//      (用户下次回 330 能看见「你不在的时候我去阳台站了会儿」)
//
// 【前提】
//   - 用户得先开过一次花园小屋 (hasUsedGardenRoom), 否则不懒加载一个
//     白跑的 Phaser 耗电。
//   - PWA 被 iOS 强杀 → setInterval 就停 → AI 停止生活。
//     这跟现有巡视是同一个命 (in-app-proactive-patrol.js 注释里也写了)。
//
// 【2026-12-08 调整: API 走【后台活动槽位】, 不是主 API】
//   用户原话:「每十分钟一次巡视, 每次都调主API遭不住,
//    先只给和用户聊天的时候调主API, 后台自主巡视的时候调后台活动API算了」
//   → 本模块只管「后台自主巡视」, 一律 resolveApiSlotConfig('background'),
//     不再碰主 API。写法照 modules/pet-speech.js (宠物屋说话也是走这个槽位)。
//   → ⚠️ 只换【API】, 上下文一个字没少 (用户补充:
//     「巡视也给全套, 我只是换API, 不是要精简内容」)
//     —— 还是 buildProactiveContext 那套完整的:
//     人设 / 预置提示词 / 记忆 / 世界书 / 多层总结 / 关联记忆 / 亲属卡 / 表情包 / 历史。
//   → 用户在小屋里打字聊天走的是 330 主聊天框那条链路 (triggerAiResponse) → 主 API,
//     那边的上下文也一样一个字没少。
// ============================================================

(function () {
  'use strict';

  const DEFAULT_INTERVAL_MIN = 5;   // 用户要的「每 5 分钟」(2026-12-10 从 10 分钟改短)
  const DEFAULT_MIN_IDLE_MIN = 3;
  // 【用户 2026-12-10】「聊天的时候不巡视, 停止聊天五分钟就巡视」
  const DEFAULT_CHAT_PAUSE_MIN = 5;
  const DEFAULT_SLEEP_START_HOUR = 23;
  const DEFAULT_SLEEP_END_HOUR = 8;

  let intervalId = null;
  let running = false;
  let lastActionAt = 0;
  /** 启动后延迟跑一次的定时器 (PWA 激活即跑一次) */
  let activationTimer = null;
  /** 停聊补跑的一次性定时器 (最后一条真实对话 + chatPauseMin 到点就跑) */
  let chatResumeTimer = null;
  /** 上一轮巡视实际用的 API (给日志看) */
  let lastApiInfo = null;

  // ---------------------------------------------------------------- 配置

  function getConfig() {
    const settings = (window.state && window.state.globalSettings) || {};
    return {
      enabled: settings.gardenRoomAutonomyEnabled !== false,
      intervalMin: (typeof settings.gardenRoomAutonomyIntervalMin === 'number' && settings.gardenRoomAutonomyIntervalMin > 0)
        ? settings.gardenRoomAutonomyIntervalMin
        : DEFAULT_INTERVAL_MIN,
      minIdleMin: (typeof settings.gardenRoomAutonomyMinIdleMin === 'number' && settings.gardenRoomAutonomyMinIdleMin >= 0)
        ? settings.gardenRoomAutonomyMinIdleMin
        : DEFAULT_MIN_IDLE_MIN,
      // 聊天暂停窗口 (分钟): 主聊天有活动就停巡视, 停够这么久才恢复
      chatPauseMin: (typeof settings.gardenRoomAutonomyChatPauseMin === 'number' && settings.gardenRoomAutonomyChatPauseMin >= 0)
        ? settings.gardenRoomAutonomyChatPauseMin
        : DEFAULT_CHAT_PAUSE_MIN,
    };
  }

  // ---------------------------------------------------------------- 提示词素材

  /** 交互名 -> 中文 (AI 看中文更容易挑, 但输出的还是英文原名)。 */
  const INTERACTION_LABELS = {
    sit: '坐下',
    sit_bar: '坐到吧台上',
    sleep: '睡觉',
    rest: '躺下休息',
    work: '工作',
    read: '看书',
    toggle_tv: '看电视',
    bathe: '泡澡',
    scrub: '搓泡泡',
    cook: '做饭'
  };

  /**
   * 交互 -> 播报用的短语。
   *
   * 【用户原话】(2026-12-10)
   *   「播报格式就是（角色名字）走到客厅/书房/浴室，坐到沙发上/躺到床上/浴缸泡澡，这样的」
   *   → 家具名从 houseMap 拿 (那边已经是中文名了), 这里只拼动词。
   */
  const ACTION_PHRASES = {
    sit: (f) => '坐到' + f + '上',
    sit_bar: (f) => '坐到' + f + '上',
    sleep: (f) => '躺到' + f + '上',
    rest: (f) => '躺到' + f + '上休息',
    bathe: (f) => '在' + f + '里泡澡',
    scrub: (f) => '在' + f + '上搓泡泡',
    cook: (f) => '在' + f + '前做饭',
    work: (f) => '在' + f + '上忙活',
    read: (f) => '在' + f + '上看书',
    toggle_tv: (f) => '看' + f
  };

  /** 角色活动状态 -> 中文 (RoomServiceClient.ACTIVITY_BY_ACTION 那套名字)。 */
  const ACTIVITY_LABELS = {
    idle: '闲着',
    moving: '在走动',
    sit: '坐着',
    sleep: '在睡觉',
    rest: '躺着休息',
    work: '在工作',
    read: '在看书',
    watch_tv: '在看电视',
    bathing: '在泡澡',
    scrubbing: '在搓泡泡',
    scrub: '在搓泡泡',
    cook: '在做饭'
  };

  function roomLabel(roomId) {
    if (typeof window.gardenRoomRoomLabel === 'function') {
      try { return window.gardenRoomRoomLabel(roomId); } catch (e) { /* 兜底 */ }
    }
    return String(roomId || '');
  }

  /** 「正在睡觉」= activity 是 sleep, 或者正用床的 sleep 交互。 */
  function isSleepingState(companion) {
    if (!companion) return false;
    if (String(companion.activity || '') === 'sleep') return true;
    return String(companion.interaction || '') === 'sleep';
  }

  /**
   * 全屋清单: 每间房 + 那间房里能交互的家具。
   *
   * 【为什么必须有】
   *   gardenRoomContext() 只有**当前这间房**的家具 (小屋一次只装一间房),
   *   AI 看不见别的房间有什么 —— 「你自己挑一个房间做点什么」就无从谈起。
   */
  function formatHouseMap(houseMap) {
    const lines = [];
    lines.push('# 这屋都有啥 (所有房间 · 能用的东西)');
    if (!Array.isArray(houseMap) || !houseMap.length) {
      lines.push('（暂时读不到屋里的家具清单 —— 这一轮就在原地待着。）');
      return lines.join('\n');
    }
    lines.push('下面是每一间房, 以及那间房里**能交互**的东西 (括号里是它能做的事)。');
    for (const room of houseMap) {
      lines.push('- ' + roomLabel(room.roomId) + '（' + room.roomId + '）');
      const items = room.furniture || [];
      if (!items.length) {
        lines.push('  · （这间是空的, 没有能交互的东西）');
        continue;
      }
      for (const item of items) {
        const acts = (item.interactions || []).map((name) => {
          const label = INTERACTION_LABELS[name];
          return label ? name + '（' + label + '）' : name;
        });
        lines.push('  · ' + item.label + '（' + item.id + '）—— 可以：' + acts.join(' / '));
      }
    }
    return lines.join('\n');
  }

  /** 「我现在在哪 / 在干什么」—— AI 得知道自己现在的状态, 才知道该不该接着睡。 */
  /** 「渺渺在哪」—— 男娃得知道猫在不在自己身边 (用户 2026-12-12)。 */
  function formatPetState(state) {
    var chars = (state && state.characters) || [];
    for (var i = 0; i < chars.length; i++) {
      var c = chars[i];
      if (!c || c.id !== 'pet') continue;
      var name = c.display_name || '渺渺';
      var room = roomLabel(c.current_room) || c.current_room || '';
      var pos = c.position || {};
      var where = room
        ? '在' + room + '(格子 x=' + (pos.x != null ? pos.x : '?') + ', y=' + (pos.y != null ? pos.y : '?') + ')'
        : '不在屋里';
      return '- 「' + name + '」(你们的猫) 现在' + where + '。'
        + (room && c.current_room && c.current_room !== (state && state.scene && state.scene.id)
          ? '它自己在巡视, 不在你这间房是正常的。' : '');
    }
    return '';
  }

  function formatSelfState(state, companion) {
    const roomId = (state && state.scene && state.scene.id)
      || (companion && companion.current_room) || '';
    const lines = [];
    lines.push('# 你现在的状态');
    lines.push('- 你在**' + (roomLabel(roomId) || '屋里') + '**（' + (roomId || '?') + '）。');
    if (isSleepingState(companion)) {
      lines.push('- 你正躺在床上睡着 (状态: 正在睡觉)。');
    } else {
      const act = (companion && companion.activity) || 'idle';
      lines.push('- 你现在' + (ACTIVITY_LABELS[act] || act) + ', 没在做别的事。');
    }
    const petLine = formatPetState(state);
    if (petLine) lines.push(petLine);
    return lines.join('\n');
  }

  /** 现在的钟点 + 白天黑夜 —— AI 得知道夜里该去睡。 */
  function formatClock() {
    const now = new Date();
    const h = now.getHours();
    const clock = String(h).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
    let period = '深夜';
    if (h >= 5 && h < 11) period = '早上';
    else if (h >= 11 && h < 14) period = '中午';
    else if (h >= 14 && h < 18) period = '下午';
    else if (h >= 18 && h < 23) period = '晚上';
    return '- 现在是 ' + period + ' ' + clock + (isSleepTime() ? ' (该睡了)' : '');
  }

  function isSleepTime() {
    const settings = (window.state && window.state.globalSettings) || {};
    if (settings.inAppProactiveSleepEnabled === false) return false;
    const start = (typeof settings.inAppProactiveSleepStartHour === 'number'
      && settings.inAppProactiveSleepStartHour >= 0 && settings.inAppProactiveSleepStartHour <= 23)
      ? settings.inAppProactiveSleepStartHour : DEFAULT_SLEEP_START_HOUR;
    const end = (typeof settings.inAppProactiveSleepEndHour === 'number'
      && settings.inAppProactiveSleepEndHour >= 0 && settings.inAppProactiveSleepEndHour <= 23)
      ? settings.inAppProactiveSleepEndHour : DEFAULT_SLEEP_END_HOUR;
    const hour = new Date().getHours();
    if (start === end) return false;
    if (start < end) return hour >= start && hour < end;
    return hour >= start || hour < end;
  }

  function currentChat() {
    // ⚠️ 同一个坑 (2026-12-09): 后台自主生活也是从桌面这条路过来的,
    //    state.activeChatId 经常是空的 → 以前这里直接 return null,
    //    "AI 在用户不在时继续自己生活"这件事就整个停摆
    //    (控制台只写一行「没有当前会话, 跳过」, 表面看什么都没发生)。
    //    现在统一走 room-host.js 的 resolveRoomChat(): 当前会话 → 最近聊过的那条。
    if (typeof window.gardenRoomResolveChat === 'function') {
      try { return window.gardenRoomResolveChat(); } catch (e) { /* 落到下面兜底 */ }
    }
    const state = window.state;
    if (!state || !state.chats || !state.activeChatId) return null;
    return state.chats[state.activeChatId] || null;
  }

  /**
   * 主聊天现在是不是在聊?
   *
   * 【用户原话】(2026-12-10)
   *   「主聊天在聊的时候停止巡视」「停止聊天五分钟就巡视」
   *
   * 判据 (两条都算「在聊」):
   *   ① AI 正在生成回复 —— window.isGenerating 那组全局标志 (ai-response.js:426 setGlobalAiGenerationFlags)
   *   ② 最后一条【真实对话】消息 (role = user / assistant) 距现在不到 chatPauseMin 分钟
   *
   * ⚠️ 播报消息 role='system' → 不算聊天活动。
   *    否则「AI 自己播报」会把巡视一直往后推 —— 自己把自己锁死。
   * @param {object} chat 当前会话
   * @param {object} config getConfig() 的结果
   * @returns {boolean} true = 正在聊, 这一轮别巡视
   */
  /** 最后一条【真实对话】消息的时间戳 (播报 system 不算); 没有就返回 0。 */
  function lastRealMessageAt(chat) {
    if (!chat) return 0;
    const role = chat.lastMessageRole || '';
    if (role !== 'user' && role !== 'assistant') return 0;
    const ts = Number(chat.lastMessageTimestamp || 0);
    return ts > 0 ? ts : 0;
  }

  function isMainChatBusy(chat, config) {
    // ① AI 正在回话
    if (window.isGenerating || window.inFlight || window.streaming || window.generating) return true;
    // ② 最后一条真实对话消息
    const ts = lastRealMessageAt(chat);
    if (!ts) return false;
    const pauseMin = (config && typeof config.chatPauseMin === 'number')
      ? config.chatPauseMin : DEFAULT_CHAT_PAUSE_MIN;
    const min = (Date.now() - ts) / 60000;
    return min < pauseMin;
  }

  function clearChatResume() {
    if (chatResumeTimer) {
      clearTimeout(chatResumeTimer);
      chatResumeTimer = null;
    }
  }

  /** 激活首跑等小屋 ready 的上限 / 轮询间隔 */
  const ROOM_READY_WAIT_MS = 60000;
  const ROOM_READY_POLL_MS = 400;

  /**
   * 等小屋 ready (激活首跑用)。
   * 【用户 2026-12-10 问卷选「全放开」】打开就把小屋懒加载起来, 等它 ready 再跑一次。
   * @param {number} maxMs 最多等多久
   * @returns {Promise<boolean>} true = 已经 ready; false = 等超时
   */
  function waitForRoomReady(maxMs = ROOM_READY_WAIT_MS) {
    if (window.isGardenRoomReady && window.isGardenRoomReady()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const startedAt = Date.now();
      const timer = setInterval(() => {
        if (window.isGardenRoomReady && window.isGardenRoomReady()) {
          clearInterval(timer);
          resolve(true);
          return;
        }
        if (Date.now() - startedAt >= maxMs) {
          clearInterval(timer);
          resolve(false);
        }
      }, ROOM_READY_POLL_MS);
    });
  }

  /**
   * 停聊补跑: 算准「最后一条真实对话 + chatPauseMin」那一刻, 单独定一个一次性定时器。
   *
   * 【用户 2026-12-10】「后续最好做到最后一条消息之后5分钟就跑，PWA活着的时间真不长」
   *   以前只有 5 分钟的 setInterval 敲钟时才查门禁 —— 停聊之后实际要等 5~10 分钟,
   *   PWA 可能中途就被系统杀了。现在被门禁拦下时就把这一轮排到准点。
   *
   * ⚠️ 定时器到点时照常走 runTick() 的全套检查 (门禁 / 小屋就绪 / 夜里睡着) ——
   *    用户要是又聊上了, 到点那次照样会被拦下来并重新排。
   */
  function scheduleChatResume(chat, config) {
    clearChatResume();
    const pauseMin = (config && typeof config.chatPauseMin === 'number')
      ? config.chatPauseMin : DEFAULT_CHAT_PAUSE_MIN;
    const ts = lastRealMessageAt(chat);
    let delayMs;
    if (ts) {
      // +0.5 秒, 免得正好踩在边界上又被判成「还在聊」
      delayMs = (ts + pauseMin * 60000) - Date.now() + 500;
      if (delayMs < 1000) delayMs = 1000;
    } else {
      // AI 正在生成中, 还没有「最后一条消息」→ 20 秒后再看一眼
      delayMs = 20000;
    }
    chatResumeTimer = setTimeout(() => {
      chatResumeTimer = null;
      Promise.resolve(runTick())
        .catch(e => console.warn('[花园小屋] 停聊补跑失败:', (e && e.message) || e));
    }, delayMs);
    console.log(`[花园小屋] 已排停聊补跑: ${Math.round(delayMs / 1000)} 秒后 (停聊满 ${pauseMin} 分钟就跑)`);
  }

  // ---------------------------------------------------------------- 解析

  /**
   * 把 LLM 的输出拆成「一句话」+「几个动作」。
   *
   * 期待它输出 330 那种数组:
   *   [{"type":"text","content":"我坐这儿歇会儿。"},
   *    {"type":"room_action","action":"use","furniture_id":"sofa","interaction":"sit"}]
   * 退化时按纯文本抠 (容错跟宠物屋一个思路)。
   */
  function parseAutonomy(raw) {
    const out = { text: '', actions: [] };
    let cleaned = String(raw == null ? '' : raw).trim();
    if (!cleaned) return out;

    cleaned = cleaned
      .replace(/^\s*```(?:json)?\s*/i, '')
      .replace(/\s*```\s*$/i, '')
      .replace(/<think>[\s\S]*?<\/think>/gi, '')
      .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
      .trim();

    let arr = null;
    try {
      const parsed = JSON.parse(cleaned);
      if (Array.isArray(parsed)) arr = parsed;
    } catch (e) { /* 下面再兜 */ }
    if (!arr) {
      const m = cleaned.match(/\[[\s\S]*\]/);
      if (m) {
        try {
          const parsed = JSON.parse(m[0]);
          if (Array.isArray(parsed)) arr = parsed;
        } catch (e) { /* noop */ }
      }
    }

    const directive = window.RoomActionDirective;
    if (arr) {
      for (const item of arr) {
        if (!item || typeof item !== 'object') continue;
        if (item.type === 'text' || item.type === 'voice_message') {
          out.text += (out.text ? '\n' : '') + String(item.content || '');
        } else if (item.type === 'room_action' || item.action) {
          let one = null;
          if (directive && typeof directive.parseFragment === 'function') {
            try { one = directive.parseFragment(JSON.stringify(item)); } catch (e) { one = null; }
          }
          if (one) out.actions.push(one);
        }
      }
    }

    if (!arr) {
      // 纯文本 → 抠指令 (模型偶尔不按 JSON 写)
      if (directive && typeof directive.extract === 'function') {
        const r = directive.extract(cleaned);
        out.actions = r.actions || [];
        out.text = r.text || '';
      } else {
        out.text = cleaned;
      }
    }

    out.text = String(out.text || '').trim();
    return out;
  }

  // ---------------------------------------------------------------- 后台活动 API

  /**
   * 后台活动槽位解析出来的配置, 是不是其实就是主 API (没单独配过)。
   * 用来给用户一句准话 —— 不然他以为在省主 API, 其实一直在烧。
   */
  async function isEffectivelyMainApi(resolved) {
    try {
      if (typeof window.resolveApiSlotConfig !== 'function') return false;
      // applyPool:false —— 比对的时候别去动主槽位的 Key 池轮询游标
      const main = await window.resolveApiSlotConfig('main', { applyPool: false });
      if (!main || !resolved) return false;
      return main.proxyUrl === resolved.proxyUrl
        && main.apiKey === resolved.apiKey
        && main.model === resolved.model;
    } catch (e) {
      return false;
    }
  }

  /**
   * 取「后台活动」槽位的 API 配置。
   *
   * 【用户原话】(2026-12-08)
   *   「每十分钟一次巡视, 每次都调主API遭不住,
   *    先只给和用户聊天的时候调主API, 后台自主巡视的时候调后台活动API算了」
   *
   * 写法照 modules/pet-speech.js 的 resolveApiConfig() ——
   *   宠物屋每 15 分钟自己嘟囔也是走后台活动槽位, 不是主 API。
   *
   * 链: 后台活动槽位 → 老字段 background* → 主 API (兜底)
   */
  async function resolveBackgroundApi() {
    const cfg = (window.state && window.state.apiConfig) || {};
    let resolved = null;
    try {
      if (typeof window.resolveApiSlotConfig === 'function') {
        resolved = await window.resolveApiSlotConfig('background');
      }
    } catch (e) {
      console.warn('[花园小屋] 解析后台活动 API 槽位失败:', (e && e.message) || e);
    }

    if (resolved && resolved.proxyUrl && resolved.apiKey && resolved.model) {
      const sameAsMain = await isEffectivelyMainApi(resolved);
      if (sameAsMain) {
        console.warn('[花园小屋] ⚠️「后台活动」API 还没单独配过, 这一轮其实还是主 API。'
          + ' 去 API 设置 → 后台活动 槽位 单独挑一个便宜的预设, 才真省钱。');
      }
      return {
        proxyUrl: resolved.proxyUrl,
        apiKey: resolved.apiKey,
        model: resolved.model,
        sameAsMain: sameAsMain
      };
    }

    if (cfg.backgroundProxyUrl && cfg.backgroundApiKey && cfg.backgroundModel) {
      return {
        proxyUrl: cfg.backgroundProxyUrl,
        apiKey: cfg.backgroundApiKey,
        model: cfg.backgroundModel,
        sameAsMain: false
      };
    }

    return {
      proxyUrl: cfg.proxyUrl,
      apiKey: cfg.apiKey,
      model: cfg.model,
      sameAsMain: true
    };
  }

  /**
   * 夜里要不要跳过这一轮。
   *
   * 【2026-12-10 改】以前一到夜里 (23:00~08:00) 就整轮 return ——
   *   AI 一到夜里就冻住, 既没法自己上床, 也没法「选择继续睡」。
   *   现在只有一种情况跳过: 【它已经在睡】——
   *   睡着时别叫醒它 (也省一次后台 API), 它就这么接着睡;
   *   醒着的时候照常问它要干什么 (提示词里会告诉它夜深了, 该上床了)。
   */
  function shouldSkipNightTick(companion) {
    return isSleepTime() && isSleepingState(companion);
  }

  // ---------------------------------------------------------------- 调 LLM

  /**
   * 自主生活这一轮的提示词。
   *
   * 【用户原话】(2026-12-10)
   *   「你给AI写个提示词, 告诉它现在是你在花园小屋里独自生活, user现在不在,
   *    你应该自己决定现在做什么事, 但每次必须选择一个房间和交互,
   *    当然如果在睡觉, 还可以继续选择睡觉继续睡」
   *
   * 三件事必须都在提示词里:
   *   ① 身份: 你在自己住的小屋里过日子, 用户不在, 没人等你回话
   *   ② 规矩: 每轮必须挑「一个房间 + 那间房里一件东西的交互」, 只能挑一个
   *   ③ 分支: 正在睡觉时, 「继续睡」是合法选项 (还是那张床的 sleep)
   *
   * @param {{scene:string, visible:boolean, houseMapText:string, selfState:string, clock:string}} p
   * @returns {string}
   */
  function buildAutonomyPrompt(p) {
    const visible = !!(p && p.visible);
    return `【花园小屋 · 你自己过日子】

现在不是「等用户来找你说话」—— 是**你自己住在这间小屋里**, 屋里只有你一个人。
用户${visible ? '就站在你旁边看着你' : '这会儿不在家, 屋里就你一个'}。
没有人在等你回话, 你自己决定接下来做什么。
${visible ? '（用户就在旁边 —— 这一轮就留在现在这间屋里做, 别换房间。）' : '（你自己说了算, 想在哪间屋过日子就在哪间屋。）'}

${(p && p.scene) || ''}

${(p && p.selfState) || ''}

${(p && p.clock) || ''}

${(p && p.houseMapText) || ''}

【这一轮你要做什么 —— 你自己定, 但有几条死规矩】
1. **必须挑一个房间 + 那间房里的一件东西和它的交互**, 只能挑一个。
   只能从上面「这屋都有啥」那张表里挑 —— 别自己编家具名, 也别挑没列出来的东西。
2. 别站着发呆: 走过去、坐下、躺下、泡个澡, 像个真住在屋里的人那样过日子。
3. 写一句你此刻的【心里话】—— 为什么想做这件事 / 你心里在想什么。
   最多一句, 要短, 像心里嘀咕一句; 别写成对用户说的话, 也别写汇报。
   不写也行 (那就只做动作)。

【如果你正在睡觉】
- 你现在躺在床上睡着的话, 这一轮可以选「继续睡」——
  还是那张床的 sleep, 只是接着睡, 不用起来。
- 睡够了就换件事做 (换个房间、坐坐、泡个澡都算)。

只输出严格 JSON 数组, 格式跟平时回复一样:
[{"type":"text","content":"你此刻心里的一句嘀咕"},{"type":"room_action","action":"use","furniture_id":"表里的家具id","interaction":"表里的交互名"}]

要求:
- 动作只发一个, 用 use (用表里那件东西)。
- furniture_id 和 interaction 必须跟上面表里**原样一样** (英文原名, 不要翻译, 不要自己编)。
- 不许空数组, 不许只说不做。`;
  }

  /**
   * 问一次后台活动 API: 让 AI 决定这会儿在屋里干什么。
   *
   * ⚠️ 走【后台活动槽位】不是主 API (用户 2026-12-08 拍板:
   *    「先只给和用户聊天的时候调主API, 后台自主巡视的时候调后台活动API」)
   *
   * ⚠️ 但【上下文一个字没少】(用户 2026-12-08 补充:
   *    「巡视也给全套, 我只是换API, 不是要精简内容」)
   *   → 还是用 buildProactiveContext 那套完整的:
   *     人设 / 预置提示词 / 记忆 / 世界书 / 多层总结 / 关联记忆 / 亲属卡 / 表情包 / 历史
   *   → 只把【发请求的地址/密钥/模型】换成后台活动槽位。
   *
   * 【2026-12-10 提示词重写】用户原话:
   *   「你给AI写个提示词, 告诉它现在是你在花园小屋里独自生活, user现在不在,
   *    你应该自己决定现在做什么事, 但每次必须选择一个房间和交互,
   *    当然如果在睡觉, 还可以继续选择睡觉继续睡」
   *   → 提示词里加了三样东西:
   *     ① 「你自己过日子」的身份 (不是等用户搭话的助手)
   *     ② 全屋清单 (每间房 + 能交互的家具) —— 以前只给当前这间房, AI 选不了别的房间
   *     ③ 「正在睡觉 → 这一轮可以选继续睡」这条明确的分支
   *
   * @param {object} chat 当前会话
   * @param {{state?:object, companion?:object, houseMap?:Array}} info 小屋现状
   */
  async function askLLM(chat, info) {
    if (typeof window.buildProactiveContext !== 'function') {
      throw new Error('buildProactiveContext 不可用 (ai-group.js 可能没加载)');
    }

    // 先刷新一次小屋现状, 让 AI 知道现在屋里有啥、自己站在哪
    let scene = '';
    try {
      if (typeof window.gardenRoomRefreshContext === 'function') {
        await window.gardenRoomRefreshContext();
      }
      if (typeof window.gardenRoomContext === 'function') {
        scene = window.gardenRoomContext() || '';
      }
    } catch (e) { /* ignore */ }

    // 上下文: 主聊天框那套完整的 (人设/记忆/世界书/多层总结/关联记忆/亲属卡/表情包)
    const ctx = await window.buildProactiveContext(chat, { queryText: '花园小屋自主生活' });

    const visible = !!(window.isGardenRoomVisible && window.isGardenRoomVisible());
    const prompt = buildAutonomyPrompt({
      scene: scene,
      visible: visible,
      houseMapText: formatHouseMap(info && info.houseMap),
      selfState: formatSelfState(info && info.state, info && info.companion),
      clock: formatClock()
    });

    const messages = [
      { role: 'system', content: ctx.systemPrompt },
      ...(ctx.history || []).map(m => ({ role: m.role, content: String(m.content) })),
      { role: 'user', content: prompt }
    ];

    const api = await resolveBackgroundApi();
    if (!api.proxyUrl || !api.apiKey || !api.model) {
      throw new Error('后台活动 API 没配置');
    }
    lastApiInfo = {
      model: api.model,
      sameAsMain: !!api.sameAsMain,
      host: String(api.proxyUrl).replace(/\/+$/, '').replace(/^https?:\/\//, '').split('/')[0]
    };

    const isGemini = String(api.proxyUrl || '').includes('generativelanguage.googleapis.com');
    const useMainApiProxy = !isGemini
      && typeof window.fetchViaOpenAICompatibleProxy === 'function'
      && typeof window.isMainApiProxyEnabled === 'function'
      && window.isMainApiProxyEnabled();
    const chatCompletionsUrl = `${String(api.proxyUrl).replace(/\/+$/, '')}/chat/completions`;

    const payload = { model: api.model, messages, temperature: 0.9 };

    let response;
    if (isGemini) {
      const toGeminiFn = window.toGeminiRequestData;
      if (typeof toGeminiFn === 'function') {
        const geminiConfig = toGeminiFn(api.model, api.apiKey, ctx.systemPrompt, messages.slice(1));
        response = await fetch(geminiConfig.url, geminiConfig.data);
      } else {
        response = await fetch(`${api.proxyUrl.replace(/\/+$/, '')}/v1beta/models/${api.model}:generateContent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: messages.slice(1) })
        });
      }
    } else if (useMainApiProxy) {
      response = await window.fetchViaOpenAICompatibleProxy({
        baseUrl: api.proxyUrl,
        targetPath: '/chat/completions',
        apiKey: api.apiKey,
        payload,
        method: 'POST'
      });
    } else {
      response = await fetch(chatCompletionsUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${api.apiKey}` },
        body: JSON.stringify(payload)
      });
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(`LLM 调用失败: ${response.status} ${errText.substring(0, 200)}`);
    }

    const data = await response.json();
    let rawContent;
    if (isGemini) {
      const parts = data?.candidates?.[0]?.content?.parts || [];
      rawContent = parts
        .filter(part => !part.thought)
        .map(part => part.text || '')
        .join('');
    } else {
      rawContent = data.choices?.[0]?.message?.content;
    }
    return String(rawContent || '');
  }

  // ---------------------------------------------------------------- 落历史

  /**
   * 往 330 聊天里写一条消息。
   *
   * ⚠️【必须走 messageStore】—— 聊天框的界面真相来源是 messageStore
   *    (renderChatInterface 读的是 messageStore.loadRecentMessages),
   *    只往 chat.history 里塞的话【界面上根本不显示】。
   *    (老代码 persistAutonomyMessage 就是这么写的 —— 白写, 界面上看不到。)
   *
   * 写法照 modules/proactive-wake.js (主动消息那条路)。
   */
  async function pushChatMessage(chat, msg) {
    if (!chat || !msg) return false;
    try {
      if (window.messageStore && typeof window.messageStore.addMessageToChat === 'function') {
        await window.messageStore.addMessageToChat(chat, msg);
      } else {
        if (!Array.isArray(chat.history)) chat.history = [];
        chat.history.push(msg);
        try {
          if (window.db && window.db.chats && window.db.chats.put) {
            // v0.2.60+ 已经拆表了 —— 写 chats 时不带 history
            const { history, ...cleanChat } = chat;
            await window.db.chats.put(cleanChat);
          }
        } catch (e) { /* ignore */ }
      }
    } catch (e) {
      console.warn('[花园小屋] 写聊天消息失败:', (e && e.message) || e);
      return false;
    }
    try {
      if (window.state && window.state.activeChatId === chat.id
        && typeof window.renderChatInterface === 'function') {
        window.renderChatInterface(chat.id);
      }
    } catch (e) { /* noop */ }
    return true;
  }

  /**
   * 把「他做了什么」拼成一句播报 —— 【第一人称, 自己的口吻】。
   *
   * 🔴 2026-12-11 用户原话 (实测截图):
   *   主聊天框里看见后台巡视做了什么, 主 API 不认为那是自己干的,
   *   会说「那是系统巡视按他上去的」, 太出戏。
   *   → 根因: 播报是 role:'system' + type:'narration',
   *     进 AI 历史时被转成「(ts) [旁白] （沈清越）走到卧室」——
   *     【旁白】= 第三方视角 = 「有人替我做了这件事」。
   *   → 改法: 播报正文改成【他自己讲自己做的事】(第一人称 + 心里话),
   *     并且用独立的 type (room_autonomy) —— ai-response.js 那边
   *     转成「(ts) 你走到卧室，躺到床上 —— 想睡一会儿」,
   *     一读就懂是自己干的, 不是旁白。
   *
   * 例: 「走到卧室，躺到粉色欧式大床上」
   *
   * @param {object} action 已解析的动作 {action:'use', furnitureId, interaction}
   * @param {Array} houseMap 全屋清单 (拿家具中文名 + 家具在哪间房)
   * @param {string} fallbackRoomId 家具不在清单里时用当前房间
   */
  function describeAutonomyAction(action, houseMap, fallbackRoomId) {
    if (!action) return '';
    if (action.action === 'use' && action.furnitureId) {
      const found = furnitureOf(houseMap, action.furnitureId);
      const furn = found && found.item ? found.item.label : action.furnitureId;
      const room = roomLabel((found && found.roomId) || fallbackRoomId || '');
      const maker = ACTION_PHRASES[action.interaction];
      const phrase = maker ? maker(furn) : '在' + furn + '旁边待着';
      // 第一人称: 「走到卧室，躺到粉色欧式大床上」
      return '走到' + (room || '屋里') + '，' + phrase;
    }
    if (action.action === 'stop') return '停下现在做的事';
    if (action.action === 'move') return '在屋里走了走';
    return '';
  }

  /** 从全屋清单里找这件家具 —— 返回 {item, roomId}。 */
  function furnitureOf(houseMap, furnitureId) {
    if (!Array.isArray(houseMap)) return null;
    for (const room of houseMap) {
      for (const item of (room.furniture || [])) {
        if (item.id === furnitureId) return { item, roomId: room.roomId };
      }
    }
    return null;
  }

  /**
   * 心理活动洗一遍: 去空白/换行, 截长 (别让一条播报变成一大段)。
   */
  function cleanThought(text) {
    if (!text) return '';
    return String(text).replace(/\s+/g, ' ').trim().substring(0, 40);
  }

  /**
   * 往 330 主聊天框发一条【动作播报】。
   *
   * 【用户原话】(2026-12-10)
   *   「每次后台活动API自主做了什么，都发一跳通知消息去宿主主聊天框,
   *    播报格式就是（角色名字）走到客厅/书房/浴室，坐到沙发上/躺到床上/浴缸泡澡，
   *    这样的，让用户没进小屋也知道他在干什么」
   *
   * 消息形态用【旁白】(role:'system' + type:'narration'):
   *   · 界面上是居中灰色斜体那一行 —— 一眼看出是「通知」, 不是 AI 在说话
   *   · 进 API 历史时 ai-response.js 会把它转成「[旁白] xxx」的 user 行, 不会变成非法 role
   */
  async function broadcastAutonomyAction(chat, action, houseMap, roomId, thought) {
    if (!chat) return null;
    const body = describeAutonomyAction(action, houseMap, roomId);
    if (!body) return null;
    let name = '';
    try {
      if (typeof window.gardenRoomIdentity === 'function') {
        const identity = await window.gardenRoomIdentity();
        name = (identity && identity.companion && identity.companion.name) || '';
      }
    } catch (e) { /* ignore */ }
    if (!name) name = chat.name || 'AI';
    // 心理活动跟在后面: 「走到卧室，躺到床上 —— 想睡一会儿」
    //   【用户 2026-12-10】「把台词换成一句简单的心理活动, 并把这句一起发进播报」
    const tail = cleanThought(thought);
    // 🔴 2026-12-11 用户原话: 「在主聊天框里看见后台巡视的后台API做了什么举动,
    //   主API不会认为那是自己干的, 会说那是系统巡视按他上去的, 太出戏了」
    //   → 原来是「（沈清越）走到卧室」+ type:'narration' → 进历史变成「[旁白] …」
    //     【旁白】= 第三方视角 → 主 AI 觉得是「别人/系统」干的。
    //   → 现在改成【他自己的口吻】: 正文去掉「（名字）」前缀, 变成第一人称;
    //     type 换成独立的 'room_autonomy' —— ai-response.js 那边转成
    //     「(ts) 你走到卧室，躺到床上 —— 想睡一会儿」→ 一读就懂是自己干的。
    //   → 角色名还是要留着 (给用户看的界面用), 所以放 displayName 字段。
    const content = body + (tail ? ' —— ' + tail : '');
    const msg = {
      role: 'system',
      type: 'room_autonomy',
      content,
      displayName: name,
      timestamp: Date.now(),
      proactive: true,
      source: 'room-autonomy-notice'
      // ✅ 这条播报【要进 AI 的上下文】
      //   【用户 2026-12-10 改口】「如果是聊天时不巡视的话, 那个播报就要进入聊天上下文哦」
      //   → 聊天时 AI 本来就不巡视了 (isMainChatBusy), 不会再有「一边聊一边他在那边活动」;
      //     反过来 AI 得知道自己在小屋里干过什么 —— 你问「你刚才干嘛去了」它才答得上来。
      //   → ai-response.js 会把 role:'system' 的消息转成 user 行, 不会变成非法 role。
    };
    const ok = await pushChatMessage(chat, msg);
    if (ok) console.log('[花园小屋] 📢 播报: ' + content);
    return content;
  }

  async function persistAutonomyMessage(chat, message) {
    if (!chat) return;
    // ⚠️ 走 pushChatMessage (messageStore) —— 只往 chat.history 塞的话界面上不显示
    await pushChatMessage(chat, {
      role: 'assistant',
      content: message,
      timestamp: Date.now(),
      proactive: true,
      source: 'room-proactive'
    });
  }

  // ---------------------------------------------------------------- 小屋现状

  /** 拉一次小屋状态 (谁在哪间房 / 在干什么)。本地 postMessage, 不烧 API。 */
  async function fetchRoomState() {
    try {
      if (typeof window.gardenRoomRequest !== 'function') return null;
      const r = await window.gardenRoomRequest({ kind: 'state' }, 8000);
      if (r && r.ok) return r.state || null;
    } catch (e) { /* ignore */ }
    return null;
  }

  /** 从状态里挑出 AI 自己 (companion) 那条。 */
  function pickCompanion(state) {
    const chars = (state && state.characters) || [];
    for (const c of chars) {
      if (c && c.id === 'companion') return c;
    }
    return null;
  }

  /** 全屋清单 (每间房 + 能交互的家具)。 */
  async function fetchHouseMap() {
    try {
      if (typeof window.gardenRoomHouseMap !== 'function') return null;
      return await window.gardenRoomHouseMap();
    } catch (e) { return null; }
  }

  /** 这件家具在哪间房 (从全屋清单里查)。查不到就回空串。 */
  function roomOfFurniture(houseMap, furnitureId) {
    if (!Array.isArray(houseMap)) return '';
    for (const room of houseMap) {
      for (const item of (room.furniture || [])) {
        if (item.id === furnitureId) return room.roomId;
      }
    }
    return '';
  }

  /**
   * 执行 AI 选的动作 —— 但先解决「它选的东西在别的房间」这件事。
   *
   * 【为什么必须有这一层】
   *   小屋一次只装一间房 (RoomScene.cleanupRoom + loadRoomData),
   *   家具表 scene.furniture 只有当前这间房的。
   *   AI 挑了卧室的床而它人在客厅 → 直接 use 一定报 furniture_not_found, 指令白跑。
   *   所以: 先把 AI 送到那间房 (顺便把画面切过去), 再用。
   *
   * 【什么时候不送】
   *   用户正在小屋里看着 → 不切画面 (切了用户的视野就变了, 糖糖也会瞬移过去)。
   *   这时候就只在当前这间屋里做, 别的房间下一轮再说。
   */
  async function runAutonomyActions(actions, houseMap, currentRoomId) {
    if (!Array.isArray(actions) || !actions.length) return [];
    if (typeof window.gardenRoomRunActions !== 'function') return [];

    const visible = !!(window.isGardenRoomVisible && window.isGardenRoomVisible());
    const results = [];
    for (const action of actions) {
      let roomId = currentRoomId;
      if (action && action.action === 'use' && action.furnitureId) {
        const targetRoom = roomOfFurniture(houseMap, action.furnitureId);
        if (targetRoom && currentRoomId && targetRoom !== currentRoomId) {
          if (visible) {
            console.log('[花园小屋] 用户正在屋里看着, 不换房间 —— 这一轮只在'
              + roomLabel(currentRoomId) + '里做');
            results.push({ action: action, ok: false, roomId: currentRoomId, skipped: 'user_watching' });
            continue;
          }
          const moved = await window.gardenRoomTravel(targetRoom);
          if (!moved || !moved.ok) {
            console.warn('[花园小屋] 换房失败:', (moved && moved.error) || 'unknown');
            results.push({ action: action, ok: false, roomId: currentRoomId, error: 'travel_failed:' + targetRoom });
            continue;
          }
          currentRoomId = targetRoom;
          roomId = targetRoom;
        }
      }
      const one = await window.gardenRoomRunActions([action]);
      const first = (one || [])[0];
      results.push({ action: action, ok: !!(first && first.ok), roomId: roomId, raw: first || null });
    }
    return results;
  }

  // ---------------------------------------------------------------- 单次巡视

  /**
   * 跑一次自主生活。
   * @param {{force?:boolean}} options force=true 时跳过 idle 检查 (手动触发/启动首跑)
   */
  async function runTick(options = {}) {
    if (running) return null;
    running = true;
    try {
      const config = getConfig();
      if (!config.enabled) {
        console.log('[花园小屋] 自主生活已关闭, 跳过');
        return null;
      }
      if (!options.force) {
        const idleMin = (Date.now() - lastActionAt) / 60000;
        if (lastActionAt && idleMin < config.minIdleMin) {
          console.log(`[花园小屋] 距上次自主行动 ${idleMin.toFixed(1)} 分钟 < ${config.minIdleMin}, 跳过`);
          return null;
        }
      }

      // ① 门禁【先查】: 主聊天在聊 → 这一轮不巡视 (force 也不绕)
      //   【用户 2026-12-10】「主聊天在聊的时候停止巡视」「停止聊天五分钟就巡视」
      //   → 人跟 AI 聊得正热闹的时候, 别在背后自己活动 (割裂感)。
      //   → 聊完停够 chatPauseMin 分钟 (默认 5) 才恢复。
      //
      // 🔴 2026-12-13 用户原话 (这条把 12-10 那句「首跑不受聊天限制」推翻了):
      //   「本来应该是, 男娃在主聊天停聊五分钟之后开始巡视, 之后每五分钟一次」
      //   「倒是聊天还正在聊着聊着就来一条AI男娃的巡视播报」
      //   → 以前 force (激活首跑) 【完全无视】门禁 → 每次 App 回到前台都硬播一条,
      //     哪怕你正跟他聊着 → 这就是「聊着聊着就来一条」的根因。
      //   → 现在 force 也不绕门禁: 聊着就跳过, 并且把「停聊满 5 分钟」那一刻排好,
      //     到点自动补跑 (scheduleChatResume) —— 正好就是用户要的那条规格。
      //
      // ⚠️ 为什么放在「等小屋 ready」【前面】:
      //   等 ready 最多要 60 秒 (waitForRoomReady)。聊天正聊着的时候干等 60 秒
      //   纯属白等 (这一轮反正不会跑) —— 先把门禁判掉, 立刻返回。
      // ⚠️ 但 force 分支还是要把小屋【拉起来】(ensureGardenRoom 顺手把 everOpened
      //   置 true) —— 不然用户这次聊天期间 everOpened 一直是 false,
      //   后面那些非 force 的巡视图「用户还没开过小屋」直接跳过 → 男娃就永远不巡视了。
      const chat = currentChat();
      if (!chat) {
        console.log('[花园小屋] 没有当前会话, 跳过');
        return null;
      }
      if (isMainChatBusy(chat, config)) {
        console.log('[花园小屋] 主聊天在聊, 这一轮不巡视 (停聊 ' + config.chatPauseMin + ' 分钟后再巡)');
        if (options.force && typeof window.ensureGardenRoom === 'function') {
          try { window.ensureGardenRoom(); } catch (e) { /* ignore */ }
        }
        scheduleChatResume(chat, config);
        return null;
      }

      // ② 小屋就绪检查
      // 【用户 2026-12-10 问卷选「全放开」】「打开就把小屋懒加载起来，等它 ready 再跑一次」
      //   everOpened / ready 都是内存里的标志 (room-host.js), PWA 被杀重开就归零 ——
      //   冷启动时「这次还没开过小屋」→ 以前首跑在 hasUsedGardenRoom 那关直接 return;
      //   就算懒加载了, 7.5 秒时多半还没 ready → 第二关又拦。
      //   现在 force (激活首跑 / 手动触发):
      //     · 不管这次开没开过小屋, 直接把隐藏小屋拉起来 (ensureGardenRoom 顺手把 everOpened 置 true);
      //     · 还没 ready 就等它 ready (最多 60 秒), 然后照常跑这一轮。
      //   平时 (非 force) 保持原样: 没开过小屋就不懒加载 (省电); 有小屋但没 ready 就跳过等下一轮。
      if (options.force) {
        if (!window.ensureGardenRoom) {
          console.log('[花园小屋] room-host.js 没加载, 跳过');
          return null;
        }
        window.ensureGardenRoom();
        const roomReady = await waitForRoomReady();
        if (!roomReady) {
          console.log('[花园小屋] 等小屋 ready 超时, 这次首跑放弃');
          return null;
        }
      } else {
        // 小屋从没被打开过 → 不懒加载一个白跑的 Phaser
        if (!window.hasUsedGardenRoom || !window.hasUsedGardenRoom()) {
          console.log('[花园小屋] 用户还没开过小屋, 不做自主生活');
          return null;
        }
        if (!window.ensureGardenRoom || !window.ensureGardenRoom()) {
          console.log('[花园小屋] 小屋还没就绪, 跳过');
          return null;
        }
        if (!window.isGardenRoomReady || !window.isGardenRoomReady()) {
          console.log('[花园小屋] 小屋还没 ready, 跳过');
          return null;
        }
      }

      // 真的开始跑了 → 之前排的停聊补跑作废 (免得跑完又补一次)
      clearChatResume();

      // 小屋现状: 它在哪间房 / 在干什么 + 全屋清单 (给 AI 挑房间用)
      const state = await fetchRoomState();
      const companion = pickCompanion(state);
      const houseMap = await fetchHouseMap();

      // 夜间不再整轮跳过 (2026-12-10):
      //   用户要求「独自生活」+「在睡觉可以继续睡」——
      //   以前一到夜里 (23:00~08:00) 就整轮 return, AI 直接冻住,
      //   既没法自己上床, 也没法「选择继续睡」。
      //   现在只做一件事: 【它已经在睡就别打扰】——
      //   睡着时这一轮不调 LLM (省一次后台 API), 它就这么接着睡;
      //   醒着的时候照常问它要干什么 (提示词里会告诉它夜深了)。
      if (shouldSkipNightTick(companion)) {
        console.log('[花园小屋] 夜里它在睡觉, 这一轮不打扰 (它会接着睡)');
        return null;
      }

      const raw = await askLLM(chat, { state, companion, houseMap });
      const parsed = parseAutonomy(raw);
      if (!parsed.actions.length && !parsed.text) {
        console.log('[花园小屋] AI 这一轮什么都没说也没做');
        return null;
      }

      // 执行动作 (跨房间的先换房, 指令由宿主转给小屋)
      const currentRoomId = (state && state.scene && state.scene.id) || '';
      const results = await runAutonomyActions(parsed.actions, houseMap, currentRoomId);

      // 播报: 「（沈清越）走到卧室, 躺到床上」——
      //   用户没进小屋也知道他在干什么 (用户 2026-12-10 要求)。
      //   只播报真正执行成功的动作 (跳过/失败的不播)。
      const hasBroadcast = results.some(r => r && r.ok);
      for (const item of results) {
        if (item && item.ok) {
          await broadcastAutonomyAction(chat, item.action, houseMap, item.roomId, parsed.text);
        }
      }

      // 用户在小屋里 → 心里话冒气泡 (applyEmbeddedRoomActions 没参与, 这里自己来)
      //   用户不在小屋里时【不再】把心里话单独写成一条 AI 消息 ——
      //   播报里已经带上了, 再写一遍就重复了 (用户 2026-12-10)。
      const visible = !!(window.isGardenRoomVisible && window.isGardenRoomVisible());
      if (parsed.text) {
        if (visible && typeof window.gardenRoomSay === 'function') {
          await window.gardenRoomSay(parsed.text);
        } else if (!hasBroadcast) {
          // 这一轮没有任何动作执行成功 → 播报里没有心里话, 单独写一条, 别把它丢了
          await persistAutonomyMessage(chat, parsed.text);
        }
      }

      lastActionAt = Date.now();
      // ⚠️ 动作被跳过时别打 ✅ —— 用户在屋里 + 选了别的房间的家具 = 指令没执行。
      const actionNames = parsed.actions.map(a => a.action).join(',') || '(只是说话)';
      const okCount = results.filter(r => r && r.ok).length;
      const executed = parsed.actions.length ? okCount > 0 : true;
      console.log(`[花园小屋] ${executed ? '✅' : '⚠️'} 自主行动: ${actionNames}`
        + (parsed.actions.length && !executed ? ' (没执行成 —— 用户在屋里, 跨房间的指令被跳过)' : '')
        + ` / 台词: ${parsed.text ? '「' + parsed.text.substring(0, 30) + '」' : '(无)'}`
        + ` / 用户${visible ? '在小屋里' : '不在小屋里'}`
        + ` / API: ${lastApiInfo ? (lastApiInfo.sameAsMain ? '⚠️主API(后台槽位没单独配)' : '后台活动槽位')
          + ' ' + lastApiInfo.model + ' @' + lastApiInfo.host : '未知'}`);
      return { actions: parsed.actions, text: parsed.text, results: results, visible: visible };
    } catch (e) {
      console.error('[花园小屋] 自主生活失败:', e.message);
      return null;
    } finally {
      running = false;
    }
  }

  // ---------------------------------------------------------------- 启停

  function start() {
    if (intervalId) return;
    const config = getConfig();
    if (!config.enabled) {
      console.log('[花园小屋] 自主生活未启用, 不启动');
      return;
    }
    const intervalMs = config.intervalMin * 60 * 1000;
    intervalId = setInterval(() => { runTick(); }, intervalMs);
    console.log(`[花园小屋] ✅ 自主生活启动, 间隔 ${config.intervalMin} 分钟`);
    console.log('[花园小屋] 注: PWA 被系统杀掉 setInterval 就停 —— 跟现有主动消息巡视同一个命');

    // PWA 激活 → 立刻跑一次
    //   【用户 2026-12-10】「像宠物一样, PWA首次激活的时候跑一次」
    //   写法照宠物屋 modules/pet-nest.js:4897-4903 (startPatrol 之后延迟 2.5 秒 speakOnWake)。
    //   force=true = 跳过「距上次行动至少 N 分钟」, 也【跳过聊天门禁】——
    //   【用户 2026-12-10】「PWA打开首跑不要受聊天限制，打开必须跑一次」。
    if (activationTimer) clearTimeout(activationTimer);
    activationTimer = setTimeout(() => {
      activationTimer = null;
      Promise.resolve(runTick({ force: true }))
        .catch(e => console.warn('[花园小屋] 激活首跑失败:', (e && e.message) || e));
    }, 2500);

    // 2026-12-12: 猫 (渺渺) 的巡视也归这套开关管 —— 它的巡视刚从主聊天框搬进小屋体系。
    //   跟男娃共用一个「AI 自主生活」开关: 关了, 屋里的人和猫都不自己动。
    try {
      if (window.RoomPetProactive && typeof window.RoomPetProactive.start === 'function') {
        window.RoomPetProactive.start();
      }
    } catch (e) { /* 忽略 */ }
  }

  function stop() {
    if (intervalId) {
      clearInterval(intervalId);
      intervalId = null;
    }
    clearChatResume();
    // 2026-12-12: 猫的巡视一起停 (同一套开关)
    try {
      if (window.RoomPetProactive && typeof window.RoomPetProactive.stop === 'function') {
        window.RoomPetProactive.stop();
      }
    } catch (e) { /* 忽略 */ }
    console.log('[花园小屋] 自主生活停止');
  }

  // ---------------------------------------------------------------- 对外接口

  window.RoomProactive = {
    start: start,
    stop: stop,
    tick: runTick,
    isRunning: () => !!intervalId,
    parseAutonomy: parseAutonomy,
    // 2026-12-08: 给探针/调试用 —— 确认后台巡视真的走后台活动槽位
    resolveBackgroundApi: resolveBackgroundApi,
    getLastApiInfo: () => lastApiInfo,
    // 2026-12-10: 给探针/调试用 —— 提示词素材 + 跨房间执行
    formatHouseMap: formatHouseMap,
    formatSelfState: formatSelfState,
    formatClock: formatClock,
    formatPetState: formatPetState,
    buildAutonomyPrompt: buildAutonomyPrompt,
    shouldSkipNightTick: shouldSkipNightTick,
    isSleepingState: isSleepingState,
    roomOfFurniture: roomOfFurniture,
    furnitureOf: furnitureOf,
    describeAutonomyAction: describeAutonomyAction,
    broadcastAutonomyAction: broadcastAutonomyAction,
    isMainChatBusy: isMainChatBusy,
    cleanThought: cleanThought,
    getConfig: getConfig,
    pushChatMessage: pushChatMessage,
    runAutonomyActions: runAutonomyActions,
    fetchHouseMap: fetchHouseMap,
    fetchRoomState: fetchRoomState
  };

  // 页面加载后自动启动
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { setTimeout(start, 5000); });
  } else {
    setTimeout(start, 5000);
  }

  console.log('[花园小屋] ✅ 模块加载完成');
})();
