// ============================================================
// tests/companion-room-command.test.cjs
// 「让他去哪」命令解析 —— 隔空喊话 (2026-12-17)
//
// 跑法: node tests/companion-room-command.test.cjs
//
// 【本测试守什么】
//   用户 2026-12-17 原话:
//     「我在客厅喊他从浴室出来，他能看见我的话……也不能从浴室出来，
//       不同房间看不见话就算了，但我想让我在客厅喊他从浴室出来，他能自己从浴室出来」
//
//   真因: 规则层是「先抓房名, 再看动词」——
//     「从浴室出来」→ 命中房名「浴室」+ 动词「出来」→ 判成【去浴室】
//     → 他本来就在浴室 → 原地不动 → 用户看到的现象就是「他出不来」。
//     房名在出口词【前面】时, 那个房是【来源】(他现在待的地方), 不是目的地。
//
//   守的规则:
//     ① 来源 vs 目的地: 「从X出来」「在X…出来」「离开X」「走出X」→ 出来找我
//     ② 目的地优先: 「从X出来到Y」→ 去 Y
//     ③ 老行为一个字没变: 「出来」「出去一下」→ 回客厅;
//        「去花园」「回卧室」「到书房」→ 去那间房
//     ④ 不是命令的句子仍然不是命令 (征询语气 / 陈述 / 问句)
//     ⑤ 不知道用户在哪间房时, 「出来找我」要能兜底到客厅, 不能整条丢掉
// ============================================================

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const P = (...p) => path.join(ROOT, ...p);
const read = (rel) => fs.readFileSync(P(...rel.split('/')), 'utf8');

let passed = 0;
let failed = 0;
const failedNames = [];
function ok(name, detail) {
  passed++;
  console.log('  [PASS] ' + name + (detail ? '  ' + detail : ''));
}
function fail(name, detail) {
  failed++;
  failedNames.push(name);
  console.log('  [FAIL] ' + name + (detail ? '  ' + detail : ''));
}
function check(name, cond, detail) {
  if (cond) ok(name, detail);
  else fail(name, detail);
}
function section(title) {
  console.log('\n== ' + title + ' ==');
}

// 从源码里抠出一个函数的完整源码 (按花括号配对)
function extractFunction(code, name) {
  const start = code.indexOf('function ' + name + '(');
  if (start < 0) return null;
  let depth = 0;
  let started = false;
  for (let i = start; i < code.length; i++) {
    const ch = code[i];
    if (ch === '{') { depth++; started = true; continue; }
    if (ch === '}') {
      depth--;
      if (started && depth === 0) return code.slice(start, i + 1);
    }
  }
  return null;
}

// 抠出一个 var 声明 (到分号为止)
function extractVar(code, name) {
  const re = new RegExp('var\\s+' + name + '\\s*=');
  const m = re.exec(code);
  if (!m) return null;
  const start = m.index;
  let depth = 0;
  for (let i = start; i < code.length; i++) {
    const ch = code[i];
    if (ch === '{' || ch === '[' || ch === '(') depth++;
    else if (ch === '}' || ch === ']' || ch === ')') depth--;
    else if (ch === ';' && depth === 0) return code.slice(start, i + 1);
  }
  return null;
}

const src = read('modules/room-host.js');

// ============================================================
// ① 把相关代码抠出来, 在沙盒里跑真实逻辑
// ============================================================
section('① 抠出解析器 (真实逻辑, 不是重写一遍)');

const pieces = [
  extractVar(src, 'ROOM_LABELS'),
  extractVar(src, 'COMPANION_ROOM_WORDS'),
  extractVar(src, 'COMPANION_GO_WORDS'),
  extractVar(src, 'COMPANION_EXIT_WORDS'),
  extractVar(src, 'COMPANION_SOURCE_PREFIX'),
  extractVar(src, 'COMPANION_SOURCE_SUFFIX'),
  extractVar(src, 'COMPANION_DEST_PREFIX'),
  extractFunction(src, 'findCompanionRoomWords'),
  extractFunction(src, 'recognizeCompanionCommand'),
  extractFunction(src, 'parseCompanionCommand'),
].filter(Boolean);

check('抠出了全部 10 段代码', pieces.length === 10, 'got ' + pieces.length);

const sb = { console, Object, Array, String, Math, JSON };
vm.createContext(sb);
vm.runInContext(pieces.join('\n'), sb, { filename: 'room-host-command' });

const recognize = sb.recognizeCompanionCommand;
const parse = sb.parseCompanionCommand;
check('recognizeCompanionCommand 能跑', typeof recognize === 'function');
check('parseCompanionCommand 能跑', typeof parse === 'function');

if (typeof recognize !== 'function') {
  console.log('\n通过 ' + passed + ' / 失败 ' + failed);
  process.exit(1);
}

// ============================================================
// ② 来源语义: 「从X出来」-> 出来找我
// ============================================================
section('② 「从X出来」= 出来找我 (老逻辑在这里判反了)');

const TO_OWNER = [
  '从浴室出来',
  '从卫生间出来',
  '从洗手间出来',
  '从厕所出来',
  '从卧室出来',
  '从书房出来',
  '从花园出来',
  '离开浴室',
  '走出浴室',
  '你在浴室干嘛呢，出来一下',
  '在浴室待着干嘛，出来',
  '别在浴室待着了，出来',
];
for (const t of TO_OWNER) {
  const r = recognize(t);
  check(
    '「' + t + '」→ 出来找我 (不是「去那间房」)',
    !!r && r.kind === 'enter' && r.toOwner === true && !r.roomId,
    JSON.stringify(r)
  );
}

// 老逻辑会把这些判成「去那间房」—— 现在必须不再是那样
for (const t of ['从浴室出来', '离开浴室', '走出浴室', '你在浴室干嘛呢，出来一下']) {
  const r = recognize(t);
  check('「' + t + '」不再被判成「去' + (r && r.roomId) + '」', !r || r.roomId !== 'bathroom', JSON.stringify(r));
}

// ============================================================
// ③ 目的地优先: 「从X出来到Y」-> 去 Y
// ============================================================
section('③ 出口词后面点了另一间房 -> 去那间房');

const DEST = [
  ['从浴室出来到客厅', 'home'],
  ['从浴室出来去客厅', 'home'],
  ['出来到书房', 'study'],
  ['出来去卧室', 'bedroom'],
];
for (const [t, want] of DEST) {
  const r = recognize(t);
  check('「' + t + '」→ 去 ' + want, !!r && r.roomId === want, JSON.stringify(r));
}

// ============================================================
// ④ 老行为一个字没变
// ============================================================
section('④ 没点名的「出来/出去」仍然回客厅; 「去X」仍然去X');

const UNCHANGED = [
  ['出来', 'home'],
  ['快出来', 'home'],
  ['出来一下', 'home'],
  ['出去', 'home'],
  ['出去一下', 'home'],
  ['去客厅', 'home'],
  ['回客厅', 'home'],
  ['去花园', 'garden'],
  ['回卧室', 'bedroom'],
  ['到书房', 'study'],
  ['去浴室', 'bathroom'],
  ['过来', null],
  ['到我这儿来', null],
];
for (const [t, want] of UNCHANGED) {
  const r = recognize(t);
  if (want === null) {
    check('「' + t + '」→ 出来找我', !!r && r.toOwner === true, JSON.stringify(r));
  } else {
    check('「' + t + '」→ ' + want, !!r && r.roomId === want, JSON.stringify(r));
  }
}

// ============================================================
// ⑤ 不是命令的句子仍然不是命令
// ============================================================
section('⑤ 不是命令的句子别乱动');

const NOT_COMMANDS = [
  '我们去花园玩吧好不好？',
  '你回卧室了',
  '你回卧室了吗？',
  '今天天气不错',
  '',
];
for (const t of NOT_COMMANDS) {
  const r = recognize(t);
  check('「' + t + '」→ 不认成命令', r === null, JSON.stringify(r));
}

// ============================================================
// ⑥ parseCompanionCommand: 补目标房间 + 兜底
// ============================================================
section('⑥ parseCompanionCommand (补目标房间 / 兜底)');

const stateHome = { characters: [{ id: 'owner', current_room: 'home' }] };
const stateBed = { characters: [{ id: 'owner', current_room: 'bedroom' }] };
const stateNone = { characters: [{ id: 'owner' }] };

const p1 = parse('过来', stateHome);
check('「过来」+ 我在客厅 → 去 home', !!p1 && p1.roomId === 'home', JSON.stringify(p1));

const p2 = parse('从浴室出来', stateHome);
check('「从浴室出来」+ 我在客厅 → 去 home', !!p2 && p2.roomId === 'home', JSON.stringify(p2));

const p3 = parse('从浴室出来', stateBed);
check('「从浴室出来」+ 我在卧室 → 去 bedroom (来找我)', !!p3 && p3.roomId === 'bedroom', JSON.stringify(p3));

const p4 = parse('从浴室出来', stateNone);
check('「从浴室出来」+ 不知道我在哪 → 兜底回客厅, 不整条丢掉', !!p4 && p4.roomId === 'home', JSON.stringify(p4));

const p5 = parse('过来', stateNone);
check('「过来」+ 不知道我在哪 → 还是不乱动 (老规矩)', p5 === null, JSON.stringify(p5));

const p6 = parse('从浴室出来', null);
check('「从浴室出来」+ 没有屋子状态 → 兜底回客厅', !!p6 && p6.roomId === 'home', JSON.stringify(p6));

// ============================================================
// ⑦ 接线: 外露的全局接口还在, 版本号已 bump
// ============================================================
section('⑦ 接线 (全局接口 / 版本号)');

check('global.gardenRoomRecognizeCompanionCommand 还在',
  /global\.gardenRoomRecognizeCompanionCommand\s*=\s*function/.test(src));
check('global.gardenRoomRunCompanionRule 还在',
  /global\.gardenRoomRunCompanionRule\s*=\s*function/.test(src));
check('parseCompanionCommand 里用了 fallbackRoomId',
  /fallbackRoomId/.test(src));

const idx = read('index.html');
const m = idx.match(/modules\/room-host\.js\?v=([0-9.]+)/);
check('index.html 里 room-host.js 的 ?v= 存在', !!m, m ? m[1] : '');
function verGE(actual, floor) {
  const a = String(actual || '').replace(/^v/, '').split('.').map(Number);
  const b = String(floor || '').replace(/^v/, '').split('.').map(Number);
  if (a.length !== b.length || a.some(n => !Number.isFinite(n))) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] > b[i]) return true;
    if (a[i] < b[i]) return false;
  }
  return true;
}
check('room-host.js 的 ?v= 已 bump (>= 0.4.9)', verGE(m && m[1], '0.4.9'), m ? m[1] : '');

const sw = read('sw.js');
const cm = sw.match(/const CACHE_VERSION = 'v([0-9.]+)'/);
check('sw.js 的 CACHE_VERSION 已 bump (>= v0.2.252.0)', verGE(cm && cm[1], '0.2.252.0'), cm ? cm[1] : '');

// ============================================================
console.log('\n================================');
console.log('通过 ' + passed + ' / 失败 ' + failed);
if (failedNames.length) console.log('失败项: ' + failedNames.join(' | '));
console.log('================================');
process.exit(failed > 0 ? 1 : 0);
