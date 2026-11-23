import path from 'node:path';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import crypto from 'node:crypto';
import {
  ensureDir, sanitizeRel, walkFiles, writeJson, readJson, nowIso, uuid,
  stateRoot, fmtBytes, clampText, appendLine, sha256File, fileSlug, SKIP_DIRS, freeBytes,
} from './util.js';
import { runAgentJob } from './runner.js';
import { sendJson, sendFile, readJsonBody, remoteIp } from './http.js';

function decodeHeader(raw) {
  if (!raw) return '';
  try { return decodeURIComponent(String(raw)); } catch { return String(raw); }
}

export class Target {
  constructor({ ctx, state, log }) {
    this.ctx = ctx;
    this.state = state;
    this.log = log;
    this.root = this.resolveRoot();
    this.jobs = new Map();
    this.running = 0;
    // 跑完的任务会话默认留着（这样被控机侧栏里能看到每次派活的对话），
    // 但 agent 实例不能无限攒，所以按数量上限回收最老的。
    this.kept = [];
    this.loadExisting();
  }

  keepLimit() {
    const n = Number(this.state?.settings?.maxKeptSessions);
    return Number.isFinite(n) && n >= 0 ? Math.min(200, Math.round(n)) : 12;
  }

  /** 记住一条任务的会话，超上限就先把最老的释放掉。 */
  keepSession(job, dispose) {
    if (typeof dispose !== 'function') return;
    this.kept = this.kept.filter((k) => k.jobId !== job.id);
    this.kept.push({ jobId: job.id, label: job.label, sessionId: job.sessionId || '', dispose });
    const limit = this.keepLimit();
    while (this.kept.length > limit) {
      const old = this.kept.shift();
      try { old.dispose(); } catch {}
      this.log?.debug?.(`会话保留超过 ${limit} 条，释放最老的一条：${old.label}`);
    }
  }

  /** 释放某条任务留着的会话（删任务时调用）。 */
  releaseSession(jobId) {
    const hit = this.kept.find((k) => k.jobId === jobId);
    if (!hit) return false;
    this.kept = this.kept.filter((k) => k.jobId !== jobId);
    try { hit.dispose(); } catch {}
    return true;
  }

  releaseAllSessions() {
    const all = this.kept;
    this.kept = [];
    for (const k of all) { try { k.dispose(); } catch {} }
    return all.length;
  }

  // 默认工作根目录；settings.workDir 有值时用它（用户自定义「我被控制时的文件存放位置」）。
  defaultRoot() {
    return path.join(stateRoot(), 'jobs');
  }

  resolveRoot() {
    const custom = String(this.state.settings?.workDir || '').trim();
    if (!custom) return this.defaultRoot();
    try {
      return ensureDir(path.resolve(custom));
    } catch (e) {
      this.log?.warn?.(`自定义工作文件夹不可用（${custom}）：${e?.message || e}，回退到默认目录`);
      return this.defaultRoot();
    }
  }

  // 切工作文件夹：把 root 换掉并重建目录，之后的任务都落到新目录。
  setRoot(dir) {
    const next = dir ? path.resolve(dir) : this.defaultRoot();
    ensureDir(next);
    this.root = next;
    this.log?.info?.(`任务工作文件夹：${this.root}`);
    return this.root;
  }

  jobDir(id) {
    const job = this.jobs.get(id);
    return path.join(this.root, job?.dirName || id);
  }

  // 「20261120-1315-整理文献表格」这种名字一眼就知道是什么任务、什么时候来的。
  uniqueDirName(label) {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    let base = fileSlug(label, 28) || '任务';
    let name = `${stamp}-${base}`;
    let n = 2;
    while (fs.existsSync(path.join(this.root, name))) {
      name = `${stamp}-${base}-${n}`;
      n += 1;
    }
    return name;
  }

  inDir(id) {
    return path.join(this.jobDir(id), 'in');
  }

  loadExisting() {
    let entries = [];
    try { entries = fs.readdirSync(this.root, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const record = readJson(path.join(this.root, e.name, 'job.json'), null);
      if (!record?.id) continue;
      if (!record.dirName) record.dirName = e.name; // 老任务用 uuid 当目录名
      if (record.state === 'running' || record.state === 'uploading') {
        record.state = 'interrupted';
        record.error = record.error || 'DSH 重启，任务中断';
      }
      this.jobs.set(record.id, record);
    }
  }

  save(job) {
    try { writeJson(path.join(this.jobDir(job.id), 'job.json'), serializeJob(job)); } catch (e) {
      this.log?.warn?.(`保存任务失败: ${e.message}`);
    }
  }

  logLine(job, text) {
    job.logLines = (job.logLines || []).concat([`${new Date().toISOString()} ${text}`]).slice(-400);
    appendLine(path.join(this.jobDir(job.id), 'job.log'), text);
    this.save(job);
  }

  runningCount() {
    return [...this.jobs.values()].filter((j) => j.state === 'running').length;
  }

  /** 被控机盘上还剩多少字节（取不到返回 null：宁可不知道，也不要凭空拒收）。 */
  freeBytes() {
    return freeBytes(this.root);
  }

  /** 拒收前留的余量：至少要能放下这次要传的东西，外加一点给产物和系统用。 */
  headroomBytes() {
    return Number(this.state.settings?.diskHeadroomMB ?? 300) * 1024 * 1024;
  }

  /** 建任务前的空间检查：知道要传多少就按它算，不知道就要求最低余量。 */
  checkDisk(plannedBytes = 0) {
    const free = this.freeBytes();
    if (free == null) return { ok: true, free: null, need: 0 };
    const need = Math.max(0, Number(plannedBytes) || 0);
    const headroom = this.headroomBytes();
    if (free < need + headroom) {
      return { ok: false, free, need, headroom };
    }
    return { ok: true, free, need, headroom };
  }

  createJob(body, headers = {}) {
    const max = Number(this.state.settings?.maxConcurrentJobs) || 2;
    if (this.runningCount() >= max) {
      const err = new Error(`目标机正在执行 ${max} 个任务，稍后再派或等它跑完`);
      err.statusCode = 429;
      throw err;
    }
    const prompt = String(body?.prompt || '').trim();
    if (!prompt) {
      const err = new Error('prompt 不能为空');
      err.statusCode = 400;
      throw err;
    }
    // 空间不够就别接了：传一半才失败比当场拒收糟得多。
    const planned = Number(body?.bytesPlanned || body?.bytes || 0) || 0;
    const disk = this.checkDisk(planned);
    if (!disk.ok) {
      const err = new Error(
        `目标机盘上空间不够：还要 ${fmtBytes(disk.free)} 可用，这次至少要 ${fmtBytes(disk.need + disk.headroom)}`
        + `（要传 ${fmtBytes(disk.need)} + 余量 ${fmtBytes(disk.headroom)}）。清一下盘，或让它在面板里换个工作文件夹。`,
      );
      err.statusCode = 507;
      throw err;
    }
    const id = uuid();
    const label = String(body?.label || '').trim() || `任务 ${new Date().toLocaleString('zh-CN')}`;
    const dirName = this.uniqueDirName(label);
    const job = {
      id,
      dirName,
      label,
      prompt,
      state: 'uploading',
      createdAt: nowIso(),
      startedAt: null,
      endedAt: null,
      cwd: path.join(this.root, dirName),
      // 会话的 cwd = 工作区根目录，这样每个任务的对话都会落在同一个工作区下面，
      // 被控端在 GUI 里能一次看到所有派过来的任务会话。
      sessionCwd: this.root,
      approval: this.state?.settings?.workerApproval === 'ask' ? 'ask' : 'never',
      timeoutMinutes: Number(body?.timeoutMinutes) || Number(this.state.settings?.defaultTimeoutMinutes) || 30,
      files: [],
      bytesIn: 0,
      answer: '',
      error: '',
      artifacts: [],
      transcript: [],
      activity: [],
      toolCalls: 0,
      sessionId: '',
      master: { id: headers['x-dsh-lan-id'] || '', name: decodeHeader(headers['x-dsh-lan-name']) },
      logLines: [],
    };
    // 先把 job 放进 map 再建目录：jobDir() 依赖 map 里的 dirName，否则会退回 uuid 目录名。
    this.jobs.set(id, job);
    ensureDir(this.jobDir(id));
    ensureDir(this.inDir(id));
    this.logLine(job, `收到任务「${label}」，来自 ${job.master.name || '未知主控机'} (${job.master.id || '-'})`);
    return job;
  }

  async receiveFile(job, relRaw, req, query) {
    if (!job) throw new Error('任务不存在');
    if (job.state !== 'uploading' && job.state !== 'created') throw new Error(`任务状态 ${job.state} 不接受文件`);
    const rel = sanitizeRel(relRaw);
    const dest = path.join(this.inDir(job.id), ...rel.split('/'));

    // 断点续传：这个文件上次已经收好且哈希一致，就不用再传一遍（主控会据此跳过）。
    const expect = String((query && query.get && query.get('sha256')) || '').toLowerCase();
    if (expect) {
      const st = await fsp.stat(dest).catch(() => null);
      if (st?.isFile()) {
        const have = await sha256File(dest);
        if (have === expect) {
          this.log?.debug?.(`断点续传：${rel} 已经收好（${fmtBytes(st.size)}），跳过`);
          return { rel, bytes: st.size, sha256: have, skipped: true };
        }
      }
    }

    // 单个文件也要过一遍空间检查：有人一次传个 50 GB 就把盘写满了。
    const declared = Number(req.headers['content-length'] || 0) || 0;
    const disk = this.checkDisk(declared);
    if (!disk.ok) {
      const err = new Error(
        `目标机盘上空间不够：还要 ${fmtBytes(disk.free)} 可用，这个文件 ${fmtBytes(declared)} 放不下（余量 ${fmtBytes(disk.headroom)}）。`,
      );
      err.statusCode = 507;
      throw err;
    }

    ensureDir(path.dirname(dest));
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    await new Promise((resolve, reject) => {
      const ws = fs.createWriteStream(dest);
      req.on('data', (c) => { bytes += c.length; hash.update(c); });
      req.on('error', reject);
      ws.on('error', reject);
      ws.on('finish', resolve);
      req.pipe(ws);
    });
    const sha256 = hash.digest('hex');
    job.files = job.files.filter((f) => f.rel !== rel).concat([{ rel, size: bytes, sha256 }]);
    job.bytesIn = (job.bytesIn || 0) + bytes;
    this.save(job);
    return { rel, bytes, sha256 };
  }

  /** 这个任务里某个文件是否已经在盘上、哈希是多少（主控用它决定要不要重传）。 */
  async fileStatus(job, relRaw) {
    if (!job) {
      const err = new Error('任务不存在');
      err.statusCode = 404;
      throw err;
    }
    const rel = sanitizeRel(relRaw);
    const dest = path.join(this.inDir(job.id), ...rel.split('/'));
    const st = await fsp.stat(dest).catch(() => null);
    if (!st?.isFile()) return { rel, exists: false, size: 0, sha256: '' };
    return { rel, exists: true, size: st.size, sha256: await sha256File(dest) };
  }

  async startJob(job) {
    if (!job) throw new Error('任务不存在');
    if (job.state === 'running') return job;
    if (job.state === 'done' || job.state === 'error' || job.state === 'canceled') {
      throw new Error(`任务已结束（${job.state}）`);
    }
    job.state = 'running';
    job.startedAt = nowIso();
    this.save(job);
    this.runJob(job).catch((e) => {
      job.state = 'error';
      job.error = e?.message || String(e);
      job.endedAt = nowIso();
      this.save(job);
    });
    return job;
  }

  buildPrompt(job) {
    const root = job.sessionCwd || this.root;
    return [
      `（这条任务来自局域网主控机「${job.master.name || '主控机'}」，由 dsh-lan-bridge 转发。）`,
      '',
      job.prompt,
      '',
      '--- 运行须知 ---',
      `- 本次任务的工作目录（绝对路径）：${job.cwd}`,
      `- 会话所在的「被控端工作」工作区：${root}，本次任务的子目录就是上面那个带时间戳的文件夹。`,
      '- 任务输入文件（如果主控机传了）在工作目录下的 in/ 子目录里。',
      '- 直接开始干活，不要反问；信息不全时按最合理的假设推进，并在结论里说明假设。',
      '- 所有产物直接写在工作目录下（根目录或子目录都行），不要改动 in/ 里的原始输入；写文件时用上面的绝对路径，别写到别的任务目录里。',
      '- 提示：in/ 只是你收到的输入；新做出来的文件请写在任务目录根下（回收最快）。就算写进了 in/，也会被收回，但会慢一点。',
      '- 不要使用 lan_* 系列工具把任务再派给别的机器，也不要修改本机其它目录的文件。',
      '- 结束时用中文给出简明总结：做了什么、产物文件相对路径、关键结论或数据。',
    ].join('\n');
  }

  async runJob(job) {
    const controller = new AbortController();
    job.controller = controller;
    this.logLine(job, '开始执行任务');
    const timeoutMs = Math.max(60, Math.min(job.timeoutMinutes || 30, 24 * 60)) * 60 * 1000;
    let result;
    try {
      result = await runAgentJob({
        ctx: this.ctx,
        promptText: this.buildPrompt(job),
        cwd: job.cwd,
        sessionCwd: job.sessionCwd || this.root,
        approvalPolicy: job.approval || 'never',
      sessionTitle: job.label ? `被控：${job.label}` : '',
      permissionPreset: this.state?.settings?.workerPreset || '',
        timeoutMs,
        signal: controller.signal,
        log: this.log,
        agentPreset: this.state?.settings?.agentPreset || 'standard',
        keepSession: this.state?.settings?.keepTaskSessions !== false,
        onProgress: (p) => {
          job.phase = p.phase;
          job.lastDetail = p.detail ? String(p.detail).slice(-300) : '';
          if (p.kind === 'tool') job.toolCalls = (job.toolCalls || 0) + 1;
          const text = clampText(String(p.detail || p.phase || ''), 200);
          const kind = p.kind || 'step';
          const last = job.activity[job.activity.length - 1];
          if (text && !(last && last.text === text)) {
            job.activity.push({ at: nowIso(), kind, text });
            if (job.activity.length > 60) job.activity.splice(0, job.activity.length - 60);
          }
        },
      });
    } catch (e) {
      result = { ok: false, error: e?.message || String(e), transcript: [], toolCalls: 0 };
    }

    job.transcript = result.transcript || [];
    job.toolCalls = result.toolCalls || 0;
    job.sessionId = result.sessionId || '';
    if (result.dispose) this.keepSession(job, result.dispose);
    job.answer = clampText(result.answer || '', 60000);
    job.phase = result.ok ? '完成' : '失败';
    job.endedAt = nowIso();
    job.state = result.ok ? 'done' : 'error';
    job.error = result.ok ? '' : (result.error || '未知错误');
    try {
      job.artifacts = await this.collectArtifacts(job);
    } catch (e) {
      job.artifacts = [];
      this.log?.warn?.(`收集产物失败: ${e.message}`);
    }
    try {
      await fsp.writeFile(path.join(this.jobDir(job.id), 'answer.md'), job.answer || job.error || '', 'utf8');
    } catch {}
    this.logLine(job, job.state === 'done' ? `任务完成，产物 ${job.artifacts.length} 个` : `任务失败：${job.error}`);
  }

  async collectArtifacts(job) {
    const dir = this.jobDir(job.id);
    const out = [];
    const keep = (f) => out.push({ rel: f.rel, size: f.size, mtimeMs: Math.round(f.mtimeMs) });

    // ① 任务目录里除 in/ 以外的所有文件（递归，产物藏在子目录里也能收回来）。
    const outside = await walkFiles(dir, { skipDirs: new Set(['in', ...SKIP_DIRS]), maxFiles: 20000, maxBytes: 8 * 1024 ** 3 });
    for (const f of outside) {
      if (f.rel === 'job.json' || f.rel === 'job.log' || f.rel === 'answer.md') continue;
      keep(f);
    }

    // ② in/ 里是主控传过来的原始输入：没动过的不用再传回去（省时间，也免得覆盖主控本地文件）；
    //    但被控端在 in/ 里新建或改过的文件（比如把结果 CSV 写在 in/ 下面）要一起收回来。
    const inputs = new Map((job.files || []).map((f) => [String(f.rel).replace(/^in\//, ''), f]));
    let inside = [];
    try {
      inside = await walkFiles(this.inDir(job.id), { skipDirs: SKIP_DIRS, maxFiles: 20000, maxBytes: 8 * 1024 ** 3 });
    } catch {
      inside = [];
    }
    for (const f of inside) {
      const known = inputs.get(f.rel);
      if (known && Number(known.size) === Number(f.size)) {
        let same = true;
        if (known.sha256) {
          try { same = (await sha256File(f.abs)) === known.sha256; } catch { same = false; }
        }
        if (same) continue;
      }
      keep({ ...f, rel: `in/${f.rel}` });
    }

    return out;
  }

  cancel(job) {
    if (!job) throw new Error('任务不存在');
    if (job.state !== 'running' && job.state !== 'uploading') {
      return job;
    }
    job.cancelRequested = true;
    try { job.controller?.abort(); } catch {}
    job.state = 'canceled';
    job.endedAt = nowIso();
    job.error = '已被主控机取消';
    this.logLine(job, '任务被取消');
    return job;
  }

  publicView(job) {
    return serializeJob(job);
  }

  /** 导入一个本地目录里的任务包（U 盘 / 共享盘），校验 sha256 后自动开始。 */
  async importPackage(dirRaw, labelOverride) {
    const dir = path.resolve(String(dirRaw || ''));
    const manifestPath = path.join(dir, 'manifest.json');
    const manifest = readJson(manifestPath, null);
    if (!manifest || !Array.isArray(manifest.files)) {
      throw new Error(`目录里没有可用的 manifest.json（应包含 files 清单）：${manifestPath}`);
    }
    const checkout = [];
    for (const entry of manifest.files) {
      const rel = sanitizeRel(entry.rel);
      const abs = path.join(dir, 'files', ...rel.split('/'));
      const st = await fsp.stat(abs).catch(() => null);
      if (!st?.isFile()) { checkout.push({ rel, ok: false, reason: '文件缺失' }); continue; }
      if (Math.round(st.size) !== Math.round(entry.size)) {
        checkout.push({ rel, ok: false, reason: `大小不符 ${st.size} != ${entry.size}` });
        continue;
      }
      const sha256 = await sha256File(abs);
      if (sha256 !== entry.sha256) { checkout.push({ rel, ok: false, reason: 'sha256 不符' }); continue; }
      checkout.push({ rel, ok: true, sha256, abs, size: st.size });
    }
    const bad = checkout.filter((c) => !c.ok);
    if (bad.length) {
      return {
        ok: false,
        jobId: '',
        integrity: { total: checkout.length, failed: bad.length, items: checkout.map(({ rel, ok, reason }) => ({ rel, ok, reason: reason || '' })) },
        error: `数据完整性校验失败：${bad.length}/${checkout.length} 个文件有问题，任务没有开始。`,
      };
    }

    const job = this.createJob({
      prompt: manifest.prompt || readTextSafe(path.join(dir, 'prompt.txt')),
      label: labelOverride || manifest.label,
      timeoutMinutes: manifest.timeoutMinutes,
    }, {});
    for (const item of checkout) {
      const dest = path.join(this.inDir(job.id), ...item.rel.split('/'));
      ensureDir(path.dirname(dest));
      await fsp.copyFile(item.abs, dest);
      job.files.push({ rel: item.rel, size: item.size, sha256: item.sha256 });
    }
    job.master = { id: 'usb-import', name: '本地导入（U盘/共享盘）' };
    this.logLine(job, `从本地目录导入任务包：${dir}`);
    await this.startJob(job);
    return {
      ok: true,
      jobId: job.id,
      integrity: { total: checkout.length, failed: 0, items: checkout.map(({ rel, ok }) => ({ rel, ok })) },
      job: this.publicView(job),
    };
  }
}

function readTextSafe(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

export function serializeJob(job) {
  return {
    id: job.id,
    label: job.label,
    state: job.state,
    phase: job.phase || '',
    lastDetail: job.lastDetail || '',
    createdAt: job.createdAt,
    startedAt: job.startedAt || '',
    endedAt: job.endedAt || '',
    cwd: job.cwd,
    timeoutMinutes: job.timeoutMinutes,
    files: job.files.map((f) => ({ rel: f.rel, size: f.size, sha256: f.sha256 || '' })),
    bytesIn: job.bytesIn || 0,
    answer: job.answer || '',
    error: job.error || '',
    artifacts: (job.artifacts || []).map((a) => ({ rel: a.rel, size: a.size })),
    transcript: job.transcript || [],
    activity: (job.activity || []).slice(-40),
    toolCalls: job.toolCalls || 0,
    sessionId: job.sessionId || '',
    master: job.master || { id: '', name: '' },
    logLines: (job.logLines || []).slice(-60),
  };
}
