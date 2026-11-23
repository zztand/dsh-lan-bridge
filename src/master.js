import path from 'node:path';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import {
  ensureDir, walkFiles, writeJson, readJson, nowIso, uuid, fmtBytes, stateRoot, sleep, clampText, sha256File, sha256Text,
} from './util.js';
import * as remote from './remote.js';

/** 落盘记住的主机，超过这个时间没再见过就不再显示（避免测试残留永久挂在列表里）。 */
const PEER_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * 「远端跑了多久」：活着的按现在算，收尾的按结束时间算。
 * 历史记录（老版本存进来偏大的值）也在这里自愈，免得跑完一小时还显示 60 分。
 */
function elapsedOf(rec) {
  const ran = Number(rec.remoteRanSeconds);
  if (Number.isFinite(ran) && ran >= 0) return Math.round(ran);
  const started = Date.parse(rec.remoteStartedAt || '');
  if (!Number.isFinite(started)) return Math.max(0, Math.round(Number(rec.remoteElapsedSeconds) || 0));
  const ended = Date.parse(rec.endedAt || '');
  const until = Number.isFinite(ended) ? ended : Date.now();
  return Math.max(0, Math.round((until - started) / 1000));
}

export function slugify(text, fallback = 'job') {
  const s = String(text || '')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return s || fallback;
}

export class Master {
  constructor({ ctx, state, discovery, log, getPort }) {
    this.ctx = ctx;
    this.state = state;
    this.discovery = discovery;
    this.log = log;
    this.getPort = getPort;
    this.jobs = new Map();
    this.onTransferStart = null;
  }

  isHiddenHost(host, port = 19390) {
    const list = Array.isArray(this.state.hidden) ? this.state.hidden : [];
    return list.some((h) => h.host === host && (h.port || 19390) === (port || 19390));
  }

  peers() {
    const found = this.discovery.list();
    const byId = new Map(found.map((p) => [p.id, p]));
    // 落盘的历史主机只在「最近见过」时才算数：否则一次测试留下的假记录会永久挂在列表里。
    const cutoff = Date.now() - PEER_TTL_MS;
    let changed = false;
    const kept = [];
    for (const known of this.state.peers || []) {
      if (!known || !known.id) continue;
      if (this.isHiddenHost?.(known.host, known.port || 19390)) { changed = true; continue; }
      const seenAt = Number(known.lastSeen) || 0;
      if (seenAt && seenAt < cutoff) { changed = true; continue; }
      kept.push(known);
      if (!byId.has(known.id)) {
        byId.set(known.id, {
          id: known.id, name: known.name, host: known.host, port: known.port || 19390,
          platform: known.platform || '', version: '', busy: 0, lastSeen: 0, online: false, known: true,
        });
      }
    }
    if (changed) {
      this.state.peers = kept;
      this.saveState?.();
    }
    return [...byId.values()];
  }

  rememberPeer(peer, host) {
    if (!peer?.id || peer.id === this.state.id) return;
    const list = this.state.peers || (this.state.peers = []);
    const cur = list.find((p) => p.id === peer.id);
    const now = Date.now();
    if (cur) {
      cur.name = peer.name || cur.name;
      cur.host = host || cur.host;
      cur.lastSeen = now;
    } else {
      list.push({ id: peer.id, name: peer.name || host, host, port: peer.port || 19390, platform: peer.platform || '', lastSeen: now });
    }
  }

  async scan({ host, seconds = 2.5 } = {}) {
    if (host) {
      const p = await this.discovery.probeDirect(host, { timeoutMs: 1800 });
      if (p) this.discovery.remember(p, p.host);
    }
    return this.discovery.probeOnce({ seconds });
  }

  resolvePeer(self, target) {
    const t = String(target || '').trim();
    if (!t) return null;
    const list = this.peers();
    const lower = t.toLowerCase();
    return (
      list.find((p) => p.id === t) ||
      list.find((p) => p.host === t) ||
      list.find((p) => `${p.host}:${p.port}` === t) ||
      list.find((p) => String(p.name || '').toLowerCase() === lower) ||
      list.find((p) => String(p.name || '').toLowerCase().includes(lower)) ||
      (self && (self.id === t || self.name.toLowerCase() === lower || self.host === t) ? self : null) ||
      null
    );
  }

  newRecord({ peer, label, prompt, files, sessionId, fanoutId }) {
    const id = uuid();
    const dirName = `${slugify(label, 'job')}-${id.slice(0, 8)}`;
    const rec = {
      id,
      dirName,
      label,
      // 哪个对话派的活：对话里的「远程任务」小面板按它过滤，各对话互相看不见。
      sessionId: String(sessionId || ''),
      // 并行派活时同一批任务的批次号：面板按它把这些任务汇总成一组
      fanoutId: String(fanoutId || ''),
      peer: peer ? { id: peer.id, name: peer.name, host: peer.host, port: peer.port } : null,
      remoteJobId: '',
      state: 'preparing',
      phase: '准备任务',
      prompt,
      files: files || [],
      bytesTotal: 0,
      bytesSent: 0,
      filesTotal: 0,
      filesDone: 0,
      bytesReceived: 0,
      artifactsTotal: 0,
      artifactsDone: 0,
      speedBps: 0,
      etaSeconds: null,
      startedAt: nowIso(),
      endedAt: '',
      answer: '',
      error: '',
      outDir: '',
      artifacts: [],
      transferActive: false,
      _lastTick: Date.now(),
      _lastBytes: 0,
    };
    this.jobs.set(id, rec);
    this.schedulePersist();
    return rec;
  }

  /** 任务记录落盘（节流）：面板重开、DSH 重启后还能看到历史。 */
  schedulePersist() {
    if (this._persistTimer) return;
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null;
      this.persistNow();
    }, 1200);
    this._persistTimer.unref?.();
  }

  persistNow() {
    try {
      const list = [...this.jobs.values()]
        .filter((rec) => rec && rec.id)
        .sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')))
        .slice(0, 60)
        .map((rec) => {
          const copy = {};
          for (const [k, v] of Object.entries(rec)) if (!k.startsWith('_')) copy[k] = v;
          return copy;
        });
      writeJson(path.join(stateRoot(), 'jobs.json'), { version: 1, jobs: list });
    } catch (e) {
      this.log?.warn?.(`写任务索引失败: ${e?.message || e}`);
    }
  }

  restoreJobs() {
    try {
      const data = readJson(path.join(stateRoot(), 'jobs.json'), null);
      if (!data || !Array.isArray(data.jobs)) return 0;
      let n = 0;
      for (const rec of data.jobs) {
        if (!rec || !rec.id || this.jobs.has(rec.id)) continue;
        if (rec.state === 'running' || rec.state === 'preparing') {
          // 本机只是重载了插件（远端其实还在跑）：重新盯上它，别当成失败丢掉。
          if (rec.remoteJobId && rec.peer?.host) {
            rec.state = 'running';
            rec.phase = '插件重载过，正在重新连上';
            rec._needsResume = true;
          } else {
            rec.state = 'interrupted';
            rec.phase = '上次没跑完（本机 DSH 重启过，远端可能已结束）';
          }
        }
        this.jobs.set(rec.id, rec);
        n += 1;
      }
      return n;
    } catch (e) {
      this.log?.warn?.(`读任务索引失败: ${e?.message || e}`);
      return 0;
    }
  }

  touch(rec, patch = {}) {
    // 取消之后还在飞的几个上传会继续回报进度，别再覆盖「已取消」的阶段文案。
    if (rec.state === 'canceled') return;
    Object.assign(rec, patch);
    const now = Date.now();
    const dt = (now - rec._lastTick) / 1000;
    if (dt >= 0.8) {
      const delta = (rec.bytesSent + rec.bytesReceived) - rec._lastBytes;
      const inst = delta / dt;
      rec.speedBps = rec.speedBps ? rec.speedBps * 0.6 + inst * 0.4 : inst;
      rec._lastTick = now;
      rec._lastBytes = rec.bytesSent + rec.bytesReceived;
      const total = rec.bytesTotal + rec.bytesIncomingTotal || 0;
      const done = rec.bytesSent + rec.bytesReceived;
      rec.etaSeconds = rec.speedBps > 4096 && total > done ? Math.round((total - done) / rec.speedBps) : null;
    }
  }

  /** 从列表里抹掉一条任务记录（正在跑的先取消再删）。 */
  removeJob(id) {
    const key = String(id || '').trim();
    const rec = this.jobs.get(key);
    if (!rec) throw new Error(`没有这条任务记录：${id}`);
    const active = ['queued', 'preparing', 'uploading', 'running'].includes(rec.state);
    if (active && !rec._finished) {
      throw new Error(`任务「${rec.label}」还在跑，先点「取消任务」再删除。`);
    }
    this.jobs.delete(key);
    this.finished?.delete?.(key);
    this.persistNow();
    return rec;
  }

  /** 清掉所有已经结束的任务记录（正在跑的不动）。 */
  clearFinishedJobs() {
    let n = 0;
    for (const [id, rec] of [...this.jobs.entries()]) {
      const active = ['queued', 'preparing', 'uploading', 'running'].includes(rec.state) && !rec._finished;
      if (active) continue;
      this.jobs.delete(id);
      this.finished?.delete?.(id);
      n += 1;
    }
    if (n) this.persistNow();
    return n;
  }

  snapshot() {
    const jobs = [...this.jobs.values()]
      .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))
      .slice(0, 30)
      .map((j) => ({
        id: j.id,
        label: j.label,
        sessionId: j.sessionId || '',
        fanoutId: j.fanoutId || '',
        peer: j.peer,
        state: j.state,
        phase: j.phase,
        bytesTotal: j.bytesTotal,
        bytesSent: j.bytesSent,
        filesTotal: j.filesTotal,
        filesDone: j.filesDone,
        bytesReceived: j.bytesReceived,
        artifactsTotal: j.artifactsTotal,
        artifactsDone: j.artifactsDone,
        speedBps: Math.round(j.speedBps || 0),
        etaSeconds: j.etaSeconds,
        startedAt: j.startedAt,
        endedAt: j.endedAt,
        answer: clampText(j.answer || '', 4000),
        error: j.error,
        outDir: j.outDir,
        // 传输阶段看文件进度；一旦转到远端执行就没有百分比可言，用「进行中」的流动条。
        percent: j.state === 'running'
          ? null
          : j.bytesTotal > 0
            ? Math.min(100, Math.round((j.bytesSent / j.bytesTotal) * 100))
            : (j.state === 'done' ? 100 : (j.state === 'preparing' || j.state === 'uploading') ? null : 0),
        indeterminate: j.state === 'running' || j.state === 'preparing' || j.state === 'uploading',
        activity: (j.activity || []).slice(-12),
        toolCalls: j.toolCalls || 0,
        remoteElapsedSeconds: elapsedOf(j),
        // 收尾任务只认远端自己报的「跑了多久」；没有就留空，别拿本机时钟凑一个错数字。
        remoteRanSeconds: Number.isFinite(Number(j.remoteRanSeconds)) ? Math.round(Number(j.remoteRanSeconds)) : null,
        liveError: j.liveError || '',
      }));
    return {
      self: { id: this.state.id, name: this.state.name, port: this.getPort(), panelPort: this.state.panelPort },
      peers: this.peers(),
      jobs,
      updatedAt: nowIso(),
    };
  }

  async dispatch({ peer, prompt, filePaths = [], label, timeoutMinutes, wait = true, signal, onStep, rec: existingRec, sessionId }) {
    const rec = existingRec || this.newRecord({ peer, label: label || `派发给 ${peer.name}`, prompt, files: filePaths, sessionId });
    const step = (phase, detail) => {
      rec.phase = phase;
      onStep?.(phase, detail);
      this.log?.debug?.(`[${rec.id.slice(0, 8)}] ${phase}${detail ? `：${detail}` : ''}`);
    };

    let fileList = [];
    try {
      for (const p of filePaths) {
        const abs = path.resolve(String(p));
        const st = await fsp.stat(abs);
        if (st.isDirectory()) {
          const inner = await walkFiles(abs);
          for (const f of inner) fileList.push({ ...f, rel: `${path.basename(abs)}/${f.rel}`.replace(/\\/g, '/') });
        } else {
          fileList.push({ abs, rel: path.basename(abs), size: st.size, mtimeMs: st.mtimeMs });
        }
      }
    } catch (e) {
      rec.state = 'error';
      rec.error = e?.code === 'ENOENT'
        ? `读取要传输的文件失败：这个路径不存在 —— ${e.path || ''}`
        : `读取要传输的文件失败：${e.message}`;
      const err = new Error(rec.error);
      err.code = e?.code || 'READ_FILE_FAILED';
      throw err;
    }
    rec.files = fileList.map((f) => ({ rel: f.rel, size: f.size }));
    rec.filesTotal = fileList.length;
    rec.bytesTotal = fileList.reduce((a, f) => a + f.size, 0);
    // 任务指纹：同样的提示词 + 同样的文件列表 + 同一台机器，重派时就算同一个任务，
    // 这样上次传到一半失败的可以接着传，而不是从头再来一遍。
    rec.fingerprint = sha256Text(JSON.stringify({
      peer: `${peer.host}:${peer.port}`, label: rec.label, prompt, files: fileList.map((f) => `${f.rel}:${f.size}`),
    }));

    try {
      step('连接目标机', `${peer.name} ${peer.host}:${peer.port}`);
      const info = await remote.hello({ state: this.state, host: peer.host, port: peer.port });
      if (info?.name) rec.peer = { ...rec.peer, name: info.name };
      if (info?.diskFree != null) rec.peer = { ...rec.peer, diskFree: info.diskFree };
      // 空间不够就别开始传：先看对方盘，省掉传一半才炸的半小时。
      if (info?.diskFree != null) {
        const headroom = (Number(info.diskHeadroomMB ?? 300)) * 1024 * 1024;
        if (Number(info.diskFree) < rec.bytesTotal + headroom) {
          const err = new Error(
            `目标机盘上空间不够：「${info.name || peer.name}」还剩 ${fmtBytes(info.diskFree)}，`
            + `这次要传 ${fmtBytes(rec.bytesTotal)}（外加 ${fmtBytes(headroom)} 余量）。任务没有开始。`,
          );
          err.code = 'NO_DISK';
          throw err;
        }
      }
      rec.remoteJobId = '';

      // 上次这个任务传到一半断了？远端那个任务还在『收文件中』就接着传。
      let resumed = false;
      const prev = this.resumeGet(rec.fingerprint);
      if (prev && prev.peerKey === `${peer.host}:${peer.port}`) {
        try {
          const probe = await remote.getJob({ state: this.state, host: peer.host, port: peer.port, jobId: prev.jobId });
          const st = probe?.job?.state;
          if (probe?.ok !== false && (st === 'uploading' || st === 'created')) {
            rec.remoteJobId = prev.jobId;
            rec.resumedFrom = Number(prev.done) || 0;
            resumed = true;
            step('继续上次的传输', `上次传到 ${prev.done || 0}/${prev.total || fileList.length} 个文件`);
            this.log?.info?.(`任务「${rec.label}」接着上次传：${prev.done || 0}/${fileList.length} 个文件已经在对方盘上`);
          } else {
            this.resumeClear(rec.fingerprint);
          }
        } catch {
          this.resumeClear(rec.fingerprint);
        }
      }

      if (!resumed) {
        step('创建任务', '');
        const created = await this.createRemoteJob({ peer, rec, prompt, timeoutMinutes, step, signal });
        rec.remoteJobId = created.id;
      }

      rec.transferActive = true;
      this.onTransferStart?.(rec);
      step('传输文件', fileList.length ? `0/${fileList.length}` : '无文件');
      // 小文件多的时候串行发就是灾难（6105 个文件逐个握手会掉到几百 KB/s），
      // 这里开 6 路并发，进度按「已确认字节」累加，单个文件的上报是累计值所以取增量。
      const perFile = new Array(fileList.length).fill(0);
      let sent = 0;
      let doneFiles = 0;
      let stopped = false;
      let cursor = 0;
      const worker = async () => {
        for (;;) {
          if (stopped || signal?.aborted || rec.state === 'canceled') return;
          const i = cursor;
          cursor += 1;
          if (i >= fileList.length) return;
          const f = fileList[i];
          try {
            // 续传模式下才算本地哈希：传过的文件靠它跟对方盘上的比对，一致就不用再传。
            let expectSha = '';
            if (resumed) {
              try { expectSha = await sha256File(f.abs); } catch { expectSha = ''; }
            }
            await remote.uploadFile({
              state: this.state, host: peer.host, port: peer.port, jobId: rec.remoteJobId,
              rel: f.rel, abs: f.abs, size: f.size, signal, expectSha,
              onProgress: (n) => {
                const prev = perFile[i];
                if (n <= prev) return;
                perFile[i] = n;
                sent += n - prev;
                this.touch(rec, { bytesSent: sent });
              },
            });
          } catch (e) {
            stopped = true;
            throw e;
          }
          if (perFile[i] < f.size) {
            sent += f.size - perFile[i];
            perFile[i] = f.size;
          }
          doneFiles += 1;
          this.touch(rec, { bytesSent: sent, filesDone: doneFiles, phase: `传输文件 ${doneFiles}/${fileList.length}` });
        }
      };
      const workers = Math.max(1, Math.min(6, fileList.length));
      await Promise.all(Array.from({ length: workers }, () => worker()));
      // 传输途中被取消：worker 是「安静退出」的，这里要自己把整条流程掐断，
      // 否则会拿着一个已被远端取消的任务继续去 /start。
      if (stopped || rec.state === 'canceled' || signal?.aborted) {
        const err = new Error('已取消');
        err.code = 'CANCELED';
        throw err;
      }
      rec.transferActive = false;
      this.touch(rec, { bytesSent: rec.bytesTotal, filesDone: fileList.length, etaSeconds: null });

      step('启动任务', '');
      await remote.startJob({ state: this.state, host: peer.host, port: peer.port, jobId: rec.remoteJobId });
      this.resumeClear(rec.fingerprint);

      if (!wait) {
        rec.state = 'running';
        rec.phase = '远端执行中';
        return { rec, pending: true };
      }

      const remoteJob = await this.waitForJob({ rec, peer, signal, timeoutMinutes });
      return await this.finish({ rec, peer, remoteJob, signal });
    } catch (e) {
      rec.transferActive = false;
      if (rec.state === 'canceled' || e?.code === 'CANCELED') {
        // 用户自己取消的，不要把「目标机拒收文件」这种内部报错甩给用户。
        const done = Number(rec.filesDone) || 0;
        const total = fileList.length;
        rec.state = 'canceled';
        rec.phase = `已取消（传了一半：${done}/${total} 个文件）`;
        rec.error = `已按你的要求取消：传到 ${done}/${total} 个文件时停下，远端任务也已经取消。`;
        this.resumeClear(rec.fingerprint);
      } else {        rec.state = 'error';
        rec.error = e?.message || String(e);
        // 传到一半断的（网络断了/对方盘满/主控被关掉）：记住进度，重派时接着传。
        if (rec.remoteJobId && Number(rec.filesDone) > 0 && Number(rec.filesDone) < fileList.length) {
          this.resumeSet(rec.fingerprint, {
            peerKey: `${peer.host}:${peer.port}`,
            jobId: rec.remoteJobId,
            done: Number(rec.filesDone) || 0,
            total: fileList.length,
            label: rec.label,
          });
          rec.error = `${rec.error}\n（已经传到 ${rec.filesDone}/${fileList.length} 个文件，重派同样的任务会接着传，不会从头再来。）`;
        }
      }
      rec.endedAt = nowIso();
      throw e;
    }
  }

  /** 记住「这个任务传到哪了」，重派时用得上；只留最近 40 条。 */
  resumeSet(fingerprint, info) {
    if (!fingerprint) return;
    const map = this.state.resume || (this.state.resume = {});
    map[fingerprint] = { ...info, at: Number(info?.at) || Date.now() };
    const keys = Object.keys(map);
    if (keys.length > 40) {
      keys.sort((a, b) => (map[a].at || 0) - (map[b].at || 0));
      for (const k of keys.slice(0, keys.length - 40)) delete map[k];
    }
    this.saveState?.();
  }

  resumeGet(fingerprint) {
    const map = this.state.resume || {};
    const hit = fingerprint ? map[fingerprint] : null;
    if (!hit) return null;
    // 超过 3 天的老记录没意义（对方大概早把任务清了）。
    if (Date.now() - (hit.at || 0) > 3 * 24 * 3600 * 1000) {
      delete map[fingerprint];
      this.saveState?.();
      return null;
    }
    return hit;
  }

  resumeClear(fingerprint) {
    const map = this.state.resume || {};
    if (fingerprint && map[fingerprint]) {
      delete map[fingerprint];
      this.saveState?.();
    }
  }

  /**
   * 在目标机上建任务；如果对方开启了授权，会自动挂起等对方点一次「允许」，拿到令牌后重试。
   */
  async createRemoteJob({ peer, rec, prompt, timeoutMinutes, step, signal }) {
    const key = `${peer.host}:${peer.port}`;
    const attempt = () =>
      remote.createJob({
        state: this.state, host: peer.host, port: peer.port, prompt, label: rec?.label, timeoutMinutes,
      });
    try {
      return await attempt();
    } catch (e) {
      if (e?.code === 'BAD_CODE' || (e?.statusCode === 401 && !e?.code)) {
        const err = new Error(
          `「${peer.name}」要求配对码：请把对方 DSH 左侧栏「局域网派活 → 主机 → 安全」里显示的 6 位数字填进来`
          + '（面板「添加工作主机」有「配对码」一栏；或对话里用 lan_hosts action=add address=… code=123456）。',
        );
        err.code = 'BAD_CODE';
        throw err;
      }
      if (e?.code !== 'NEED_APPROVAL') throw e;

      if (this.state.tokens) {
        delete this.state.tokens[key];
        this.saveState?.();
      }
      if (rec) rec.phase = `等待「${peer.name}」确认授权`;
      step?.('等待授权', `${peer.name} 上需要点一次「允许」`);
      this.log?.info?.(`${peer.name}（${key}）还没授权这台电脑，等对方在面板上点「允许」…`);
      const token = await this.waitForApproval({ peer, requestId: e.requestId, signal });
      if (!token) {
        const err = new Error(
          `「${peer.name}」还没有允许这台电脑派活。请在对方电脑上打开 DSH 左侧栏「局域网派活 → 主机 → 安全」点「允许」，`
          + '然后重新派一次；或者让对方把 6 位配对码告诉你。',
        );
        err.code = 'NEED_APPROVAL';
        throw err;
      }
      this.state.tokens = { ...(this.state.tokens || {}), [key]: token };
      this.saveState?.();
      step?.('开始派活', '已获得授权');
      this.log?.info?.(`已获得 ${peer.name} 的派活授权`);
      return await attempt();
    }
  }

  /** 轮询对方是否点了「允许」；返回令牌或空串。 */
  async waitForApproval({ peer, requestId, signal, timeoutMs = 5 * 60 * 1000, intervalMs = 2000 }) {
    if (!requestId) return '';
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) return '';
      try { await sleep(intervalMs, signal); } catch { return ''; }
      if (signal?.aborted) return '';
      let out;
      try {
        out = await remote.pairStatus({ state: this.state, host: peer.host, port: peer.port, requestId });
      } catch {
        continue;
      }
      if (out?.status === 'approved' && out.token) return String(out.token);
      if (out?.status === 'rejected' || out?.status === 'expired' || out?.status === 'denied') return '';
    }
    return '';
  }

  forgetToken(host, port) {
    const key = `${host}:${port}`;
    if (this.state.tokens?.[key]) {
      delete this.state.tokens[key];
      this.saveState?.();
      return true;
    }
    return false;
  }

  async waitForJob({ rec, peer, signal, timeoutMinutes }) {
    const deadline = Date.now() + Math.max(1, Number(timeoutMinutes) || 30) * 60 * 1000;
    let lastPhase = '';
    for (;;) {
      if (signal?.aborted) {
        rec.state = 'timeout';
        rec.phase = '等待被中断（远端可能仍在执行）';
        return null;
      }
      const res = await remote.getJob({ state: this.state, host: peer.host, port: peer.port, jobId: rec.remoteJobId });
      const job = res.job || {};
      this.applyLive(rec, job);
      if (job.phase && job.phase !== lastPhase) {
        lastPhase = job.phase;
      }
      if (job.state === 'done' || job.state === 'error' || job.state === 'canceled' || job.state === 'interrupted') {
        return job;
      }
      if (Date.now() > deadline) {
        rec.state = 'timeout';
        rec.phase = '等待超时（远端可能仍在执行）';
        return job;
      }
      await sleep(2000, signal).catch(() => null);
    }
  }

  async finish({ rec, peer, remoteJob, signal }) {
    const job = remoteJob || {};
    rec.answer = clampText(job.answer || '', 60000);
    rec.error = job.error || '';
    const outDir = ensureDir(path.join(stateRoot(), 'out', rec.dirName));
    rec.outDir = outDir;
    try {
      await fsp.writeFile(path.join(outDir, 'prompt.md'), rec.prompt, 'utf8');
      await fsp.writeFile(path.join(outDir, 'answer.md'), rec.answer || rec.error || '', 'utf8');
      await fsp.writeFile(path.join(outDir, 'job.json'), JSON.stringify(job, null, 2), 'utf8');
      if (Array.isArray(job.transcript) && job.transcript.length) {
        const md = job.transcript.map((t) => `**${t.role}**\n\n${t.text}`).join('\n\n---\n\n');
        await fsp.writeFile(path.join(outDir, 'transcript.md'), md, 'utf8');
      }
    } catch (e) {
      this.log?.warn?.(`写本地结果失败: ${e.message}`);
    }

    const artifacts = Array.isArray(job.artifacts) ? job.artifacts : [];
    rec.artifactsTotal = artifacts.length;
    if (artifacts.length && job.state !== 'error') {
      rec.phase = '回收产物';
      rec.transferActive = true;
      this.onTransferStart?.(rec);
      rec.bytesIncomingTotal = artifacts.reduce((a, f) => a + (f.size || 0), 0);
      for (let i = 0; i < artifacts.length; i += 1) {
        const a = artifacts[i];
        const dest = path.join(outDir, 'files', ...String(a.rel).split('/'));
        rec.phase = `回收产物 ${i + 1}/${artifacts.length}：${a.rel}`;
        await remote.downloadArtifact({
          state: this.state, host: peer.host, port: peer.port,
          jobId: rec.remoteJobId, rel: a.rel, dest, signal,
          onProgress: (n) => this.touch(rec, { bytesReceived: (rec._artBytes || 0) + n }),
        }).then((r) => {
          rec._artBytes = (rec._artBytes || 0) + (r?.bytes || 0);
          rec.artifactsDone = i + 1;
        }).catch((e) => {
          rec.artifactsDone = i + 1;
          this.log?.warn?.(`下载产物 ${a.rel} 失败: ${e.message}`);
        });
      }
      rec._artBytes = 0;
      rec.transferActive = false;
    }

    rec.artifacts = artifacts.map((a) => ({ rel: a.rel, size: a.size }));
    rec.endedAt = nowIso();
    if (job.state === 'done') {
      rec.state = 'done';
      rec.phase = '完成';
    } else if (rec.state !== 'timeout') {
      rec.state = 'error';
      rec.phase = '失败';
      rec.error = rec.error || '远端任务失败';
    }
    this.persistNow();
    return { rec, job };
  }

  async pollOnce({ rec, peer }) {
    if (!rec.remoteJobId || !peer) return null;
    return this.waitForJob({ rec, peer, timeoutMinutes: 5 });
  }

  /** 只问一次远端状态、不等待：面板刷新用，不能阻塞 HTTP 响应。 */
  async snapshotOnce({ rec, peer }) {
    if (!rec.remoteJobId || !peer) return null;
    const res = await remote.getJob({ state: this.state, host: peer.host, port: peer.port, jobId: rec.remoteJobId });
    const job = res.job || {};
    this.applyLive(rec, job);
    return job;
  }

  /**
   * 主动去被控机拉一次状态：远端已经跑完就把结论和产物收回来。
   * 用在本机曾经退出/关机过、回到内网后用户问「任务怎么样了」的时候。
   */
  async syncJob({ rec, peer }) {
    const target = peer || rec?.peer;
    if (!rec || !rec.remoteJobId || !target?.host) return { rec, job: null };
    const res = await remote.getJob({ state: this.state, host: target.host, port: target.port, jobId: rec.remoteJobId });
    if (!res.ok) throw new Error(res.error || `查询远端任务失败（HTTP ${res.status}）`);
    const job = res.job || {};
    this.applyLive(rec, job);
    rec.liveError = '';
    const terminal = ['done', 'error', 'timeout', 'canceled', 'interrupted'].includes(job.state);
    if (terminal && !rec._finished) {
      await this.finish({ rec, peer: target, remoteJob: job });
      rec._finished = true;
      delete rec._needsResume;
    }
    return { rec, job };
  }

  /** 实时盯梢：每 1.5 秒把正在跑的任务的远端活动拉回来，面板 /state 就是活的。 */
  startLivePolling(intervalMs = 1500) {
    if (this._pollTimer) return;
    this._pollTimer = setInterval(() => {
      this.pollLiveAll().catch(() => {});
    }, intervalMs);
    this._pollTimer.unref?.();
  }

  stopLivePolling() {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }

  async pollLiveAll() {
    const running = [...this.jobs.values()].filter(
      (r) => (r.state === 'running' || r.state === 'preparing') && r.remoteJobId && r.peer && !r._polling,
    );
    if (!running.length) return;
    await Promise.all(running.map(async (rec) => {
      rec._polling = true;
      try {
        const res = await remote.getJob({ state: this.state, host: rec.peer.host, port: rec.peer.port, jobId: rec.remoteJobId });
        this.applyLive(rec, res.job || {});
        rec.liveError = '';
        // 插件重载前就在跑的任务：远端一旦收尾，就按正常流程收产物和结论。
        if (rec._needsResume && rec.remoteFinished) {
          delete rec._needsResume;
          await this.finish({ rec, peer: rec.peer, remoteJob: res.job || {} }).catch((e) => {
            rec.liveError = `收尾失败：${e?.message || e}`;
          });
          rec._finished = true;
        }
      } catch (e) {
        rec.liveError = `盯梢失败：${e?.message || e}`;
      } finally {
        rec._polling = false;
      }
    }));
  }

  /** 把远端的一次状态快照合并进本地任务记录（进度条之外的“在干什么”）。 */
  applyLive(rec, job) {
    if (Array.isArray(job.activity)) rec.activity = job.activity.slice(-40);
    if (job.toolCalls) rec.toolCalls = job.toolCalls;
    if (job.phase) rec.phase = `远端：${job.phase}${job.lastDetail ? ` · ${String(job.lastDetail).slice(-80)}` : ''}`;
    // 远端还没报 startedAt（刚起跑）时，用本地开始时间兜底，避免「远端已跑 0 秒」这种怪数。
    const startedRaw = job.startedAt || rec.remoteStartedAt || rec.startedAt;
    rec.remoteStartedAt = startedRaw || rec.remoteStartedAt;
    if (startedRaw) {
      const t = Date.parse(startedRaw);
      // 已经收尾的任务用「结束时间」减，否则「远端跑了多久」会一直涨（跑完一小时显示 60 分）。
      const endMs = rec.endedAt ? Date.parse(rec.endedAt) : (rec.remoteFinished ? Date.now() : NaN);
      const until = Number.isFinite(endMs) ? endMs : Date.now();
      if (Number.isFinite(t)) rec.remoteElapsedSeconds = Math.max(0, Math.round((until - t) / 1000));
    }
    // 远端自己报的起止时间最可信（本机记的 endedAt 可能因为迟到的收尾而偏大）。
    const ranFrom = Date.parse(job.startedAt || '');
    const ranTo = Date.parse(job.endedAt || '');
    if (Number.isFinite(ranFrom) && Number.isFinite(ranTo) && ranTo >= ranFrom) {
      rec.remoteRanSeconds = Math.round((ranTo - ranFrom) / 1000);
    }
    if (job.state === 'done' || job.state === 'error') rec.remoteFinished = true;
  }

  /** 生成 U 盘任务包：manifest.json + prompt.txt + files/，供人工拷贝到目标机后导入。 */
  async preparePackage({ prompt, filePaths = [], label, timeoutMinutes = 30 }) {
    const dirName = `${slugify(label, 'package')}-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`;
    const dir = ensureDir(path.join(stateRoot(), 'packages', dirName));
    const filesRoot = ensureDir(path.join(dir, 'files'));
    const list = [];

    for (const p of filePaths) {
      const abs = path.resolve(String(p));
      const st = await fsp.stat(abs);
      if (st.isDirectory()) {
        const inner = await walkFiles(abs);
        const base = path.basename(abs);
        for (const f of inner) {
          const rel = `${base}/${f.rel}`.replace(/\\/g, '/');
          const dest = path.join(filesRoot, ...rel.split('/'));
          ensureDir(path.dirname(dest));
          await fsp.copyFile(f.abs, dest);
          const sha256 = await sha256File(dest);
          list.push({ rel, size: f.size, sha256 });
        }
      } else {
        const rel = path.basename(abs);
        const dest = path.join(filesRoot, rel);
        ensureDir(path.dirname(dest));
        await fsp.copyFile(abs, dest);
        const sha256 = await sha256File(dest);
        list.push({ rel, size: st.size, sha256 });
      }
    }

    const manifest = {
      version: 1,
      label: label || '局域网派活任务',
      prompt,
      timeoutMinutes,
      createdAt: nowIso(),
      files: list,
    };
    writeJson(path.join(dir, 'manifest.json'), manifest);
    await fsp.writeFile(path.join(dir, 'prompt.txt'), prompt, 'utf8');
    await fsp.writeFile(
      path.join(dir, '如何执行.txt'),
      [
        '1. 把整个文件夹拷到目标电脑（U 盘、共享盘、远程桌面都行）。',
        '2. 在目标电脑的 DSH 对话里说：把 <这个文件夹的路径> 导入并执行，然后派活。',
        '3. 或者在本机对主控 DSH 说：用 lan_import 把 <目标机上的路径> 导入执行。',
        '',
        `文件数：${list.length}，总大小：${fmtBytes(list.reduce((a, f) => a + f.size, 0))}`,
      ].join('\n'),
      'utf8',
    );
    return { dir, manifest, bytes: list.reduce((a, f) => a + f.size, 0) };
  }
}
