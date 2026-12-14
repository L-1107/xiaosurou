// ============================================================
// modules/room-action-directive.js
// 花园小屋指令 (room_action) 的【容错解析】+【外露剥离】
// 2026-12-07
//
// 【为什么需要这个模块】
//   「AI 说一句话 → 自动变成 gardenRoomCommand」说的就是这件事:
//   AI 不能直接调 JS 函数, 它只能输出**文本**。所以 AI 想指挥小人走路,
//   必须在回复里夹一段**结构化标记**, 前端认出这段标记 → 转成命令 →
//   执行, 同时把标记从正文里剥掉。
//
//   宠物屋已经在做一模一样的事 (modules/pet-action-directive.js):
//   AI 写 {"type":"pet_action","action":"play","pet":"安安"} → 宠物真被陪玩。
//   花园小屋照抄那套。
//
// 【两种形态都要认】
//   ① JSON (正常):   {"type":"room_action","action":"use","furniture_id":"sofa"}
//   ② Python 元组 (模型跑偏): (room_action, action='use', furniture_id='sofa')
//      ⚠️ 宠物屋 2026-12-05 实测踩过: 模型把指令写成元组塞进正文,
//         结果 ① 没人执行 ② 指令原样露在气泡上。
//         这个模块就是来兜住那种情况的。
//
// 【括号配对扫描, 不用正则一把梭】
//   家具名/台词里可能带括号, 正则遇到括号就断了。
//   所以用【栈扫描】找配对的括号, 并跳过引号里的内容。
//
// 【误伤控制】
//   只有文本里真的出现 "room_action" 这个词才会进解析 ——
//   自然语言里几乎不会出现这个词。
// ============================================================

(function () {
  'use strict';

  const OPEN_CHARS = '([{（【';
  const CLOSE_CHARS = ')]}）】';

  // 认得的 action (写进提示词的那一套)
  const VALID_ACTIONS = ['move', 'use', 'say', 'enter', 'stop'];

  // 房间名归一 (2026-12-14) —— 用户/模型说的中文房间名 → 屋里的房间 id。
  //   顺序有意义: 先中文后英文, 「阳台」归花园, 「大厅」归客厅。
  const ROOM_ALIASES = [
    ['客厅', 'home'], ['大厅', 'home'], ['起居室', 'home'], ['home', 'home'],
    ['卧室', 'bedroom'], ['次卧', 'bedroom'], ['bedroom', 'bedroom'],
    ['书房', 'study'], ['工作室', 'study'], ['study', 'study'],
    ['浴室', 'bathroom'], ['卫生间', 'bathroom'], ['洗手间', 'bathroom'], ['厕所', 'bathroom'], ['bathroom', 'bathroom'],
    ['花园', 'garden'], ['院子', 'garden'], ['阳台', 'garden'], ['garden', 'garden']
  ];

  /**
   * 从一段文字里认房间名。认不出返回空串。
   * @param {*} value
   * @returns {string} 房间 id (home/bedroom/study/bathroom/garden) 或空串
   */
  function roomIdFromText(value) {
    if (value == null) return '';
    var v = String(value).trim().toLowerCase();
    if (!v) return '';
    for (var i = 0; i < ROOM_ALIASES.length; i++) {
      if (v.indexOf(ROOM_ALIASES[i][0]) >= 0) return ROOM_ALIASES[i][1];
    }
    return '';
  }

  // 模型有时写中文/近义词 → 归一到标准 action
  const ACTION_ALIASES = {
    move: 'move', '走动': 'move', '走': 'move', '过去': 'move', '移动': 'move', '前往': 'move', '去': 'move',
    use: 'use', '使用': 'use', '用': 'use', '互动': 'use', '坐下': 'use', '坐': 'use', '睡觉': 'use', '躺': 'use',
    say: 'say', '说话': 'say', '说': 'say', '台词': 'say', '气泡': 'say', '讲': 'say',
    enter: 'enter', 'enterdoor': 'enter', 'enterroom': 'enter', '进门': 'enter', '进房间': 'enter', '换房间': 'enter', '换房': 'enter',
    stop: 'stop', '停止': 'stop', '停': 'stop', '别动': 'stop'
  };

  // ---------------------------------------------------------------- 括号扫描

  /**
   * 从 start 往前找紧邻的【开括号】(找不到返回 -1 = 裸写法)。
   * 反向扫描时用栈跳过已经配对好的括号。
   */
  function findOpenBracket(text, start) {
    const stack = [];
    for (let i = start - 1; i >= 0 && start - i <= 24; i--) {
      const ch = text.charAt(i);
      if (CLOSE_CHARS.indexOf(ch) >= 0) { stack.push(ch); continue; }
      if (OPEN_CHARS.indexOf(ch) >= 0) {
        if (stack.length > 0) { stack.pop(); continue; }
        return i;
      }
    }
    return -1;
  }

  /**
   * 从 open 开始做括号配对, 找配对的结束括号。
   * 引号里的内容整段跳过 → 引号里的括号 (含全角) 不参与配对。
   */
  function findCloseBracket(text, open) {
    let depth = 0;
    let quote = '';
    for (let i = open; i < text.length; i++) {
      const ch = text.charAt(i);
      if (quote) {
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (OPEN_CHARS.indexOf(ch) >= 0) { depth++; continue; }
      if (CLOSE_CHARS.indexOf(ch) >= 0) {
        depth--;
        if (depth === 0) return i;
      }
    }
    return -1;
  }

  /** 找出文本里所有 room_action 指令片段。 */
  function findDirectiveSpans(text) {
    const spans = [];
    const re = /room_action/gi;
    let m;
    while ((m = re.exec(text)) !== null) {
      const keywordAt = m.index;
      const open = findOpenBracket(text, keywordAt);

      // 裸写法: room_action, action=move, ... → 吃到行尾
      if (open < 0) {
        let lineEnd = text.indexOf('\n', keywordAt);
        if (lineEnd < 0) lineEnd = text.length;
        spans.push({ start: keywordAt, end: lineEnd, text: text.slice(keywordAt, lineEnd) });
        re.lastIndex = lineEnd;
        continue;
      }

      const close = findCloseBracket(text, open);
      if (close < 0) {
        let lineEnd = text.indexOf('\n', keywordAt);
        if (lineEnd < 0) lineEnd = text.length;
        spans.push({ start: keywordAt, end: lineEnd, text: text.slice(keywordAt, lineEnd) });
        re.lastIndex = lineEnd;
        continue;
      }

      spans.push({ start: open, end: close + 1, text: text.slice(open, close + 1) });
      re.lastIndex = close + 1;
    }
    return spans;
  }

  // ---------------------------------------------------------------- 字段解析

  function cleanValue(value) {
    if (value == null) return '';
    let out = String(value).trim();
    // 去掉首尾引号
    if (out.length >= 2) {
      const first = out.charAt(0);
      const last = out.charAt(out.length - 1);
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
        out = out.slice(1, -1);
      }
    }
    return out.trim();
  }

  /** 从片段里抠出 key=value (兼容 = 和 : 两种写法)。 */
  function pickField(fragment, names) {
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      const re = new RegExp('["\']?' + name + '["\']?\\s*[:=]\\s*("(?:[^"\\\\]|\\\\.)*"|\'(?:[^\'\\\\]|\\\\.)*\'|[^,)\]}\'\\s]+)', 'i');
      const m = re.exec(fragment);
      if (m) return cleanValue(m[1]);
    }
    return '';
  }

  /** 抠出一个数字 (x / y 这类)。 */
  function pickNumber(fragment, names) {
    for (let i = 0; i < names.length; i++) {
      const re = new RegExp('["\']?' + names[i] + '["\']?\\s*[:=]\\s*(-?\\d+(?:\\.\\d+)?)', 'i');
      const m = re.exec(fragment);
      if (m) {
        const n = Number(m[1]);
        if (Number.isFinite(n)) return n;
      }
    }
    return null;
  }

  /** 从片段里抠出一个 JSON 子对象 (target 那种)。 */
  function pickJsonObject(fragment, name) {
    const re = new RegExp('["\']?' + name + '["\']?\\s*[:=]\\s*(\\{[^{}]*\\})', 'i');
    const m = re.exec(fragment);
    if (!m) return null;
    try {
      const parsed = JSON.parse(m[1]);
      return (parsed && typeof parsed === 'object') ? parsed : null;
    } catch (e) {
      return null;
    }
  }

  /**
   * 把一个指令片段解析成规范动作。
   * @returns {{action:string, [k:string]:any}|null}
   */
  function parseFragment(fragment) {
    if (!fragment) return null;

    // 形态 ①: 整段就是合法 JSON → 直接用
    let obj = null;
    const trimmed = String(fragment).trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try { obj = JSON.parse(trimmed); } catch (e) { obj = null; }
    }
    // 形态 ①-b: JSON 外面还包着别的东西 → 从片段里抠出 {...}
    if (!obj) {
      const m = trimmed.match(/\{[\s\S]*\}/);
      if (m) {
        try { obj = JSON.parse(m[0]); } catch (e) { obj = null; }
      }
    }

    let action = '';
    let furnitureId = '';
    let interaction = '';
    let text = '';
    let doorId = '';
    let roomId = '';
    let target = null;
    let x = null;
    let y = null;

    if (obj) {
      action = cleanValue(obj.action || '');
      furnitureId = cleanValue(obj.furniture_id || obj.furnitureId || '');
      interaction = cleanValue(obj.interaction || '');
      text = cleanValue(obj.text || obj.say || obj.content || '');
      doorId = cleanValue(obj.door_id || obj.doorId || '');
      roomId = cleanValue(obj.room_id || obj.roomId || '');
      target = (obj.target && typeof obj.target === 'object') ? obj.target : null;
      if (Number.isFinite(Number(obj.x))) x = Number(obj.x);
      if (Number.isFinite(Number(obj.y))) y = Number(obj.y);
    }

    // 形态 ②: Python 元组 / key=value 散着写 → 正则抠
    if (!action) action = pickField(fragment, ['action', 'act']);
    if (!furnitureId) furnitureId = pickField(fragment, ['furniture_id', 'furnitureId', 'furniture']);
    if (!interaction) interaction = pickField(fragment, ['interaction', 'interact']);
    if (!text) text = pickField(fragment, ['text', 'say', 'content', 'message']);
    if (!doorId) doorId = pickField(fragment, ['door_id', 'doorId', 'door']);
    if (!roomId) roomId = pickField(fragment, ['room_id', 'roomId', 'room']);
    if (!target) target = pickJsonObject(fragment, 'target');
    if (x == null) x = pickNumber(fragment, ['x']);
    if (y == null) y = pickNumber(fragment, ['y']);

    // action 归一
    var rawAction = String(action || '').trim();
    action = rawAction;
    const lower = rawAction.toLowerCase();
    if (VALID_ACTIONS.indexOf(lower) >= 0) action = lower;
    else if (ACTION_ALIASES[rawAction]) action = ACTION_ALIASES[rawAction];
    else if (ACTION_ALIASES[lower]) action = ACTION_ALIASES[lower];
    else action = '';

    // 🔴 2026-12-14: 模型有时直接把房间名写进 action (action='去客厅' / '客厅')
    //   → 认出房间名就当成「进那间房」(认不出就还是空, 照旧丢掉)。
    if (!action) {
      var roomFromAction = roomIdFromText(rawAction);
      if (roomFromAction) {
        action = 'enter';
        if (!roomId) roomId = roomFromAction;
      }
    }

    if (!action) return null;

    // 各 action 补齐必需参数
    if (action === 'move') {
      if (!target) {
        if (furnitureId) target = { kind: 'furniture', furniture_id: furnitureId };
        else if (x != null && y != null) target = { kind: 'tile', x: x, y: y };
        else return null;
      }
      // target 里可能是 snake_case 的家具 id
      if (target.kind === 'furniture' && !target.furniture_id) {
        target.furniture_id = furnitureId || target.furnitureId || '';
      }
      if (!target.furniture_id && target.kind !== 'furniture' && target.kind !== 'character' && target.kind !== 'tile') {
        return null;
      }
      return { action: 'move', target: target };
    }

    if (action === 'use') {
      if (!furnitureId) return null;
      return { action: 'use', furnitureId: furnitureId, interaction: interaction || '' };
    }

    if (action === 'say') {
      if (!text) return null;
      return { action: 'say', text: text };
    }

    if (action === 'enter') {
      // 🔴 2026-12-14: 以前「没 door_id 就整条丢掉」——
      //   AI 说「去客厅」时最自然的写法恰恰是给房间名 (room_id), 不是门 id;
      //   于是整条指令被丢掉, AI 只剩一张嘴说「我出去了」, 人纹丝不动。
      //   → 现在: 有 room_id 也认, 沙盒那边按目标房间在当前房间里反查那扇门。
      var normRoom = roomIdFromText(roomId);
      if (!doorId) {
        if (!normRoom) return null;
        return { action: 'enter', doorId: '', roomId: normRoom };
      }
      return { action: 'enter', doorId: doorId, roomId: normRoom };
    }

    if (action === 'stop') {
      return { action: 'stop' };
    }

    return null;
  }

  /** 剥完指令片段后的文本收拾。 */
  function tidyText(text) {
    return String(text == null ? '' : text)
      .replace(/[ \t　]+/g, ' ')
      .replace(/([，。！？、；：…）】」』”’])\s+/g, '$1')
      .replace(/\s+([，。！？、；：])/g, '$1')
      .replace(/[ \t　]+$/gm, '')
      .trim();
  }

  // ---------------------------------------------------------------- 对外接口

  /**
   * 从一段文本里把 room_action 指令提出来, 同时把原文剥干净。
   *
   * @param {string} text
   * @returns {{actions: Array, text: string}}
   *          actions 是认得出的动作; text 是剥掉指令片段之后的干净文本。
   */
  function extract(text) {
    const raw = String(text == null ? '' : text);
    if (!raw) return { actions: [], text: '' };
    if (raw.toLowerCase().indexOf('room_action') < 0) {
      return { actions: [], text: raw };
    }

    const spans = findDirectiveSpans(raw);
    if (!spans.length) return { actions: [], text: raw };

    const actions = [];
    let out = raw;

    // 从后往前剥 —— 前面的偏移才不会影响后面的位置
    for (let i = spans.length - 1; i >= 0; i--) {
      const sp = spans[i];
      const parsed = parseFragment(sp.text);
      if (parsed) {
        actions.unshift(parsed);
      } else {
        // 认不出 → 不执行, 但照样剥掉 (指令文字不该露给用户)
        console.warn('[小屋指令] 认不出 action, 已剥除但未执行:', sp.text);
      }
      out = out.slice(0, sp.start) + out.slice(sp.end);
    }

    return { actions: actions, text: tidyText(out) };
  }

  /** 只剥不解析 —— 落库层兜底。 */
  function strip(text) {
    return extract(text).text;
  }

  const api = {
    extract: extract,
    strip: strip,
    findDirectiveSpans: findDirectiveSpans,
    parseFragment: parseFragment,
    roomIdFromText: roomIdFromText,
    ROOM_ALIASES: ROOM_ALIASES,
    VALID_ACTIONS: VALID_ACTIONS,
    ACTION_ALIASES: ACTION_ALIASES
  };

  if (typeof window !== 'undefined') {
    window.RoomActionDirective = api;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})();
