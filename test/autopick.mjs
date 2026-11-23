import assert from 'node:assert';
import { LanService } from '../src/service.js';

// 极简假环境：只测「该不该自动挑主机」这段逻辑，不碰网络。
// 规则（用户 2026-11-23 定）：只有「当前只有一台在线」才允许自动派；
// 有两台及以上同时在线，一律交回弹窗问用户——上次派过谁只用于弹窗里排第一个。
function makeService({ hosts, prefs = {}, lastHost = '', tokens = {} }) {
  const state = {
    id: 'm-self',
    name: '测试机',
    lanPort: 19390,
    settings: { defaultTimeoutMinutes: 30 },
    tokens: { ...tokens },
    hostCodes: {},
    peers: [],
    sessionPrefs: { ...prefs },
    lastHost,
  };
  let saved = 0;
  const master = { peers: () => [], snapshot: () => ({ jobs: [] }), saveState: () => {} };
  const hostBook = { merged: () => hosts, find: () => null };
  const service = new LanService({
    ctx: null,
    state,
    save: () => { saved += 1; },
    master,
    hosts: hostBook,
    trust: null,
    target: null,
    log: { info() {}, warn() {}, debug() {} },
  });
  return { service, state, savedCount: () => saved };
}

const H = (name, host, extra = {}) => ({
  id: 'h-' + host,
  name,
  host,
  port: 19390,
  saved: true,
  online: true,
  busy: 0,
  hasToken: false,
  hasCode: false,
  ...extra,
});

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') throw new Error('同步用例不要返回 Promise');
    console.log('PASS', name);
    pass += 1;
  } catch (e) {
    console.log('FAIL', name, '→', e?.message || e);
    fail += 1;
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    console.log('PASS', name);
    pass += 1;
  } catch (e) {
    console.log('FAIL', name, '→', e?.message || e);
    fail += 1;
  }
}

// ① 只有一台在线 → 自动派给它
await checkAsync('只有一台在线：自动选它', async () => {
  const { service } = makeService({
    hosts: [H('实验室台式机', '10.0.0.5'), H('客厅备用机', '10.0.0.6', { online: false })],
  });
  const r = await service.autoPickHost({ sessionId: 's-1' });
  assert.ok(r.peer, '唯一在线应该自动选中');
  assert.equal(r.peer.host, '10.0.0.5');
  assert.match(r.reason, /只有/);
});

// ② 只有一台在线，但它是这个对话上次派过的那台（还有别的离线）→ 仍然自动派
await checkAsync('只有一台在线（正好是上次那台）也直接派', async () => {
  const { service } = makeService({
    hosts: [H('实验室台式机', '10.0.0.5'), H('客厅备用机', '10.0.0.6', { online: false })],
    prefs: { 's-2': { host: '10.0.0.5', port: 19390, at: '2026-11-20T07:00:00.000Z' } },
  });
  const r = await service.autoPickHost({ sessionId: 's-2' });
  assert.equal(r.peer.host, '10.0.0.5');
});

// ③ 两台同时在线 → 即使这个对话上次派过其中一台，也不许自动派
await checkAsync('两台同时在线：即使上次派过也不猜', async () => {
  const { service } = makeService({
    hosts: [H('实验室台式机', '10.0.0.5'), H('客厅备用机', '10.0.0.6')],
    prefs: { 's-3': { host: '10.0.0.6', port: 19390, name: '客厅备用机', at: '2026-11-20T07:00:00.000Z' } },
  });
  const r = await service.autoPickHost({ sessionId: 's-3', prompt: '算个总数' });
  assert.equal(r.peer, null, '两台在线必须交回弹窗');
  assert.equal(r.candidates.length, 2);
  assert.match(r.reason, /2 台/);
  assert.ok(r.preferred && r.preferred.host === '10.0.0.6', '上次那台只作为弹窗里的默认偏好带出来');
});

// ④ 两台在线、其中一台已授权（有令牌）→ 仍然要问，不能因为"更省事"就自己选
await checkAsync('已授权也不许自作主张', async () => {
  const { service } = makeService({
    hosts: [H('实验室台式机', '10.0.0.5'), H('客厅备用机', '10.0.0.6', { hasToken: true })],
    tokens: { '10.0.0.6:19390': 'tok-for-6' },
  });
  const r = await service.autoPickHost({ sessionId: 's-4' });
  assert.equal(r.peer, null);
  assert.equal(r.candidates.length, 2);
});

// ⑤ 三台在线 → 问
await checkAsync('三台同时在线一样要问', async () => {
  const { service } = makeService({
    hosts: [H('A', '10.0.0.5'), H('B', '10.0.0.6'), H('C', '10.0.0.7')],
  });
  const r = await service.autoPickHost({ sessionId: 's-5' });
  assert.equal(r.peer, null);
  assert.equal(r.candidates.length, 3);
});

// ⑥ 一台在线 + 若干台离线 → 自动派在线那台（离线的不算候选）
await checkAsync('多台里只有一台在线：自动派那一台', async () => {
  const { service } = makeService({
    hosts: [H('A', '10.0.0.5', { online: false }), H('B', '10.0.0.6'), H('C', '10.0.0.7', { online: false })],
  });
  const r = await service.autoPickHost({ sessionId: 's-6' });
  assert.equal(r.peer.host, '10.0.0.6');
});

// ⑦ 一台都没在线 → 不派
await checkAsync('没有在线主机时返回 null 且说明原因', async () => {
  const { service } = makeService({ hosts: [H('实验室台式机', '10.0.0.5', { online: false })] });
  const r = await service.autoPickHost({ sessionId: 's-7' });
  assert.equal(r.peer, null);
  assert.match(r.reason, /没有一台在线/);
});

// ⑧ 根本没配主机
await checkAsync('没有任何主机时返回 null', async () => {
  const { service } = makeService({ hosts: [] });
  const r = await service.autoPickHost({ sessionId: 's-8' });
  assert.equal(r.peer, null);
});

// ⑨ 派过之后要记住（给下次弹窗当默认），并落盘
check('派活后记住这台主机（仅用于弹窗默认）', () => {
  const { service, state, savedCount } = makeService({ hosts: [] });
  service.rememberSessionHost('s-9', { name: '实验室台式机', host: '10.0.0.5', port: 19390 });
  assert.equal(state.sessionPrefs['s-9'].host, '10.0.0.5');
  assert.equal(state.lastHost, '10.0.0.5:19390');
  assert.ok(savedCount() > 0, '应该写盘');
});

// ⑩ 偏好表超过 60 条会裁掉最老的
check('偏好表不会无限增长', () => {
  const prefs = {};
  for (let i = 0; i < 70; i += 1) {
    prefs['old-' + i] = { host: '10.0.0.9', port: 19390, at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() };
  }
  const { service, state } = makeService({ hosts: [], prefs });
  service.rememberSessionHost('new-one', { host: '10.0.0.5', port: 19390 });
  assert.ok(Object.keys(state.sessionPrefs).length <= 60, '应该被裁到 60 条以内');
  assert.ok(state.sessionPrefs['new-one'], '新记录要保留');
});

console.log(`\n${fail === 0 ? '✅ 自动挑主机测试通过' : '❌ 有失败'}`);
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail === 0 ? 0 : 1);
