import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import fsp from 'node:fs/promises';
import crypto from 'node:crypto';
import { ensureDir, sanitizeRel, sha256File } from './util.js';

const DEFAULT_TIMEOUT = 30000;

/**
 * 复用到目标机的 TCP 连接。上千个小文件时，每传一个文件都重新握手（+ TIME_WAIT）
 * 会让局域网传输掉到几百 KB/s，所以这里统一开 keep-alive 并允许多条并发。
 */
const agent = new http.Agent({ keepAlive: true, maxSockets: 8, keepAliveMsecs: 15000 });

export class LanError extends Error {
  constructor(message, statusCode) {
    super(message);
    this.name = 'LanError';
    this.statusCode = statusCode || 0;
  }
}

function hostKey(host, port) {
  return `${host}:${port}`;
}

function baseHeaders(state, host, port) {
  const h = {
    'x-dsh-lan-id': state.id,
    'x-dsh-lan-name': encodeURIComponent(state.name),
    'x-dsh-lan-version': '1.0.0',
  };
  if (state.secret) h['x-dsh-lan-secret'] = state.secret;
  if (host && port) {
    const key = hostKey(host, port);
    const token = state.tokens?.[key];
    if (token) h['x-dsh-lan-token'] = String(token);
    const code = state.hostCodes?.[key];
    if (code) h['x-dsh-lan-code'] = String(code);
  }
  return h;
}

function fail(res, fallback) {
  const err = new LanError(res.body?.error || fallback, res.status);
  if (res.body?.code) err.code = res.body.code;
  if (res.body?.requestId) err.requestId = res.body.requestId;
  if (res.body?.requester) err.requester = res.body.requester;
  return err;
}

export function request({ host, port, method = 'GET', path, headers = {}, json, raw, timeoutMs = DEFAULT_TIMEOUT, signal }) {
  return new Promise((resolve, reject) => {
    const h = { ...headers };
    let payload = null;
    if (json !== undefined) {
      payload = Buffer.from(JSON.stringify(json), 'utf8');
      h['content-type'] = 'application/json; charset=utf-8';
      h['content-length'] = String(payload.length);
    } else if (raw) {
      payload = raw;
      h['content-type'] = 'application/octet-stream';
      h['content-length'] = String(raw.length);
    }
    const req = http.request({ host, port, method, path, headers: h, timeout: timeoutMs, agent }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, text, body });
      });
    });
    req.on('timeout', () => req.destroy(new LanError(`连接 ${host}:${port} 超时`, 0)));
    req.on('error', (e) => reject(new LanError(e?.message || '网络错误', 0)));
    signal?.addEventListener?.('abort', () => req.destroy(new LanError('已取消', 0)), { once: true });
    if (payload) req.end(payload);
    else req.end();
  });
}

export async function hello({ state, host, port, timeoutMs = 4000 }) {
  const res = await request({
    host, port, path: '/api/hello', headers: baseHeaders(state, host, port), timeoutMs,
  });
  if (!res.ok) throw new LanError(`目标 ${host}:${port} 返回 ${res.status}：${res.text.slice(0, 200)}`, res.status);
  return res.body;
}

export async function createJob({ state, host, port, prompt, label, timeoutMinutes, bytesPlanned }) {
  const res = await request({
    host, port, method: 'POST', path: '/api/jobs', headers: baseHeaders(state, host, port),
    json: { prompt, label, timeoutMinutes, bytesPlanned: Number(bytesPlanned) || 0, master: { id: state.id, name: state.name } },
    timeoutMs: 20000,
  });
  if (!res.ok) throw fail(res, );
  return res.body;
}

/** 远端这个任务里的某个文件收了没有、哈希是多少（断点续传用）。 */
export async function fileStatus({ state, host, port, jobId, rel, timeoutMs = 8000 }) {
  const res = await request({
    host, port, method: 'GET',
    path: `/api/jobs/${encodeURIComponent(jobId)}/file?rel=${encodeURIComponent(sanitizeRel(rel))}`,
    headers: baseHeaders(state, host, port),
    timeoutMs,
  });
  if (!res.ok) return { rel, exists: false, size: 0, sha256: '' };
  return res.body || { rel, exists: false, size: 0, sha256: '' };
}

export async function uploadFile({ state, host, port, jobId, rel, abs, size, onProgress, signal, expectSha }) {
  const safeRel = sanitizeRel(rel);
  const query = `?rel=${encodeURIComponent(safeRel)}`;

  // 断点续传：远端这个文件已经收好且哈希一致，就别再传一遍。
  if (expectSha) {
    try {
      const st = await fileStatus({ state, host, port, jobId, rel: safeRel });
      if (st?.exists && st.sha256 === expectSha) {
        onProgress?.(size);
        return { rel: safeRel, bytes: size, sha256: st.sha256, skipped: true };
      }
    } catch {
      // 查不到就当没传过，正常上传。
    }
  }

  const shaQuery = expectSha ? `&sha256=${expectSha}` : '';
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    let sent = 0;
    const req = http.request({
      host, port, method: 'PUT',
      path: `/api/jobs/${encodeURIComponent(jobId)}/file${query}${shaQuery}`,
      headers: { ...baseHeaders(state, host, port), 'content-type': 'application/octet-stream', 'content-length': String(size) },
      timeout: 120000,
      agent,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = JSON.parse(text); } catch {}
        if (res.statusCode >= 200 && res.statusCode < 300) {
          const localHash = hash.digest('hex');
          if (body?.sha256 && body.sha256 !== localHash) {
            reject(new LanError(`文件 ${rel} 传输后校验不一致（本地 ${localHash.slice(0, 12)}… / 远端 ${String(body.sha256).slice(0, 12)}…）`, 0));
            return;
          }
          resolve({ rel: safeRel, bytes: sent, sha256: body?.sha256 || localHash });
        } else {
          reject(new LanError(body?.error || `上传 ${rel} 失败（HTTP ${res.statusCode}）`, res.statusCode));
        }
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new LanError(`上传 ${rel} 超时`, 0)));
    req.on('error', (e) => reject(new LanError(e?.message || '上传失败', 0)));
    signal?.addEventListener?.('abort', () => req.destroy(new LanError('已取消', 0)), { once: true });

    const rs = fs.createReadStream(abs);
    rs.on('data', (chunk) => {
      sent += chunk.length;
      hash.update(chunk);
      onProgress?.(sent);
    });
    rs.on('error', (e) => { req.destroy(e); reject(e); });
    rs.pipe(req);
  });
}

export async function upgrade({ state, host, port, zipPath, onProgress, signal }) {
  const st = fs.statSync(zipPath);
  const size = st.size;
  const label = path.basename(zipPath);
  return new Promise((resolve, reject) => {
    let sent = 0;
    const req = http.request({
      host, port, method: 'PUT', path: '/api/upgrade',
      headers: {
        ...baseHeaders(state, host, port),
        'content-type': 'application/zip',
        'content-length': String(size),
        'x-dsh-lan-filename': encodeURIComponent(label),
      },
      timeout: 300000,
      agent,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = JSON.parse(text); } catch {}
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(body || { ok: true });
        } else {
          const err = new LanError(body?.error || `升级失败（HTTP ${res.statusCode}）`, res.statusCode);
          err.report = body;
          reject(err);
        }
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new LanError('推送升级包超时', 0)));
    req.on('error', (e) => reject(e instanceof LanError ? e : new LanError(e?.message || '推送升级包失败', 0)));
    signal?.addEventListener?.('abort', () => req.destroy(new LanError('已取消', 0)), { once: true });

    const rs = fs.createReadStream(zipPath);
    rs.on('data', (chunk) => { sent += chunk.length; onProgress?.(sent, size); });
    rs.on('error', (e) => { req.destroy(e); reject(e); });
    rs.pipe(req);
  });
}

export async function startJob({ state, host, port, jobId }) {
  const res = await request({
    host, port, method: 'POST', path: `/api/jobs/${encodeURIComponent(jobId)}/start`,
    headers: baseHeaders(state, host, port), json: {}, timeoutMs: 20000,
  });
  if (!res.ok) throw fail(res, );
  return res.body;
}

export async function getJob({ state, host, port, jobId, timeoutMs = 15000 }) {
  const res = await request({
    host, port, path: `/api/jobs/${encodeURIComponent(jobId)}`,
    headers: baseHeaders(state, host, port), timeoutMs,
  });
  if (!res.ok) throw fail(res, );
  return res.body;
}

export async function listJobs({ state, host, port, timeoutMs = 15000 }) {
  const res = await request({ host, port, path: '/api/jobs', headers: baseHeaders(state, host, port), timeoutMs });
  if (!res.ok) throw fail(res, `查询任务列表失败（HTTP ${res.status}）`);
  return res.body;
}

export async function cancelJob({ state, host, port, jobId }) {
  const res = await request({
    host, port, method: 'POST', path: `/api/jobs/${encodeURIComponent(jobId)}/cancel`,
    headers: baseHeaders(state, host, port), json: {}, timeoutMs: 15000,
  });
  if (!res.ok) throw fail(res, );
  return res.body;
}

export async function pairStatus({ state, host, port, requestId, timeoutMs = 8000 }) {
  const res = await request({
    host, port, path: `/api/pair/status?requestId=${encodeURIComponent(requestId)}`,
    headers: baseHeaders(state, host, port), timeoutMs,
  });
  if (!res.ok) return { ok: false, status: 'expired', error: res.body?.error || `HTTP ${res.status}` };
  return res.body || { ok: false, status: 'unknown' };
}

export async function importPackage({ state, host, port, dir, label }) {
  const res = await request({
    host, port, method: 'POST', path: '/api/import', headers: baseHeaders(state, host, port),
    json: { dir, label }, timeoutMs: 120000,
  });
  if (!res.ok) throw fail(res, );
  return res.body;
}

export async function downloadArtifact({ state, host, port, jobId, rel, dest, onProgress, signal }) {
  const safeRel = sanitizeRel(rel);
  ensureDir(dest.replace(/[\\/][^\\/]+$/, ''));
  await new Promise((resolve, reject) => {
    const req = http.request({
      host, port, method: 'GET',
      path: `/api/jobs/${encodeURIComponent(jobId)}/artifact?rel=${encodeURIComponent(safeRel)}`,
      headers: baseHeaders(state, host, port), timeout: 120000,
    }, (res) => {
      if (res.statusCode !== 200) {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => reject(new LanError(`下载 ${safeRel} 失败（HTTP ${res.statusCode}）`, res.statusCode)));
        return;
      }
      let got = 0;
      const ws = fs.createWriteStream(dest);
      res.on('data', (c) => { got += c.length; onProgress?.(got); });
      res.on('error', reject);
      ws.on('error', reject);
      ws.on('finish', () => resolve({ rel: safeRel, bytes: got }));
      res.pipe(ws);
    });
    req.on('timeout', () => req.destroy(new LanError(`下载 ${safeRel} 超时`, 0)));
    req.on('error', (e) => reject(new LanError(e?.message || '下载失败', 0)));
    signal?.addEventListener?.('abort', () => req.destroy(new LanError('已取消', 0)), { once: true });
    req.end();
  });
}

export async function statFiles(dir) {
  const st = await fsp.stat(dir).catch(() => null);
  return !!st;
}
