import fs from 'node:fs';
import path from 'node:path';
import { ensureDir } from './util.js';

const MAX_BYTES = 2 * 1024 * 1024;

export class Logger {
  constructor(dir, tag = 'bridge') {
    this.dir = dir;
    this.file = path.join(dir, `${tag}.log`);
    ensureDir(dir);
  }

  write(level, ...parts) {
    const line = `${new Date().toISOString()} [${level}] ${parts
      .map((p) => (typeof p === 'string' ? p : safeJson(p)))
      .join(' ')}`;
    try {
      const st = fs.statSync(this.file);
      if (st.size > MAX_BYTES) fs.renameSync(this.file, this.file + '.1');
    } catch {}
    try {
      fs.appendFileSync(this.file, line + '\n');
    } catch {}
    if (level === 'error') console.error('[dsh-lan-bridge]', line);
    else if (level === 'debug') console.debug('[dsh-lan-bridge]', line);
  }

  info(...p) { this.write('info', ...p); }
  warn(...p) { this.write('warn', ...p); }
  error(...p) { this.write('error', ...p); }
  debug(...p) { this.write('debug', ...p); }
}

function safeJson(v) {
  try { return JSON.stringify(v); } catch { return String(v); }
}
