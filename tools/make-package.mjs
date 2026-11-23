// 打一个可以拷到别的电脑直接安装的包：dist/dsh-lan-bridge-<版本>.zip + 安装说明。
// 用法：node tools/make-package.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = pkg.version || '0.0.0';
const name = pkg.name || 'dsh-lan-bridge';

const dist = path.join(root, 'dist');
const stage = path.join(dist, '.stage');
const stagePkg = path.join(stage, name);
const zipPath = path.join(dist, `${name}-${version}.zip`);

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '.cache']);
const SKIP_FILES = new Set(['.DS_Store', 'Thumbs.db']);
const SKIP_EXT = new Set(['.log', '.zip']);

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      copyDir(path.join(from, entry.name), path.join(to, entry.name));
      continue;
    }
    if (SKIP_FILES.has(entry.name)) continue;
    if (SKIP_EXT.has(path.extname(entry.name).toLowerCase())) continue;
    fs.copyFileSync(path.join(from, entry.name), path.join(to, entry.name));
  }
}

function rmrf(p) {
  try { fs.rmSync(p, { recursive: true, force: true }); } catch {}
}

rmrf(stage);
copyDir(root, stagePkg);

const readme = `dsh-lan-bridge ${version} —— 局域网派活

装在哪台电脑，哪台电脑就能和别的装了它的电脑互相派活（对等，没有主机/从机之分）。

一、准备
  1) 目标电脑装好 DeepSeek Harness（DSH）并能正常启动。
  2) 把本压缩包解压出来，得到一个 dsh-lan-bridge 文件夹。

二、安装（两种方式，任选其一）
  A. 在 DSH 里装（推荐）
     - 打开 DSH 左侧栏「插件」→ 安装本地插件/bundle，选中解压出来的 dsh-lan-bridge 文件夹。
     - 或者让 DSH 的对话里执行：plugin_manager install_bundle target="<解压后的绝对路径>"
  B. 手工放到 profile 里
     - 把 dsh-lan-bridge 整个文件夹复制到 %USERPROFILE%\\.dsh\\profiles\\desktop\\node_modules\\ 下，
       然后在 DSH 里把插件 enable 一次。

三、装完检查
  - DSH 左侧栏出现「局域网派活」图标 → 成功。
  - 没出现就刷新页面（Ctrl+Shift+R）；仍然没有就看 %USERPROFILE%\\.dsh\\dsh-lan\\bridge.log。

四、两台机器要能互相看见
  - 同一个网段；Windows 防火墙对「专用网络」放行 19390（UDP 19389 用于自动发现）。
  - 面板「主机 → 本机当主控」里点「扫描局域网」，能扫到对方就说明通了。
  - 安全默认是「需要我确认」：对方第一次派活时，本机面板会弹出待确认，点一次「允许」即可；
    也可以两台机器填同一个共享口令，或者用 6 位配对码。

五、从对话里派活
  - 「把这个任务派给 XX 电脑」 → 会弹框让你选主机；文件由 agent 自己从对话上下文里找出来带上。
  - 进度在左侧栏面板里，也可以按设定的频率直接播报到对话里。
`;

fs.writeFileSync(path.join(dist, `安装说明-${version}.txt`), readme, 'utf8');
fs.copyFileSync(path.join(dist, `安装说明-${version}.txt`), path.join(stagePkg, '安装说明.txt'));

// Windows 用 Compress-Archive；其它平台退回 tar（bsdtar 支持 zip）。
rmrf(zipPath);
let res;
if (process.platform === 'win32') {
  res = spawnSync('powershell', [
    '-NoProfile', '-NonInteractive', '-Command',
    `Compress-Archive -Path '${stagePkg.replace(/'/g, "''")}' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`,
  ], { stdio: 'inherit' });
} else {
  res = spawnSync('tar', ['-a', '-c', '-f', zipPath, '-C', stage, name], { stdio: 'inherit' });
}
rmrf(stage);

if (res.status !== 0) {
  console.error('打包失败：', res.error?.message || `退出码 ${res.status}`);
  process.exit(1);
}

const size = fs.statSync(zipPath).size;
console.log(`✅ 安装包：${zipPath}`);
console.log(`   版本 ${version}，${(size / 1024).toFixed(1)} KB`);
console.log(`   说明：${path.join(dist, `安装说明-${version}.txt`)}`);
