/**
 * 按会话隔离 + 回来再拉结果（1.8.0）
 *
 * 验证两件用户提的事：
 *   1. 任务记录知道自己是哪个对话派的（sessionId），对话里的小面板靠它过滤；
 *   2. 本机退出/关机过之后，回到内网问一句「任务怎么样」，
 *      插件能主动去被控机拉一次状态，远端已经跑完的就把结论和产物收回来。
 *
 * 做法：起一个假的目标机 HTTP 服务（只实现 GET /api/jobs/:id 与 /artifact），
 * 用真 Master / 真 LanService 去打它。
 */
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'lanb-sessionjobs-'));
process.env.DSH_HOME = ROOT;

const { Master } = await import('../src/master.js');
const { LanService } = await import('../src/service.js');

let passed = 0;
let failed = 0;
function ok(name, cond, detail) {
  if (cond) {
    passed += 1;
    console.log(`PASS ${name}`);
  } else {
    failed += 1;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const silentLog = { info() {}, warn() {}, error() {}, debug() {} };

// ── 假的目标机 ────────────────────────────────────────────────────────────
/** id -> { job, files } */
const remoteJobs = new Map();

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://fake');
  const m = url.pathname.match(/^\/api\/jobs\/([^/]+)(\/artifact)?$/);
  if (!m) {
    res.writeHead(404, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: false, error: 'nope' }));
  }
  const id = decodeURIComponent(m[1]);
  const entry = remoteJobs.get(id);
  if (!entry) {
    res.writeHead(404, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: false, error: '任务不存在' }));
  }
  if (m[2]) {
    const rel = url.searchParams.get('rel') || '';
    const body = entry.files[rel];
    if (body == null) {
      res.writeHead(404);
      return res.end();
    }
    const buf = Buffer.from(body);
    res.writeHead(200, { 'content-length': buf.length, 'content-type': 'application/octet-stream' });
    return res.end(buf);
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  return res.end(JSON.stringify({ ok: true, job: entry.job }));
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

const state = {
  id: 'm-master-test',
  name: '主控机',
  secret: '',
  peers: [],
  tokens: {},
  hostCodes: {},
};
const save = () => {};

const master = new Master({ ctx: null, state, discovery: { list: () => [] }, log: silentLog, getPort: () => port });
const peer = { id: 'm-remote-test', name: '小主机', host: '127.0.0.1', port };

// ── 1. sessionId 记得住、落得盘 ────────────────────────────────────────────
const recA = master.newRecord({ peer, label: '对话A的任务', prompt: 'A', files: [], sessionId: 'session-aaa' });
const recB = master.newRecord({ peer, label: '对话B的任务', prompt: 'B', files: [], sessionId: 'session-bbb' });
ok('任务记录带上了派活对话的 id', recA.sessionId === 'session-aaa' && recB.sessionId === 'session-bbb', `${recA.sessionId} / ${recB.sessionId}`);
ok('没传 sessionId 时是空串而不是 undefined', master.newRecord({ peer, label: '没对话', prompt: 'x', files: [] }).sessionId === '');

const snap = master.snapshot().jobs;
const snapA = snap.find((j) => j.id === recA.id);
ok('面板快照里带 sessionId（小面板靠它过滤）', snapA && snapA.sessionId === 'session-aaa', JSON.stringify(snapA && snapA.sessionId));

master.persistNow();
const saved = JSON.parse(fs.readFileSync(path.join(ROOT, 'dsh-lan', 'jobs.json'), 'utf8'));
const savedA = saved.jobs.find((j) => j.id === recA.id);
ok('落盘的记录里也有 sessionId', savedA && savedA.sessionId === 'session-aaa', JSON.stringify(savedA && savedA.sessionId));

// 模拟「本机退出 DSH 后重开」：新 Master 从 jobs.json 恢复
const master2 = new Master({ ctx: null, state, discovery: { list: () => [] }, log: silentLog, getPort: () => port });
const restored = master2.restoreJobs();
ok('重开后恢复出了历史任务', restored >= 2, `恢复 ${restored} 条`);
const againA = master2.jobs.get(recA.id);
ok('恢复之后 sessionId 还在', againA && againA.sessionId === 'session-aaa', JSON.stringify(againA && againA.sessionId));

// ── 2. 关键场景：本机退出期间远端跑完了，回来后 syncJob 把结果拿回来 ──────
const remoteIdA = 'r-job-a';
remoteJobs.set(remoteIdA, {
  job: {
    id: remoteIdA,
    state: 'done',
    label: '对话A的任务',
    phase: '完成',
    answer: '结果：A 成功做完了，共 42 行。',
    elapsedMs: 125000,
    toolCalls: 7,
    startedAt: '2026-11-20T10:00:00.000Z',
    endedAt: '2026-11-20T10:02:05.000Z',
    artifacts: [
      { rel: 'result.csv', size: 11 },
      { rel: 'in/deep/sub.csv', size: 9 },
    ],
  },
  files: {
    'result.csv': 'a,b\n1,2\n3,4',
    'in/deep/sub.csv': 'x,y\n5,6',
  },
});

// 模拟「派活时已经建了记录、但本机退出过」：记录处在 running 且没 _finished
const live = master2.jobs.get(recA.id);
live.remoteJobId = remoteIdA;
live.peer = { ...peer };
live.state = 'running';
live.phase = '本机退出前留下的';

const synced = await master2.syncJob({ rec: live, peer });
ok('syncJob 拿到了远端任务', synced && synced.job && synced.job.id === remoteIdA);
ok('远端已完成 → 本地状态变 done', live.state === 'done', live.state);
ok('结论回填了', String(live.answer).includes('42 行'), live.answer);
ok('远端调用工具次数回填了', live.toolCalls === 7, String(live.toolCalls));

const outDir = live.outDir;
ok('结果目录建好了', !!outDir && fs.existsSync(outDir), outDir);
const f1 = path.join(outDir, 'files', 'result.csv');
const f2 = path.join(outDir, 'files', 'in', 'deep', 'sub.csv');
ok('产物 result.csv 收回来了', fs.existsSync(f1) && fs.readFileSync(f1, 'utf8').includes('3,4'), f1);
ok('深层目录里的产物也收回来了', fs.existsSync(f2) && fs.readFileSync(f2, 'utf8').includes('5,6'), f2);
ok('结论和提示词落盘了', fs.existsSync(path.join(outDir, 'answer.md')) && fs.existsSync(path.join(outDir, 'prompt.md')));
ok('产物清单记在记录里', Array.isArray(live.artifacts) && live.artifacts.length === 2, JSON.stringify(live.artifacts));

// ── 3. 按会话同步：只动这个对话的记录 ─────────────────────────────────────
// B 的远端任务存在但故意让它「查询失败」，如果被错误地同步，B 会拿到 liveError
const recB2 = master2.jobs.get(recB.id);
recB2.remoteJobId = 'r-missing-b';
recB2.state = 'running';
const recC = master2.newRecord({ peer, label: '对话C的任务', prompt: 'C', files: [], sessionId: 'session-ccc' });
recC.remoteJobId = 'r-missing-c';
recC.state = 'running';

const service = Object.create(LanService.prototype);
service.master = master2;
service.log = silentLog;
service.finished = new Map();
service.state = state;
service.save = save;

const beforeSynced = await service.syncJobs({ sessionId: 'session-bbb' });
ok('syncJobs 只挑这个对话的 1 条记录', beforeSynced === 1, String(beforeSynced));
ok('对话B 的记录被尝试同步且失败有提示', String(recB2.liveError || '').startsWith('同步失败'), recB2.liveError);
ok('对话C 的记录没被动到（各对话互不影响）', !recC.liveError && recC.state === 'running', `${recC.state} / ${recC.liveError || '无'}`);

// 已经结束的记录不再重复同步
live._finished = true;
const afterDone = await service.syncJobs({ sessionId: 'session-aaa' });
ok('已完成的任务不会被再拉一次', afterDone === 0, String(afterDone));

// ── 4. 会话隔离的语义：快照按 sessionId 过滤出来的就是自己的 ──────────────
const all = master2.snapshot().jobs;
const onlyA = all.filter((j) => j.sessionId === 'session-aaa');
const onlyB = all.filter((j) => j.sessionId === 'session-bbb');
ok('对话A 只看得到自己的 1 条', onlyA.length === 1 && onlyA[0].id === recA.id, `A=${onlyA.length}`);
ok('对话B 只看得到自己的 1 条', onlyB.length === 1 && onlyB[0].id === recB.id, `B=${onlyB.length}`);
ok('两个对话的任务不串', onlyA[0].id !== onlyB[0].id);

// 收尾
master.stopLivePolling?.();
master2.stopLivePolling?.();
server.close();
fs.rmSync(ROOT, { recursive: true, force: true });

console.log(`\n${passed}/${passed + failed} 通过`);
process.exit(failed ? 1 : 0);
