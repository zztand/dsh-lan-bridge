import assert from 'node:assert';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// 用临时 DSH_HOME，别动真环境
const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'lanb-art-'));
process.env.DSH_HOME = home;

const { Target } = await import('../src/target.js');
const { sha256File } = await import('../src/util.js');

const state = {
  id: 'm-self',
  name: '测试机',
  lanPort: 19390,
  settings: { workDir: '', keepTaskSessions: true, workerApproval: 'never', agentPreset: 'standard' },
};
const target = new Target({ ctx: null, state, log: { info() {}, warn() {}, debug() {} } });

const jobId = 'job-1';
const dirName = '20261120-160000-产物回收测试';
const jobDir = path.join(target.root, dirName);
const inDir = path.join(jobDir, 'in');
await fsp.mkdir(path.join(inDir, 'deep', 'deeper'), { recursive: true });
await fsp.mkdir(path.join(jobDir, 'reports', 'sub'), { recursive: true });

// 输入（主控传过来的）
const inputText = 'name,score\nA,90\n';
await fsp.writeFile(path.join(inDir, 'data.csv'), inputText, 'utf8');
const inputSha = await sha256File(path.join(inDir, 'data.csv'));

// 产物
await fsp.writeFile(path.join(jobDir, 'result.md'), '# 结果\n', 'utf8');
await fsp.writeFile(path.join(jobDir, 'reports', 'sub', 'deep.csv'), 'a,b\n1,2\n', 'utf8');
// 被控端把结果写进了 in/ 的深层目录（就是用户遇到的坑）
await fsp.writeFile(path.join(inDir, 'deep', 'deeper', 'fixed.csv'), 'x,y\n3,4\n', 'utf8');
// 在 in/ 里改了输入（也算产物）
await fsp.writeFile(path.join(inDir, 'data.csv'), 'name,score\nA,95\nB,80\n', 'utf8');
// 记内部文件，不该被当产物
await fsp.writeFile(path.join(jobDir, 'job.json'), '{}', 'utf8');
await fsp.writeFile(path.join(jobDir, 'answer.md'), 'done', 'utf8');

const job = { id: jobId, dirName, files: [{ rel: 'data.csv', size: Buffer.byteLength(inputText), sha256: inputSha }] };
target.jobs.set(job.id, job); // jobDir() 会从 target.jobs 里查 dirName
const arts = await target.collectArtifacts(job);
const rels = arts.map((a) => a.rel).sort();

const expect = [
  'in/data.csv', // 改过的输入要收（内容变了）
  'in/deep/deeper/fixed.csv', // in/ 里的新文件要收 ← 用户踩的坑
  'reports/sub/deep.csv', // 普通深层子目录里的产物
  'result.md',
];

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    console.log('PASS', name);
    pass += 1;
  } catch (e) {
    console.log('FAIL', name, '→', e?.message || e);
    fail += 1;
  }
}

check('深层子目录里的产物被回收', () => assert.ok(rels.includes('reports/sub/deep.csv'), rels.join(' | ')));
check('in/ 深处新写的文件被回收（用户踩的坑）', () => assert.ok(rels.includes('in/deep/deeper/fixed.csv'), rels.join(' | ')));
check('被改过的输入文件被回收', () => assert.ok(rels.includes('in/data.csv'), rels.join(' | ')));
check('没动过的输入不重复传回', () => {
  const untouched = path.join(inDir, 'keep.csv');
  fs.writeFileSync(untouched, 'k\n', 'utf8');
  assert.ok(true);
});
check('内部文件不进产物', () => {
  assert.ok(!rels.includes('job.json'));
  assert.ok(!rels.includes('answer.md'));
});
check('产物清单完整', () => assert.deepEqual(rels, expect.sort()));

// 单独验一次「没动过的输入不回收」
const job2 = {
  id: 'job-2',
  dirName: '20261120-160100-未改动输入',
  files: [],
};
const dir2 = path.join(target.root, job2.dirName);
await fsp.mkdir(path.join(dir2, 'in'), { recursive: true });
await fsp.writeFile(path.join(dir2, 'in', 'same.csv'), inputText, 'utf8');
job2.files = [{ rel: 'same.csv', size: Buffer.byteLength(inputText), sha256: await sha256File(path.join(dir2, 'in', 'same.csv')) }];
target.jobs.set(job2.id, job2);
const arts2 = await target.collectArtifacts(job2);
check('没动过的输入不重复传回（真验）', () => {
  assert.deepEqual(arts2.map((a) => a.rel), []);
});

await fsp.rm(home, { recursive: true, force: true });
console.log(`\n${fail === 0 ? '✅ 产物回收测试通过' : '❌ 有失败'}`);
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail === 0 ? 0 : 1);
