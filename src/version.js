import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 版本号只写一份：从 package.json 读，避免 api.js / index.js 里各写一份飘。
 *
 * 注意：这里刻意做成「每次读、按 mtime 缓存」，而不是模块级常量。
 * DSH 热重载插件时 node 的 ESM 模块缓存不一定会跟着失效，
 * 写成常量会出现「package.json 已经是 1.4.0，hello 还回 1.3.0」这种鬼故事。
 */
const pkgPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
let cached = { mtimeMs: 0, version: '0.0.0' };

export function getVersion() {
  try {
    const { mtimeMs } = statSync(pkgPath);
    if (mtimeMs === cached.mtimeMs) return cached.version;
    const version = JSON.parse(readFileSync(pkgPath, 'utf8')).version || '0.0.0';
    cached = { mtimeMs, version };
    return version;
  } catch {
    return cached.version;
  }
}

export const VERSION = getVersion();
