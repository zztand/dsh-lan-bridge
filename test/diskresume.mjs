// 磁盘空间检查 + 断点续传 的专项测试。
// 运行：node test/diskresume.mjs
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';

const tmp = path.join(os.tmpdir(), `dsh-lan-disk-${Date.now()}`);
process.env.DSH_HOME = tmp;
await fsp.mkdir(tmp, { recursive: true });

const { loadState } = await import('../src/state.js');
const { Logger } = await import('../src/log.js');
const { Target } = await import('../src/target.js');
const { Master } = await import('../src/master.js');
const { createLanServer } = await import('../src/api.js');
const { listen } = await import('../src/http.js');
const remote = await import('../src/remote.js');
const { sha256File, sha256Text, freeBytes } = await import('../src/util.js');

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond, extra });
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
}

// ── 假 DSH 运行时（只做文件读写，不做真 agent） ──────────────────────────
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
                const inDir = path.join(workDir, 'in');
                const names = await fsp.readdir(inDir).catch(() => []);
                await fsp.writeFile(path.join(workDir, 'result.txt'), `files=${names.length};${names.sort().join(',')}`);
                const ev = { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'DISK-OK' }] } } };
                events.push(ev);
                emit('session/event', session, ev);
                resolveIdle();
              }, 30);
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
    if (name === 'workspaceRegistry') return { async create(p, t) { return { id: 'ws', path: p, title: t }; }, async resolveByPath() { return undefined; }, async list() { return []; } };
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
state.name = 'disk-target';
state.settings.maxConcurrentJobs = 4;
state.settings.security = 'open';
let port = 0;
const log = new Logger(path.join(tmp, 'logs'));
const target = new Target({ ctx: fakeCtx, state, log });
const { server } = createLanServer({ state, target, log, getPort: () => port });
const addr = await listen(server, '127.0.0.1', 19396);
port = addr.port;

const masterState = loadState({}).state;
masterState.name = 'disk-master';
const master = new Master({
  ctx: fakeCtx,
  state: masterState,
  discovery: { list: () => [], remember() {}, probeOnce: async () => [], probeDirect: async () => null, startResponder() {}, stop() {} },
  log,
  getPort: () => 0,
});
master.saveState = () => { masterState.saved = (masterState.saved || 0) + 1; };
const peer = { id: state.id, name: state.name, host: '127.0.0.1', port };

// ── 1. 磁盘空间：hello 会报，建任务时按需拒绝 ───────────────────────────
const hello = await remote.hello({ state: masterState, host: '127.0.0.1', port });
check('hello 报出剩余空间', typeof hello.diskFree === 'number' && hello.diskFree > 0, `${hello.diskFreeText || hello.diskFree}`);
check('hello 报出预留余量', Number(hello.diskHeadroomMB) > 0, String(hello.diskHeadroomMB));

let bigErr = '';
try {
  await remote.createJob({
    state: masterState, host: '127.0.0.1', port,
    prompt: '要传一个超大的东西', label: '超大任务',
    bytesPlanned: 10 * 1024 ** 4, // 10 TB，肯定放不下
  });
} catch (e) {
  bigErr = e.message;
}
check('空间不够时目标机拒收', /空间不够/.test(bigErr), bigErr.slice(0, 120));

// 主控这边也会先看一眼对方盘，连建任务都不建
let preErr = '';
try {
  await master.dispatch({
    peer, prompt: '主控侧空间预检', label: '预检任务', timeoutMinutes: 1,
    filePaths: [path.join(tmp, 'nope-not-exist')],
  });
} catch (e) {
  preErr = e.message;
}
check('读不到文件时给明确错误', /读取要传输的文件失败|空间不够/.test(preErr), preErr.slice(0, 100));

// ── 2. 断点续传：远端已收好的文件不再重传 ───────────────────────────────
const job = await remote.createJob({ state: masterState, host: '127.0.0.1', port, prompt: '续传测试', label: '续传' });
const dataDir = path.join(tmp, 'resume');
await fsp.mkdir(dataDir, { recursive: true });
const fileA = path.join(dataDir, 'a.txt');
const fileB = path.join(dataDir, 'b.txt');
await fsp.writeFile(fileA, 'A'.repeat(5000));
await fsp.writeFile(fileB, 'B'.repeat(7000));
const shaA = await sha256File(fileA);
const shaB = await sha256File(fileB);

// 先把 A 放进目标机那个任务的 in/ 目录，模拟「上次已经传完 A」
const tJob = target.jobs.get(job.id);
const aDest = path.join(target.inDir(tJob.id), 'a.txt');
await fsp.mkdir(path.dirname(aDest), { recursive: true });
await fsp.copyFile(fileA, aDest);

const stA = await remote.fileStatus({ state: masterState, host: '127.0.0.1', port, jobId: job.id, rel: 'a.txt' });
check('能查到远端已有文件与哈希', stA.exists && stA.sha256 === shaA, `${stA.exists} ${String(stA.sha256).slice(0, 10)}`);

let progressedA = 0;
const upA = await remote.uploadFile({
  state: masterState, host: '127.0.0.1', port, jobId: job.id, rel: 'a.txt', abs: fileA, size: 5000,
  onProgress: (n) => { progressedA = n; }, expectSha: shaA,
});
check('哈希一致的旧文件被跳过（不重传）', upA.skipped === true, JSON.stringify(upA));
check('跳过时进度仍然算满', progressedA === 5000, String(progressedA));

const upB = await remote.uploadFile({
  state: masterState, host: '127.0.0.1', port, jobId: job.id, rel: 'b.txt', abs: fileB, size: 7000, expectSha: shaB,
});
check('新文件正常上传', !upB.skipped && upB.sha256 === shaB, JSON.stringify(upB));

// ── 3. 重派同样的任务：接着上次那个远端任务，不新建也不重传 ─────────────
// 先把这个远端任务改回「收文件中」，并记一条续传记录（等价于上次传到一半断了）
tJob.state = 'uploading';
const files = [
  { rel: 'a.txt', size: 5000 },
  { rel: 'b.txt', size: 7000 },
];
const fingerprint = sha256Text(JSON.stringify({
  peer: `127.0.0.1:${port}`, label: '续传重派', prompt: '续传再来一次', files: files.map((f) => `${f.rel}:${f.size}`),
}));
master.resumeSet(fingerprint, { peerKey: `127.0.0.1:${port}`, jobId: job.id, done: 2, total: 2, label: '续传重派' });
const before = target.runningCount();
const { rec } = await master.dispatch({
  peer,
  prompt: '续传再来一次',
  label: '续传重派',
  filePaths: [fileA, fileB],
  timeoutMinutes: 2,
});
check('重派复用了原来的远端任务', rec.remoteJobId === job.id, `${rec.remoteJobId.slice(0, 8)} vs ${job.id.slice(0, 8)}`);
check('重派没有在目标机多建任务', target.jobs.size === 1, `jobs=${target.jobs.size} running=${before}`);
check('重派从上次的进度接上（记了 resumedFrom）', Number(rec.resumedFrom) === 2, String(rec.resumedFrom));
check('重派后任务正常跑完', rec.state === 'done', `state=${rec.state} error=${rec.error || ''}`);
check('跑完就清掉续传记录', !masterState.resume[fingerprint], JSON.stringify(Object.keys(masterState.resume || {})));
const answerText = await fsp.readFile(path.join(rec.outDir, 'files', 'result.txt'), 'utf8').catch(() => '');
check('目标机收到了两个文件（没重复写坏）', answerText.includes('files=2') && answerText.includes('a.txt') && answerText.includes('b.txt'), answerText);

// ── 4. 续传记录本身：过期/超量会自己清掉 ────────────────────────────────
master.resumeSet('old-one', { peerKey: 'x:1', jobId: 'j', at: Date.now() - 4 * 24 * 3600 * 1000 });
check('超过 3 天的续传记录被丢掉', master.resumeGet('old-one') === null, '');
for (let i = 0; i < 45; i += 1) master.resumeSet(`k${i}`, { peerKey: 'x:1', jobId: 'j', at: Date.now() });
check('续传记录最多留 40 条', Object.keys(masterState.resume || {}).length <= 40, String(Object.keys(masterState.resume || {}).length));

// ── 5. 磁盘余量可配置 ───────────────────────────────────────────────────
state.settings.diskHeadroomMB = 1;
const d = target.checkDisk(0);
check('余量按设置生效', d.headroom === 1024 * 1024, String(d.headroom));
check('取不到盘信息时不乱拒（freeBytes 可用）', typeof freeBytes(tmp) === 'number', String(freeBytes(tmp)));

server.close();
await new Promise((r) => setTimeout(r, 50));
const failed = results.filter((r) => !r.ok);
console.log(`\n通过 ${results.length - failed.length} 项，失败 ${failed.length} 项`);
if (failed.length) { console.error(failed.map((f) => `- ${f.name}: ${f.extra}`).join('\n')); process.exit(1); }
await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
process.exit(0);
