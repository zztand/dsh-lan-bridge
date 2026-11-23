import { spawn } from 'node:child_process';
import { appendLine, clampText, nowIso, uuid, IS_WIN } from './util.js';

function textOf(event) {
  const content = event?.data?.message?.content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('\n')
    .trim();
}

function safe(fn, fallback = undefined) {
  try { return fn(); } catch { return fallback; }
}

/**
 * 在目标机上用一个独立 agent 会话执行任务。
 * 返回 { ok, answer, transcript, toolCalls, error, sessionId, timedOut, elapsedMs }
 */
export async function runAgentJob({ ctx, promptText, cwd, sessionCwd, timeoutMs, signal, log, onProgress, agentPreset, approvalPolicy, permissionPreset, keepSession, sessionTitle }) {
  const startedAt = Date.now();
  const agentLoop = ctx.get ? ctx.get('agentLoop') : undefined;
  const sessions = ctx.get ? ctx.get('sessions') : undefined;
  const defaultModel = ctx.get ? ctx.get('agentDefaultModel') : undefined;
  const approval = ctx.get ? ctx.get('approval') : undefined;

  if (!agentLoop || typeof agentLoop.createAgent !== 'function') {
    return runHeadless({ promptText, cwd, timeoutMs, signal, log });
  }

  const selection = safe(() => defaultModel?.currentSelection?.(), null);
  const agentOptions = {};
  if (selection?.provider) agentOptions.provider = selection.provider;
  if (selection?.model) agentOptions.model = selection.model;
  if (selection?.reasoningEffort) agentOptions.reasoningEffort = selection.reasoningEffort;
  if (!agentOptions.provider || !agentOptions.model) {
    return {
      ok: false,
      error: '目标机没有可用的默认模型（agentDefaultModel 为空）。请先在那台电脑的 DSH 里选好模型再派活。',
      elapsedMs: Date.now() - startedAt,
    };
  }

  const controller = new AbortController();
  const onAbort = () => { try { controller.abort(); } catch {} };
  signal?.addEventListener?.('abort', onAbort, { once: true });

  let handle;
  try {
    // 关键：插件自己创建的子 agent 必须显式挂上 agent 预设（standard），
    // 否则它只拿到全局注册的工具，没有读写文件 / 执行命令的能力。
    const setup = async (agentCtx) => {
      const presets = ctx.get ? ctx.get('agentPresets') : undefined;
      if (!presets || typeof presets.mount !== 'function') {
        log?.warn?.('目标机没有 agentPresets 服务，子 agent 可能拿不到完整工具集');
        return;
      }
      try {
        await presets.mount(agentCtx, agentPreset || undefined);
      } catch (e) {
        log?.warn?.(`挂载 agent 预设失败: ${e?.message || e}`);
      }
    };
    handle = await agentLoop.createAgent(ctx, {
      sessionId: uuid(),
      // 会话落在 sessionCwd（被控端工作区根目录）下，这样历史任务在 GUI 里能一处找到；
      // 任务自己的输入/产物仍然在 cwd（带时间戳的子目录）里，由 prompt 说明绝对路径。
      meta: { cwd: sessionCwd || cwd, ...(agentPreset ? { agentPreset } : {}) },
      signal: controller.signal,
      agentOptions,
      setup,
    });
  } catch (e) {
    return { ok: false, error: `创建 agent 失败：${e?.message || e}`, elapsedMs: Date.now() - startedAt };
  }

  const agent = handle.agent;
  // 权限模式：'never' = 自动审查（不打断，默认）；'ask' = 每一步都要人工确认。
  const policy = approvalPolicy === 'ask' ? 'ask' : 'never';
  try { approval?.setPolicy?.(agent, policy); } catch (e) { log?.warn?.(`approval.setPolicy 失败: ${e?.message || e}`); }
  // 双保险：首轮开始前再用 select 绑定一次（已是同一版本时是幂等的）。
  try {
    const presets = ctx.get ? ctx.get('agentPresets') : undefined;
    if (presets && typeof presets.select === 'function' && agentPreset) {
      await presets.select(agent, agentPreset);
    }
  } catch (e) {
    log?.warn?.(`select 预设失败: ${e?.message || e}`);
  }
  // 权限预设（沙箱 + 审批）：非 NTFS 盘（exFAT/FAT32）上 DSH 的沙箱没法给工作目录授权，
  // 所有命令工具都会起不来；这种情况下让对方在面板里选一个「完全放行」类的预设即可。
  if (permissionPreset) {
    try {
      const pp = ctx.get ? ctx.get('permissionPresets') : undefined;
      if (pp && typeof pp.set === 'function' && agent?.session) {
        pp.set(agent.session, permissionPreset);
        log?.info?.(`任务会话使用权限预设「${permissionPreset}」`);
      } else if (!pp) {
        log?.warn?.('目标机没有 permissionPresets 服务，忽略权限预设设置');
      }
    } catch (e) {
      log?.warn?.(`切换权限预设「${permissionPreset}」失败: ${e?.message || e}`);
    }
  }

  // 给会话起个名字：DSH 的标题是日志里的一条 session/title 事件，只有人从 GUI 输入时才会触发生成器；
  // 我们自己造的会话没人碰它，不主动写就一直显示「未命名」。rename 的 source 是 user，会把标题钉住。
  if (sessionTitle) {
    try {
      const st = ctx.get ? ctx.get('sessionTitle') : undefined;
      if (st && typeof st.rename === 'function' && agent?.session) {
        st.rename(agent.session, sessionTitle);
        log?.debug?.(`任务会话标题已设为「${sessionTitle}」`);
      } else if (!st) {
        log?.debug?.('目标机没有 sessionTitle 服务，跳过会话命名');
      }
    } catch (e) {
      log?.warn?.(`设置任务会话标题失败: ${e?.message || e}`);
    }
  }

  // 把这条任务会话挂到「被控端工作」工作区下面，跑完也能在 GUI 里翻出来。
  // 注意 id 形状：工作区表里记的是 `session-<uuid>`，而 agent.id 是裸 uuid。
  try {
    const reg = ctx.get ? ctx.get('workspaceRegistry') : undefined;
    if (reg && sessionCwd && typeof reg.resolveByPath === 'function') {
      const ws = await reg.resolveByPath(sessionCwd);
      if (ws && typeof ws.attachSession === 'function') {
        const raw = String((agent.session && agent.session.id) || agent.id);
        // DSH 自己的工作区表里记的是 `session-<uuid>`；裸 uuid 会被 sessionIds 的过滤器滤掉，
        // 所以优先用带前缀的形状，失败再退回裸 uuid。
        const ids = raw.startsWith('session-') ? [raw, raw.slice('session-'.length)] : [`session-${raw}`, raw];
        let attached = false;
        for (const id of ids) {
          try {
            await ws.attachSession(id);
            attached = true;
            break;
          } catch {
            /* 换下一个形状再试 */
          }
        }
        if (!attached) log?.warn?.('会话没能挂到工作区（两种 id 形状都被拒）');
      } else log?.debug?.('没找到被控端工作区，会话不会出现在工作区列表里（日志本身仍保存）');
    }
  } catch (e) {
    log?.warn?.(`把任务会话挂到工作区失败: ${e?.message || e}`);
  }

  // 会话挂在工作区根目录（对话好找），实际干活切到本次任务的子目录（产物不串）。
  if (sessionCwd && cwd && sessionCwd !== cwd) {
    try {
      const wd = ctx.get ? ctx.get('workingDirectory') : undefined;
      if (wd && typeof wd.set === 'function') await wd.set(agent, cwd);
      else log?.debug?.('没有 workingDirectory 服务，靠 prompt 里的绝对路径约束写入位置');
    } catch (e) {
      log?.warn?.(`切换任务工作目录失败（改用 prompt 里的绝对路径）: ${e?.message || e}`);
    }
  }

  const transcript = [];
  let liveText = '';
  let toolCalls = 0;
  let hadError = null;

  const offSession = ctx.on?.('session/event', (s, event) => {
    if (s?.id !== agent.id) return;
    if (event?.type === 'assistant/message') {
      const t = textOf(event);
      if (t) {
        liveText = t;
        transcript.push({ role: 'assistant', text: clampText(t, 20000) });
        onProgress?.({ phase: '执行中', kind: 'assistant', detail: t.slice(-200) });
      }
      return;
    }
    if (event?.type === 'tool/call') {
      toolCalls += 1;
      const name = event?.data?.name || event?.data?.toolName || 'tool';
      transcript.push({ role: 'tool', text: String(name) });
      onProgress?.({ phase: '执行中', kind: 'tool', tool: String(name), detail: `调用工具 ${name}` });
    }
  });

  const offError = ctx.on?.('agent/error', (err, info) => {
    const a = info?.agent ?? info;
    const id = a?.id ?? a;
    if (id !== agent.id) return;
    hadError = err?.message || String(err);
    log?.warn?.(`agent 错误: ${hadError}`);
  });

  const cleanups = [];
  if (typeof offSession === 'function') cleanups.push(offSession);
  if (typeof offError === 'function') cleanups.push(offError);

  const timeoutPromise = new Promise((resolve) => {
    setTimeout(() => resolve({ timedOut: true }), Math.max(1000, timeoutMs)).unref?.();
  });
  const abortPromise = new Promise((resolve) => {
    const onAbortResolve = () => resolve({ aborted: true });
    signal?.addEventListener?.('abort', onAbortResolve, { once: true });
  });

  let outcome;
  try {
    agent.followup({
      id: uuid(),
      role: 'user',
      content: [{ type: 'text', text: promptText }],
      source: { kind: 'cordis-host-runner' },
    });
    outcome = await Promise.race([
      agent.whenIdle().then(() => ({ idle: true })),
      timeoutPromise,
      abortPromise,
    ]);
  } catch (e) {
    outcome = { failed: true };
    hadError = hadError || e?.message || String(e);
  }

  if (outcome.timedOut || outcome.aborted) {
    onAbort();
    await new Promise((r) => setTimeout(r, 1500));
  }

  const session = safe(() => agent.session ?? sessions?.get?.(agent.id), null);
  let answer = '';
  const events = safe(() => session?.ownEvents?.() || [], []);
  for (const ev of events) {
    if (ev?.type === 'assistant/message') {
      const t = textOf(ev);
      if (t) answer = t;
    }
  }
  if (!answer) answer = liveText;

  for (const fn of cleanups) { try { fn(); } catch {} }

  // 会话要不要留：dispose 会把会话从 sessions store 里摘掉，被控机的侧栏就再也看不到
  // 这段对话（文件虽然还写在磁盘上，但 DSH 不重启就不会重新索引出来）。
  // 所以默认保留：任务跑完后这段对话仍然躺在本机「被控端工作」工作区里，可以点开继续聊。
  // 保留的代价是 agent 实例留在内存里，所以 target 那边按数量上限和「删任务/关插件」回收。
  let dispose = null;
  if (keepSession === false) {
    try { handle.dispose?.(); } catch {}
  } else {
    dispose = () => { try { handle.dispose?.(); } catch {} };
  }

  const ok = !hadError && !!answer && !outcome.timedOut && !outcome.aborted;
  return {
    ok,
    answer,
    transcript,
    toolCalls,
    hadError,
    timedOut: !!outcome.timedOut,
    aborted: !!outcome.aborted,
    sessionId: agent.id,
    dispose,
    elapsedMs: Date.now() - startedAt,
    error: ok ? '' : (hadError || (outcome.timedOut ? `任务超时（${Math.round(timeoutMs / 60000)} 分钟）` : outcome.aborted ? '任务被取消' : '任务结束但没有产出回答')),
  };
}

function runHeadless({ promptText, cwd, timeoutMs, signal, log }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const profile = process.env.DSH_PROFILE || 'desktop';
    const args = IS_WIN
      ? ['/c', 'dsh', '--profile', profile, 'headless', '--json', '-']
      : ['--profile', profile, 'headless', '--json', '-'];
    const cmd = IS_WIN ? 'cmd.exe' : 'dsh';
    let child;
    try {
      child = spawn(cmd, args, { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], shell: false });
    } catch (e) {
      resolve({ ok: false, error: `无法启动 dsh 命令行：${e.message}`, elapsedMs: 0 });
      return;
    }
    const out = [];
    const err = [];
    let done = false;
    const finish = (extra) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(out).toString('utf8').trim();
      const stderr = Buffer.concat(err).toString('utf8').trim();
      let text = stdout;
      const line = stdout.split(/\r?\n/).filter(Boolean).pop();
      if (line) {
        try {
          const parsed = JSON.parse(line);
          text = parsed?.text || parsed?.answer || parsed?.content || stdout;
        } catch {}
      }
      resolve({
        ok: !!text && !extra?.error,
        answer: text || '',
        transcript: [{ role: 'assistant', text: clampText(text, 20000) }],
        toolCalls: 0,
        elapsedMs: Date.now() - startedAt,
        error: extra?.error || (text ? '' : `命令行模式没有输出${stderr ? `：${stderr.slice(0, 400)}` : ''}`),
      });
    };
    const timer = setTimeout(() => {
      try {
        if (IS_WIN) spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
        else child.kill('SIGKILL');
      } catch {}
      finish({ error: '任务超时' });
    }, Math.max(1000, timeoutMs));

    child.stdout?.on('data', (c) => out.push(c));
    child.stderr?.on('data', (c) => { err.push(c); log?.debug?.(`[headless] ${c.toString('utf8').trim()}`); });
    child.on('error', (e) => finish({ error: e.message }));
    child.on('close', (code) => finish({ error: code === 0 ? '' : `dsh 退出码 ${code}` }));
    signal?.addEventListener?.('abort', () => {
      try { child.kill(); } catch {}
      finish({ error: '任务被取消' });
    }, { once: true });
    try {
      child.stdin.write(promptText);
      child.stdin.end();
    } catch (e) {
      finish({ error: e.message });
    }
  });
}
