import http from 'node:http';
import os from 'node:os';
import { createRouter, sendJson, sendText, sendFile, readJsonBody, listen, remoteIp } from './http.js';
import { isPrivateIPv4, sanitizeRel, fmtBytes } from './util.js';
import { panelHtml } from './panel.js';
import { VERSION, getVersion } from './version.js';
import { applyUpgrade, receiveUpgradeZip } from './upgrade.js';

function peerOf(req) {
  const rawName = req.headers['x-dsh-lan-name'];
  let name = '';
  try { name = rawName ? decodeURIComponent(String(rawName)) : ''; } catch { name = String(rawName || ''); }
  return {
    id: String(req.headers['x-dsh-lan-id'] || ''),
    name,
    version: String(req.headers['x-dsh-lan-version'] || ''),
  };
}

export function createLanServer({ state, target, log, getPort, trust }) {
  const router = createRouter();
  const startedAt = Date.now();

  router.add('GET', /^\/api\/ping$/, async (req, res) => {
    sendJson(res, 200, { ok: true, pong: Date.now() });
  });

  router.add('GET', /^\/api\/pair\/status$/, async (req, res, groups, query) => {
    const requestId = query.get('requestId') || '';
    const out = trust
      ? trust.status(requestId, { peer: peerOf(req), addr: remoteIp(req) })
      : { ok: false, status: 'unsupported', error: '这台机器没有开启授权模式' };
    sendJson(res, out.ok ? 200 : 404, out);
  });

  router.add('GET', /^\/api\/hello$/, async (req, res) => {
    const peer = peerOf(req);
    const alreadyTrusted = Boolean(
      trust && peer.id && trust.trusted.some((t) => t.id === peer.id || (peer.id && t.addr === remoteIp(req))),
    );
    sendJson(res, 200, {
      ok: true,
      id: state.id,
      name: state.name,
      version: getVersion(),
      platform: process.platform,
      hostname: os.hostname(),
      port: getPort(),
      runningJobs: target.runningCount(),
      busy: target.runningCount(),
      uptimeMs: Date.now() - startedAt,
      security: trust ? trust.mode : 'open',
      needsApproval: trust ? trust.mode !== 'open' : false,
      trusted: alreadyTrusted,
      diskFree: target.freeBytes(),
      diskFreeText: (() => { const f = target.freeBytes(); return f == null ? '' : fmtBytes(f); })(),
      diskHeadroomMB: Number(state.settings?.diskHeadroomMB ?? 300),
    });
  });

  router.add('GET', /^\/api\/jobs\/(?<id>[^/]+)\/file$/, async (req, res, groups, query) => {
    const job = target.jobs.get(groups.id);
    try {
      const st = await target.fileStatus(job, query.get('rel') || '');
      sendJson(res, 200, { ok: true, ...st });
    } catch (e) {
      sendJson(res, e.statusCode || 400, { ok: false, error: e?.message || String(e) });
    }
  });

  router.add('GET', /^\/api\/jobs$/, async (req, res) => {
    const jobs = [...target.jobs.values()]
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, 100)
      .map((j) => {
        const v = target.publicView(j);
        delete v.transcript;
        return v;
      });
    sendJson(res, 200, { ok: true, jobs });
  });

  router.add('POST', /^\/api\/jobs$/, async (req, res) => {
    const body = await readJsonBody(req);
    const job = target.createJob(body, req.headers);
    sendJson(res, 200, { ok: true, id: job.id, job: target.publicView(job) });
  });

  router.add('PUT', /^\/api\/jobs\/(?<id>[^/]+)\/file$/, async (req, res, groups, query) => {
    const job = target.jobs.get(groups.id);
    if (!job) return sendJson(res, 404, { ok: false, error: '任务不存在' });
    const rel = query.get('rel') || '';
    const result = await target.receiveFile(job, rel, req, query);
    sendJson(res, 200, { ok: true, ...result });
  });

  router.add('POST', /^\/api\/jobs\/(?<id>[^/]+)\/start$/, async (req, res, groups) => {
    const job = target.jobs.get(groups.id);
    if (!job) return sendJson(res, 404, { ok: false, error: '任务不存在' });
    await readJsonBody(req).catch(() => ({}));
    await target.startJob(job);
    sendJson(res, 200, { ok: true, job: target.publicView(job) });
  });

  router.add('GET', /^\/api\/jobs\/(?<id>[^/]+)$/, async (req, res, groups) => {
    const job = target.jobs.get(groups.id);
    if (!job) return sendJson(res, 404, { ok: false, error: '任务不存在' });
    sendJson(res, 200, { ok: true, job: target.publicView(job) });
  });

  router.add('POST', /^\/api\/jobs\/(?<id>[^/]+)\/cancel$/, async (req, res, groups) => {
    const job = target.jobs.get(groups.id);
    if (!job) return sendJson(res, 404, { ok: false, error: '任务不存在' });
    await readJsonBody(req).catch(() => ({}));
    target.cancel(job);
    sendJson(res, 200, { ok: true, job: target.publicView(job) });
  });

  router.add('GET', /^\/api\/jobs\/(?<id>[^/]+)\/artifact$/, async (req, res, groups, query) => {
    const job = target.jobs.get(groups.id);
    if (!job) return sendJson(res, 404, { ok: false, error: '任务不存在' });
    const rel = sanitizeRel(query.get('rel') || '');
    const abs = `${job.cwd}${job.cwd.endsWith('\\') || job.cwd.endsWith('/') ? '' : (process.platform === 'win32' ? '\\' : '/')}${rel.split('/').join(process.platform === 'win32' ? '\\' : '/')}`;
    sendFile(res, abs);
  });

  router.add('POST', /^\/api\/import$/, async (req, res) => {
    const body = await readJsonBody(req);
    const result = await target.importPackage(body?.dir, body?.label);
    sendJson(res, result.ok ? 200 : 400, result);
  });

  // 主控机直接把新版本的插件包推过来，本机解压覆盖并回报结果（省得对方手动装）。
  router.add('PUT', /^\/api\/upgrade$/, async (req, res) => {
    let name = '';
    try { name = decodeURIComponent(String(req.headers['x-dsh-lan-filename'] || '')); } catch { name = String(req.headers['x-dsh-lan-filename'] || ''); }
    let received;
    try {
      received = await receiveUpgradeZip(req, { name });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: `接收升级包失败：${e?.message || e}` });
    }
    log?.info?.(`收到升级包 ${received.file}（${fmtBytes(received.size)}），开始安装`);
    const out = await applyUpgrade({ zipPath: received.file, log });
    if (out.ok) log?.info?.(`插件已升级到 ${out.toVersion}（${out.mode}）：${out.installDir}`);
    else log?.warn?.(`插件升级失败：${out.error}`);
    sendJson(res, out.ok ? 200 : 500, out);
  });

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    try {
      const url = new URL(req.url || '/', 'http://lan.local');
      const ip = remoteIp(req);
      if (!isPrivateIPv4(ip)) {
        log?.warn?.(`拒绝非局域网来源 ${ip}`);
        return sendJson(res, 403, { ok: false, error: '只接受局域网地址' });
      }
      const peer = peerOf(req);
      // 只读的自我介绍和授权查询不设门槛（否则对方连“我需要授权”都问不出来）。
      const openPath = url.pathname === '/api/hello' || url.pathname === '/api/ping' || url.pathname === '/api/pair/status';
      if (!openPath) {
        const verdict = trust
          ? trust.check({ peer, addr: ip, headers: req.headers })
          : (state.secret && req.headers['x-dsh-lan-secret'] !== state.secret
              ? { ok: false, status: 401, body: { ok: false, error: '配对口令不匹配（两台机器要填同一个 secret）' } }
              : { ok: true });
        if (!verdict.ok) {
          log?.debug?.(`${req.method} ${url.pathname} 被拦：${verdict.body?.code || verdict.status}`);
          return sendJson(res, verdict.status, verdict.body);
        }
      }
      if (peer.id) target.notePeer?.(peer, ip);
      const handled = await router.dispatch(req, res, url);
      if (!handled) sendJson(res, 404, { ok: false, error: `未知接口 ${req.method} ${url.pathname}` });
      log?.debug?.(`${req.method} ${url.pathname} ${res.statusCode} ${Date.now() - started}ms`);
    } catch (e) {
      log?.warn?.(`请求处理失败 ${req.method} ${req.url}: ${e?.message || e}`);
      if (!res.headersSent) sendJson(res, e?.statusCode || 500, { ok: false, error: e?.message || String(e) });
      else res.end();
    }
  });

  return { server, router };
}

export function createPanelServer({ state, snapshot, log }) {
  const router = createRouter();
  router.add('GET', /^\/$/, async (req, res) => {
    sendText(res, 200, panelHtml({ state }), 'text/html; charset=utf-8');
  });
  router.add('GET', /^\/state$/, async (req, res) => {
    sendJson(res, 200, snapshot());
  });
  router.add('GET', /^\/healthz$/, async (req, res) => sendJson(res, 200, { ok: true }));

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://panel.local');
      const ip = remoteIp(req);
      if (!(ip === '127.0.0.1' || ip === '::1' || ip === 'localhost')) {
        return sendJson(res, 403, { ok: false, error: '面板只允许本机访问' });
      }
      const handled = await router.dispatch(req, res, url);
      if (!handled) sendJson(res, 404, { ok: false, error: 'not found' });
    } catch (e) {
      log?.warn?.(`面板请求失败: ${e?.message || e}`);
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: e?.message || String(e) });
    }
  });
  return { server, router };
}

export { listen, sendJson, fmtBytes };

