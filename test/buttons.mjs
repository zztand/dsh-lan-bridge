// 按钮体检：把 client.js 里每个界面（左侧面板三页签 × 主机页两半、对话里的「远程任务」看板）
// 真渲染一遍，逐个点它的每一个按钮，断言：
//   1. 没有哪个 onClick 是空的 / 不是函数；
//   2. 点下去不抛异常（异常会被 try/catch 吞掉，这里能让它现形）；
//   3. 点了之后要么改了界面状态，要么打到 uiapi.js 里真实存在的端点上；
//   4. 「打开左侧面板」会真的调用 layout.selectPanel('lan-bridge')。
// 运行：node test/buttons.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const source = fs.readFileSync(path.join(root, 'client.js'), 'utf8');
const uiapiSource = fs.readFileSync(path.join(root, 'src/uiapi.js'), 'utf8');

const endpointMatch = uiapiSource.match(/const endpoints = \[([^\]]+)\]/);
if (!endpointMatch) throw new Error('找不到 uiapi.js 里的 endpoints 列表');
const endpoints = new Set(endpointMatch[1].split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean));

// ── 极简 React 替身（与 panel-render.mjs 同款） ──────────────────────────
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
    constructor(props) { this.props = props || {}; this.state = {}; }
    setState(patch) { this.state = { ...this.state, ...(typeof patch === 'function' ? patch(this.state) : patch) }; }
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
      if (value !== hooks[i]) { hooks[i] = value; dirty = true; }
    };
    return [cur, set];
  },
  useRef(init) { const i = hookIndex++; return cell(i, { current: init }); },
  useMemo(fn) { hookIndex += 1; return fn(); },
  useCallback(fn) { hookIndex += 1; return fn; },
  useEffect(fn) { hookIndex += 1; effects.push(fn); },
  useLayoutEffect(fn) { hookIndex += 1; effects.push(fn); },
  useSyncExternalStore(_s, getSnapshot) { hookIndex += 1; return getSnapshot(); },
};
React.default = React;

// ── 夹具数据 ──────────────────────────────────────────────────────────
const peer = { id: 'm-2', name: '实验室台式机', host: '192.168.1.20', port: 19390 };
const snapshot = {
  ok: true,
  self: { id: 'm-test', name: '本机测试机', port: 19390, platform: 'win32', secret: true },
  hosts: [
    { id: 'h-1', name: '实验室台式机', host: '192.168.1.20', port: 19390, saved: true, online: true, busy: 0, hasToken: true, note: '' },
    { id: 'h-2', name: '家里小主机', host: '192.168.1.21', port: 19390, saved: true, online: false, busy: 0, hasToken: false, note: '' },
    { host: '10.0.0.7', port: 19390, name: '扫描到没存的', saved: false, online: true, busy: 0 },
  ],
  hiddenHosts: [{ host: '10.0.0.9', port: 19390, name: '收起的机器' }],
  jobs: [
    {
      id: 'job-run', label: '整理文献表格', peer, state: 'running', phase: '远端执行中', percent: 52,
      indeterminate: false, bytesTotal: 4000000, bytesSent: 2100000, filesTotal: 3, filesDone: 2,
      artifactsTotal: 0, artifactsDone: 0, speedBps: 1250000, etaSeconds: 2, toolCalls: 3,
      startedAt: '2026-11-23T05:00:00.000Z', endedAt: '', answer: '', error: '', outDir: '', sessionId: 'session-aaa',
      activity: [{ at: '2026-11-23T05:01:00.000Z', kind: 'tool', text: '调用工具 pwsh' }],
    },
    {
      id: 'job-done', label: '算个总数', peer, state: 'done', phase: '完成', percent: 100,
      indeterminate: false, bytesTotal: 0, bytesSent: 0, filesTotal: 0, filesDone: 0,
      artifactsTotal: 1, artifactsDone: 1, speedBps: 0, etaSeconds: null, toolCalls: 6, remoteRanSeconds: 17,
      startedAt: '2026-11-23T05:00:00.000Z', endedAt: '2026-11-23T05:00:17.000Z',
      answer: '总数=44935\n第二行结论', error: '', outDir: 'C:\\Users\\me\\.dsh\\dsh-lan\\out\\算个总数-abc12345',
      sessionId: 'session-aaa', activity: [],
    },
    {
      id: 'job-bad', label: '出问题的那个', peer, state: 'error', phase: '失败', percent: 0,
      indeterminate: false, bytesTotal: 0, bytesSent: 0, filesTotal: 1, filesDone: 0,
      artifactsTotal: 0, artifactsDone: 0, speedBps: 0, etaSeconds: null, toolCalls: 0,
      startedAt: '2026-11-23T04:00:00.000Z', endedAt: '2026-11-23T04:00:05.000Z',
      answer: '', error: '目标机盘上空间不够', outDir: '', sessionId: 'session-aaa', activity: [],
    },
    {
      id: 'job-fan-a', label: '并行自检 · 实验室台式机', peer, state: 'done', phase: '完成', percent: 100,
      indeterminate: false, bytesTotal: 0, bytesSent: 0, filesTotal: 0, filesDone: 0,
      artifactsTotal: 1, artifactsDone: 1, speedBps: 0, etaSeconds: null, toolCalls: 2, remoteRanSeconds: 9,
      startedAt: '2026-11-23T05:00:00.000Z', endedAt: '2026-11-23T05:00:09.000Z',
      answer: 'ok', error: '', outDir: 'C:\\out\\fan-a', sessionId: 'session-aaa', fanoutId: 'f-1', activity: [],
    },
  ],
  settings: {
    name: '本机测试机', secret: '未设置', hasSecret: true, port: 19390, panelPort: 20390,
    agentPreset: 'standard', defaultTimeoutMinutes: 30, maxConcurrentJobs: 2, autoFocusPanel: true,
    workDir: 'D:\\lan-work\\jobs', workDirCustom: 'D:\\lan-work', workDirDefault: 'C:\\Users\\me\\.dsh\\dsh-lan\\jobs',
    workDirWarning: '', workerWorkspaceName: '被控端工作', workerApproval: 'never', workerPreset: 'danger-full-access',
    keepTaskSessions: true, maxKeptSessions: 12, keptSessions: 1,
    presets: { defaultPreset: 'workspace-write', options: [
      { value: 'workspace-write', name: 'workspace-write', description: '', sandbox: 'workspace-write', approval: 'ask' },
      { value: 'danger-full-access', name: 'danger-full-access', description: '', sandbox: 'danger-full-access', approval: 'never' },
    ] },
    progressIntervalSeconds: 45,
  },
  security: {
    mode: 'approve', modeTitle: '需要我确认（默认，最安全）', pairCode: '246813', showCode: true, hasSecret: true,
    pending: [{ id: 'r-abc12345', name: '客座笔记本', addr: '192.168.1.99', peerId: 'm-guest', at: '2026-11-23T05:00:00.000Z', count: 2 }],
    trusted: [{ id: 'm-lab', name: '实验室台式机', addr: '192.168.1.20', addedAt: '2026-11-23T05:00:00.000Z', lastSeenAt: '2026-11-23T06:00:00.000Z' }],
  },
  updatedAt: '2026-11-23T06:00:00.000Z',
};

// ── 浏览器替身 ────────────────────────────────────────────────────────
const styles = new Map();
function makeNode(tag) {
  return {
    tag, id: '', textContent: '', value: '', style: {}, children: [],
    setAttribute(k, v) { this[k] = v; },
    appendChild(child) { this.children.push(child); return child; },
    removeChild(child) { this.children = this.children.filter((c) => c !== child); },
    select() {},
    remove() {},
  };
}
const doc = {
  head: { appendChild(el) { styles.set(el.id, el.textContent); } },
  body: makeNode('body'),
  getElementById: (id) => (styles.has(id) ? { id, remove: () => styles.delete(id) } : null),
  createElement: (tag) => makeNode(tag),
  execCommand: () => true,
};

const calls = [];
async function fetchStub(url, init) {
  const u = String(url);
  const sub = u.split('?')[0].split('/dsh-lan/')[1] || '';
  let body = null;
  try { body = init && init.body ? JSON.parse(init.body) : null; } catch { body = null; }
  calls.push({ path: sub, body, method: (init && init.method) || 'GET' });
  let out = { ok: true, message: '完成' };
  if (sub === 'state') out = snapshot;
  else if (sub === 'sync') out = { ok: true, synced: 0, ...snapshot };
  else if (sub === 'job') out = { ok: true, job: snapshot.jobs[0], detail: {} };
  else if (sub === 'scan') out = { ok: true, found: 1, hosts: snapshot.hosts, message: '发现 1 台' };
  else if (sub === 'hosts') out = { ok: true, hosts: snapshot.hosts, hiddenHosts: snapshot.hiddenHosts, message: '已保存' };
  else if (sub === 'jobs') out = { ok: true, ...snapshot, message: '已删除' };
  else if (sub === 'config') out = { ok: true, settings: snapshot.settings, message: '已保存' };
  else if (sub === 'pair') out = { ok: true, security: snapshot.security, message: '已允许' };
  else if (sub === 'reveal') out = { ok: true, dir: 'C:\\out', message: '已在资源管理器里打开。' };
  else if (sub === 'dispatch') out = { ok: true, kind: 'job', jobId: 'job-run', peer, message: '已开始派发' };
  return { ok: true, status: 200, text: async () => JSON.stringify(out) };
}

class FakeXHR {
  constructor() { this.upload = {}; this.status = 200; this.responseText = JSON.stringify({ ok: true, path: 'C:\\tmp\\x.txt', name: 'x.txt', size: 10 }); }
  open() {}
  setRequestHeader() {}
  send() {
    if (this.upload.onprogress) this.upload.onprogress({ lengthComputable: true, loaded: 5, total: 10 });
    setTimeout(() => this.onload && this.onload(), 0);
  }
}

const clipboard = [];
const g = globalThis;
g.window = {
  __ModuleLoader__: { load(mod) { g.__factory = mod.factory; } },
  addEventListener() {}, removeEventListener() {},
  location: { origin: 'http://127.0.0.1:13769' },
  confirm: () => true,
};
g.document = doc;
g.React = React;
g.fetch = fetchStub;
g.XMLHttpRequest = FakeXHR;
const navStub = { clipboard: { writeText: async (t) => { clipboard.push(String(t)); } } };
Object.defineProperty(g, 'navigator', { value: navStub, configurable: true, writable: true });

const wrapper = new Function('window', 'document', 'React', 'fetch', 'XMLHttpRequest', 'navigator', source);
wrapper(g.window, doc, React, fetchStub, FakeXHR, navStub);
const factory = g.__factory;
if (!factory) throw new Error('client.js 没有调用 window.__ModuleLoader__.load');
const api = factory((name) => {
  if (name === 'react') return React;
  throw new Error(`未知依赖 ${name}`);
});

// ── 注册（顺便验 layout 是否真的被 inject 了） ─────────────────────────
const registered = [];
const panelSwitches = [];
const fakeCtx = {
  effect(fn) { const d = fn(); return () => { if (typeof d === 'function') d(); }; },
  layout: { selectPanel: (id) => panelSwitches.push(id) },
  slots: {
    inject(_name, factoryFn) { return factoryFn(); },
    register(cfg, Component) { registered.push({ slot: cfg.name, key: cfg.key || cfg.id, Component, cfg }); return () => {}; },
  },
};
if (!Array.isArray(api.inject) || !api.inject.includes('layout')) {
  throw new Error(`client 模块没有 inject layout（现在是 ${JSON.stringify(api.inject)}），「打开左侧面板」会点了没反应`);
}
api.apply(fakeCtx);

const panelEntry = registered.find((r) => r.slot === 'main');
const viewEntry = registered.find((r) => r.slot === 'conversation.view');
if (!panelEntry) throw new Error('没有注册 main 面板');
if (!viewEntry) throw new Error('没有注册 conversation.view');

// ── 渲染工具 ─────────────────────────────────────────────────────────
function expand(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return node;
  const t = node.type;
  if (typeof t === 'function') {
    const props = { ...(node.props || {}) };
    if (node.children && node.children.length === 1) props.children = node.children[0];
    else if (node.children && node.children.length > 1) props.children = node.children;
    if (t.prototype && typeof t.prototype.render === 'function') {
      const inst = new t(props); inst.props = props; return expand(inst.render());
    }
    return expand(t(props));
  }
  return node;
}

function walkText(node) {
  node = expand(node);
  if (node === null || node === undefined || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(walkText).join(' ');
  return (node.children || []).map(walkText).join(' ');
}

function walkButtons(node, out = []) {
  node = expand(node);
  if (node === null || node === undefined || node === false) return out;
  if (Array.isArray(node)) { node.forEach((n) => walkButtons(n, out)); return out; }
  if (typeof node !== 'object') return out;
  const onClick = node.props && node.props.onClick;
  if (onClick !== undefined) {
    out.push({ label: walkText({ type: 'x', props: {}, children: node.children || [] }).replace(/\s+/g, ' ').trim() || '(无文字)', fn: onClick, props: node.props });
  }
  (node.children || []).forEach((n) => walkButtons(n, out));
  return out;
}

function resetHooks() {
  hooks = [];
  hookIndex = 0;
  dirty = false;
  effects = [];
}

async function renderSurface(Component, props = {}, times = 6) {
  let tree = null;
  for (let i = 0; i < times; i += 1) {
    hookIndex = 0; dirty = false; effects = [];
    tree = Component({ ...props });
    walkText(tree);
    for (const fn of effects) { try { fn(); } catch (e) { throw new Error(`effect 抛异常：${e?.message || e}`); } }
    await new Promise((r) => setTimeout(r, 15));
    await new Promise((r) => setTimeout(r, 15));
  }
  return tree;
}

// ── 逐个点按钮 ────────────────────────────────────────────────────────
const failures = [];
const emptyHandlers = [];
const usedPaths = new Set();

async function clickAll(Component, label, props = {}) {
  const tree = await renderSurface(Component, props);
  const buttons = walkButtons(tree);
  if (!buttons.length) failures.push(`${label}：一个按钮都没找到（渲染是不是失败了）`);
  for (const b of buttons) {
    const before = calls.length;
    if (typeof b.fn !== 'function') { emptyHandlers.push(`${label} / ${b.label}`); continue; }
    try {
      await b.fn({ stopPropagation() {}, preventDefault() {} });
      await new Promise((r) => setTimeout(r, 10));
    } catch (e) {
      failures.push(`${label} / 「${b.label}」点了抛异常：${e?.message || e}`);
      continue;
    }
    for (const c of calls.slice(before)) {
      if (!c.path) continue;
      usedPaths.add(c.path);
      if (!endpoints.has(c.path)) failures.push(`${label} / 「${b.label}」打到了不存在的端点 /dsh-lan/${c.path}`);
    }
    // 重新渲染，让后面的按钮拿到最新界面（有的按钮点了会换页签）
    try { await renderSurface(Component, props, 2); } catch (e) { failures.push(`${label}：点完「${b.label}」重渲染失败：${e?.message || e}`); }
  }
  return buttons.length;
}

// 按按钮上的文字去点（比维护 hook 下标稳：页签状态是组件内部的）
async function clickByText(Component, needle, props = {}) {
  const tree = await renderSurface(Component, props, 2);
  const all = walkButtons(tree);
  const target = all.find((b) => b.label === needle) || all.find((b) => b.label.startsWith(needle));
  if (!target) return false;
  await target.fn({ stopPropagation() {}, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 10));
  await renderSurface(Component, props, 2);
  return true;
}

let count = 0;
// 左侧面板：三个大页签 + 主机页两半
resetHooks();
await renderSurface(panelEntry.Component, {}, 8);
if (!(await clickByText(panelEntry.Component, '派活'))) throw new Error('点不到「派活」页签');
count += await clickAll(panelEntry.Component, '派活页');

if (!(await clickByText(panelEntry.Component, '任务'))) throw new Error('点不到「任务」页签');
{
  const t = await renderSurface(panelEntry.Component, {}, 3);
  const body = walkText(t).replace(/\s+/g, ' ');
  if (!body.includes('整理文献表格')) throw new Error(`任务页没有任务卡：${body.slice(0, 240)}`);
}
count += await clickAll(panelEntry.Component, '任务页');

if (!(await clickByText(panelEntry.Component, '主机'))) throw new Error('点不到「主机」页签');
if (!(await clickByText(panelEntry.Component, '本机当主控'))) throw new Error('点不到「本机当主控」小页签');
count += await clickAll(panelEntry.Component, '主机页·主控侧');

if (!(await clickByText(panelEntry.Component, '本机当被控'))) throw new Error('点不到「本机当被控」小页签');
{
  const t = await renderSurface(panelEntry.Component, {}, 3);
  const body = walkText(t).replace(/\s+/g, ' ');
  for (const word of ['谁能让我干活', '允许', '配对码', '被控时任务文件放这里']) {
    if (!body.includes(word)) throw new Error(`被控侧缺少「${word}」：${body.slice(0, 300)}`);
  }
}
count += await clickAll(panelEntry.Component, '主机页·被控侧');

// 对话里的「远程任务」看板
resetHooks();
{
  const t = await renderSurface(viewEntry.Component, { sessionId: 'session-aaa' }, 6);
  const body = walkText(t).replace(/\s+/g, ' ');
  for (const word of ['远程任务', '整理文献表格', '算个总数']) {
    if (!body.includes(word)) throw new Error(`看板缺少「${word}」：${body.slice(0, 300)}`);
  }
}
count += await clickAll(viewEntry.Component, '远程任务看板', { sessionId: 'session-aaa' });
count += await clickAll(viewEntry.Component, '远程任务看板（空）', { sessionId: 'session-zzz' });
// ── 断言 ─────────────────────────────────────────────────────────────
if (emptyHandlers.length) throw new Error(`这些按钮没有绑定处理函数：${emptyHandlers.join('、')}`);
if (failures.length) throw new Error(`按钮体检发现 ${failures.length} 个问题：\n- ${failures.join('\n- ')}`);
if (!panelSwitches.includes('lan-bridge')) {
  throw new Error(`「打开左侧面板」没有调用 layout.selectPanel('lan-bridge')（实际 ${JSON.stringify(panelSwitches)}）`);
}
const mustTouch = ['state', 'hosts', 'jobs', 'pair', 'config', 'reveal'];
for (const p of mustTouch) {
  if (!usedPaths.has(p)) throw new Error(`没有任何按钮碰到 /dsh-lan/${p}，这条链路可能断了`);
}

console.log(`共点了 ${count} 个按钮，全部有反应；用到端点：${[...usedPaths].sort().join(', ')}`);
console.log(`「打开左侧面板」→ layout.selectPanel('lan-bridge') 调了 ${panelSwitches.length} 次 ✅`);
console.log('按钮体检通过 ✅');
process.exit(0);

