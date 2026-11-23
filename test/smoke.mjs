// 端到端冒烟测试：不依赖 DSH 运行时（用假 agentLoop 模拟目标机执行）。
// 运行：node test/smoke.mjs
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';

const tmp = path.join(os.tmpdir(), `dsh-lan-smoke-${Date.now()}`);
process.env.DSH_HOME = tmp;
await fsp.mkdir(tmp, { recursive: true });

const { loadState } = await import('../src/state.js');
const { Logger } = await import('../src/log.js');
const { Target } = await import('../src/target.js');
const { Master } = await import('../src/master.js');
const { createLanServer } = await import('../src/api.js');
const { TrustBook } = await import('../src/trust.js');
const { listen } = await import('../src/http.js');
const remote = await import('../src/remote.js');
const { sha256File } = await import('../src/util.js');

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond, extra });
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
}

// ── 假 DSH 运行时 ────────────────────────────────────────────────────────
const handlers = new Map();
function emit(event, ...args) {
  for (const cb of handlers.get(event) || []) cb(...args);
}
const fakeCtx = {
  get(name) {
    if (name === 'agentLoop') {
      return {
        async createAgent(_owner, opts) {
          const cwd = opts.meta.cwd;
          // 插件会把会话挂在工作区根、再切到任务子目录干活；这里跟着模拟。
          let workDir = cwd;
          const events = [];
          let resolveIdle;
          const idle = new Promise((r) => { resolveIdle = r; });
          const session = { id: opts.sessionId, ownEvents: () => events };
          const agent = {
            id: opts.sessionId,
            session,
            setWorkDir(p) { workDir = p; },
            followup() {
              setTimeout(async () => {
                await fsp.writeFile(path.join(workDir, 'result.txt'), 'ARTIFACT-CONTENT');
                const ev = { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'SMOKE-OK' }] } } };
                events.push(ev);
                emit('session/event', session, ev);
                emit('session/event', session, { type: 'tool/call', data: { name: 'write' } });
                resolveIdle();
              }, 40);
            },
            whenIdle: () => idle,
          };
          return { agent, dispose() {} };
        },
      };
    }
    if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) };
    if (name === 'approval') return { setPolicy() {} };
    if (name === 'workingDirectory') return { async set(agent, p) { agent?.setWorkDir?.(p); return p; }, get: () => '' };
    if (name === 'workspaceRegistry') return { async create(p, t) { return { id: 'ws-' + p, path: p, title: t }; }, async resolveByPath() { return undefined; }, async list() { return []; } };
    if (name === 'sessions') return { get: () => null };
    return undefined;
  },
  on(event, cb) {
    if (!handlers.has(event)) handlers.set(event, []);
    handlers.get(event).push(cb);
    return () => {};
  },
  effect(fn) { fn(); return () => {}; },
};

// ── 起目标机服务 ────────────────────────────────────────────────────────
const state = loadState({}).state;
state.name = 'smoke-target';
state.settings.maxConcurrentJobs = 4;
let port = 0;
const log = new Logger(path.join(tmp, 'logs'));
const target = new Target({ ctx: fakeCtx, state, log });
const trust = new TrustBook({ state, save: () => {}, log });
state.settings.security = 'open';
const { server } = createLanServer({ state, target, log, getPort: () => port, trust });
const addr = await listen(server, '127.0.0.1', 19395);
port = addr.port;
console.log(`目标机服务已启动 127.0.0.1:${port}`);

// ── 主控机对象 ──────────────────────────────────────────────────────────
const masterState = loadState({}).state;
masterState.name = 'smoke-master';
const master = new Master({
  ctx: fakeCtx,
  state: masterState,
  discovery: { list: () => [], remember() {}, probeOnce: async () => [], probeDirect: async () => null, startResponder() {}, stop() {} },
  log,
  getPort: () => 0,
});
master.saveState = () => {};

const peer = { id: state.id, name: state.name, host: '127.0.0.1', port };

// 1. hello
const hello = await remote.hello({ state: masterState, host: '127.0.0.1', port });
check('hello 返回目标机身份', hello.ok && hello.name === 'smoke-target', JSON.stringify({ name: hello.name, port: hello.port }));

// 2. 派活（带文件）+ 等结果
const dataDir = path.join(tmp, 'data');
await fsp.mkdir(dataDir, { recursive: true });
await fsp.writeFile(path.join(dataDir, 'a.txt'), 'alpha'.repeat(2000));
await fsp.writeFile(path.join(dataDir, 'b.bin'), Buffer.alloc(300 * 1024, 7));
const { rec } = await master.dispatch({
  peer,
  prompt: '冒烟测试任务',
  filePaths: [dataDir],
  label: '冒烟任务',
  timeoutMinutes: 2,
});
check('任务完成', rec.state === 'done', `state=${rec.state} error=${rec.error || ''}`);
check('取回目标机回答', rec.answer === 'SMOKE-OK', JSON.stringify(rec.answer));
check('文件全部传完', rec.bytesSent === rec.bytesTotal && rec.filesTotal === 2, `${rec.bytesSent}/${rec.bytesTotal} files=${rec.filesTotal}`);
check('产物已回收', (rec.artifacts || []).some((a) => String(a.rel || a).includes('result.txt')), JSON.stringify(rec.artifacts));
const outArtifact = path.join(rec.outDir, 'files', 'result.txt');
const artifactText = await fsp.readFile(outArtifact, 'utf8').catch(() => '');
check('产物内容正确', artifactText === 'ARTIFACT-CONTENT', artifactText);
const answerMd = await fsp.readFile(path.join(rec.outDir, 'answer.md'), 'utf8').catch(() => '');
check('answer.md 已写出', answerMd.includes('SMOKE-OK'));

// 3. 目标机上 in/ 收到原始文件（哈希一致）
const targetJob = [...target.jobs.values()].find((j) => j.id === rec.remoteJobId);
check('目标机收到 2 个输入文件', targetJob?.files?.length === 2, JSON.stringify(targetJob?.files?.map((f) => f.rel)));
const srcHash = await sha256File(path.join(dataDir, 'b.bin'));
check('传输哈希一致', targetJob?.files?.some((f) => f.sha256 === srcHash));

// 4. 打离线包 → 破坏一个文件 → 导入应被拒绝
const pkg = await master.preparePackage({ prompt: '离线任务', filePaths: [dataDir], label: '离线包测试' });
check('离线包生成', pkg.manifest?.files?.length === 2, pkg.dir);
await fsp.appendFile(path.join(pkg.dir, 'files', ...String(pkg.manifest.files[0].rel).split('/')), 'tampered');
const bad = await remote.importPackage({ state: masterState, host: '127.0.0.1', port, dir: pkg.dir })
  .then((r) => r)
  .catch((e) => ({ ok: false, error: e.message }));
check('篡改的任务包被拒绝', bad.ok === false && /完整性/.test(String(bad.error)), String(bad.error).slice(0, 120));

// 5. 正常离线包 → 导入并执行
const pkg2 = await master.preparePackage({ prompt: '离线任务2', filePaths: [dataDir], label: '离线包测试2' });
const good = await remote.importPackage({ state: masterState, host: '127.0.0.1', port, dir: pkg2.dir });
check('正常任务包导入成功', good.ok === true, `jobId=${good.jobId} files=${good.integrity?.total}`);
const jobId = good.jobId || good.job?.id;
let done = null;
for (let i = 0; i < 100; i += 1) {
  const res = await remote.getJob({ state: masterState, host: '127.0.0.1', port, jobId });
  if (['done', 'error', 'canceled'].includes(res.job?.state)) { done = res.job; break; }
  await new Promise((r) => setTimeout(r, 100));
}
check('导入的任务执行完成', done?.state === 'done', `state=${done?.state} error=${done?.error || ''}`);

// 6. 私有网段/口令校验（只测口令，因为本机回环地址是允许的）
state.secret = 'sesame';
const denied = await remote.listJobs({ state: masterState, host: '127.0.0.1', port }).then(() => null).catch((e) => e);
check('口令不匹配被拒绝', !!denied && denied.statusCode === 401, denied?.message);
masterState.secret = 'sesame';
const allowed = await remote.listJobs({ state: masterState, host: '127.0.0.1', port }).then(() => true).catch(() => false);
check('口令匹配放行', allowed === true);


// 7. 授权流程：目标机切到「需要我确认」，陌生主控第一次派活会被挂起，点头允许后自动继续
state.settings.security = 'approve';
state.secret = '';
masterState.secret = '';
masterState.tokens = {};
masterState.id = 'm-stranger-smoke';
masterState.name = '陌生主控';
const strangerState = masterState;
const strangerPeer = { id: strangerState.id, name: strangerState.name, host: '127.0.0.1', port };

const blocked = await remote.createJob({
  state: strangerState, host: '127.0.0.1', port, prompt: '未授权任务', label: '未授权',
}).then(() => null).catch((e) => e);
check('未授权主机建任务被拒（403）', blocked?.statusCode === 403 && blocked?.code === 'NEED_APPROVAL', `${blocked?.statusCode} ${blocked?.code} ${blocked?.message || ''}`.slice(0, 120));
check('目标机挂起了这条授权请求', trust.listPending().length >= 1, JSON.stringify(trust.listPending().map((r) => r.name)));
check('hello 会告诉对方本机需要授权', (await remote.hello({ state: strangerState, host: '127.0.0.1', port })).needsApproval === true);

// 派活（会卡在等授权）→ 期间本机点「允许」→ 派活自动继续并跑完
const pendingDispatch = master.dispatch({
  peer: strangerPeer,
  prompt: '授权后应当能跑的任务',
  label: '授权联调',
  timeoutMinutes: 2,
});
let approved = null;
for (let i = 0; i < 60; i += 1) {
  const list = trust.listPending();
  if (list.length) { approved = trust.approve(list[0].id); break; }
  await new Promise((r) => setTimeout(r, 100));
}
check('本机点了允许', Boolean(approved && approved.ok), JSON.stringify(approved));
const { rec: authRec } = await pendingDispatch;
check('允许之后任务自动跑完', authRec.state === 'done', `state=${authRec.state} error=${authRec.error || ''}`);
check('主控拿到了令牌并记住', typeof master.state.tokens?.[`127.0.0.1:${port}`] === 'string');
const tokenKey = `127.0.0.1:${port}`;
check('主控再次派活无需再确认', await (async () => {
  const again = await master.dispatch({ peer: strangerPeer, prompt: '第二次', label: '授权复用', timeoutMinutes: 2 });
  return again.rec.state === 'done';
})());

// 8. 配对码模式
const code = trust.rotatePairCode();
trust.setMode('code');
const badCode = await remote.createJob({
  state: strangerState, host: '127.0.0.1', port, prompt: '码错', label: '码错',
}).then(() => null).catch((e) => e);
check('配对码模式下没带码被拒（401）', badCode?.statusCode === 401, `${badCode?.statusCode} ${badCode?.message || ''}`.slice(0, 90));
const codedState = { ...strangerState };
const okCode = await remote.hello({ state: { ...codedState, hostCodes: { [tokenKey]: code } }, host: '127.0.0.1', port });
check('带对配对码能通话', okCode.ok === true);

// 9. 完全放行模式下回到旧行为（仅记录，不改状态；这里只验证 mode 切换生效）
trust.setMode('approve');
check('模式可来回切换', trust.mode === 'approve');

server.close();
await new Promise((r) => setTimeout(r, 100));

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
process.exit(failed.length ? 1 : 0);
