// 进度播报测试：任务跑着的时候，按设定频率把进度塞进对话；任务结束后自动停。
// 运行：node test/progress.mjs
import { LanService } from '../src/service.js';

const received = [];
const agent = {
  id: 'a-test',
  whenIdle: async () => {},
  followup: (msg) => { received.push(msg); },
};
const busyAgent = {
  id: 'a-busy',
  whenIdle: () => new Promise(() => {}), // 永远不空闲
  followup: (msg) => received.push(msg),
};

let jobState = 'running';
const master = {
  snapshot: () => ({
    jobs: [
      {
        id: 'job-1',
        label: '整理文献表格',
        peer: { name: '实验室台式机', host: '192.168.1.20', port: 19390 },
        state: jobState,
        phase: '传输文件 800/1200',
        percent: 65,
        indeterminate: false,
        speedBps: 1_200_000,
        etaSeconds: 42,
        remoteElapsedSeconds: 200,
        toolCalls: 7,
        activity: [{ at: new Date().toISOString(), kind: 'tool', text: '调用工具 pwsh' }],
      },
    ],
  }),
};

const state = { settings: { progressIntervalSeconds: 60 }, lanPort: 19390 };
// 假的服务注册表：按 id 找到对应的 agent
const registry = { 'a-test': agent, 'a-busy': busyAgent };
const ctx = { get: (name) => (name === 'agents' ? { get: (id) => registry[id] || agent } : undefined) };
const log = { info() {}, warn: (m) => console.warn('warn:', m), debug() {} };
const service = new LanService({ ctx, state, save() {}, master, hosts: null, trust: null, target: null, log });

function check(name, ok, extra = '') {
  if (ok) console.log(`PASS ${name}`);
  else {
    console.error(`FAIL ${name}${extra ? ` — ${extra}` : ''}`);
    process.exitCode = 1;
  }
}

const text = service.progressText(master.snapshot().jobs[0]);
check('播报文案含任务名', text.includes('整理文献表格'), text);
check('播报文案含百分比', text.includes('65%'), text);
check('播报文案含速度', text.includes('/s'), text);
check('播报文案的秒数不会被当成毫秒吃掉', text.includes('远端已跑 3 分 20 秒'), text);
check('预计剩余也按秒显示', text.includes('预计还要 42 秒'), text);
check('播报文案含最近动作', text.includes('调用工具 pwsh'), text);
check('播报文案含面板指引', text.includes('局域网派活'), text);

// 频率为 0 时不播报
const off = service.startProgressReport({ agent, rec: { id: 'job-1' }, intervalMs: 0 });
check('间隔为 0 时不播报', off.everySeconds === 0);
await new Promise((r) => setTimeout(r, 150));
check('间隔为 0 时不动手', received.length === 0);

// 正常播报
const report = service.startProgressReport({ agent, rec: { id: 'job-1' }, intervalMs: 250 });
await new Promise((r) => setTimeout(r, 700));
check('跑着的时候确实播报了', received.length >= 2, `收到 ${received.length} 条`);
check('播报消息是 user 角色', received[0]?.role === 'user');
check('播报带 source 标记', received[0]?.source?.kind === 'agent-message');

// 任务结束 → 自动停
jobState = 'done';
const before = received.length;
await new Promise((r) => setTimeout(r, 600));
check('任务结束后不再播报', received.length === before, `又多收到 ${received.length - before} 条`);
report.stop();

// 对话忙的时候跳过，不堆队列
received.length = 0;
jobState = 'running';
const busy = service.startProgressReport({ agent: busyAgent, rec: { id: 'job-1' }, intervalMs: 100 });
await new Promise((r) => setTimeout(r, 500));
busy.stop();
check('对话忙的时候跳过播报', received.length === 0, `收到 ${received.length} 条`);

// 按设置里的秒数（这里是 60 秒）时确实不立刻播报
received.length = 0;
const slow = service.startProgressReport({ agent, rec: { id: 'job-1' } });
await new Promise((r) => setTimeout(r, 300));
slow.stop();
check('默认按设置的秒数等，不会立刻刷屏', received.length === 0 && slow.everySeconds === 60, `收到 ${received.length} 条，每 ${slow.everySeconds} 秒`);

// 对话忙一阵 → 空闲后补推「最新一条」，不堆积
received.length = 0;
jobState = 'running';
let release;
const gate = new Promise((r) => { release = r; });
const slowAgent = {
  id: 'a-slow',
  whenIdle: () => gate,
  followup: (m) => received.push(m),
};
registry['a-slow'] = slowAgent;
const queued = service.startProgressReport({ agent: slowAgent, rec: { id: 'job-1' }, intervalMs: 80 });
await new Promise((r) => setTimeout(r, 400)); // 期间攒了 4~5 轮
check('对话忙的时候一条都没推', received.length === 0, `收到 ${received.length} 条`);
queued.stop(); // 先停掉定时器，只验证「欠着的那一条」会不会补推
release();
await new Promise((r) => setTimeout(r, 250));
check('空闲后只补推一条（最新）', received.length === 1, `收到 ${received.length} 条`);
check('补推的那条是进度内容', String(received[0]?.content?.[0]?.text || '').includes('整理文献表格'));

console.log(process.exitCode ? '\n有失败项' : '\n✅ 进度播报测试通过');
process.exit(process.exitCode || 0);
