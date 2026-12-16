// ============================================================
// tests/floating-ball-pool-toggle.test.cjs
// 悬浮球「谷歌直连轮询」开关 (2026-12-16)
//
// 跑法: node tests/floating-ball-pool-toggle.test.cjs
//
// 【背景】(2026-12-16)
//   用户原话: 「我现在谷歌直连轮询时能用时不能用, 有时候想试试能不能用,
//   完了不能用又返回设置去关掉, 你帮我在悬浮球里加一个直连轮询的开关」
//   → 以前试不中就得跑去【设置页】翻「启用 Key 池」那个开关, 用完再回主页面。
//     现在悬浮球菜单里点一下就能开/关。
//
// 【本测试守着什么】
//   ① setEnabled() 真跑: 存配置 + 同步设置页复选框 + 重画面板
//   ② setEnabled() 不许把池成员的勾选/模型/超时弄丢 (只改 enabled)
//   ③ 开关一变, 主槽位下一次解析立刻换渠道 (不用刷新页面)
//   ④ 宿主悬浮球: 菜单有这一项 + 文案跟着状态走 + 点一下就翻面
//   ⑤ 沙盒悬浮球: 菜单有同一项 + 就地转发给宿主 (不退出影院/读书屋)
//   ⑥ 三个沙盒宿主都接住了这个转发, 且影院/读书屋会作废主 API 配置缓存
//   ⑦ 版本链: ?v= 都 bump 了 + sw.js CACHE_VERSION 也 bump 了
// ============================================================

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const POOL_PATH = path.join(ROOT, 'modules', 'gemini-key-pool.js');
const BALL_PATH = path.join(ROOT, 'modules', 'floating-ball.js');
const COMPANION_PATH = path.join(ROOT, 'modules', 'companion-layer.js');

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const KEY_A = 'AIzaTESTAAAA0000000000000000AAAAAA';

let passed = 0;
let failed = 0;
function ok(name, detail) {
  passed++;
  console.log('  [PASS] ' + name + (detail ? '  ' + detail : ''));
}
function fail(name, detail) {
  failed++;
  console.log('  [FAIL] ' + name + (detail ? '  ' + detail : ''));
}
function check(name, cond, detail) {
  if (cond) ok(name, detail);
  else fail(name, detail);
}
function section(title) {
  console.log('\n== ' + title + ' ==');
}

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

// ============================================================
// 沙箱零件
// ============================================================
function makeLocalStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    clear: () => map.clear(),
    _map: map,
  };
}

/** 跑真的 gemini-key-pool.js, 但给它一个能看见的 #gemini-pool-enabled 复选框 */
function makePoolSandbox(opts) {
  const options = opts || {};
  const storage = makeLocalStorage();
  const presets = new Map(options.presets || []);
  const panelRefreshed = { count: 0 };
  const checkbox = {
    id: 'gemini-pool-enabled',
    checked: false,
    addEventListener: () => { },
    removeEventListener: () => { },
  };

  const db = {
    apiPresets: {
      async get(id) { return presets.get(Number(id)); },
      async toArray() { return Array.from(presets.values()); },
    },
    apiConfig: { async get() { return undefined; }, async put() { } },
    globalSettings: { async get() { return undefined; }, async put() { } },
  };

  const sandbox = {
    console: console,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    Date: Date, JSON: JSON, Math: Math, Promise: Promise,
    Number: Number, String: String, Object: Object, Array: Array,
    Set: Set, Map: Map, RegExp: RegExp, Error: Error,
    parseInt: parseInt, parseFloat: parseFloat, isNaN: isNaN,
    AbortController: AbortController,
    localStorage: storage,
    fetch: async () => { throw new Error('这个用例不该发请求'); },
    document: {
      readyState: 'complete',
      addEventListener: () => { },
      // 只有那个复选框存在, 别的都返回 null (面板元素不存在 → UI.refresh() 自己跳过)
      getElementById: (id) => (id === 'gemini-pool-enabled' ? checkbox : null),
      createElement: () => ({ value: '', textContent: '', appendChild() { }, options: [] }),
    },
    state: { apiConfig: {}, globalSettings: {} },
    db: db,
  };
  sandbox.window = sandbox;
  sandbox.global = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(POOL_PATH, 'utf8'), sandbox, { filename: 'gemini-key-pool.js' });
  return { sandbox, storage, checkbox, panelRefreshed, presets };
}

/** 从 floating-ball.js 里原样抠出这几个函数来跑 */
function extractFunctions(src, names) {
  const out = [];
  for (const name of names) {
    const start = src.indexOf('function ' + name + '(');
    if (start < 0) throw new Error('floating-ball.js 里找不到 ' + name);
    const open = src.indexOf('{', start);
    let depth = 0, end = -1;
    for (let i = open; i < src.length; i++) {
      const ch = src[i];
      if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
    }
    if (end < 0) throw new Error('抠 ' + name + ' 时括号没配平');
    out.push(src.slice(start, end));
  }
  return out.join('\n\n');
}

// ============================================================
(async function () {

  // ================================================================
  section('① setEnabled() 真跑: 存配置 + 同步设置页复选框');
  // ================================================================
  {
    const { sandbox, storage, checkbox } = makePoolSandbox();
    const pool = sandbox.window.GeminiKeyPool;

    check('setEnabled 存在', typeof pool.setEnabled === 'function');

    // 先摆好池成员, 再开关 —— 开关不许把别的东西弄丢
    pool.saveConfig({
      enabled: false,
      presetIds: [1, 2],
      model: 'gemini-2.5-pro',
      attemptTimeoutMs: 12345,
    });

    const res = await pool.setEnabled(true);
    check('setEnabled(true) 返回 ok', !!(res && res.ok), JSON.stringify(res));
    check('setEnabled(true) 返回 enabled=true', !!(res && res.enabled));
    check('setEnabled(true) 返回池成员数', res && res.poolSize === 2, 'poolSize=' + (res && res.poolSize));

    const cfg = pool.loadConfig();
    check('localStorage 里 enabled=true', cfg.enabled === true);
    check('池成员没被开关弄丢', cfg.presetIds.length === 2 && cfg.presetIds[0] === 1 && cfg.presetIds[1] === 2,
      JSON.stringify(cfg.presetIds));
    check('轮询模型没被开关弄丢', cfg.model === 'gemini-2.5-pro', cfg.model);
    check('超时设置没被开关弄丢', cfg.attemptTimeoutMs === 12345, String(cfg.attemptTimeoutMs));

    check('设置页复选框被同步成勾上', checkbox.checked === true);

    // 关掉
    const res2 = await pool.setEnabled(false);
    check('setEnabled(false) 返回 enabled=false', !!(res2 && res2.enabled === false));
    check('localStorage 里 enabled=false', pool.loadConfig().enabled === false);
    check('设置页复选框被同步成取消', checkbox.checked === false);
    check('关掉后池成员还在', pool.loadConfig().presetIds.length === 2);
  }

  // ================================================================
  section('② 开关一变, 主槽位下一次解析立刻换渠道 (不用刷新页面)');
  // ================================================================
  {
    const presets = new Map([
      [1, { id: 1, name: '谷歌A', proxyUrl: GEMINI_BASE, apiKey: KEY_A, defaultModel: 'gemini-2.5-flash' }],
    ]);
    const { sandbox } = makePoolSandbox({ presets });

    // 先配好池成员 (不启用)
    sandbox.window.GeminiKeyPool.saveConfig({ enabled: false, presetIds: [1] });

    // 池关着 → 主槽位拿不到池的 Key
    const offOverride = await sandbox.window.GeminiKeyPool.getSlotKeyOverride({ slot: 'main' });
    check('池关着时主槽位不接管', offOverride === null, JSON.stringify(offOverride));

    // 打开 → 同一个页面里, 下一次解析就拿到池的 Key
    await sandbox.window.GeminiKeyPool.setEnabled(true);
    const onOverride = await sandbox.window.GeminiKeyPool.getSlotKeyOverride({ slot: 'main' });
    check('打开后主槽位立刻接管 (没刷新页面)', !!(onOverride && onOverride.key === KEY_A),
      onOverride ? 'key=' + onOverride.key : 'null');
    check('打开后主槽位被强制成谷歌直连地址', !!(onOverride && onOverride.forced === true));

    // 再关掉 → 立刻不接管
    await sandbox.window.GeminiKeyPool.setEnabled(false);
    const offAgain = await sandbox.window.GeminiKeyPool.getSlotKeyOverride({ slot: 'main' });
    check('关掉后主槽位立刻不接管', offAgain === null, JSON.stringify(offAgain));
  }

  // ================================================================
  section('③ 宿主悬浮球: 菜单有这一项 + 文案跟着状态走 + 点一下就翻面');
  // ================================================================
  {
    const src = read('modules/floating-ball.js');

    check('菜单里有「谷歌直连轮询」这一项',
      /data-action="toggle-gemini-pool"/.test(src));
    check('菜单项有状态标签 id',
      /id="fb-gemini-pool-label"/.test(src));

    // 真抠出那几个函数跑一遍
    const fns = extractFunctions(src, ['getGeminiPoolEnabled', 'refreshGeminiPoolLabel']);
    // ⚠️ getElementById 必须每次返回【同一个】对象 ——
    //   refreshGeminiPoolLabel() 往它身上写 textContent,
    //   每次 new 一个的话, 测试读到的就是个空壳。
    const labelEl = { id: 'fb-gemini-pool-label', textContent: '' };
    const sandbox = {
      console: console,
      window: null,
      document: {
        getElementById: (id) => (id === 'fb-gemini-pool-label' ? labelEl : null),
      },
      localStorage: makeLocalStorage(),
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(fns + '\nglobalThis.__g = getGeminiPoolEnabled; globalThis.__r = refreshGeminiPoolLabel;',
      sandbox, { filename: 'poolToggleFns.js' });

    // 池没开 → 读出来是 false
    check('池没开时 getGeminiPoolEnabled() = false', sandbox.__g() === false);

    // 塞一个开着的池配置 → 读出来是 true
    sandbox.localStorage.setItem('geminiKeyPoolV1', JSON.stringify({ enabled: true, presetIds: [1] }));
    check('池开着时 getGeminiPoolEnabled() = true', sandbox.__g() === true);

    // 文案跟着状态走
    sandbox.__r();
    check('开着时文案带「开」', /开/.test(labelEl.textContent), labelEl.textContent);

    sandbox.localStorage.setItem('geminiKeyPoolV1', JSON.stringify({ enabled: false, presetIds: [1] }));
    sandbox.__r();
    check('关着时文案带「关」', /关/.test(labelEl.textContent), labelEl.textContent);

    // ⚠️ 池模块没加载上时的兜底 (沙盒里就没有 gemini-key-pool.js)
    //    → 菜单文案也得读对状态, 不能一律显示「关」
    const bare = {
      console: console,
      window: null,
      document: {
        getElementById: (id) => (id === 'fb-gemini-pool-label'
          ? { id: id, textContent: '' }
          : null),
      },
      localStorage: makeLocalStorage(),
    };
    bare.window = bare;
    vm.createContext(bare);
    vm.runInContext(fns + '\nglobalThis.__g = getGeminiPoolEnabled;', bare, { filename: 'bare.js' });
    bare.localStorage.setItem('geminiKeyPoolV1', JSON.stringify({ enabled: true, presetIds: [1] }));
    check('池模块没加载时也能从 localStorage 读出「开着」', bare.__g() === true);

    // 导出了给沙盒用的两个接口
    check('window.FloatingBall 导出了 setGeminiPoolEnabled',
      /setGeminiPoolEnabled:\s*setGeminiPoolEnabled/.test(src));
    check('window.FloatingBall 导出了 getGeminiPoolEnabled',
      /getGeminiPoolEnabled:\s*getGeminiPoolEnabled/.test(src));

    // 菜单动作分发里真的有这一项
    check('handleMenuAction 里接了 toggle-gemini-pool',
      /case 'toggle-gemini-pool':/.test(src));
  }

  // ================================================================
  section('④ 沙盒悬浮球: 菜单有同一项 + 就地转发 (不退出影院/读书屋)');
  // ================================================================
  {
    const src = read('modules/companion-layer.js');

    check('沙盒菜单里有「谷歌直连轮询」这一项',
      /data-action="toggle-gemini-pool"/.test(src));
    check('沙盒菜单项有状态标签 id',
      /id="cx-ball-gemini-pool-label"/.test(src));

    // 关键: 不能走 notifyBallAction (那个会触发宿主 closeSandbox → 把影院收掉)
    const block = src.slice(src.indexOf("if (action === 'toggle-gemini-pool')"));
    const seg = block.slice(0, block.indexOf('return;') + 8);
    check('沙盒是【就地】处理, 没有转发 ballAction',
      /requestGeminiPoolToggle\(\)/.test(seg) && !/notifyBallAction/.test(seg));

    check('沙盒发的是 xx:toggleGeminiPool 消息',
      /S\.ns \+ ':toggleGeminiPool'/.test(src));

    // 沙盒读状态的 localStorage 键跟池模块一致
    check('沙盒读的 localStorage 键跟池模块一致',
      /POOL_CONFIG_KEY\s*=\s*'geminiKeyPoolV1'/.test(src) &&
      /CONFIG_KEY\s*=\s*'geminiKeyPoolV1'/.test(read('modules/gemini-key-pool.js')));

    check('沙盒接住了宿主的回执并刷菜单文案',
      /:geminiPoolToggled/.test(src) && /refreshGeminiPoolLabel\(\)/.test(src));

    // ⚠️ 2026-12-16 补: buildBallDom() 末尾必须刷一次标签。
    //   少了这一步: 用户先在设置页把池打开 → 再进影院 → 菜单还写着「关」
    //   → 用户以为没生效, 白点一下又把它关了 (跟开关本身一样坏)。
    const ballDomBody = (src.match(/function buildBallDom\(\)\s*\{([\s\S]*?)\n  \}/) || [])[1] || '';
    check('沙盒 buildBallDom() 建完菜单会刷一次标签',
      /refreshGeminiPoolLabel\(\)/.test(ballDomBody),
      ballDomBody ? '(已找到 buildBallDom)' : '(没抠到 buildBallDom)');

    // 初始文案就得带上状态, 别出现「有的页面带状态有的不带」
    check('沙盒菜单初始文案就带状态',
      /谷歌直连轮询 · 关/.test(src));
    check('宿主菜单初始文案就带状态',
      /谷歌直连轮询 · 关/.test(read('modules/floating-ball.js')));
  }

  // ================================================================
  section('⑤ 三个沙盒宿主都接住了转发');
  // ================================================================
  {
    const hosts = [
      ['modules/cinema-room.js', 'cinema'],
      ['modules/reading-room.js', 'reading'],
      ['modules/cove-walk-host.js', 'cove'],
    ];
    hosts.forEach(([rel, ns]) => {
      const src = read(rel);
      check(rel + ' 接住了 ' + ns + ':toggleGeminiPool',
        new RegExp(ns + ':toggleGeminiPool').test(src));
      check(rel + ' 认得 <ns>:geminiPoolToggled 回执',
        new RegExp(ns + ':geminiPoolToggled').test(src));
    });

    // ⚠️ 影院/读书屋必须作废主 API 配置缓存 —— 池开关会改地址和模型
    const cinema = read('modules/cinema-room.js');
    const cinemaFn = cinema.slice(cinema.indexOf('function handleCinemaToggleGeminiPool'));
    check('影院: 切换后作废 _mainApiCfg 并重推配置',
      /_mainApiCfg = null/.test(cinemaFn) && /pushMainApiConfig\(\)/.test(cinemaFn));

    const reading = read('modules/reading-room.js');
    const readingFn = reading.slice(reading.indexOf('function handleReadingToggleGeminiPool'));
    check('读书屋: 切换后作废 _apiCfg 并重推配置',
      /_apiCfg = null/.test(readingFn) && /pushApiConfig\(\)/.test(readingFn));

    // 云中漫步每次发问都现解析 → 不用重推 (但也不能瞎清缓存)
    const cove = read('modules/cove-walk-host.js');
    const coveFn = cove.slice(cove.indexOf('function handleCoveToggleGeminiPool'));
    check('云中漫步: 就地切换 (每次发问现解析, 不用重推)',
      /setGeminiPoolEnabled/.test(coveFn) && !/pushMainApiConfig/.test(coveFn));
  }

  // ================================================================
  section('⑥ 版本链: ?v= 都 bump 了 + sw.js CACHE_VERSION 也 bump 了');
  // ================================================================
  {
    const idx = read('index.html');
    check('index.html: floating-ball.js ?v= ≥ 0.0.44',
      /modules\/floating-ball\.js\?v=0\.0\.4[4-9]/.test(idx));
    check('index.html: gemini-key-pool.js ?v= ≥ 0.2.2',
      /modules\/gemini-key-pool\.js\?v=0\.2\.[2-9]/.test(idx));
    check('index.html: cinema-room.js ?v= ≥ 0.35.8',
      /modules\/cinema-room\.js\?v=0\.35\.[8-9]/.test(idx));
    check('index.html: reading-room.js ?v= ≥ 0.1.13',
      /modules\/reading-room\.js\?v=0\.1\.1[3-9]/.test(idx));
    check('index.html: cove-walk-host.js ?v= ≥ 0.1.14',
      /modules\/cove-walk-host\.js\?v=0\.1\.1[4-9]/.test(idx));

    // 三个沙盒页都要 bump companion-layer
    ['cinema-sandbox/index.html', 'reading-sandbox/index.html', 'cove-sandbox/index.html'].forEach(rel => {
      check(rel + ': companion-layer.js ?v= ≥ 0.2.1',
        /companion-layer\.js\?v=0\.2\.[1-9]/.test(read(rel)));
    });
    check('cinema-sandbox/index.html: cinema-room.js ?v= ≥ 0.35.8',
      /cinema-room\.js\?v=0\.35\.[8-9]/.test(read('cinema-sandbox/index.html')));

    // ⚠️ index.html 自己不带 ?v=, SW 对它是 cache-first → CACHE_VERSION 必须 bump
    const sw = read('sw.js');
    const m = sw.match(/const CACHE_VERSION = 'v([\d.]+)'/);
    check('sw.js 里有 CACHE_VERSION', !!m, m ? m[0] : '');
    if (m) {
      const parts = m[1].split('.').map(Number);
      const cur = parts[0] * 100000 + parts[1] * 1000 + parts[2];
      check('CACHE_VERSION 已 bump 到 ≥ v0.2.246.0', cur >= 246, m[1]);
    }
  }

  // ================================================================
  section('⑦ 没把别的东西改坏: 池的核心语义一字未动');
  // ================================================================
  {
    const src = read('modules/gemini-key-pool.js');
    check('池仍然只管主槽位 (其它槽位 return null)',
      /其它槽位（副 API \/ 后台 \/ 识图 \/ 情侣空间）/.test(src));
    check('池的总开关默认值还是 false', /enabled: false,\s*\/\/ 总开关/.test(src));
  }

  console.log('\n========================================');
  console.log(` 通过 ${passed} / 失败 ${failed}`);
  console.log('========================================');
  if (failed > 0) process.exit(1);
})();
