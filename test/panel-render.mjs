// 面板渲染冒烟测试：用极简 React 替身把 client.js 里的 Panel 真渲染一遍，
// 作用是抓「面板一点就白屏」那类错误（未定义变量、hooks 用错、字段名写错）。
// 运行：node test/panel-render.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const source = fs.readFileSync(path.join(root, 'client.js'), 'utf8');

// ── 极简 React 替身 ───────────────────────────────────────────────────
let hooks = [];
let hookIndex = 0;
let dirty = false;
let effects = [];

function cell(i, init) {
  if (hooks[i] === undefined) hooks[i] = init;
  return hooks[i];
}

const React = {
  Fragment: Symbol('Fragment'),
  Component: class Component {
    constructor(props) {
      this.props = props || {};
      this.state = {};
    }

    setState(patch) {
      const next = typeof patch === 'function' ? patch(this.state) : patch;
      this.state = { ...this.state, ...next };
    }
  },
  createElement(type, props, ...children) {
    const flat = [];
    const push = (c) => {
      if (Array.isArray(c)) c.forEach(push);
      else if (c !== null && c !== undefined && c !== false && c !== true) flat.push(c);
    };
    children.forEach(push);
    return { type, props: props || {}, children: flat };
  },
  createContext: (v) => ({ Provider: 'Provider', Consumer: 'Consumer', value: v }),
  useState(init) {
    const i = hookIndex++;
    const cur = cell(i, typeof init === 'function' ? init() : init);
    const set = (next) => {
      const value = typeof next === 'function' ? next(hooks[i]) : next;
      if (value !== hooks[i]) {
        hooks[i] = value;
        dirty = true;
      }
    };
    return [cur, set];
  },
  useRef(init) {
    const i = hookIndex++;
    return cell(i, { current: init });
  },
  useMemo(fn) {
    hookIndex += 1;
    return fn();
  },
  useCallback(fn) {
    hookIndex += 1;
    return fn;
  },
  useEffect(fn) {
    hookIndex += 1;
    effects.push(fn);
  },
  useLayoutEffect(fn) {
    hookIndex += 1;
    effects.push(fn);
  },
  useSyncExternalStore(_sub, getSnapshot) {
    hookIndex += 1;
    return getSnapshot();
  },
};
React.default = React;

// ── 浏览器环境替身 ───────────────────────────────────────────────────
const snapshot = {
  ok: true,
  self: { id: 'm-test', name: '本机测试机', port: 19390, platform: 'win32', secret: false },
  hosts: [
    { id: 'h-1', name: '实验室台式机', host: '192.168.1.20', port: 19390, saved: true, online: true, busy: 0, note: '', lastSeenAt: '2026-11-19T15:00:00.000Z' },
    { id: 'h-2', name: '家里小主机', host: '192.168.1.21', port: 19390, saved: true, online: false, busy: 0, note: '晚上不开机', lastSeenAt: '' },
  ],
  // 收起的机器：面板里有一段 map，曾经因为把回调参数命名成 h 而把 createElement 遮住、
  // 整页报「h is not a function」。这里必须留一台，让那段渲染真的跑一遍。
  hiddenHosts: [
    { host: '10.0.0.9', port: 19390, name: '扫描到的陌生机' },
  ],
  jobs: [
    {
      id: 'job-1', label: '整理文献表格', peer: { id: 'm-2', name: '实验室台式机', host: '192.168.1.20', port: 19390 },
      state: 'running', phase: '传输文件 2.1 MB / 4.0 MB', percent: 52, indeterminate: false,
      bytesTotal: 4000000, bytesSent: 2100000, filesTotal: 3, filesDone: 2,
      artifactsTotal: 0, artifactsDone: 0, speedBps: 1250000, etaSeconds: 2,
      startedAt: '2026-11-19T15:58:00.000Z', endedAt: '', answer: '', error: '', outDir: '', sessionId: 'session-aaa',
    },
    {
      id: 'job-2', label: '算个总数', peer: { id: 'm-2', name: '实验室台式机', host: '192.168.1.20', port: 19390 },
      state: 'done', phase: '完成', percent: 100, indeterminate: false,
      bytesTotal: 0, bytesSent: 0, filesTotal: 0, filesDone: 0,
      artifactsTotal: 1, artifactsDone: 1, speedBps: 0, etaSeconds: null,
      startedAt: '2026-11-19T15:40:00.000Z', endedAt: '2026-11-19T15:41:02.000Z',
      answer: '总数=44935', error: '', outDir: 'C:\\Users\\me\\.dsh\\dsh-lan\\out\\算个总数-abc12345', sessionId: 'session-aaa',
    },
  ],
  settings: {
    name: '本机测试机', secret: '未设置', hasSecret: false, port: 19390, panelPort: 20390,
    agentPreset: 'standard', defaultTimeoutMinutes: 30, maxConcurrentJobs: 2, autoFocusPanel: true,
    workDir: 'D:\\lan-work\\jobs', workDirCustom: 'D:\\lan-work', workDirDefault: 'C:\\Users\\me\\.dsh\\dsh-lan\\jobs',
    workerWorkspaceName: '被控端工作', workerApproval: 'never', workerPreset: '',
    presets: { defaultPreset: 'workspace-write', options: [ { value: 'workspace-write', name: 'workspace-write', description: '', sandbox: 'workspace-write', approval: 'ask' }, { value: 'danger-full-access', name: 'danger-full-access', description: '', sandbox: 'danger-full-access', approval: 'never' } ] },
    progressIntervalSeconds: 45,
  },
  security: {
    mode: 'approve',
    modeTitle: '需要我确认（默认，最安全）',
    pairCode: '246813',
    showCode: false,
    hasSecret: false,
    pending: [{ id: 'r-abc12345', name: '客座笔记本', addr: '192.168.1.99', peerId: 'm-guest', at: '2026-11-19T16:00:00.000Z', count: 2 }],
    trusted: [{ id: 'm-lab', name: '实验室台式机', addr: '192.168.1.20', addedAt: '2026-11-19T15:00:00.000Z', lastSeenAt: '2026-11-19T16:00:00.000Z' }],
  },
  updatedAt: '2026-11-19T16:00:00.000Z',
};

const styles = new Map();
const doc = {
  head: { appendChild(el) { styles.set(el.id, el.textContent); } },
  getElementById: (id) => (styles.has(id) ? { id, remove: () => styles.delete(id) } : null),
  createElement: (tag) => {
    const el = { tag, id: '', textContent: '' };
    Object.defineProperty(el, 'id', { set(v) { el._id = v; }, get() { return el._id; } });
    return el;
  },
};

const calls = [];
async function fetchStub(url, init) {
  const u = String(url);
  const path = u.split('?')[0].split('/dsh-lan/')[1] || '';
  let payload = null;
  try { payload = init && init.body ? JSON.parse(init.body) : null; } catch { payload = null; }
  calls.push({ url: u, path, body: payload, method: (init && init.method) || 'GET' });
  let body = { ok: true };
  if (u.endsWith('/state')) body = snapshot;
  else if (u.includes('/sync')) body = { ok: true, synced: 0, ...snapshot };
  else if (u.includes('/job?')) body = { ok: true, job: snapshot.jobs[0], detail: {} };
  else if (u.includes('/scan')) body = { ok: true, found: 1, hosts: snapshot.hosts, message: '发现 1 台' };
  else if (u.includes('/hosts')) body = { ok: true, hosts: snapshot.hosts, message: '已添加' };
  else if (u.includes('/dispatch')) body = { ok: true, kind: 'job', jobId: 'job-1', peer: snapshot.hosts[0], message: '已开始派发' };
  else if (u.includes('/config')) body = { ok: true, settings: snapshot.settings, message: '已保存' };
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
}

class FakeXHR {
  constructor() {
    this.upload = {};
    this.headers = {};
    this.status = 200;
    this.responseText = JSON.stringify({ ok: true, path: 'C:\\tmp\\x.txt', name: 'x.txt', size: 10 });
  }
  open() {}
  setRequestHeader(k, v) { this.headers[k] = v; }
  send() {
    if (this.upload.onprogress) this.upload.onprogress({ lengthComputable: true, loaded: 5, total: 10 });
    setTimeout(() => this.onload && this.onload(), 0);
  }
}

let factory = null;
const g = globalThis;
g.window = {
  __ModuleLoader__: { load(mod) { factory = mod.factory; } },
  addEventListener() {},
  removeEventListener() {},
  location: { origin: 'http://127.0.0.1:8912' },
};
g.document = doc;
g.React = React;
g.fetch = fetchStub;
g.XMLHttpRequest = FakeXHR;

// ── 载入 client.js ────────────────────────────────────────────────────
const wrapper = new Function('window', 'document', 'React', 'fetch', 'XMLHttpRequest', 'navigator', source);
wrapper(g.window, doc, React, fetchStub, FakeXHR, g.navigator);
if (!factory) throw new Error('client.js 没有调用 window.__ModuleLoader__.load');
const api = factory((name) => {
  if (name === 'react') return React;
  throw new Error(`未知依赖 ${name}`);
});

const registered = [];
const fakeCtx = {
  effect(fn) {
    const disposer = fn();
    return () => { if (typeof disposer === 'function') disposer(); };
  },
  slots: {
    inject(slotName, factoryFn) {
      const dispose = factoryFn();
      return () => { if (typeof dispose === 'function') dispose(); };
    },
    register(cfg, Component) {
      registered.push({ slot: cfg.name, key: cfg.key || cfg.id, Component, cfg });
      return () => {};
    },
  },
};
api.apply(fakeCtx);

const panelEntry = registered.find((r) => r.slot === 'main');
const iconEntry = registered.find((r) => r.slot === 'sidebar.panellist');
if (!panelEntry) throw new Error('没有注册 main 面板');
if (!iconEntry) throw new Error('没有注册 sidebar.panellist 图标');
if (panelEntry.key !== 'lan-bridge') throw new Error(`main key 应为 lan-bridge，实际 ${panelEntry.key}`);
if (!styles.get('dsh-lan-bridge-style')) throw new Error('样式没有注入');

// ── 渲染 ──────────────────────────────────────────────────────────────
// 把函数组件（和极简类组件）就地展开成真实节点树，这样 textOf 能读到文字。
function expand(node) {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node;
  const t = node.type;
  if (typeof t === 'function') {
    // createElement 把 children 放在 node.children，React 组件读的是 props.children。
    const props = { ...(node.props || {}) };
    if (node.children && node.children.length === 1) props.children = node.children[0];
    else if (node.children && node.children.length > 1) props.children = node.children;
    if (t.prototype && typeof t.prototype.render === 'function') {
      const inst = new t(props);
      inst.props = props;
      return expand(inst.render());
    }
    return expand(t(props));
  }
  return node;
}

function walk(node) {
  node = expand(node);
  if (node === null || node === undefined || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(walk).join(' ');
  return (node.children || []).map(walk).join(' ');
}

// 每次从根开始取文本都要把 hook 游标归零，否则组件会从半截的 hook 下标起步、
// 读不到已经加载好的 state（表现为界面永远停在「正在读取状态…」）。
function textOf(node) {
  hookIndex = 0;
  return walk(node);
}

async function render(times = 6) {
  let out = null;
  for (let i = 0; i < times; i += 1) {
    hookIndex = 0;
    dirty = false;
    effects = [];
    out = panelEntry.Component({});
    textOf(out);
    for (const fn of effects) {
      const r = fn();
      if (typeof r === 'function') { /* 清理函数先不管 */ }
    }
    // 等 refresh 的 await 链跑完
    await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 20));
  }
  return out;
}

await render(7);
// 最后再渲染一次：前几轮渲染完才拿到 /state，这一轮才是真实界面。
const rendered = await render(1);
const text = textOf(rendered);
const must = ['局域网', '派活', '任务', '主机'];
for (const word of must) {
  if (!text.includes(word)) throw new Error(`面板文本里没有「${word}」：${text.slice(0, 200)}`);
}
if (!text.includes('实验室台式机')) throw new Error(`主机下拉没渲染出来：${text.slice(0, 300)}`);
if (!calls.some((c) => c.url.endsWith('/state'))) throw new Error('没有请求 /state');

// 图标
const iconTree = iconEntry.Component({ size: 18, active: true });
if (!iconTree) throw new Error('图标组件没返回节点');

// 切页签：每一页都要真的渲染出内容
const tabIndex = hooks.findIndex((v) => v === 'dispatch');
if (tabIndex < 0) throw new Error('找不到页签状态');
// 授权 UI：待确认横幅、三种准入模式、配对码、允许/拒绝、收回授权
if (!text.includes('客座笔记本')) throw new Error(`待确认横幅没渲染：「有电脑请求让本机干活」应在顶部：${text.slice(0, 300)}`);
hooks[tabIndex] = 'hosts';
// 主机页现在分两半：安全卡片在工作区（本机当被控）那一侧
const roleIdx = hooks.findIndex((v) => v === 'master');
if (roleIdx < 0) throw new Error('找不到主机页两半页签的状态');
hooks[roleIdx] = 'worker';
const secBody = textOf(await render(2));
const secMust = ['谁能让我干活', '需要我确认', '完全放行', '配对码', '允许', '拒绝', '收回授权', '客座笔记本'];
for (const n of secMust) {
  if (!secBody.includes(n)) throw new Error(`授权卡片缺少「${n}」：${secBody.replace(/\s+/g, ' ').slice(0, 320)}`);
}
// 被控侧的工作文件夹与播报频率
const workerMust = ['被控时任务文件放这里', 'D:\\lan-work', '本机设置', '保存', '被控权限模式', '自动审查（默认）', '每一步都要我确认', '被控端工作', '被控任务权限预设（沙箱）', '跟随本机默认', 'danger-full-access（完全放行）', 'workspace-write'];
for (const n of workerMust) {
  if (!secBody.includes(n)) throw new Error(`被控页缺少「${n}」：${secBody.replace(/\s+/g, ' ').slice(0, 360)}`);
}
hooks[roleIdx] = 'master';
const masterBody = textOf(await render(2));
const masterMust = ['本机当主控', '添加工作主机', '每隔多少秒往对话里报一次对方进度'];
for (const n of masterMust) {
  if (!masterBody.includes(n)) throw new Error(`主控页缺少「${n}」：${masterBody.replace(/\s+/g, ' ').slice(0, 360)}`);
}

hooks[tabIndex] = 'dispatch';
const tabTexts2 = textOf(await render(2));
if (!tabTexts2.includes('派发任务')) throw new Error('回到派活页失败');

const tabs = [
  ['jobs', ['整理文献表格', '算个总数', '看结论']],
  ['hosts', ['添加工作主机', '扫描局域网', '已收起的机器（1）', '扫描到的陌生机', '恢复显示', '本机当被控']],
  ['dispatch', ['派发任务']],
];
let tabTexts = '';
for (const [t, needles] of tabs) {
  hooks[tabIndex] = t;
  const tree = await render(2);
  const body = textOf(tree);
  tabTexts = body;
  for (const n of needles) {
    if (!body.includes(n)) throw new Error(`页签 ${t} 缺少「${n}」：${body.replace(/\s+/g, ' ').slice(0, 240)}`);
  }
}
console.log(`接口调用 ${calls.length} 次；三个页签都渲染正常`);

// ── 对话头部的「远程任务」标签页 ────────────────────────────────────────
const viewEntry = registered.find((r) => r.slot === 'conversation.view');
if (!viewEntry) throw new Error('没有注册 conversation.view（对话头部那一排标签：对话/轨迹/上下文/编队）');
if (viewEntry.cfg.id !== 'lan-bridge-remote-tasks') throw new Error(`标签页 id 不对：${viewEntry.cfg.id}`);
if (viewEntry.cfg.order !== 40) throw new Error(`标签页 order 应为 40，实际 ${viewEntry.cfg.order}`);
const label = typeof viewEntry.cfg.label === 'function' ? viewEntry.cfg.label() : viewEntry.cfg.label;
if (label !== '远程任务') throw new Error(`标签页名字应为「远程任务」，实际 ${label}`);
if (registered.some((r) => r.slot === 'conversation.composer.dock')) throw new Error('不应该再注册输入框下面的小面板了');

const RemoteTasksViewComp = viewEntry.Component;

// 和 render() 一样：反复渲染 + 跑 effect，等 fetch 的 await 链落地
async function renderView(props, times = 4) {
  let out = null;
  for (let i = 0; i < times; i += 1) {
    hookIndex = 0;
    dirty = false;
    effects = [];
    out = RemoteTasksViewComp(props);
    textOf(out);
    for (const fn of effects) fn();
    await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 20));
  }
  return out;
}

// 1) 拿不到会话 id 时给一句提示，而不是空白（也绝不串到别的对话）
hooks.length = 0;
const noSessionText = textOf(await renderView({}, 1));
if (!noSessionText.includes('还没拿到这个对话的 id')) throw new Error(`没有会话 id 时的提示不对：${noSessionText.slice(0, 200)}`);

// 2) 有会话 id：只列出这个对话的两条，带进度、结论、结果目录
hooks.length = 0;
const mineText = textOf(await renderView({ sessionId: 'session-aaa' }));
for (const needle of ['远程任务', '整理文献表格', '算个总数', '远端执行中', '已完成', '总数=44935', '复制结果目录', '目标机：实验室台式机']) {
  if (!mineText.includes(needle)) throw new Error(`标签页缺少「${needle}」：${mineText.replace(/\s+/g, ' ').slice(0, 300)}`);
}

// 3) 别的对话：同一个面板，看到的是「还没派过活」
hooks.length = 0;
const otherText = textOf(await renderView({ sessionId: 'session-bbb' }));
if (!otherText.includes('这个对话还没派过活')) throw new Error(`别的对话不该看到别人的任务：${otherText.replace(/\s+/g, ' ').slice(0, 240)}`);
if (otherText.includes('整理文献表格')) throw new Error('任务串到别的对话去了');

// 4) 前缀写法也要认（session-aaa 与 aaa 是同一个会话）
hooks.length = 0;
const bareText = textOf(await renderView({ sessionId: 'aaa' }));
if (!bareText.includes('整理文献表格')) throw new Error(`裸 uuid 写法没匹配上：${bareText.replace(/\s+/g, ' ').slice(0, 240)}`);

// 5) 打开标签页时会去被控机拉一次（本机可能刚开机，远端早就跑完了）
const syncCalls = calls.filter((c) => c.path === 'sync');
if (!syncCalls.length) throw new Error('打开标签页时没有触发一次 sync');
if (!syncCalls.some((c) => c.body && c.body.sessionId === 'aaa')) throw new Error(`sync 带的 sessionId 不对：${JSON.stringify(syncCalls[0] && syncCalls[0].body)}`);
console.log('✅ 远程任务标签页：注册在 conversation.view、按对话隔离、打开就同步一次');

// ── 输出 ──────────────────────────────────────────────────────────────
console.log('✅ 面板渲染冒烟测试通过');
console.log(`   main 槽位 key=${panelEntry.key}，侧栏图标 id=${iconEntry.cfg.id ?? iconEntry.key} order=${iconEntry.cfg.order}`);
console.log(`   派活页文本：${text.replace(/\s+/g, ' ').slice(0, 160)}`);
console.log(`   主机页文本：${tabTexts.replace(/\s+/g, ' ').slice(0, 160)}`);

process.exit(0);

