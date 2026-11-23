import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

/**
 * 自升级链路的离线测试：不碰真实 profile，全部在临时目录里跑。
 * 用 DSH_HOME / DSH_PROFILE_DIR 把插件指到沙箱里，验证「原地覆盖」这条路。
 */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lanb-upgrade-'));
process.env.DSH_HOME = path.join(tmp, 'dsh');
process.env.DSH_PROFILE_DIR = path.join(tmp, 'dsh', 'profiles', 'desktop');

const { applyUpgrade, localDirOfSpec } = await import('../src/upgrade.js');

let pass = 0; let fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✅ ${name}`); } else { fail += 1; console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ''}`); }
}

const live = path.join(tmp, 'live-plugin');
fs.mkdirSync(live, { recursive: true });
fs.writeFileSync(path.join(live, 'package.json'), JSON.stringify({ name: 'dsh-lan-bridge', version: '1.0.0' }, null, 2));
fs.writeFileSync(path.join(live, 'old-only.txt'), 'old');
fs.mkdirSync(path.join(live, 'node_modules', 'x'), { recursive: true });
fs.writeFileSync(path.join(live, 'node_modules', 'x', 'keep.txt'), 'keep');

const profileDir = process.env.DSH_PROFILE_DIR;
fs.mkdirSync(profileDir, { recursive: true });
fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
  name: 'desktop-profile',
  dependencies: { 'dsh-lan-bridge': `link:${live.replace(/\\/g, '/')}` },
}, null, 2));

// 造一个「新版本」的安装包：多套一层目录，和 tools/make-package.mjs 的产物结构一致。
const stage = path.join(tmp, 'stage-src', 'dsh-lan-bridge-2.0.0');
fs.mkdirSync(stage, { recursive: true });
fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ name: 'dsh-lan-bridge', version: '2.0.0' }, null, 2));
fs.writeFileSync(path.join(stage, 'new-file.js'), 'export const NEW = 1;\n');
fs.mkdirSync(path.join(stage, 'src'), { recursive: true });
fs.writeFileSync(path.join(stage, 'src', 'deep.js'), 'export const DEEP = 1;\n');
const zip = path.join(tmp, 'dsh-lan-bridge-2.0.0.zip');
execFileSync('powershell', ['-NoProfile', '-Command',
  `Compress-Archive -Path '${path.join(tmp, 'stage-src', '*')}' -DestinationPath '${zip}' -Force`],
{ stdio: 'pipe', timeout: 60000, windowsHide: true });

console.log('localDirOfSpec');
check('link: 写法能解析出目录', localDirOfSpec(`link:${live.replace(/\\/g, '/')}`) === path.resolve(live), localDirOfSpec(`link:${live}`));
check('file: 写法能解析出目录', localDirOfSpec(`file:${live.replace(/\\/g, '/')}`) === path.resolve(live));
check('空写法返回空串', localDirOfSpec('') === '');
check('npm 包名不是本地目录', localDirOfSpec('^1.2.3') === '');

console.log('applyUpgrade（原地覆盖）');
const report = await applyUpgrade({ zipPath: zip });
check('返回 ok', report.ok === true, report.error);
check('mode 是 inplace', report.mode === 'inplace', report.mode);
check('识别出 fromVersion 1.0.0', report.fromVersion === '1.0.0', report.fromVersion);
check('识别出 toVersion 2.0.0', report.toVersion === '2.0.0', report.toVersion);
check('installDir 指向原来那个目录', path.resolve(report.installDir) === path.resolve(live), report.installDir);
check('版本已更新', JSON.parse(fs.readFileSync(path.join(live, 'package.json'), 'utf8')).version === '2.0.0');
check('新文件被复制进来', fs.existsSync(path.join(live, 'new-file.js')));
check('子目录里的文件也进来了', fs.existsSync(path.join(live, 'src', 'deep.js')));
check('旧文件没有被删（覆盖语义）', fs.existsSync(path.join(live, 'old-only.txt')));
check('node_modules 没被动', fs.existsSync(path.join(live, 'node_modules', 'x', 'keep.txt')));
check('备份了原 package.json', fs.readdirSync(live).some((f) => f.startsWith('package.json.bak-')));
check('步骤里带中文说明', report.steps.some((s) => s.includes('覆盖')), report.steps.join(' | '));
check('需要重启 DSH', report.needsRestart === true);

console.log('异常输入');
const bad = await applyUpgrade({ zipPath: path.join(tmp, '不存在.zip') });
check('包不存在时报错不抛', bad.ok === false && /不存在/.test(bad.error), bad.error);
const notZip = path.join(tmp, 'not-a.zip');
fs.writeFileSync(notZip, 'this is not a zip');
const bad2 = await applyUpgrade({ zipPath: notZip });
check('不是 zip 时报错不抛', bad2.ok === false && Boolean(bad2.error), bad2.error);

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`);
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 忽略 */ }
process.exit(fail ? 1 : 0);
