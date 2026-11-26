#!/usr/bin/env node
// 面板接口的同源校验：挂上去的 /dsh-lan/* 必须只接受本机 DSH 页面发起的请求。
// 这一套是 1.9.10 加的——之前 GET 完全不校验，任何网页（或 DNS rebinding）都能读 /dsh-lan/state。
import http from 'node:http';
import { mountUiApi, checkSameOrigin, PREFIX } from '../src/uiapi.js';

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, extra = '') {
  pass += 1;
  console.log(`  ✅ ${name}${extra ? ` — ${extra}` : ''}`);
}
function no(name, detail) {
  fail += 1;
  failures.push(`${name}: ${detail}`);
  console.log(`  ❌ ${name} — ${detail}`);
}
function is(name, actual, expected) {
  if (actual === expected) ok(name, String(actual));
  else no(name, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}

// ---- 迷你 webServer：把 register() 收到的 exact 路由接到一个真实 http 服务器上 ----
const handlers = new Map();
let port = 0;
const service = {
  snapshot: () => ({ self: { name: 'test-host', lanPort: 19390 }, hosts: [], jobs: [], security: {}, settings: {} }),
  config: (patch) => ({ workerApproval: patch?.workerApproval || 'never' }),
  syncJobs: async () => 0,
};
const log = { info() {}, warn() {}, debug() {}, error() {} };

const server = http.createServer((req, res) => {
  const path = String(req.url || '/').split('?')[0];
  const handler = handlers.get(`exact:${path}`) || handlers.get(`prefix:${path}`);
  if (!handler) {
    res.statusCode = 404;
    res.end('nope');
    return;
  }
  Promise.resolve(handler(req, res)).catch((e) => {
    res.statusCode = 500;
    res.end(String(e?.message || e));
  });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
port = server.address().port;
const origin = `http://127.0.0.1:${port}`;

const webServer = {
  getOrigin: () => origin,
  register(route) {
    const key = `${route.kind}:${route.path}`;
    handlers.set(key, route.handler);
    return () => handlers.delete(key);
  },
};

const dispose = mountUiApi({ webServer, service, state: { settings: {} }, log, rootDir: process.cwd() });
ok('mountUiApi 挂上了路由', `${handlers.size} 条`);

/** 用原始 http 请求，才能自由伪造 Host / Origin / Sec-Fetch-Site。 */
function call(path, { method = 'GET', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method, headers: { host: `127.0.0.1:${port}`, ...headers } },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, json, text });
        });
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

console.log('\n[1] 单元：checkSameOrigin');
is('没有 Host → no-host', checkSameOrigin({ headers: {} }), 'no-host');
is('Host 是公网域名 → host-not-local', checkSameOrigin({ headers: { host: 'evil.example.com:8080' } }), 'host-not-local');
is('Origin 跨站 → cross-origin', checkSameOrigin({ headers: { host: '127.0.0.1:8897', origin: 'http://evil.com' } }), 'cross-origin');
is('Origin=null → null-origin', checkSameOrigin({ headers: { host: '127.0.0.1:8897', origin: 'null' } }), 'null-origin');
is('Origin 同源 → 放行', checkSameOrigin({ headers: { host: '127.0.0.1:8897', origin: 'http://127.0.0.1:8897' } }), '');
is('没有 Origin（本机脚本）→ 放行', checkSameOrigin({ headers: { host: '127.0.0.1:8897' } }), '');
is('Sec-Fetch-Site=cross-site → 拒绝', checkSameOrigin({ headers: { host: '127.0.0.1:8897', origin: 'http://127.0.0.1:8897', 'sec-fetch-site': 'cross-site' } }), 'cross-site');
is('Referer 跨站 → 拒绝', checkSameOrigin({ headers: { host: '127.0.0.1:8897', referer: 'http://evil.com/x' } }), 'cross-referer');
is('私有网段 Host → 放行（局域网访问自己的 DSH）', checkSameOrigin({ headers: { host: '192.168.1.20:8897', origin: 'http://192.168.1.20:8897' } }), '');
is('ownOrigin 白名单生效（自定义域名反代）', checkSameOrigin({ headers: { host: 'dsh.local:8897', origin: 'http://dsh.local:8897' } }, 'http://dsh.local:8897'), '');

console.log('\n[2] 集成：真实 HTTP');
const r1 = await call(`${PREFIX}state`);
is('本机页面 GET /state → 200', r1.status, 200);

const r2 = await call(`${PREFIX}state`, { headers: { origin } });
is('同源 GET /state → 200', r2.status, 200);

const r3 = await call(`${PREFIX}state`, { headers: { origin: 'http://evil.example.com' } });
is('跨站页面 GET /state → 403', r3.status, 403);
is('拒绝原因写进响应', r3.json?.reason, 'cross-origin');

const r4 = await call(`${PREFIX}state`, { headers: { host: 'evil.example.com' } });
is('DNS rebinding（Host 是陌生域名）→ 403', r4.status, 403);
is('原因 host-not-local', r4.json?.reason, 'host-not-local');

const r5 = await call(`${PREFIX}state`, { headers: { host: '192.168.1.20:8897', origin: 'http://192.168.1.20:8897' } });
is('局域网地址访问自己的 DSH → 200', r5.status, 200);

const r6 = await call(`${PREFIX}state`, { headers: { origin: 'null' } });
is('Origin: null（沙箱 iframe / 文件页）→ 403', r6.status, 403);

const r7 = await call(`${PREFIX}probe`, { method: 'POST', headers: { origin }, body: '{}' });
is('同源 POST 但没带 x-dsh-lan-ui → 403', r7.status, 403);

const r8 = await call(`${PREFIX}probe`, { method: 'POST', headers: { origin, 'x-dsh-lan-ui': '1', 'content-type': 'application/json' }, body: '{}' });
is('同源 POST + 带头 → 200', r8.status, 200);

const r9 = await call(`${PREFIX}probe`, { method: 'POST', headers: { origin: 'http://evil.example.com', 'x-dsh-lan-ui': '1', 'content-type': 'application/json' }, body: '{}' });
is('跨站 POST 即使伪造了 x-dsh-lan-ui → 仍然 403', r9.status, 403);

const r10 = await call(`${PREFIX}config`, { method: 'POST', headers: { 'x-dsh-lan-ui': '1', 'content-type': 'application/json' }, body: JSON.stringify({ workerApproval: 'ask' }) });
is('本机脚本（无 Origin）POST → 200', r10.status, 200);

dispose();
await new Promise((resolve) => server.close(resolve));

// —— 借用 DSH 自己的准入检查：connection.requestRejection 说不让进就必须进不去 ——
{
  const seen = [];
  const fakeConnection = {
    requestRejection(request) {
      const origin = String(request?.headers?.origin || '');
      seen.push(origin || '(none)');
      // 模拟 DSH：带跨站 Origin 的请求被判 403，没 Origin 的本机脚本放行（undefined）。
      if (origin && origin !== 'http://127.0.0.1') return 403;
      if (origin === '') return undefined;
      return undefined;
    },
  };
  const { createServer } = await import('node:http');
  const connHandlers = new Map();
  let connPort = 0;
  const connServer = createServer((req, res) => {
    const path = (req.url || '/').split('?')[0];
    const handler = connHandlers.get(path);
    if (!handler) {
      res.writeHead(404).end();
      return;
    }
    handler(req, res);
  });
  await new Promise((resolve) => connServer.listen(0, '127.0.0.1', resolve));
  connPort = connServer.address().port;
  const connWebServer = {
    getOrigin: () => `http://127.0.0.1:${connPort}`,
    register(route) {
      connHandlers.set(route.path, route.handler);
      return () => connHandlers.delete(route.path);
    },
  };
  const connDispose = mountUiApi({
    webServer: connWebServer,
    service,
    state: { settings: {} },
    log,
    rootDir: process.cwd(),
    connection: fakeConnection,
  });
  const call2 = (path, options = {}) =>
    new Promise((resolve) => {
      const req = http.request(
        { host: '127.0.0.1', port: connPort, path, method: options.method || 'GET', headers: options.headers },
        (res) => {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => resolve({ status: res.statusCode, body }));
        },
      );
      req.on('error', () => resolve({ status: 0, body: '' }));
      if (options.body) req.write(options.body);
      req.end();
    });

  const a = await call2(`${PREFIX}state`);
  is('connection 放行时，本机脚本 GET → 200', a.status, 200);

  const b = await call2(`${PREFIX}state`, { headers: { origin: 'http://evil.example.com' } });
  is('connection 判 403 时，跨站 GET → 200 变 403', b.status, 403);
  is('拒绝原因标记为 connection-rejected', JSON.parse(b.body || '{}').reason, 'connection-rejected');

  const c = await call2(`${PREFIX}probe`, {
    method: 'POST',
    headers: { origin: 'http://evil.example.com', 'x-dsh-lan-ui': '1', 'content-type': 'application/json' },
    body: '{}',
  });
  is('connection 判 403 时，跨站 POST → 403', c.status, 403);
  is('确实问过 connection.requestRejection', seen.length >= 3, true);

  connDispose();
  await new Promise((resolve) => connServer.close(resolve));
}

console.log('');
if (fail) {
  console.log(`❌ 通过 ${pass} 项，失败 ${fail} 项`);
  for (const f of failures) console.log(`   - ${f}`);
  process.exit(1);
}
console.log(`✅ 全部通过：${pass} 项（同源校验对 GET 与 POST 都生效）`);
process.exit(0);
