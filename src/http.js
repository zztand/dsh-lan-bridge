import http from 'node:http';
import fs from 'node:fs';
import { sanitizeRel } from './util.js';

export function createRouter() {
  const routes = [];

  function add(method, pattern, handler) {
    routes.push({ method, pattern, handler });
  }

  async function dispatch(req, res, url) {
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.pattern.exec(url.pathname);
      if (!m) continue;
      await r.handler(req, res, m.groups || {}, url.searchParams);
      return true;
    }
    return false;
  }

  return { add, dispatch, routes };
}

export function sendJson(res, status, body) {
  const text = JSON.stringify(body ?? null);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

export function sendText(res, status, text, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, {
    'content-type': type,
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

export function sendFile(res, absPath) {
  fs.stat(absPath, (err, st) => {
    if (err || !st.isFile()) return sendJson(res, 404, { ok: false, error: '文件不存在' });
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': st.size,
      'cache-control': 'no-store',
      'x-file-name': encodeURIComponent(absPath.split(/[\\/]/).pop() || 'file'),
    });
    fs.createReadStream(absPath).pipe(res);
  });
}

export async function readJsonBody(req, limit = 4 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error(`请求体超过上限 ${limit} 字节`);
    chunks.push(chunk);
  }
  if (!size) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('请求体不是合法 JSON');
  }
}

export function joinRel(root, rel) {
  const safe = sanitizeRel(rel);
  return { abs: root + (root.endsWith('\\') || root.endsWith('/') ? '' : (process.platform === 'win32' ? '\\' : '/')) + safe.split('/').join(process.platform === 'win32' ? '\\' : '/'), rel: safe };
}

export function listen(server, host, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve(server.address());
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

export function remoteIp(req) {
  const raw = req.socket?.remoteAddress || '';
  return raw.replace(/^::ffff:/, '');
}

export function normalizePathname(p) {
  return p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p;
}

export { http };
