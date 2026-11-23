import path from 'node:path';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { plain, fmtBytes, fmtDuration, clampText, sleep, nowIso, uuid, randomId } from './util.js';
import * as remote from './remote.js';
import { parseAddress, describeHost } from './hosts.js';

/**
 * 查一个目录所在分区的文件系统类型（NTFS / exFAT / FAT32 …）。
 * 只为给出「这个盘跑不了命令工具」的提示，查不到就返回空串，绝不抛错。
 */
function volumeFsType(target) {
  if (process.platform !== 'win32' || !target) return '';
  try {
    const root = path.parse(path.resolve(target)).root.replace(/[\\/]+$/, '');
    if (!root) return '';
    const out = execFileSync('cmd', ['/c', 'fsutil', 'fsinfo', 'volumeinfo', root], {
      encoding: 'utf8',
      timeout: 4000,
      windowsHide: true,
    });
    const m = /File System Name\s*:\s*([A-Za-z0-9]+)/i.exec(out);
    return m ? m[1].toUpperCase() : '';
  } catch {
    return '';
  }
}

/**
 * 派活服务的唯一实现：agent 工具（lan_*）和侧栏面板都调这里，
 * 避免同一件事在两处各写一遍。
 */
const sessionKey = (v) => String(v || '').trim().replace(/^session-/, '').toLowerCase();

export class LanService {
  constructor({ ctx, state, save, master, hosts, trust, target, log }) {
    this.ctx = ctx;
    this.state = state;
    this.save = save;
    this.master = master;
    this.hosts = hosts;
    this.trust = trust;
    this.target = target;
    this.log = log;
    this.finished = new Map(); // rec.id -> { rec, at }
    this._workDirWarning = this.checkWorkDir(target?.root);
  }

  /**
   * 检查被控任务目录所在分区的文件系统：exFAT / FAT32 不支持 ACL，
   * 沙箱给目录授权时会失败，被控任务里的命令工具全部起不来。
   */
  checkWorkDir(root) {
    const dir = root || this.target?.root;
    const fsType = volumeFsType(dir);
    if (fsType && !/^NTFS/i.test(fsType)) {
      const msg = `这个文件夹在 ${fsType} 分区上。这类分区不支持 Windows 权限（ACL），被控任务里的命令工具（pwsh / bash）会报 windows-acl workspace grant failed 起不来（读写文件工具正常）。建议换成 NTFS 盘上的普通文件夹，或直接用默认目录。`;
      this.log?.warn?.(`被控工作文件夹提醒：${msg}`);
      return msg;
    }
    return '';
  }

  // ── 主机 ────────────────────────────────────────────────────────────────
  listHosts() {
    const tokens = this.state.tokens || {};
    const codes = this.state.hostCodes || {};
    return this.hosts.merged(this.master.peers()).map((h) => {
      const key = `${h.host}:${h.port}`;
      return { ...h, hasToken: Boolean(tokens[key]), hasCode: Boolean(codes[key]) };
    });
  }

  async scan({ host, seconds = 2.5 } = {}) {
    const found = await this.master.scan({ host, seconds });
    return { found, hosts: this.listHosts() };
  }

  async addHost({ name, address, note, code }) {
    const out = await this.hosts.add({ name, address, note });
    if (code) this.setHostCode({ host: out.entry.host, port: out.entry.port, code });
    return { ...out, hasCode: Boolean(code) };
  }

  updateHost(key, patch) {
    return this.hosts.update(key, patch);
  }

  removeHost(key) {
    // 先把这台机器的授权一起清掉，不然删了主机簿里还留着它的令牌。
    const entry = this.hosts.find(key);
    const host = entry ? entry.host : (parseAddress(key) || {}).host;
    const port = (entry ? entry.port : (parseAddress(key) || {}).port) || 19390;
    let removed = null;
    if (entry) {
      removed = this.hosts.remove(key);
    } else if (host) {
      // 扫描到但没保存的机器：不在主机簿里，直接隐藏，别再烦人。
      removed = this.hosts.hide({ host, port, name: String(key || '') });
    } else {
      throw new Error(`没有这台主机：${key}`);
    }
    if (host) {
      const hk = `${host}:${port}`;
      if (this.state.tokens && this.state.tokens[hk]) { delete this.state.tokens[hk]; this.save?.(); }
      if (this.state.hostCodes && this.state.hostCodes[hk]) { delete this.state.hostCodes[hk]; this.save?.(); }
      if (this.state.peers) {
        this.state.peers = this.state.peers.filter((p) => !(p.host === host && (p.port || 19390) === port));
        this.save?.();
      }
    }
    return removed;
  }

  /** 扫描结果里不想看到的机器：收起来，不删数据。 */
  hideHost(key) {
    const t = String(key || '').trim();
    const entry = this.hosts.find(t);
    if (entry) return this.removeHost(t);
    const parsed = parseAddress(t);
    if (!parsed) throw new Error(`看不懂这个地址：${key}`);
    return this.hosts.hide({ host: parsed.host, port: parsed.port });
  }

  unhideHost(key) {
    return this.hosts.unhide(key);
  }

  hiddenHosts() {
    return this.hosts.hiddenList();
  }

  async testHost(key) {
    const entry = this.hosts.find(key);
    const parsed = entry ? { host: entry.host, port: entry.port } : parseAddress(key);
    if (!parsed) throw new Error(`主机地址看不懂：${key}`);
    const info = await this.hosts.probe(parsed);
    if (entry) {
      entry.online = Boolean(info);
      if (info) {
        entry.lastSeenAt = nowIso();
        entry.peerId = info.id || entry.peerId;
        if (info.name && !entry.name) entry.name = info.name;
      }
      this.save();
    }
    return { entry, info };
  }

  async refreshHosts() {
    const results = await this.hosts.refresh();
    return results.filter((r) => r.info).map((r) => ({ host: r.h.host, port: r.h.port, name: r.info.name }));
  }

  /** 本机 dist 目录里最新的安装包（没有就返回空串）。 */
  latestPackage() {
    const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
    const dist = path.join(root, 'dist');
    try {
      const zips = fs.readdirSync(dist)
        .filter((f) => f.toLowerCase().endsWith('.zip'))
        .map((f) => ({ f, t: fs.statSync(path.join(dist, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t);
      return zips[0] ? path.join(dist, zips[0].f) : '';
    } catch {
      return '';
    }
  }

  /**
   * 把本机最新安装包推给另一台电脑，由它自己解压覆盖（走对方的 /api/upgrade）。
   * 这条链路不需要在对方机器上手动敲命令，也不用 pnpm。
   */
  async upgradeHost(key, { zipPath } = {}) {
    const entry = this.hosts.find(key);
    const parsed = entry ? { host: entry.host, port: entry.port } : parseAddress(key);
    if (!parsed) throw new Error(`主机地址看不懂：${key}`);
    const file = zipPath || this.latestPackage();
    if (!file || !fs.existsSync(file)) {
      throw new Error('本机 dist 目录里没有安装包：先在插件目录跑 `node tools/make-package.mjs`');
    }
    const info = await this.hosts.probe(parsed).catch(() => null);
    if (!info) throw new Error(`连不上 ${parsed.host}:${parsed.port}，先把那台电脑的 DSH 打开`);
    const out = await remote.upgrade({ state: this.state, host: parsed.host, port: parsed.port, zipPath: file });
    if (entry) {
      entry.online = true;
      entry.lastSeenAt = nowIso();
      this.save();
    }
    return {
      ok: Boolean(out?.ok),
      host: info.name || key,
      addr: `${parsed.host}:${parsed.port}`,
      fromVersion: out?.fromVersion || info.version || '',
      toVersion: out?.toVersion || '',
      mode: out?.mode || '',
      installDir: out?.installDir || '',
      needsRestart: out?.needsRestart !== false,
      zip: path.basename(file),
      steps: Array.isArray(out?.steps) ? out.steps : [],
      error: out?.error || '',
      manual: out?.manual || '',
    };
  }

  /** 把用户给的目标（id/名称/IP/IP:端口）解析成可派活的 peer。 */
  async resolveTarget(target) {
    const t = String(target || '').trim();
    if (!t) return null;
    const saved = this.hosts.find(t);
    if (saved) {
      const info = await this.hosts.probe(saved).catch(() => null);
      if (info) {
        this.master.rememberPeer({ id: info.id, name: info.name, host: saved.host, port: saved.port, platform: info.platform }, saved.host);
        return { id: info.id, name: info.name || saved.name, host: saved.host, port: saved.port || 19390 };
      }
      return { id: saved.peerId || '', name: saved.name || saved.host, host: saved.host, port: saved.port || 19390, offline: true };
    }
    const self = { id: this.state.id, name: this.state.name, host: '127.0.0.1', port: this.state.lanPort };
    const known = this.master.resolvePeer(self, t);
    if (known) return known;
    const parsed = parseAddress(t);
    if (!parsed) return null;
    try {
      const info = await remote.hello({ state: this.state, host: parsed.host, port: parsed.port, timeoutMs: 4000 });
      this.master.rememberPeer({ id: info.id, name: info.name, host: parsed.host, port: parsed.port, platform: info.platform }, parsed.host);
      return { id: info.id, name: info.name, host: parsed.host, port: parsed.port };
    } catch (e) {
      this.log?.warn?.(`直连 ${parsed.host}:${parsed.port} 失败: ${e?.message || e}`);
      return null;
    }
  }

  /** 记住「这个对话用过哪台机器」，下次派活直接沿用。sessionId 为空时只更新全局最近用过。 */
  rememberSessionHost(sessionId, peer) {
    if (!peer || !peer.host) return;
    const port = peer.port || 19390;
    const key = `${peer.host}:${port}`;
    const sid = String(sessionId || '').trim();
    const prefs = (this.state.sessionPrefs = this.state.sessionPrefs || {});
    if (sid) prefs[sid] = { host: peer.host, port, name: peer.name || '', at: nowIso() };
    this.state.lastHost = key;
    const ids = Object.keys(prefs);
    if (ids.length > 60) {
      ids.sort((a, b) => String(prefs[a]?.at || '').localeCompare(String(prefs[b]?.at || '')));
      for (const id of ids.slice(0, ids.length - 60)) delete prefs[id];
    }
    this.save?.();
  }

  /**
   * 用户没点名主机时的判断规则（宁问不猜）：
   *   ① 只有一台在线（哪怕存了好几台、别的都离线）→ 直接派给它
   *   ② 没有任何一台在线 → 不派，回 null 让调用方说清"先把哪台打开"
   *   ③ 有两台及以上同时在线 → 一律不猜，返回候选列表让调用方弹框问用户
   * 本对话上次派给谁只用来在弹框里默认选中那一台，绝不用来自动派活。
   */
  async autoPickHost({ sessionId = '', prompt = '' } = {}) {
    const all = this.listHosts();
    const online = all.filter((h) => h.online);
    const asPeer = (h) => ({ id: h.peerId || '', name: h.name || h.host, host: h.host, port: h.port || 19390 });
    const sameAs = (h, host, port) => h.host === host && (h.port || 19390) === (port || 19390);

    if (!online.length) return { peer: null, reason: '现在没有一台在线（先把目标电脑的 DSH 打开）' };

    const sid = String(sessionId || '').trim();
    const pref = sid ? (this.state.sessionPrefs || {})[sid] : null;
    const preferred = pref && pref.host ? online.find((h) => sameAs(h, pref.host, pref.port)) || null : null;

    if (online.length === 1) {
      const only = online[0];
      return { peer: asPeer(only), reason: `现在只有「${only.name}」一台在线`, picked: only };
    }

    return {
      peer: null,
      reason: `有 ${online.length} 台同时在线，需要你说派哪台`,
      candidates: online,
      preferred: preferred ? asPeer(preferred) : null,
    };
  }

  // ── 派活 ────────────────────────────────────────────────────────────────
  /**
   * 派一个任务出去。onFinish(rec) 在任务收尾后调用（agent 工具用它把结论回注对话；
   * 面板派活不传，结果就留在面板的任务列表里）。
   */
  async dispatch({
    target,
    peer,
    prompt,
    filePaths = [],
    label,
    timeoutMinutes,
    wait = true,
    mode = 'auto',
    signal,
    onFinish,
    onStep,
    sessionId,
  }) {
    const text = String(prompt || '').trim();
    if (!text) throw new Error('prompt 不能为空：要说清楚让目标电脑干什么。');
    const files = (Array.isArray(filePaths) ? filePaths : filePaths ? [filePaths] : []).filter(Boolean).map(String);
    const timeout = Number(timeoutMinutes) || this.state.settings.defaultTimeoutMinutes || 30;
    const jobLabel = String(label || '').trim() || `任务-${new Date().toLocaleString('zh-CN')}`;

    // 记下「这个对话派给谁了」，下次同一对话派活就不再问。
    if (peer) this.rememberSessionHost(sessionId, peer);

    if (mode === 'usb') {
      const pkg = await this.master.preparePackage({ prompt: text, filePaths: files, label: jobLabel, timeoutMinutes: timeout });
      return {
        kind: 'package',
        packageDir: pkg.dir,
        files: pkg.manifest.files.length,
        bytes: pkg.bytes,
        message: [
          `已生成任务包：${pkg.dir}`,
          `包含 ${pkg.manifest.files.length} 个文件，共 ${fmtBytes(pkg.bytes)}；清单里带 sha256，导入时会自动校验完整性。`,
          '',
          '接下来：',
          '1. 把整个文件夹拷到目标电脑（U 盘 / 共享盘 / 远程桌面均可）。',
          '2. 在目标电脑的 DSH 里说：用 lan_import 导入 <目标机上的这个文件夹路径> 并执行。',
          '3. 或者回到这台电脑说：把 <目标机上的路径> 用 lan_import 导入给目标机执行。',
        ].join('\n'),
      };
    }

    const resolved = peer || (await this.resolveTarget(target));
    if (!resolved) {
      throw new Error(target ? `没找到目标主机「${target}」。先用 lan_scan 扫一下，或直接填对方 IP。` : '没有指定目标主机。');
    }

    // 同一个任务正在跑就别再开一份（同 peer + 同提示词 + 同文件集）。
    const dup = this.findActiveDuplicate({ peer: resolved, prompt: text, files });
    if (dup) {
      this.log?.info?.(`拦下重复派活：任务「${dup.label}」已经在跑（${dup.phase || dup.state}）`);
      return { kind: 'job', rec: dup, peer: resolved, pending: !this.isFinished(dup), duplicate: true };
    }

    const { rec, pending } = await this.master.dispatch({
      peer: resolved,
      prompt: text,
      filePaths: files,
      label: jobLabel,
      timeoutMinutes: timeout,
      wait,
      signal,
      sessionId,
      onStep: (phase, detail) => {
        onStep?.(phase, detail);
        this.log?.debug?.(`派活阶段：${phase}${detail ? ` ${detail}` : ''}`);
      },
    });
    rec._signature = LanService.signatureOf({ peer: resolved, prompt: text, files });

    if (pending) {
      this.track({ rec, peer: resolved, timeoutMinutes: timeout, onFinish });
    } else {
      rec._finished = true;
      this.finished.set(rec.id, { rec, at: Date.now() });
    }
    return { kind: 'job', rec, peer: resolved, pending };
  }

  /** 同一个任务的指纹：同一台机器 + 同一段提示词 + 同一批文件。 */
  static signatureOf({ peer, prompt, files }) {
    const list = (files || []).slice().sort().join('|');
    return [peer?.host, peer?.port, String(prompt || '').trim(), list].join('¦');
  }

  /** 还在跑的同一指纹任务（用于挡住重复派活）。 */
  findActiveDuplicate({ peer, prompt, files }) {
    const sig = LanService.signatureOf({ peer, prompt, files });
    const active = ['queued', 'preparing', 'uploading', 'running'];
    return (this.master?.jobs?.values ? [...this.master.jobs.values()] : []).find((r) => {
      if (!active.includes(r.state)) return false;
      if (r._signature !== sig) return false;
      return true;
    }) || null;
  }

  /** 立刻建好任务记录再异步开工，面板能马上看到进度（不必等 HTTP 返回）。 */
  async startJob({ target, peer, prompt, filePaths = [], label, timeoutMinutes, onFinish, force = false, sessionId = '', fanoutId = '' }) {
    const text = String(prompt || '').trim();
    if (!text) throw new Error('prompt 不能为空：要说清楚让目标电脑干什么。');
    const files = (Array.isArray(filePaths) ? filePaths : filePaths ? [filePaths] : []).filter(Boolean).map(String);
    const timeout = Number(timeoutMinutes) || this.state.settings.defaultTimeoutMinutes || 30;
    const resolved = peer || (await this.resolveTarget(target));
    if (!resolved) {
      throw new Error(target ? `没找到目标主机「${target}」。先用 lan_scan 扫一下，或直接填对方 IP。` : '没有指定目标主机。');
    }
    const jobLabel = String(label || '').trim() || `任务-${new Date().toLocaleString('zh-CN')}`;
    this.rememberSessionHost(sessionId, resolved);

    // 防重复：同一台机器、同一段提示词、同一批文件已经在跑，就别再开一份
    // （否则同一个任务会被发两遍，两边同时往一个远端任务里塞文件）。
    if (!force) {
      const dup = this.findActiveDuplicate({ peer: resolved, prompt: text, files });
      if (dup) {
        this.log?.info?.(`拦下重复派活：任务「${dup.label}」已经在跑（${dup.phase || dup.state}）`);
        return { rec: dup, peer: resolved, duplicate: true, existingId: dup.id };
      }
    }

    const rec = this.master.newRecord({ peer: resolved, label: jobLabel, prompt: text, files: [], sessionId, fanoutId });
    rec._signature = LanService.signatureOf({ peer: resolved, prompt: text, files });
    rec.phase = files.length ? '准备传输文件' : '准备中';

    (async () => {
      try {
        await this.master.dispatch({
          rec,
          peer: resolved,
          prompt: text,
          filePaths: files,
          label: jobLabel,
          timeoutMinutes: timeout,
          wait: false,
          onStep: (phase, detail) => this.log?.debug?.(`派活阶段：${phase}${detail ? ` ${detail}` : ''}`),
        });
        this.track({ rec, peer: resolved, timeoutMinutes: timeout, onFinish });
      } catch (e) {
        // 取消是用户主动要求的，别把它盖成「失败」。
        if (rec.state !== 'canceled' && e?.code !== 'CANCELED') {
          rec.state = 'error';
          rec.error = e?.message || String(e);
          rec.endedAt = nowIso();
          this.log?.warn?.(`派活失败（${jobLabel} → ${resolved.name}）: ${rec.error}`);
        } else {
          rec.endedAt = rec.endedAt || nowIso();
        }
      }
    })();

    return { rec, peer: resolved };
  }

  /**
   * 并行派活：同一段提示词 + 同一批文件发给多台机器（或多份任务），一次开工。
   * targets 为空 = 所有在线的主机。返回批次号和每台的任务记录。
   */
  async dispatchMany({
    targets = [], prompt, filePaths = [], label, timeoutMinutes, sessionId = '', force = false, fanoutId: givenId = '',
  }) {
    const text = String(prompt || '').trim();
    if (!text) throw new Error('prompt 不能为空：要说清楚让这些电脑干什么。');
    const files = (Array.isArray(filePaths) ? filePaths : filePaths ? [filePaths] : []).filter(Boolean).map(String);
    const wanted = (Array.isArray(targets) ? targets : targets ? [targets] : []).map(String).map((x) => x.trim()).filter(Boolean);

    const peers = [];
    const failed = [];
    if (wanted.length) {
      for (const t of wanted) {
        try {
          const p = await this.resolveTarget(t);
          if (p) peers.push(p);
          else failed.push({ target: t, error: `没找到主机「${t}」` });
        } catch (e) {
          failed.push({ target: t, error: e?.message || String(e) });
        }
      }
    } else {
      const online = this.listHosts().filter((h) => h.online);
      for (const h of online) {
        peers.push({ id: h.peerId || '', name: h.name || h.host, host: h.host, port: h.port || 19390 });
      }
    }

    // 同一台机器只派一次（写两遍 IP 也不会重复开工）
    const seen = new Set();
    const unique = [];
    for (const p of peers) {
      const key = `${p.host}:${p.port || 19390}`;
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(p);
    }
    if (!unique.length) {
      const why = wanted.length ? `这些主机都不在线：${wanted.join('、')}` : '现在没有在线的主机（先用 lan_scan 扫一下）';
      throw new Error(why);
    }

    const fanoutId = String(givenId || '').trim() || randomId('f-');
    const baseLabel = String(label || '').trim() || `并行任务-${new Date().toLocaleString('zh-CN')}`;
    const items = [];
    for (const peer of unique) {
      try {
        const r = await this.startJob({
          peer, prompt: text, filePaths: files, label: `${baseLabel} · ${peer.name}`,
          timeoutMinutes, sessionId, force, fanoutId,
        });
        items.push({ host: peer.name, key: `${peer.host}:${peer.port || 19390}`, jobId: r.rec?.id || '', duplicate: Boolean(r.duplicate), state: r.rec?.state || '' });
      } catch (e) {
        failed.push({ target: peer.name, error: e?.message || String(e) });
      }
    }
    this.log?.info?.(`并行派活「${baseLabel}」：发给 ${items.length} 台（批次 ${fanoutId.slice(0, 10)}）`);
    return { fanoutId, label: baseLabel, items, failed, total: items.length };
  }

  /** 这批并行任务现在什么情况了；mode='all' 要全部收尾，'any' 有一台收尾就算成。 */
  fanoutStatus(fanoutId) {
    const all = this.master?.jobs?.values ? [...this.master.jobs.values()] : [];
    const mine = all.filter((r) => r.fanoutId === fanoutId);
    const ended = ['done', 'error', 'timeout', 'canceled', 'interrupted'];
    const finished = mine.filter((r) => ended.includes(r.state) || r._finished);
    const running = mine.length - finished.length;
    return {
      fanoutId,
      total: mine.length,
      finished: finished.length,
      running,
      items: mine.map((r) => ({
        jobId: r.id, host: r.peer?.name || '', label: r.label,
        state: r.state, phase: r.phase, answer: r.state === 'done' ? clampText(r.answer || '', 800) : '', error: r.error || '',
      })),
    };
  }

  /** 等这批任务：默认全部收尾（或到时间先返回当前状态）。 */
  async waitFanout({ fanoutId, mode = 'all', graceMs = 180000, intervalMs = 1200, signal }) {
    const started = Date.now();
    const ended = ['done', 'error', 'timeout', 'canceled', 'interrupted'];
    for (;;) {
      const st = this.fanoutStatus(fanoutId);
      const ok = mode === 'any'
        ? st.finished > 0
        : st.total > 0 && st.finished >= st.total;
      if (ok) return { ...st, timedOut: false };
      if (signal?.aborted) return { ...st, timedOut: false, aborted: true };
      if (Date.now() - started > graceMs) return { ...st, timedOut: true };
      await sleep(intervalMs, signal);
    }
  }

  /** 派活但最多阻塞 graceMs：快任务当场给结论，慢任务转后台并自动回执。 */
  async dispatchGently({ graceMs = 90000, onFinish, ...opts }) {
    const started = await this.startJob({ ...opts, onFinish });
    const rec = started.rec;
    const deadline = Date.now() + Math.max(0, graceMs);
    while (Date.now() < deadline) {
      if (this.isFinished(rec)) break;
      await sleep(1200);
    }
    return { rec, peer: started.peer, done: this.isFinished(rec) };
  }

  isFinished(rec) {
    if (!rec) return false;
    if (rec._finished) return true;
    return ['done', 'error', 'timeout', 'canceled', 'interrupted'].includes(rec.state);
  }

  /** 后台盯一个已启动的远端任务，收尾后回调。 */
  track({ rec, peer, timeoutMinutes, onFinish }) {
    (async () => {
      try {
        const job = await this.master.waitForJob({ rec, peer, timeoutMinutes });
        if (!job || rec._finished || rec.state === 'canceled') return;
        await this.master.finish({ rec, peer, remoteJob: job });
        rec._finished = true;
        this.finished.set(rec.id, { rec, at: Date.now() });
        if (onFinish) await onFinish(rec, peer);
      } catch (e) {
        this.log?.warn?.(`任务收尾失败: ${e?.message || e}`);
        rec.state = rec.state === 'running' ? 'error' : rec.state;
        rec.error = rec.error || String(e?.message || e);
      }
    })();
  }

  cancelJob(jobId) {
    const rec = this.master.jobs.get(String(jobId || ''));
    if (!rec) throw new Error(`没有这个任务：${jobId}`);
    const peer = rec.peer;
    if (rec.remoteJobId && peer) {
      remote.cancelJob({ state: this.state, host: peer.host, port: peer.port, jobId: rec.remoteJobId }).catch((e) => this.log?.warn?.(e.message));
    }
    rec.state = 'canceled';
    rec.error = rec.error || '已取消';
    rec.endedAt = nowIso();
    this.master.persistNow?.();
    return rec;
  }

  removeJob(jobId) {
    return this.master.removeJob(jobId);
  }

  clearFinishedJobs() {
    return this.master.clearFinishedJobs();
  }

  async jobDetail(jobId) {
    const rec = this.master.jobs.get(String(jobId || ''));
    if (!rec) throw new Error(`没有这个任务：${jobId}`);
    const active = ['queued', 'preparing', 'uploading', 'running'].includes(rec.state);
    if ((active || !rec._finished) && rec.remoteJobId && rec.peer) {
      try {
        await this.master.syncJob({ rec, peer: rec.peer });
        if (rec._finished) this.finished.set(rec.id, { rec, at: Date.now() });
      } catch (e) {
        this.log?.warn?.(`查询远端任务状态失败: ${e?.message || e}`);
      }
    }
    return rec;
  }

  /**
   * 按需同步：把还在跑（或本机错过收尾）的任务都去远端问一遍，
   * 远端跑完了就把结论和产物收回来。谁问都行（工具、面板都走这里）。
   */
  async syncJobs({ sessionId = '', limit = 8 } = {}) {
    const list = [...this.master.jobs.values()].filter((r) => {
      if (sessionId && sessionKey(r.sessionId) !== sessionKey(sessionId)) return false;
      if (!r.remoteJobId || !r.peer) return false;
      // 已收尾的记录：只补一次「远端到底跑了多久」（老版本记的数字可能偏大）。
      if (r._finished) return !Number.isFinite(Number(r.remoteRanSeconds));
      const active = ['queued', 'preparing', 'uploading', 'running'].includes(r.state);
      return active || !r._finished;
    });
    const picked = list.slice(0, Math.max(1, limit));
    await Promise.all(picked.map(async (rec) => {
      try {
        // 每台最多等 6 秒：对方关机/不在内网时不能把面板请求拖住。
        await Promise.race([
          this.master.syncJob({ rec, peer: rec.peer }),
          new Promise((resolve) => {
            const t = setTimeout(() => resolve('timeout'), 6000);
            if (typeof t.unref === 'function') t.unref();
          }),
        ]);
        if (rec._finished) this.finished.set(rec.id, { rec, at: Date.now() });
      } catch (e) {
        rec.liveError = `同步失败：${e?.message || e}`;
      }
    }));
    return picked.length;
  }

  describeRecord(rec) {
    const ok = rec.state === 'done';
    const lines = [
      ok
        ? `✅ 任务「${rec.label}」已在 ${rec.peer?.name}（${rec.peer?.host}）上完成，用时 ${
            rec.startedAt ? fmtDuration(Date.now() - Date.parse(rec.startedAt)) : '未知'
          }。`
        : `⚠️ 任务「${rec.label}」在 ${rec.peer?.name}（${rec.peer?.host}）上${
            rec.state === 'timeout' ? '等待超时（远端可能还在跑）' : rec.state === 'canceled' ? '已被取消' : '失败'
          }${rec.error ? `：${rec.error}` : ''}`,
    ];
    if (rec.filesTotal) lines.push(`传入文件：${rec.filesTotal} 个，${fmtBytes(rec.bytesTotal)}`);
    if (rec.artifacts?.length) lines.push(`收回产物：${rec.artifacts.length} 个（${path.join(rec.outDir || '', 'files')}）`);
    if (rec.outDir) lines.push(`结果目录：${rec.outDir}`);
    lines.push('', '--- 目标机返回的结论 ---', rec.answer || rec.error || '（没有文本结论）');
    return {
      ok,
      jobId: rec.id,
      remoteJobId: rec.remoteJobId,
      state: rec.state,
      answer: rec.answer,
      error: rec.error,
      outDir: rec.outDir,
      files: rec.files,
      artifacts: rec.artifacts,
      elapsedMs: rec.startedAt ? Date.now() - Date.parse(rec.startedAt) : 0,
      message: lines.join('\n'),
    };
  }

  // ── 配置 ────────────────────────────────────────────────────────────────
  config(patch = {}) {
    if (patch.name) this.state.name = clampText(String(patch.name), 60);
    if (typeof patch.secret === 'string') this.state.secret = patch.secret.trim();
    if (typeof patch.agentPreset === 'string' && patch.agentPreset.trim()) {
      this.state.settings.agentPreset = clampText(patch.agentPreset.trim(), 40);
    }
    if (patch.defaultTimeoutMinutes != null) {
      const n = Number(patch.defaultTimeoutMinutes);
      if (Number.isFinite(n) && n > 0) this.state.settings.defaultTimeoutMinutes = Math.round(n);
    }
    if (typeof patch.autoFocusPanel === 'boolean') this.state.settings.autoFocusPanel = patch.autoFocusPanel;
    if (typeof patch.workDir === 'string') {
      const dir = patch.workDir.trim();
      if (dir) {
        try {
          fs.mkdirSync(path.resolve(dir), { recursive: true });
        } catch (e) {
          throw new Error(`这个文件夹用不了：${dir}（${e?.message || e}）`);
        }
      }
      this.state.settings.workDir = dir;
      this.target?.setRoot?.(dir);
      // 工作区跟着任务根目录走：换目录后把「被控端工作」也指到新位置。
      Promise.resolve(this.registerWorkerWorkspace?.()).catch(() => {});
      // 非 NTFS 的盘（exFAT 移动硬盘、FAT32 U 盘等）不支持 ACL：
      // DSH 沙箱给工作目录授权时会失败，被控任务里所有命令工具都起不来。
      this._workDirWarning = this.checkWorkDir(this.target?.root || dir);
    }
    if (typeof patch.workerWorkspaceName === 'string' && patch.workerWorkspaceName.trim()) {
      this.state.settings.workerWorkspaceName = clampText(patch.workerWorkspaceName.trim(), 40);
      Promise.resolve(this.registerWorkerWorkspace?.()).catch(() => {});
    }
    if (typeof patch.workerApproval === 'string') {
      this.state.settings.workerApproval = patch.workerApproval === 'ask' ? 'ask' : 'never';
    }
    if (typeof patch.workerPreset === 'string') {
      const name = patch.workerPreset.trim();
      if (name) {
        const known = (this.presetCatalog?.()?.options || []).some((o) => o.value === name);
        if (!known) throw new Error(`没有这个权限预设：${name}`);
      }
      this.state.settings.workerPreset = name;
    }
    if (patch.keepTaskSessions != null) {
      this.state.settings.keepTaskSessions = Boolean(patch.keepTaskSessions);
      // 当场关掉的话，把已经留着的会话也一起释放（插件重载后才彻底看不到）。
      if (!this.state.settings.keepTaskSessions) this.target?.releaseAllSessions?.();
    }
    if (patch.maxKeptSessions != null) {
      const n = Number(patch.maxKeptSessions);
      if (Number.isFinite(n) && n >= 0) this.state.settings.maxKeptSessions = Math.min(200, Math.round(n));
    }
    if (patch.progressIntervalSeconds != null) {
      const n = Number(patch.progressIntervalSeconds);
      if (Number.isFinite(n) && n >= 0) this.state.settings.progressIntervalSeconds = Math.min(3600, Math.round(n));
    }
    if (typeof patch.security === 'string' && patch.security.trim()) this.trust?.setMode(patch.security.trim());
    this.save();
    return this.configView();
  }

  // ── 授权（谁可以让我干活） ───────────────────────────────────────────────
  securityView() {
    if (this.trust) return this.trust.view();
    return { mode: 'open', modeTitle: '完全放行', pairCode: '', pending: [], trusted: [] };
  }

  listPending() {
    return this.trust ? this.trust.listPending() : [];
  }

  listTrusted() {
    return this.trust ? this.trust.trusted.map((t) => ({ id: t.id, name: t.name, addr: t.addr, addedAt: t.addedAt, lastSeenAt: t.lastSeenAt })) : [];
  }

  approveRequest(requestId) {
    if (!this.trust) throw new Error('这台机器没有开启授权模式');
    return this.trust.approve(requestId);
  }

  rejectRequest(requestId) {
    if (!this.trust) throw new Error('这台机器没有开启授权模式');
    return this.trust.reject(requestId);
  }

  removeTrusted(key) {
    if (!this.trust) throw new Error('这台机器没有开启授权模式');
    return this.trust.removeTrusted(key);
  }

  rotatePairCode() {
    if (!this.trust) throw new Error('这台机器没有开启授权模式');
    const code = this.trust.rotatePairCode();
    return { ok: true, pairCode: code };
  }

  /** 给某台主机设置配对码（主控侧），之后派活会带上它。 */
  setHostCode({ host, port, code }) {
    const key = `${host}:${Number(port) || 19390}`;
    const v = String(code || '').trim();
    this.state.hostCodes = { ...(this.state.hostCodes || {}) };
    if (v) this.state.hostCodes[key] = v;
    else delete this.state.hostCodes[key];
    this.save();
    return { ok: true, host: key, hasCode: Boolean(v) };
  }

  configView() {
    return {
      name: this.state.name,
      secret: this.state.secret ? '已设置' : '未设置',
      hasSecret: Boolean(this.state.secret),
      port: this.state.lanPort,
      panelPort: this.state.panelPort,
      agentPreset: this.state.settings.agentPreset || 'standard',
      defaultTimeoutMinutes: this.state.settings.defaultTimeoutMinutes || 30,
      maxConcurrentJobs: this.state.settings.maxConcurrentJobs || 2,
      autoFocusPanel: this.state.settings.autoFocusPanel !== false,
      workDir: this.target?.root || '',
      workDirCustom: String(this.state.settings.workDir || ''),
      workDirDefault: this.target?.defaultRoot?.() || '',
      workDirWarning: this._workDirWarning || '',
      workerWorkspaceName: String(this.state.settings.workerWorkspaceName || '被控端工作'),
      workerApproval: this.state.settings.workerApproval === 'ask' ? 'ask' : 'never',
      workerPreset: String(this.state.settings.workerPreset || ''),
      presets: this.presetCatalog?.() ?? null,
      keepTaskSessions: this.state.settings.keepTaskSessions !== false,
      maxKeptSessions: Number(this.state.settings.maxKeptSessions ?? 12),
      keptSessions: Array.isArray(this.target?.kept) ? this.target.kept.length : 0,
      progressIntervalSeconds: Number(this.state.settings.progressIntervalSeconds ?? 60),
      security: this.securityView(),
    };
  }

  // ── 面板数据 ────────────────────────────────────────────────────────────
  snapshot() {
    const snap = this.master.snapshot();
    return plain({
      self: {
        id: this.state.id,
        name: this.state.name,
        port: this.state.lanPort,
        platform: process.platform,
        secret: Boolean(this.state.secret),
      },
      hosts: this.listHosts(),
      hiddenHosts: this.hiddenHosts(),
      jobs: snap.jobs,
      settings: this.configView(),
      security: this.securityView(),
      updatedAt: nowIso(),
    });
  }

  /**
   * 往对话里塞一条消息，但只在它当前空闲时才塞：正在跑任务时直接跳过这一轮，
   * 免得进度播报把消息队列堆成山。
   */
  async pushAgentLive(agent, text) {
    let live = agent;
    try {
      const agents = this.ctx.get('agents');
      live = agents?.get?.(agent.id) || agent;
    } catch {}
    try {
      if (typeof live?.whenIdle === 'function') {
        const idle = await Promise.race([
          Promise.resolve(live.whenIdle()).then(() => true, () => true),
          sleep(4000).then(() => false),
        ]);
        if (!idle) return false;
      }
      if (typeof live?.followup === 'function') {
        live.followup({
          id: uuid(),
          role: 'user',
          content: [{ type: 'text', text }],
          source: { kind: 'agent-message' },
        });
        return true;
      }
    } catch (e) {
      this.log?.warn?.(`进度播报失败: ${e?.message || e}`);
    }
    return false;
  }

  /**
   * 进度播报的「留最新一条」队列：对话正忙时只留最新文本，等它空闲了立刻推这一条，
   * 既不会堆成山，也不会因为一轮跑得久就完全不播报。
   */
  queueProgress(agent, jobId, text) {
    if (!agent?.id) return;
    if (!this._progressPending) this._progressPending = new Map();
    this._progressPending.set(agent.id, { agent, jobId, text });
    this.flushProgress(agent.id);
  }

  async flushProgress(agentId) {
    if (!this._flushBusy) this._flushBusy = new Set();
    if (this._flushBusy.has(agentId)) return;
    this._flushBusy.add(agentId);
    try {
      while (this._progressPending && this._progressPending.has(agentId)) {
        const item = this._progressPending.get(agentId);
        this._progressPending.delete(agentId);
        let live = item.agent;
        try {
          const agents = this.ctx.get('agents');
          live = agents?.get?.(agentId) || item.agent;
        } catch {}
        try {
          if (typeof live?.whenIdle === 'function') await live.whenIdle();
        } catch {}
        // 等它空闲这段时间里如果又更新了，就丢掉这条旧的、直接推新的
        if (this._progressPending.has(agentId)) continue;
        // 任务可能已经跑完/被取消/被重启打断：这种过期的播报就不发了。
        try {
          const now = (this.master.snapshot().jobs || []).find((j) => j.id === item.jobId);
          if (!now || !['queued', 'preparing', 'uploading', 'running'].includes(now.state)) continue;
        } catch {}
        try {
          if (typeof live?.followup === 'function') {
            live.followup({
              id: uuid(),
              role: 'user',
              content: [{ type: 'text', text: item.text }],
              source: { kind: 'agent-message' },
            });
          }
        } catch (e) {
          this.log?.warn?.(`进度播报失败: ${e?.message || e}`);
        }
      }
    } finally {
      this._flushBusy.delete(agentId);
    }
  }

  /**
   * 进度播报的「留最新一条」队列：对话正忙时只留最新文本，等它空闲了立刻推这一条，
   * 既不会堆成山，也不会因为一轮跑得久就完全不播报。
   */
  /** 一条进度播报的文案（给对话用，尽量短）。 */
  progressText(view) {
    const where = view.peer?.name || view.peer?.host || '目标机';
    const pct = view.percent == null ? (view.indeterminate ? '进行中' : '') : `${view.percent}%`;
    const lines = [`⏳ 「${view.label}」还在 ${where} 上跑${pct ? `（${pct}）` : ''}`];
    lines.push(`阶段：${view.phase || '执行中'}`);
    const extra = [];
    if (view.speedBps) extra.push(`${fmtBytes(view.speedBps)}/s`);
    if (view.etaSeconds != null) extra.push(`预计还要 ${fmtDuration(view.etaSeconds * 1000)}`);
    if (view.remoteElapsedSeconds > 0) extra.push(`远端已跑 ${fmtDuration(view.remoteElapsedSeconds * 1000)}`);
    if (view.toolCalls) extra.push(`调用了 ${view.toolCalls} 次工具`);
    if (extra.length) lines.push(extra.join(' · '));
    const act = Array.isArray(view.activity) && view.activity.length ? view.activity[view.activity.length - 1] : null;
    if (act) lines.push(`最近动作：${act.kind === 'tool' ? '[工具] ' : '[思考] '}${act.text || act.detail || ''}`);
    lines.push('（完整进度在左侧栏「局域网派活 → 任务」；不想看就忽略这条。）');
    return lines.join('\n');
  }

  /**
   * 任务转后台之后，按 settings.progressIntervalSeconds 定时往对话里播报一次进度。
   * 返回 { stop, everySeconds }；任务结束、被取消、或间隔设为 0 时自动停止。
   */
  startProgressReport({ agent, rec, intervalMs } = {}) {
    // intervalMs 是给测试/调试用的直给毫秒；平时按设置里的秒数走。
    const ms = intervalMs != null
      ? Number(intervalMs)
      : Number(this.state.settings?.progressIntervalSeconds ?? 60) * 1000;
    const everyMs = Number.isFinite(ms) ? Math.max(0, ms) : 60000;
    const everySeconds = Math.round(everyMs / 1000);
    if (!agent || !rec || everyMs <= 0) return { stop() {}, everySeconds: 0 };

    const id = rec.id;
    let stopped = false;
    const timer = setInterval(async () => {
      if (stopped) return;
      try {
        const snap = this.master.snapshot();
        const view = (snap.jobs || []).find((j) => j.id === id);
        if (!view) { stop(); return; }
        if (!['queued', 'preparing', 'uploading', 'running'].includes(view.state)) { stop(); return; }
        this.queueProgress(agent, id, this.progressText(view));
      } catch (e) {
        this.log?.warn?.(`进度播报出错: ${e?.message || e}`);
      }
    }, everyMs);
    timer.unref?.();

    const stop = () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    };
    return { stop, everySeconds };
  }

  /** 把一条文本塞进某个对话（等它空闲最多 15 分钟）。 */
  async notifyAgent(agent, text) {
    let live = agent;
    try {
      const agents = this.ctx.get('agents');
      live = agents?.get?.(agent.id) || agent;
    } catch {}
    try {
      if (typeof live?.whenIdle === 'function') await Promise.race([live.whenIdle(), sleep(15 * 60 * 1000)]);
      if (typeof live?.followup === 'function') {
        live.followup({
          id: uuid(),
          role: 'user',
          content: [{ type: 'text', text }],
          source: { kind: 'agent-message' },
        });
        return true;
      }
    } catch (e) {
      this.log?.warn?.(`推送回执失败: ${e?.message || e}`);
    }
    return false;
  }
}

export { describeHost };

