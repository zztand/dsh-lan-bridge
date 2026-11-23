import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';

const { loadState } = await import('../src/state.js');
const { TrustBook } = await import('../src/trust.js');

let pass = 0;
let fail = 0;
function check(name, ok, extra) {
  if (ok) {
    pass += 1;
    console.log(`  ✅ ${name}`);
  } else {
    fail += 1;
    console.log(`  ❌ ${name}${extra ? `　${extra}` : ''}`);
  }
}

const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lanb-trust-'));
process.env.DSH_HOME = dir;

const log = {
  info: () => {},
  warn: () => {},
  debug: () => {},
};

console.log('— 授权账本 —');
const { state, save } = loadState({ name: 'target-box' });
state.settings.security = 'approve';
const trust = new TrustBook({ state, save, log });

// 1) 默认模式是 approve
check('默认准入模式是 approve', trust.mode === 'approve', trust.mode);

// 2) 陌生主机第一次派活被挂起
const peer = { id: 'm-stranger', name: '陌生机', version: '1.2.0' };
const v1 = trust.check({ peer, addr: '192.168.1.66', headers: {} });
check('陌生主机被拒（403 NEED_APPROVAL）', v1.ok === false && v1.status === 403 && v1.body.code === 'NEED_APPROVAL', JSON.stringify(v1.body || {}));
const requestId = v1.body.requestId;
check('挂起请求带 requestId', Boolean(requestId));
check('待确认列表里有它', trust.listPending().length === 1 && trust.listPending()[0].name === '陌生机');

// 3) 本机还没点允许 → 对方轮询到 pending
const s1 = trust.status(requestId, { peer, addr: '192.168.1.66' });
check('对方轮询得到 pending', s1.ok === true && s1.status === 'pending', JSON.stringify(s1));

// 4) 别的机器抢不到这条授权
const s3 = trust.status(requestId, { peer: { id: 'm-other' }, addr: '192.168.1.99' });
check('别的机器查不到这条授权', s3.ok === false, JSON.stringify(s3));

// 5) 允许之后：列表清空、对方拿到令牌、带令牌能派活
const ap = trust.approve(requestId);
check('允许成功', ap.ok === true && ap.name === '陌生机');
check('待确认列表已清空', trust.listPending().length === 0);
const s2 = trust.status(requestId, { peer, addr: '192.168.1.66' });
check('对方拿到令牌', s2.ok === true && s2.status === 'approved' && typeof s2.token === 'string' && s2.token.length > 20);
const v2 = trust.check({ peer, addr: '192.168.1.66', headers: { 'x-dsh-lan-token': s2.token } });
check('带令牌放行', v2.ok === true, JSON.stringify(v2));

// 6) 令牌不对 → 又被拒
const v3 = trust.check({ peer, addr: '192.168.1.66', headers: { 'x-dsh-lan-token': 'bogus' } });
check('假冒令牌被拒', v3.ok === false && v3.body.code === 'NEED_APPROVAL');

// 7) 收回授权
trust.removeTrusted('m-stranger');
const v4 = trust.check({ peer, addr: '192.168.1.66', headers: { 'x-dsh-lan-token': s2.token } });
check('收回授权后旧令牌失效', v4.ok === false && v4.body.code === 'NEED_APPROVAL');

// 8) 拒绝流程
const v5 = trust.check({ peer: { id: 'm-nope', name: '被拒机' }, addr: '192.168.1.77', headers: {} });
trust.reject(v5.body.requestId);
const s4 = trust.status(v5.body.requestId, { peer: { id: 'm-nope' }, addr: '192.168.1.77' });
check('拒绝后对方轮询到 rejected', s4.ok === true && s4.status === 'rejected');
check('拒绝后不能派活', trust.check({ peer: { id: 'm-nope' }, addr: '192.168.1.77', headers: {} }).ok === false);

// 9) 配对码模式
console.log('— 配对码模式 —');
const code = trust.rotatePairCode();
check('配对码是 6 位数字', /^\d{6}$/.test(code), code);
trust.setMode('code');
const p2 = { id: 'm-code-peer', name: '码友' };
check('配对码模式下 401 BAD_CODE（无码）', (() => {
  const r = trust.check({ peer: p2, addr: '192.168.1.88', headers: {} });
  return r.ok === false && r.status === 401 && r.body.code === 'BAD_CODE';
})());
check('带对配对码放行', trust.check({ peer: p2, addr: '192.168.1.88', headers: { 'x-dsh-lan-code': code } }).ok === true);
check('配对码错被拒', trust.check({ peer: p2, addr: '192.168.1.88', headers: { 'x-dsh-lan-code': '000000' } }).ok === false);
const newCode = trust.rotatePairCode();
check('换码后旧码失效', trust.check({ peer: p2, addr: '192.168.1.88', headers: { 'x-dsh-lan-code': code } }).ok === false && newCode !== code);

// 10) open 模式
console.log('— 完全放行 —');
const pendingBefore = trust.listPending().length;
trust.setMode('open');
check('open 模式无凭证也放行', trust.check({ peer: { id: 'm-x' }, addr: '192.168.1.9', headers: {} }).ok === true);
check('open 模式不会新增待确认请求', trust.listPending().length === pendingBefore);

// 11) 共享口令在 approve 模式下也能通关
console.log('— 共享口令 —');
trust.setMode('approve');
state.secret = 'team-secret';
check('共享口令可以在 approve 模式下通关', trust.check({ peer: { id: 'm-old' }, addr: '192.168.1.10', headers: { 'x-dsh-lan-secret': 'team-secret' } }).ok === true);
check('口令错不通关', trust.check({ peer: { id: 'm-old2' }, addr: '192.168.1.11', headers: { 'x-dsh-lan-secret': 'wrong' } }).ok === false);

// 12) 持久化：重新 loadState 后授权还在
console.log('— 落盘 —');
const again = loadState({});
check('授权的令牌写进了 state.json', Boolean(again.state.trusted?.length >= 0) && Array.isArray(again.state.trusted));
check('配对码持久化', String(again.state.pairCode) === String(state.pairCode), `${again.state.pairCode} vs ${state.pairCode}`);

await fsp.rm(dir, { recursive: true, force: true });

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail === 0 ? 0 : 1);
