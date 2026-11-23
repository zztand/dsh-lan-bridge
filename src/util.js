import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

export const IS_WIN = process.platform === 'win32';

export const SKIP_DIRS = new Set([
  'node_modules', '.git', '.svn', '.hg', '__pycache__', '.venv', 'venv',
  '.idea', '.vscode', '$RECYCLE.BIN', 'System Volume Information',
  'Windows', 'Program Files', 'Program Files (x86)',
]);

export function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

export function stateRoot() {
  return path.join(dshHome(), 'dsh-lan');
}

export function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
  return p;
}

export function uuid() {
  return crypto.randomUUID();
}

export function randomId(prefix = '') {
  return prefix + crypto.randomBytes(6).toString('hex');
}

export function nowIso() {
  return new Date().toISOString();
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJson(file, value) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

export function appendLine(file, line) {
  try {
    ensureDir(path.dirname(file));
    fs.appendFileSync(file, line + '\n', 'utf8');
  } catch {}
}

/** 只接受相对路径；拒绝盘符、绝对路径、.. 与控制字符。 */
export function sanitizeRel(rel) {
  if (typeof rel !== 'string' || !rel.trim()) throw new Error('文件相对路径为空');
  let s = rel.replace(/\\/g, '/');
  if (/^[a-zA-Z]:/.test(s)) throw new Error(`不接受绝对路径: ${rel}`);
  s = s.replace(/^\/+/, '');
  const parts = [];
  for (const seg of s.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') throw new Error(`路径不能包含 ..: ${rel}`);
    if (/[\u0000-\u001f]/.test(seg)) throw new Error('路径含控制字符');
    parts.push(seg);
  }
  if (!parts.length) throw new Error(`无效路径: ${rel}`);
  return parts.join('/');
}

/** 递归列出文件（跳过符号链接与常见噪声目录）。 */
export async function walkFiles(root, opts = {}) {
  const skipDirs = opts.skipDirs || SKIP_DIRS;
  const maxFiles = opts.maxFiles || 20000;
  const maxBytes = opts.maxBytes || 32 * 1024 ** 3;
  const out = [];
  let total = 0;

  async function visit(dir, prefix) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (e) {
      if (!prefix) throw new Error(`读不到目录 ${dir}: ${e.message}`);
      return;
    }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      const abs = path.join(dir, e.name);
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (skipDirs.has(e.name)) continue;
        await visit(abs, rel);
        continue;
      }
      if (!e.isFile()) continue;
      let st;
      try { st = await fsp.stat(abs); } catch { continue; }
      if (out.length >= maxFiles) throw new Error(`文件数超过上限 ${maxFiles}`);
      total += st.size;
      if (total > maxBytes) throw new Error(`文件总大小超过上限 ${fmtBytes(maxBytes)}`);
      out.push({ abs, rel, size: st.size, mtimeMs: st.mtimeMs });
    }
  }

  const st = await fsp.stat(root).catch(() => null);
  if (!st) throw new Error(`路径不存在: ${root}`);
  if (st.isFile()) return [{ abs: root, rel: path.basename(root), size: st.size, mtimeMs: st.mtimeMs }];
  await visit(root, '');
  return out;
}

export async function sha256File(file) {
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    const rs = fs.createReadStream(file);
    rs.on('data', (c) => hash.update(c));
    rs.on('error', reject);
    rs.on('end', resolve);
  });
  return hash.digest('hex');
}

export function sha256Text(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

// 盘上还剩多少空间（字节）。取不到就返回 null，调用方按“不知道”处理，不要把任务卡死。
export function freeBytes(dir) {
  // 目录还不存在时 statfs 会直接失败，往上找到最近的已存在目录再问。
  let cur = path.resolve(String(dir || '.'));
  for (let i = 0; i < 32; i += 1) {
    try {
      const st = fs.statfsSync(cur);
      const size = Number(st.bavail) * Number(st.bsize);
      return Number.isFinite(size) ? size : null;
    } catch {
      const up = path.dirname(cur);
      if (!up || up === cur) return null;
      cur = up;
    }
  }
  return null;
}

export function fmtBytes(n) {

  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export function fmtDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分 ${s % 60} 秒`;
  return `${Math.floor(m / 60)} 时 ${m % 60} 分`;
}

export function clampText(text, maxLen) {
  if (typeof text !== 'string') return '';
  return text.length > maxLen ? `${text.slice(0, maxLen)}\n…（已截断，共 ${text.length} 字符）` : text;
}

/** 输出净化：DSH 只接受 lossless JSON。 */
export function plain(value) {
  return JSON.parse(JSON.stringify(value ?? null));
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('已取消'));
    const t = setTimeout(() => { cleanup(); resolve(); }, ms);
    const onAbort = () => { cleanup(); reject(new Error('已取消')); };
    function cleanup() {
      clearTimeout(t);
      signal?.removeEventListener?.('abort', onAbort);
    }
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

export function localAddresses() {
  const list = [];
  const ifaces = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      list.push({ name, address: a.address, netmask: a.netmask });
    }
  }
  return list;
}

export function isPrivateIPv4(ip) {
  if (typeof ip !== 'string') return false;
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return false;
  return false;
}

/**
 * 把一句人话（任务名）变成安全、可读的文件夹名：
 * 去掉 \ / : * ? " < > | 与控制字符，空白变 -，太长截断。
 */
export function fileSlug(text, max = 32) {
  const raw = String(text || '').trim();
  if (!raw) return '';
  const cleaned = raw
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    // 显示用的分隔符（并行派活会在任务名后面加「 · 机器名」）不要进目录名
    .replace(/[·•｜|]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return cleaned.length > max ? cleaned.slice(0, max).replace(/-+$/g, '') : cleaned;
}
