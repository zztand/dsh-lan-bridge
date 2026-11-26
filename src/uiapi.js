import path from 'node:path';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { sendJson, readJsonBody, remoteIp } from './http.js';
import { stateRoot, ensureDir, nowIso, clampText } from './util.js';

const PREFIX = '/dsh-lan/';
const MAX_UPLOAD = 8 * 1024 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function json(res, status, body) {
  sendJson(res, status, body);
}

/**
 * 面板接口的同源校验。
 *
 * DSH 的 webServer 只给插件 `register()`，不暴露准入钩子（requestRejection / admit），
 * 所以挂上去的路由默认谁都够得着：浏览器里任何一个网页、DNS rebinding 后的假域名、
 * 本机的其它进程。这里做三件事，够把「网页」这一类挡掉：
 *
 *  1. Host 必须指向本机地址（loopback / 私有网段 / 本服务自己的 origin）—— 挡 DNS rebinding；
 *  2. Origin（如果有）必须和 Host 一致 —— 挡跨站 fetch / XHR；
 *  3. Sec-Fetch-Site（如果有）必须是 same-origin 或 none —— 挡浏览器标记为跨站的请求；
 *  4. Referer（如果有）也必须同源。
 *
 * 没有 Origin 的请求（curl、脚本、本机其它程序）放行：那是非浏览器客户端，
 * 同源策略本来也管不到它们，这里挡的是「网页」。
 *
 * @returns {string} 空串表示通过，否则是拒绝原因（写进日志和响应体，便于排查）。
 */
export function checkSameOrigin(req, ownOrigin = '') {
  const rawHost = String(req?.headers?.host || '');
  if (!rawHost) return 'no-host';

  let hostUrl;
  try {
    hostUrl = new URL(`http://${rawHost}`);
  } catch {
    return 'bad-host';
  }
  const hostname = hostUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const loopback = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
  const privateNet = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(hostname);
  let ownMatch = false;
  if (ownOrigin) {
    try {
      ownMatch = new URL(ownOrigin).host === hostUrl.host;
    } catch {
      ownMatch = false;
    }
  }
  if (!loopback && !privateNet && !ownMatch) return 'host-not-local';

  const origin = String(req?.headers?.origin || '');
  if (origin) {
    if (origin === 'null') return 'null-origin';
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      return 'bad-origin';
    }
    if (parsed.host !== hostUrl.host) return 'cross-origin';
    const site = String(req?.headers?.['sec-fetch-site'] || '');
    if (site && site !== 'same-origin' && site !== 'none') return 'cross-site';
  }

  const referer = String(req?.headers?.referer || '');
  if (referer) {
    try {
      if (new URL(referer).host !== hostUrl.host) return 'cross-referer';
    } catch {
      return 'bad-referer';
    }
  }

  return '';
}

/**
 * 把面板用的 JSON 接口挂到 DSH 自己的 web 服务上（同源，浏览器里直接 fetch 相对路径）。
 * 不新增端口、不弹浏览器、不需要 CORS。
 */
export function mountUiApi({ webServer, service, state, log, rootDir, connection }) {
  if (!webServer || typeof webServer.register !== 'function') {
    log?.warn?.('没有 webServer 服务，侧栏面板的接口没有挂上（面板会显示未连接）');
    return () => {};
  }

  // DSH 自带的准入检查（Host/Origin + 浏览器登录态）。0.2.2 起 connection 服务暴露了
  // requestRejection()，就是把同一套检查应用到插件自己的 Web 路由上；拿不到就退回到
  // 下面自己写的同源校验。
  const admitByConnection =
    connection && typeof connection.requestRejection === 'function'
      ? (req) => {
          try {
            return connection.requestRejection({ headers: req.headers }) || 0;
          } catch {
            return 0;
          }
        }
      : null;
  if (!admitByConnection) {
    log?.info?.('没有 connection.requestRejection 可借用，面板接口用插件自己的同源校验');
  }

  const uploadDir = path.join(rootDir || stateRoot(), 'uploads');

  async function readBody(req, limit = 4 * 1024 * 1024) {
    return readJsonBody(req, limit);
  }

  // 本机 DSH 的 origin（webServer 起监听后才拿得到；拿不到就不作为白名单项）。
  let ownOrigin = '';
  try {
    ownOrigin = typeof webServer.getOrigin === 'function' ? String(webServer.getOrigin() || '') : '';
  } catch {
    ownOrigin = '';
  }

  function guard(req, res) {
    // 第一道：先问 DSH 自己（Host/Origin + 浏览器登录态），它说不让进就不让进。
    if (admitByConnection) {
      const status = admitByConnection(req);
      if (status) {
        log?.warn?.(
          `拦掉一个没通过 DSH 准入检查的面板请求（${remoteIp(req)} host=${req.headers.host || '-'} origin=${req.headers.origin || '-'}）`,
        );
        json(res, status, { ok: false, error: '这个接口只接受本机 DSH 页面发起的请求', reason: 'connection-rejected' });
        return false;
      }
    }
    // 第二道：插件自己的同源校验（connection 不可用时的主力；可用时作为双保险，
    // 顺带把「Host 不是本机地址」的 DNS rebinding 挡住）。
    const why = checkSameOrigin(req, ownOrigin);
    if (why) {
      log?.warn?.(
        `拦掉一个不属于本机页面的面板请求（${remoteIp(req)} host=${req.headers.host || '-'} origin=${req.headers.origin || '-'} 原因=${why}）`,
      );
      json(res, 403, { ok: false, error: '这个接口只接受本机 DSH 页面发起的请求', reason: why });
      return false;
    }
    // 第二道：自定义头挡掉跨站表单提交（跨源带上它必然触发预检，而这里不应答预检）。
    if (req.method !== 'GET' && req.headers['x-dsh-lan-ui'] !== '1') {
      json(res, 403, { ok: false, error: '缺少 x-dsh-lan-ui 请求头' });
      return false;
    }
    return true;
  }

  async function handle(req, res, url) {
    const sub = url.pathname.slice(PREFIX.length) || 'state';
    const method = req.method || 'GET';

    // GET 也要过同源校验（以前只挡 POST，等于任何网页都能读 /dsh-lan/state）。
    if (!guard(req, res)) return;

    if (method === 'GET' && (sub === 'state' || sub === 'state/')) {
      return json(res, 200, { ok: true, ...service.snapshot() });
    }

    if (method === 'GET' && sub === 'job') {
      try {
        const rec = await service.jobDetail(url.searchParams.get('id') || '');
        return json(res, 200, { ok: true, job: service.master.jobs.has(rec.id) ? snapshotJob(rec) : null, detail: service.describeRecord(rec) });
      } catch (e) {
        return json(res, 404, { ok: false, error: e?.message || String(e) });
      }
    }

    if (method !== 'POST') return json(res, 405, { ok: false, error: `不支持的请求方法 ${method}` });

    // 按需同步：面板/对话小面板发现任务还没收尾时，主动去被控机问一次。
    if (sub === 'sync') {
      const body = await readBody(req);
      try {
        const n = await service.syncJobs({ sessionId: String(body.sessionId || '') });
        return json(res, 200, { ok: true, synced: n, ...service.snapshot() });
      } catch (e) {
        return json(res, 500, { ok: false, error: e?.message || String(e) });
      }
    }

    // 在资源管理器里打开结果目录（"看结论"旁边的那个按钮）。
    if (sub === 'reveal') {
      const body = await readBody(req);
      const dir = path.resolve(String(body.dir || ''));
      try {
        if (!dir || !fs.existsSync(dir)) {
          return json(res, 404, { ok: false, error: `这个目录不在了：${dir}` });
        }
        if (!fs.statSync(dir).isDirectory()) {
          return json(res, 400, { ok: false, error: '这个路径不是文件夹。' });
        }
        if (process.platform === 'win32') {
          spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore' }).unref();
        } else {
          spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [dir], { detached: true, stdio: 'ignore' }).unref();
        }
        log?.info?.(`在资源管理器里打开了 ${dir}`);
        return json(res, 200, { ok: true, dir, message: '已在资源管理器里打开。' });
      } catch (e) {
        return json(res, 500, { ok: false, error: `打不开：${e?.message || e}` });
      }
    }

    // 自查用：把对话小面板实际收到的 props 键名记进日志，便于确认会话 id 从哪来。
    if (sub === 'probe') {
      const body = await readBody(req);
      log?.info?.(`[dock-probe] keys=${JSON.stringify(body.keys || [])} sid=${body.sid || ''} sample=${JSON.stringify(body.sample || {})}`);
      return json(res, 200, { ok: true });
    }

    if (sub === 'hosts') {
      const body = await readBody(req);
      const action = String(body.action || 'list');
      try {
        if (action === 'list') return json(res, 200, { ok: true, hosts: service.listHosts() });
        if (action === 'add') {
          const r = await service.addHost({ name: body.name, address: body.address, note: body.note, code: body.code });
          return json(res, 200, {
            ok: true,
            host: r.entry,
            online: r.online,
            message: r.online ? `已添加 ${r.entry.name}（${r.entry.host}:${r.entry.port}），主机在线。` : `已添加 ${r.entry.name}（${r.entry.host}:${r.entry.port}），但暂时连不上（对方没开机或没运行 DSH）。`,
          });
        }
        if (action === 'code') {
          const r = service.setHostCode({ host: body.host, port: body.port, code: body.code });
          return json(res, 200, { ok: true, ...r, message: r.hasCode ? `已记下 ${r.host} 的配对码。` : `已清除 ${r.host} 的配对码。` });
        }
        if (action === 'update') {
          const h = service.updateHost(body.id || body.host, { name: body.name, note: body.note, address: body.address });
          return json(res, 200, { ok: true, host: h });
        }
        if (action === 'remove') {
          const h = service.removeHost(body.id || body.host);
          const label = h.name || `${h.host}:${h.port || 19390}`;
          return json(res, 200, { ok: true, host: h, hosts: service.listHosts(), message: `已删除 ${label}。` });
        }
        if (action === 'hide') {
          const h = service.hideHost(body.id || body.host || `${body.addr || ''}`);
          return json(res, 200, { ok: true, host: h, hosts: service.listHosts(), hiddenHosts: service.hiddenHosts(), message: `已收起 ${h.name || h.host}，扫描列表里不再显示它。` });
        }
        if (action === 'unhide') {
          const h = service.unhideHost(body.id || body.host);
          return json(res, 200, { ok: true, host: h, hosts: service.listHosts(), hiddenHosts: service.hiddenHosts(), message: `已恢复显示 ${h.name || h.host}。` });
        }
        if (action === 'test') {
          const r = await service.testHost(body.id || body.host);
          return json(res, 200, {
            ok: Boolean(r.info),
            host: r.entry,
            info: r.info,
            message: r.info ? `${r.info.name} 在线（${r.info.hostname || ''} ${r.info.platform || ''}）`.replace(/\s+/g, ' ').trim() : '连不上：检查对方是否开机、DSH 是否在运行、两台机器是否同一网段。',
          });
        }
        if (action === 'refresh') {
          const online = await service.refreshHosts();
          return json(res, 200, { ok: true, online, hosts: service.listHosts() });
        }
        return json(res, 400, { ok: false, error: `不认识的操作 ${action}` });
      } catch (e) {
        return json(res, 400, { ok: false, error: e?.message || String(e) });
      }
    }

    if (sub === 'scan') {
      const body = await readBody(req);
      try {
        const r = await service.scan({ host: body.host, seconds: Number(body.seconds) || 2.5 });
        return json(res, 200, {
          ok: true,
          found: r.found.length,
          hosts: r.hosts,
          message: r.found.length ? `发现 ${r.found.length} 台可派活的主机。` : '没有扫描到其它主机：确认对方装了 dsh-lan-bridge、DSH 正在运行、两台机器在同一网段。',
        });
      } catch (e) {
        return json(res, 400, { ok: false, error: e?.message || String(e) });
      }
    }

    if (sub === 'upload') {
      const rawName = String(url.searchParams.get('name') || 'file');
      const name = clampText(path.basename(rawName.replace(/\\/g, '/')), 120) || 'file';
      ensureDir(uploadDir);
      const dest = path.join(uploadDir, `${Date.now().toString(36)}-${name}`);
      let size = 0;
      try {
        await new Promise((resolve, reject) => {
          const out = fs.createWriteStream(dest);
          req.on('data', (c) => {
            size += c.length;
            if (size > MAX_UPLOAD) {
              req.destroy(new Error('文件太大'));
              out.destroy();
            }
          });
          req.pipe(out);
          out.on('finish', resolve);
          out.on('error', reject);
          req.on('error', reject);
        });
      } catch (e) {
        return json(res, 400, { ok: false, error: `上传失败：${e?.message || e}` });
      }
      return json(res, 200, { ok: true, path: dest, name, size });
    }

    if (sub === 'dispatch') {
      const body = await readBody(req);
      try {
        if (String(body.mode || 'auto') === 'usb') {
          const r = await service.dispatch({
            target: body.target,
            prompt: body.prompt,
            filePaths: body.files || body.filePaths || [],
            label: body.label,
            mode: 'usb',
            timeoutMinutes: body.timeoutMinutes,
          });
          return json(res, 200, { ok: true, kind: 'package', packageDir: r.packageDir, message: r.message });
        }
        // 并行派活：面板上勾了几台就发给几台（targets 数组）。
        const targets = Array.isArray(body.targets) ? body.targets.filter(Boolean) : [];
        if (targets.length) {
          const batch = await service.dispatchMany({
            targets,
            prompt: body.prompt,
            filePaths: body.files || body.filePaths || [],
            label: body.label,
            timeoutMinutes: body.timeoutMinutes,
            force: Boolean(body.force),
          });
          return json(res, 200, {
            ok: true,
            kind: 'fanout',
            fanoutId: batch.fanoutId,
            total: batch.total,
            items: batch.items,
            failed: batch.failed,
            message: `已并行派给 ${batch.total} 台：${batch.items.map((i) => i.host).join('、')}${batch.failed.length ? `（${batch.failed.length} 台没派出去）` : ''}。进度在任务列表里看，跑完的会各自回注对话。`,
          });
        }
        const started = await service.startJob({
          target: body.target,
          prompt: body.prompt,
          filePaths: body.files || body.filePaths || [],
          label: body.label,
          timeoutMinutes: body.timeoutMinutes,
        });
        return json(res, 200, {
          ok: true,
          kind: 'job',
          jobId: started.rec.id,
          duplicate: Boolean(started.duplicate),
          peer: started.peer,
          message: started.duplicate
            ? `这个任务已经在 ${started.peer.name} 上跑了（任务「${started.rec.label}」，${started.rec.phase || started.rec.state}），没有重复发一份。进度看任务列表。`
            : `已开始派发给 ${started.peer.name}（${started.peer.host}）。进度在任务列表里看。`,
        });
      } catch (e) {
        return json(res, 400, { ok: false, error: e?.message || String(e) });
      }
    }

    if (sub === 'upgrade') {
      const body = await readBody(req);
      try {
        const r = await service.upgradeHost(body.host || body.target, { zipPath: body.zipPath });
        return json(res, 200, {
          ...r,
          message: r.ok
            ? `${r.host} 已从 ${r.fromVersion || '旧版本'} 更新到 ${r.toVersion}（${r.mode === 'inplace' ? '原地覆盖' : '重新安装'}）。在那台电脑上重启一次 DSH 就生效。`
            : `${r.host} 更新没完成：${r.error || '未知原因'}${r.manual ? `（需要手动跑：${r.manual}）` : ''}`,
        });
      } catch (e) {
        return json(res, 400, { ok: false, error: e?.message || String(e) });
      }
    }

    if (sub === 'jobs') {
      const body = await readBody(req);
      const action = String(body.action || 'list');
      try {
        if (action === 'remove') {
          const rec = service.removeJob(body.jobId);
          return json(res, 200, { ok: true, jobs: service.snapshot().jobs, message: `已把任务「${rec.label}」从列表里删掉（结果目录没动）。` });
        }
        if (action === 'clear') {
          const n = service.clearFinishedJobs();
          return json(res, 200, { ok: true, jobs: service.snapshot().jobs, message: n ? `已清掉 ${n} 条已结束的任务记录。` : '没有可清理的已结束任务。' });
        }
        return json(res, 200, { ok: true, jobs: service.snapshot().jobs });
      } catch (e) {
        return json(res, 400, { ok: false, error: e?.message || String(e) });
      }
    }

    if (sub === 'cancel') {
      const body = await readBody(req);
      try {
        const rec = service.cancelJob(body.jobId);
        return json(res, 200, { ok: true, message: `已取消任务「${rec.label}」。` });
      } catch (e) {
        return json(res, 400, { ok: false, error: e?.message || String(e) });
      }
    }

    if (sub === 'pair') {
      const body = await readBody(req);
      const action = String(body.action || 'list');
      try {
        if (action === 'list') {
          return json(res, 200, { ok: true, security: service.securityView() });
        }
        if (action === 'approve') {
          const r = service.approveRequest(body.requestId);
          return json(res, 200, { ok: true, ...r, security: service.securityView(), message: `已允许 ${r.name}（${r.addr}）派活。如果对方正在等，任务会立刻开始；以后再派活就不用再问了。` });
        }
        if (action === 'reject') {
          const r = service.rejectRequest(body.requestId);
          return json(res, 200, { ok: true, ...r, security: service.securityView(), message: `已拒绝 ${r.name} 的派活请求。` });
        }
        if (action === 'trusted-remove') {
          const r = service.removeTrusted(body.id || body.host);
          return json(res, 200, { ok: true, ...r, security: service.securityView(), message: `已收回 ${r.name} 的授权。` });
        }
        if (action === 'rotate') {
          const r = service.rotatePairCode();
          return json(res, 200, { ok: true, ...r, security: service.securityView(), message: '配对码已换新，旧的那串立刻失效。' });
        }
        if (action === 'mode') {
          const cfg = service.config({ security: body.mode });
          return json(res, 200, { ok: true, security: cfg.security, config: cfg, message: `安全模式已改为「${cfg.security.modeTitle}」。` });
        }
        return json(res, 400, { ok: false, error: `不认识的操作 ${action}` });
      } catch (e) {
        return json(res, 400, { ok: false, error: e?.message || String(e) });
      }
    }

    if (sub === 'config') {
      const body = await readBody(req);
      try {
        const cfg = service.config({
          name: body.name,
          secret: body.secret,
          agentPreset: body.agentPreset,
          defaultTimeoutMinutes: body.defaultTimeoutMinutes,
          autoFocusPanel: body.autoFocusPanel,
          workDir: body.workDir,
          workerWorkspaceName: body.workerWorkspaceName,
          workerApproval: body.workerApproval,
          workerPreset: body.workerPreset,
          keepTaskSessions: body.keepTaskSessions,
          maxKeptSessions: body.maxKeptSessions,
          progressIntervalSeconds: body.progressIntervalSeconds,
          security: body.security,
        });
        return json(res, 200, { ok: true, config: cfg, message: '设置已保存。' });
      } catch (e) {
        return json(res, 400, { ok: false, error: e?.message || String(e) });
      }
    }

    return json(res, 404, { ok: false, error: `没有这个接口：${sub}` });
  }

  const endpoints = ['state', 'job', 'hosts', 'scan', 'upload', 'dispatch', 'cancel', 'config', 'pair', 'jobs', 'upgrade', 'sync', 'probe', 'reveal'];
  const disposers = [];
  const handleRoute = (req, res) => {
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      return json(res, 400, { ok: false, error: '请求地址无效' });
    }
    Promise.resolve(handle(req, res, url)).catch((e) => {
      log?.warn?.(`面板接口出错（${remoteIp(req)} ${url.pathname}）: ${e?.stack || e?.message || e}`);
      try { json(res, 500, { ok: false, error: e?.message || String(e) }); } catch {}
    });
  };

  try {
    for (const name of endpoints) {
      disposers.push(webServer.register({ kind: 'exact', path: `${PREFIX}${name}`, handler: handleRoute }));
    }
    // 前缀兜底：/dsh-lan/ 本身返回状态，方便手工排查。
    disposers.push(webServer.register({ kind: 'exact', path: PREFIX, handler: handleRoute }));
    log?.info?.(`侧栏面板接口已挂载：${PREFIX}（${endpoints.length} 个端点）`);
  } catch (e) {
    log?.warn?.(`挂载侧栏面板接口失败: ${e?.message || e}`);
  }

  return () => {
    for (const d of disposers) { try { d(); } catch {} }
  };
}

export function snapshotJob(rec) {
  const running = rec.state === 'running' || rec.state === 'preparing' || rec.state === 'uploading';
  // 传输阶段看文件进度；转到远端执行后没有百分比，用流动条。
  const percent = rec.state === 'running'
    ? null
    : rec.bytesTotal > 0
      ? Math.min(100, Math.round((rec.bytesSent / rec.bytesTotal) * 100))
      : (rec.state === 'done' ? 100 : running ? null : 0);
  return {
    id: rec.id,
    label: rec.label,
    sessionId: rec.sessionId || '',
    fanoutId: rec.fanoutId || '',
    peer: rec.peer,
    state: rec.state,
    phase: rec.phase,
    percent,
    indeterminate: percent === null && (running || rec.state === 'running'),
    bytesTotal: rec.bytesTotal,
    bytesSent: rec.bytesSent,
    filesTotal: rec.filesTotal,
    filesDone: rec.filesDone,
    artifactsTotal: rec.artifactsTotal,
    artifactsDone: rec.artifactsDone,
    speedBps: Math.round(rec.speedBps || 0),
    etaSeconds: rec.etaSeconds,
    startedAt: rec.startedAt,
    endedAt: rec.endedAt,
    activity: Array.isArray(rec.activity) ? rec.activity.slice(-12) : [],
    toolCalls: rec.toolCalls || 0,
    remoteElapsedSeconds: rec.remoteElapsedSeconds || 0,
    remoteRanSeconds: Number.isFinite(Number(rec.remoteRanSeconds)) ? Math.round(Number(rec.remoteRanSeconds)) : null,
    liveError: rec.liveError || '',
    answer: clampText(rec.answer || '', 8000),
    error: rec.error,
    outDir: rec.outDir,
  };
}

export { PREFIX };

