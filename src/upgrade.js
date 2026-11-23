import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { ensureDir, dshHome, readJson, writeJson, nowIso } from './util.js';

const IS_WIN = process.platform === 'win32';
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.cache']);

function profileDir() {
  const fromEnv = String(process.env.DSH_PROFILE_DIR || '').trim();
  if (fromEnv) return fromEnv;
  const profile = String(process.env.DSH_PROFILE || 'desktop').trim() || 'desktop';
  return path.join(dshHome(), 'profiles', profile);
}

/** 清单里的依赖写法 → 本地目录（link: / file: / 裸路径）。不是本地目录就返回 ''。 */
export function localDirOfSpec(spec) {
  const raw = String(spec || '').trim();
  if (!raw) return '';
  const m = /^(?:link|file):(.+)$/i.exec(raw);
  const target = m ? m[1] : (/^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith('/') ? raw : '');
  if (!target) return '';
  return path.resolve(target.replace(/\//g, path.sep));
}

function copyTree(from, to, { skipDirs = SKIP_DIRS } = {}) {
  const copied = [];
  const walk = (src, dst) => {
    ensureDir(dst);
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name)) continue;
        walk(path.join(src, entry.name), path.join(dst, entry.name));
      } else if (entry.isFile()) {
        fs.copyFileSync(path.join(src, entry.name), path.join(dst, entry.name));
        copied.push(path.join(entry.name));
      }
    }
  };
  walk(from, to);
  return copied;
}

function extractZip(zipPath, destDir) {
  ensureDir(destDir);
  if (IS_WIN) {
    execFileSync('powershell', [
      '-NoProfile', '-NonInteractive', '-Command',
      `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
    ], { stdio: 'pipe', timeout: 120000, windowsHide: true });
    return;
  }
  try {
    execFileSync('unzip', ['-o', '-q', zipPath, '-d', destDir], { stdio: 'pipe', timeout: 120000 });
  } catch {
    execFileSync('tar', ['-xf', zipPath, '-C', destDir], { stdio: 'pipe', timeout: 120000 });
  }
}

/** 解压后的目录里找真正放着 package.json 的那一层（zip 常常多套一层目录）。 */
function findPackageRoot(dir) {
  const direct = path.join(dir, 'package.json');
  if (fs.existsSync(direct)) return dir;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(dir, entry.name);
    if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
  }
  return '';
}

function findPnpm() {
  const candidates = [];
  const exeDir = path.dirname(process.execPath);
  candidates.push(
    path.join(exeDir, 'resources', 'app.asar.unpacked', 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'),
    path.join(exeDir, 'resources', 'app', 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'),
    path.join(dshHome(), 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'),
  );
  for (const c of candidates) {
    if (fs.existsSync(c)) return { cmd: process.execPath, args: [c], label: c };
  }
  try {
    const out = execFileSync(IS_WIN ? 'where' : 'which', ['pnpm'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    const first = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
    if (first) return { cmd: first, args: [], label: first };
  } catch { /* 没装 pnpm */ }
  return null;
}

/**
 * 用主控机传来的 zip 升级本机插件。
 * 优先「原地覆盖」：清单里 link/file 指向一个普通目录时，把新文件覆盖进去即可，
 * 不需要动 pnpm、不需要改清单，重启 DSH 就生效。
 * 只有清单里没指向本地目录时才复制一份到 <DSH_HOME>/plugins 下并改清单（这条会用到 pnpm）。
 */
export async function applyUpgrade({ zipPath, log, dryRun = false }) {
  const result = {
    ok: false,
    fromVersion: '',
    toVersion: '',
    mode: '',
    installDir: '',
    profileDir: profileDir(),
    needsRestart: true,
    steps: [],
    error: '',
    manual: '',
  };
  const say = (s) => { result.steps.push(s); log?.info?.(`[upgrade] ${s}`); };

  if (!zipPath || !fs.existsSync(zipPath)) {
    result.error = `升级包不存在：${zipPath}`;
    return result;
  }

  const stageBase = path.join(dshHome(), 'dsh-lan', 'upgrade');
  const stageDir = path.join(stageBase, `stage-${Date.now().toString(36)}`);
  try {
    say(`解压升级包到 ${stageDir}`);
    extractZip(zipPath, stageDir);
  } catch (e) {
    result.error = `解压失败：${e?.message || e}`;
    return result;
  }

  const pkgRoot = findPackageRoot(stageDir);
  if (!pkgRoot) {
    result.error = '升级包里没找到 package.json';
    return result;
  }
  const incoming = readJson(path.join(pkgRoot, 'package.json'), null);
  if (!incoming?.name || !incoming?.version) {
    result.error = '升级包的 package.json 缺 name/version';
    return result;
  }
  result.toVersion = String(incoming.version);
  say(`升级包：${incoming.name}@${incoming.version}`);

  const profileFile = path.join(result.profileDir, 'package.json');
  const profile = readJson(profileFile, null);
  if (!profile) {
    result.error = `读不到 profile 清单：${profileFile}`;
    return result;
  }
  const deps = profile.dependencies || {};
  const spec = deps[incoming.name] || '';
  const linkedDir = localDirOfSpec(spec);
  result.fromVersion = linkedDir ? String(readJson(path.join(linkedDir, 'package.json'), {})?.version || '') : '';
  if (linkedDir) say(`清单里 ${incoming.name} → ${spec}（当前 ${result.fromVersion || '未知'}）`);

  if (linkedDir && fs.existsSync(linkedDir)) {
    // 首选：原地覆盖。
    result.mode = 'inplace';
    result.installDir = linkedDir;
    if (dryRun) {
      result.ok = true;
      say('（预演）会把新文件覆盖进去');
      return result;
    }
    const backup = `${path.join(linkedDir, 'package.json')}`;
    if (fs.existsSync(backup)) {
      const bakName = `package.json.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      fs.copyFileSync(backup, path.join(linkedDir, bakName));
      say(`已备份原 package.json → ${bakName}`);
    }
    try {
      const copied = copyTree(pkgRoot, linkedDir);
      say(`覆盖了 ${copied.length} 个文件`);
    } catch (e) {
      result.error = `覆盖失败：${e?.message || e}`;
      return result;
    }
    const after = readJson(path.join(linkedDir, 'package.json'), {});
    if (String(after?.version || '') !== result.toVersion) {
      result.error = `覆盖后版本没变（现在 ${after?.version || '空'}），可能被占用或权限不足`;
      return result;
    }
    result.ok = true;
    say(`已覆盖到 ${linkedDir}，版本 ${result.toVersion}；重启 DSH 后生效`);
    return result;
  }

  // 次选：复制到 <DSH_HOME>/plugins 并改清单（需要 pnpm）。
  result.mode = 'reinstall';
  const destDir = path.join(dshHome(), 'plugins', `${incoming.name}-${result.toVersion}`);
  result.installDir = destDir;
  if (dryRun) {
    result.ok = true;
    say(`（预演）会装到 ${destDir} 并改清单`);
    return result;
  }
  try {
    ensureDir(destDir);
    copyTree(pkgRoot, destDir);
    say(`已复制到 ${destDir}`);
  } catch (e) {
    result.error = `复制失败：${e?.message || e}`;
    return result;
  }

  const nextProfile = readJson(profileFile, {}) || {};
  nextProfile.dependencies = { ...(nextProfile.dependencies || {}), [incoming.name]: `link:${destDir.replace(/\\/g, '/')}` };
  nextProfile.dsh = nextProfile.dsh || {};
  nextProfile.dsh.profile = nextProfile.dsh.profile || {};
  nextProfile.dsh.profile.bundles = Array.isArray(nextProfile.dsh.profile.bundles) ? nextProfile.dsh.profile.bundles : [];
  if (!nextProfile.dsh.profile.bundles.includes(incoming.name)) nextProfile.dsh.profile.bundles.push(incoming.name);
  writeJson(profileFile, nextProfile);
  say('已把 profile 清单指向新目录');

  const pnpm = findPnpm();
  if (!pnpm) {
    result.manual = `在那台电脑上用普通 PowerShell 执行：cd "${result.profileDir}" ; pnpm install`;
    result.error = '找不到 pnpm，需要手动跑一次 pnpm install';
    return result;
  }
  try {
    execFileSync(pnpm.cmd, [...pnpm.args, 'install', '--prefer-offline'], {
      cwd: result.profileDir, stdio: 'pipe', timeout: 180000, windowsHide: true,
    });
    say(`pnpm install 完成（${pnpm.label}）`);
  } catch (e) {
    result.manual = `在那台电脑上用普通 PowerShell 执行：cd "${result.profileDir}" ; pnpm install`;
    result.error = `pnpm install 失败：${String(e?.stderr || e?.message || e).slice(0, 400)}`;
    return result;
  }
  result.ok = true;
  say('装好了，重启 DSH 后生效');
  return result;
}

/** 把上传上来的 zip 落到 <DSH_HOME>/dsh-lan/upgrade 下，返回本地路径。 */
export async function receiveUpgradeZip(stream, { name = '' } = {}) {
  const dir = ensureDir(path.join(dshHome(), 'dsh-lan', 'upgrade'));
  const safeName = String(name || 'plugin.zip').replace(/[\\/:*?"<>|]/g, '_') || 'plugin.zip';
  const file = path.join(dir, `${Date.now().toString(36)}-${safeName}`);
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(file);
    let bytes = 0;
    stream.on('data', (c) => { bytes += c.length; });
    stream.on('error', reject);
    out.on('error', reject);
    out.on('finish', () => resolve());
    stream.pipe(out);
    // 上限 64 MB，够任何插件包了；超了直接断开，别把磁盘写满。
    stream.on('data', () => { if (bytes > 64 * 1024 * 1024) { stream.destroy(); reject(new Error('升级包太大（>64MB）')); } });
  });
  return { file, size: fs.statSync(file).size };
}
