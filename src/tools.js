import { plain, fmtBytes, fmtDuration, clampText } from './util.js';
import * as remote from './remote.js';
import { stripAnsi } from './text.js';

function toolText(value) {
  return [{ type: 'text', text: String(value?.message || value?.summary || '完成') }];
}

/** 会话 id 有「带 session- 前缀」和「裸 uuid」两种写法，比较前先归一化。 */
const sessionKey = (v) => String(v || '').trim().replace(/^session-/, '').toLowerCase();

function describeHostLine(h) {
  const bits = [];
  bits.push(h.saved ? '已保存' : '扫描到');
  bits.push(h.online ? '在线' : '离线');
  if (h.hasToken) bits.push('已授权');
  else if (h.hasCode) bits.push('有配对码');
  else if (h.needsApproval) bits.push('🔒 需对方允许');
  if (h.busy) bits.push(`正在跑 ${h.busy} 个任务`);
  if (h.platform) bits.push(h.platform === 'win32' ? 'Windows' : h.platform);
  if (h.note) bits.push(h.note);
  return bits.join(' · ');
}

export function registerTools({ ctx, service, state, log }) {
  const tools = ctx.get('tools');
  if (!tools) {
    log?.error?.('tools 服务不可用，工具没有注册');
    return () => {};
  }
  const disposers = [];

  async function askUser(exec, questions) {
    const uq = ctx.get('userQuestions');
    if (!uq || !exec?.agent) return null;
    try {
      return await uq.ask({ questions, agent: exec.agent, signal: exec.signal });
    } catch (e) {
      log?.warn?.(`弹出选择框失败: ${e?.message || e}`);
      return null;
    }
  }

  function pickedOf(answer, id) {
    const item = answer?.answers?.find((a) => a.id === id);
    if (!item) return '';
    const sel = Array.isArray(item.selected) ? item.selected[0] : '';
    return String(sel || item.custom || '').trim();
  }

  async function chooseHostWithDialog(exec, extraQuestions = [], hint = {}) {
    const hosts = service.listHosts();
    // 上次这个对话派给谁，只在弹窗里排到第一个并说明一下；绝不替用户做决定。
    const preferredKey = hint.preferred ? `${hint.preferred.host}:${hint.preferred.port}` : '';
    const ordered = preferredKey
      ? [...hosts].sort((a, b) => {
          const ka = `${a.host}:${a.port}`;
          const kb = `${b.host}:${b.port}`;
          return (kb === preferredKey ? 1 : 0) - (ka === preferredKey ? 1 : 0);
        })
      : hosts;
    const options = ordered.length
      ? ordered.map((h) => ({
          label: `${h.name}（${h.host}:${h.port}）`,
          description: `${describeHostLine(h)}${preferredKey && `${h.host}:${h.port}` === preferredKey ? '；这个对话上次派的就是它' : ''}`,
        }))
      : [{ label: '还没有主机，我来手动填 IP', description: '确认另一台电脑已安装 dsh-lan-bridge 插件并且开着 DSH' }];
    const answer = await askUser(exec, [
      {
        id: 'target',
        header: '选择目标主机',
        question: hint.reason ? `${hint.reason}派给哪台？` : '把这个任务派发给哪台电脑执行？',
        detail: hosts.length
          ? `共 ${hosts.length} 台（${hosts.filter((h) => h.online).length} 台在线）：${hosts.filter((h) => h.saved).length} 台已保存、${hosts.filter((h) => !h.saved).length} 台是刚扫描到的。也可以在选项里手动输入 IP。`
          : '没有发现其它主机：确认对方也装了 dsh-lan-bridge、DSH 正在运行、两台机器在同一网段。',
        options,
      },
      ...extraQuestions,
    ]);
    return { answer, hosts: ordered, options };
  }

  // ── lan_hosts ──────────────────────────────────────────────────────────
  disposers.push(tools.register({
    name: 'lan_hosts',
    description:
      '管理「工作主机」列表：平时把常用的其它电脑存进来，派活时直接按名字选。' +
      'action=list 列出全部（已保存的 + 刚扫描到的）；add 添加（address 填 IP 或 IP:端口）；' +
      'remove 删除；rename 改名；test 测一下在不在线；refresh 刷新全部在线状态。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'remove', 'rename', 'test', 'refresh', 'code', 'hide', 'unhide'], description: '操作，默认 list（hide=把扫描到的机器收起来不再显示，unhide=恢复）' },
        code: { type: 'string', description: '配对码：目标机上「局域网派活 → 主机 → 安全」显示的 6 位数字（对方要求配对码时才需要）' },
        name: { type: 'string', description: '主机名（add 时可省略，默认用对方自报的名字）' },
        address: { type: 'string', description: 'add 时必填：IP 或 IP:端口，例如 192.168.1.20 或 192.168.1.20:19390' },
        note: { type: 'string', description: '备注，例如“实验室台式机”' },
        host: { type: 'string', description: 'remove/rename/test 时必填：主机 id、名字或 IP' },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (_a, v) => toolText(v) },
    async execute(args) {
      const action = String(args?.action || 'list');
      try {
        if (action === 'add') {
          const r = await service.addHost({ name: args?.name, address: args?.address, note: args?.note, code: args?.code });
          return plain({
            ok: true,
            host: r.entry,
            message: r.online
              ? `已添加工作主机：${r.entry.name}（${r.entry.host}:${r.entry.port}），现在在线。以后派活可以直接说“派给 ${r.entry.name}”。`
              : `已添加工作主机：${r.entry.name}（${r.entry.host}:${r.entry.port}），但暂时连不上（对方没开机、没运行 DSH，或不在同一网段）。派活时再试。`,
          });
        }
        if (action === 'code') {
          const h = service.hosts.find(args?.host || args?.name || args?.address);
          if (!h) return plain({ ok: false, message: '先 add 这台主机，再给它配对码。' });
          const r = service.setHostCode({ host: h.host, port: h.port, code: args?.code });
          return plain({ ok: true, ...r, message: r.hasCode ? `已记下 ${h.name} 的配对码，下次派活会自动带上。` : `已清除 ${h.name} 的配对码。` });
        }
        if (action === 'remove') {
          const h = service.removeHost(args?.host || args?.name || args?.address);
          return plain({ ok: true, message: `已从列表删除：${h.name || h.host}（${h.host}），它的授权/配对码也一起清掉了。` });
        }
        if (action === 'hide') {
          const h = service.hideHost(args?.host || args?.name || args?.address);
          return plain({ ok: true, message: `已收起 ${h.name || h.host}（${h.host}），扫描列表里不再显示；想找回来用 lan_hosts action=unhide。` });
        }
        if (action === 'unhide') {
          const h = service.unhideHost(args?.host || args?.name || args?.address);
          return plain({ ok: true, message: `已恢复显示 ${h.name || h.host}（${h.host}）。` });
        }
        if (action === 'rename') {
          const key = args?.host || args?.address;
          if (!key || !args?.name) return plain({ ok: false, message: 'rename 需要两个参数：host（要改名的机器，id/名字/IP 都行）和 name（新名字）。' });
          const h = service.updateHost(key, { name: args.name });
          return plain({ ok: true, host: h, message: `已改名：${h.name}（${h.host}:${h.port}）` });
        }
        if (action === 'test') {
          const r = await service.testHost(args?.host || args?.name || args?.address);
          return plain({
            ok: Boolean(r.info),
            host: r.entry,
            message: r.info
              ? `✅ ${r.info.name} 在线：${r.entry?.host || ''}:${r.entry?.port || ''}，平台 ${r.info.platform || '未知'}，正在跑 ${r.info.runningJobs ?? 0} 个任务。`
              : '❌ 连不上。检查：对方 DSH 是否在运行、插件是否已装、两台机器是否同一网段、防火墙是否放行 19390 端口。',
          });
        }
        if (action === 'refresh') {
          const online = await service.refreshHosts();
          const hosts = service.listHosts();
          return plain({
            ok: true,
            hosts,
            message: [`刷新完成：${online.length}/${hosts.length} 台在线。`, ...hosts.map((h) => `· ${h.online ? '🟢' : '⚪'} ${h.name}（${h.host}:${h.port}）${h.saved ? '' : ' · 未保存'}`)].join('\n'),
          });
        }
      } catch (e) {
        return plain({ ok: false, message: e?.message || String(e) });
      }
      const hosts = service.listHosts();
      const lines = hosts.length
        ? hosts.map((h, i) => `${i + 1}. ${h.online ? '🟢' : '⚪'} ${h.name} · ${h.host}:${h.port} · ${describeHostLine(h)}`)
        : ['列表是空的。先用 lan_scan 扫一下局域网，再用 lan_hosts add 把常用的机器存进来。'];
      return plain({
        ok: true,
        hosts,
        message: [`本机：${state.name}（${state.id}）`, '---', ...lines].join('\n'),
      });
    },
  }));

  // ── lan_scan ───────────────────────────────────────────────────────────
  disposers.push(tools.register({
    name: 'lan_scan',
    description:
      '扫描局域网里可以派活的其它电脑（必须装了 dsh-lan-bridge 插件并运行 DSH）。返回主机名、IP、端口、在线状态。派活前如果不知道目标，先调用它。',
    parameters: {
      type: 'object',
      properties: {
        host: { type: 'string', description: '可选：直接探测某个 IP 或 IP:端口' },
        seconds: { type: 'number', description: '扫描时长（秒），默认 2.5' },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (_a, v) => toolText(v) },
    async execute(args) {
      const r = await service.scan({ host: args?.host, seconds: args?.seconds || 2.5 });
      const lines = r.found.length
        ? r.found.map((p, i) => `${i + 1}. ${p.name} · ${p.host}:${p.port} · ${p.online === false ? '离线' : '在线'}${p.busy ? ` · 正在跑 ${p.busy} 个任务` : ''}`)
        : ['没有发现其它主机。检查：对方是否装了 dsh-lan-bridge、DSH 是否在运行、两台机器是否同一网段（必要时用 host 参数直接填对方 IP）。'];
      return plain({
        ok: true,
        peers: r.found.map((p) => ({ name: p.name, host: p.host, port: p.port, platform: p.platform, online: p.online, busy: p.busy })),
        saved: r.hosts.filter((h) => h.saved).length,
        message: [
          `本机：${state.name}（派活端口 ${state.lanPort}）`,
          '---',
          ...lines,
          '',
          r.found.length ? '想把这台机器存进工作主机列表：lan_hosts action=add address=<IP>' : '',
        ].filter(Boolean).join('\n'),
      });
    },
  }));

  // ── lan_dispatch ───────────────────────────────────────────────────────
  disposers.push(tools.register({
    name: 'lan_dispatch',
    description:
      '把任务派给局域网另一台电脑的 DSH 自动执行，并把执行结果和产物文件收回来。' +
      '用户说“把这个任务派发给另一台电脑”“让 XX 电脑跑”时调用。' +
      '没指定 target 时先自动挑：这个对话上次派过的那台、或唯一在线的那台、或「已授权过/最近用过」最合适的那台，' +
      '都不确定才弹框让用户挑。可以同时传输任务文件。' +
      'files 传本机的文件或文件夹路径（文件夹会整个打包传过去）。默认等待执行完成并返回结论；长任务可用 wait:false，完成时会自动把结果发回本对话。' +
      '用户也可以不用对话，直接在左侧栏「局域网派活」面板里点按钮派活。',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '要交给目标电脑执行的任务说明（写清楚目标、输入文件、期望产物）' },
        target: { type: 'string', description: '目标主机：工作主机名、ID、IP 或 IP:端口。用户点名了就把名字传进来；没点名就留空——只有「当前只有一台在线」时才会自动派给它，有两台及以上同时在线就会弹窗问用户' },
        files: { type: 'array', items: { type: 'string' }, description: '随任务一起传过去的本机文件或文件夹路径' },
        label: { type: 'string', description: '任务名称，用于结果目录命名' },
        mode: { type: 'string', enum: ['auto', 'network', 'usb'], description: '传输方式：network 直接网络传输；usb 先打包，由用户用 U 盘拷过去' },
        wait: { type: 'boolean', description: '是否等执行完成再返回，默认 true' },
        timeoutMinutes: { type: 'number', description: '最长等待分钟数，默认 30' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (_a, v) => toolText(v) },
    timeoutMs: 24 * 60 * 60 * 1000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const prompt = String(args?.prompt || '').trim();
      if (!prompt) return plain({ ok: false, message: 'prompt 不能为空：要说清楚让目标电脑干什么。' });
      const filePaths = Array.isArray(args?.files) ? args.files.filter(Boolean).map(String) : [];
      let mode = String(args?.mode || 'auto');
      const sessionId = exec?.agent?.session?.id || exec?.agent?.id || '';
      let peer = args?.target ? await service.resolveTarget(args.target) : null;
      let autoNote = '';

      let autoHint = {};
      if (!peer && !args?.target) {
        // 没点名：只有「当前只有一台在线」才自动派；有两台及以上同时在线一律弹窗问用户。
        const auto = service.autoPickHost ? await service.autoPickHost({ sessionId, prompt }) : { peer: null };
        if (auto.peer) {
          peer = auto.peer;
          autoNote = auto.reason || '';
          log?.debug?.(`自动选择目标主机：${peer.name}（${autoNote}）`);
        } else {
          autoHint = { reason: auto.reason || '', preferred: auto.preferred || null };
        }
      }

      if (!peer) {
        if (args?.target) {
          return plain({ ok: false, message: `没找到目标主机「${args.target}」。先用 lan_scan 扫一下，或用 lan_hosts 把它的 IP 存进来。` });
        }
        const askMethod = mode === 'auto' && filePaths.length > 0;
        const extra = askMethod
          ? [{
              id: 'method',
              header: '传输方式',
              question: '任务文件怎么过去？',
              options: [
                { label: '直接网络传输（推荐）', description: '走局域网，面板上有进度条' },
                { label: '我先用 U 盘拷过去', description: '生成任务包，拷到目标机后再导入执行' },
              ],
            }]
          : [];
        const { answer, hosts, options } = await chooseHostWithDialog(exec, extra, autoHint);
        const picked = pickedOf(answer, 'target');
        if (!picked) return plain({ ok: false, message: '已取消：没有选择目标主机。' });
        const idx = options.findIndex((o) => o.label === picked);
        if (idx >= 0 && hosts[idx]) {
          peer = { id: hosts[idx].peerId || '', name: hosts[idx].name, host: hosts[idx].host, port: hosts[idx].port };
        } else {
          peer = await service.resolveTarget(picked);
        }
        if (!peer) return plain({ ok: false, message: `没找到目标主机「${picked}」。可以先用 lan_scan 扫一下，或直接填对方 IP。` });
        const method = pickedOf(answer, 'method');
        if (/U ?盘/.test(method)) mode = 'usb';
      }

      const timeoutMinutes = Number(args?.timeoutMinutes) || state.settings.defaultTimeoutMinutes || 30;
      const wait = args?.wait !== false;
      const agent = exec?.agent;

      try {
        // 本轮已经当场把结论贴回对话时，不要再推一条重复的完成消息。
        let answeredInline = false;
        const onFinish = agent
          ? (rec) => {
              const body = [
                `[局域网派活完成] 任务「${rec.label}」在 ${rec.peer?.name}（${rec.peer?.host}）上结束，状态：${rec.state}。`,
                `用时：${rec.startedAt ? fmtDuration(Date.now() - Date.parse(rec.startedAt)) : '未知'}。结果目录：${rec.outDir}`,
                '',
                rec.answer || rec.error || '（没有文本结论）',
              ].join('\n');
              // 留几秒让“当场返回”的分支把 answeredInline 定下来，避免结论重复出现两次。
              const timer = setTimeout(() => {
                if (answeredInline) {
                  log?.debug?.(`任务「${rec.label}」本轮已当场回执，跳过重复推送`);
                  return;
                }
                service.notifyAgent(agent, body).catch(() => {});
              }, 5000);
              timer.unref?.();
            }
          : undefined;

        // 快任务当场给结论；超过 90 秒还没完就转后台，完成时自动回注本对话。
        const result = mode === 'usb' || !wait
          ? await service.dispatch({
              peer,
              prompt,
              filePaths,
              label: args?.label,
              timeoutMinutes,
              wait: mode === 'usb' ? true : false,
              mode,
              signal: exec?.signal,
              onFinish,
              sessionId,
            })
          : await service.dispatchGently({
              peer,
              prompt,
              filePaths,
              label: args?.label,
              timeoutMinutes,
              mode,
              graceMs: 90 * 1000,
              onFinish,
              sessionId,
            });

        if (result.kind === 'package') {
          return plain({ ok: true, packageDir: result.packageDir, files: result.files, bytes: result.bytes, message: result.message });
        }

        const rec = result.rec;
        const pending = result.pending || result.done === false;
        if (result.duplicate) {
          return plain({
            ok: true,
            jobId: rec.id,
            duplicate: true,
            pending,
            message: [
              `这个任务已经在 ${peer.name}（${peer.host}）上跑了（任务「${rec.label}」，${rec.phase || rec.state}），没有再发一份。进度在左侧栏面板的「任务」页。`,
              autoNote ? `（目标机是自动挑的：${autoNote}）` : '',
            ].filter(Boolean).join(''),
          });
        }
        if (pending) {
          // 转后台之后：除了完成时回注结论，还按设定频率往对话里播报一次进度。
          const report = agent && service.startProgressReport
            ? service.startProgressReport({ agent, rec, onFinish })
            : null;
          return plain({
            ok: true,
            jobId: rec.id,
            remoteJobId: rec.remoteJobId,
            pending: true,
            progressEverySeconds: report ? report.everySeconds : 0,
            message: [
              `任务已经交代完毕，${peer.name}（${peer.host}）正在独立运行「${rec.label}」。`,
              autoNote ? `（目标机是自动挑的：${autoNote}）` : '',
              rec.filesTotal ? `已传过去 ${rec.filesTotal} 个文件（${fmtBytes(rec.bytesTotal)}）。` : '',
              '现在这台电脑可以关掉 DSH、甚至可以关机，被控机自己会跑完；它收尾时会尝试把结果推回来，推不回来也不影响它把活干完。',
              '进度条和对方的实时动作在左侧栏「局域网派活」面板、以及这个对话输入框下面的「远程任务」里。',
              report && report.everySeconds ? `我还会每 ${report.everySeconds} 秒往对话里报一次进度（两个都在线时才报；可在面板「主机 → 本机当主控」里改或关掉）。` : '',
              '等你回来（或在任何联网的时候），在这个对话里问一句「刚才那个任务完成了吗 / 结果如何」，我就会去那台机器把进度和结果拉回来。',
            ].filter(Boolean).join('\n'),
          });
        }
        answeredInline = true;
        const described = service.describeRecord(rec);
        if (autoNote) described.message = `${described.message || ''}
（目标机是自动挑的：${autoNote}；想换机器就直接说「派给 XX」）`;
        return plain(described);
      } catch (e) {
        return plain({ ok: false, message: `派活失败：${e?.message || String(e)}` });
      }
    },
  }));

  // ── lan_fanout ─────────────────────────────────────────────────────────
  disposers.push(tools.register({
    name: 'lan_fanout',
    description: [
      '把同一个任务同时派给多台电脑并行执行（同一段提示词 + 同一批文件），然后汇总结果。',
      '不传 targets 就发给所有在线主机；也可以传 ["主机A","192.168.1.20"] 指名几台。',
      'wait="all"（默认）等全部收尾（最多等 2 分钟，没跑完的会留在面板里继续盯）；"any" 有一台交活就返回。',
      '适合「10 个站点各跑一遍」「一批文件分几台压/转」这种能拆开的活。',
      '只是要派给一台机器时用 lan_dispatch，不要用这个。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '要这些电脑干的同一件事（写清目标、输入、期望产物）' },
        targets: { type: 'array', items: { type: 'string' }, description: '主机名或 IP 列表；留空 = 所有在线主机' },
        label: { type: 'string', description: '任务名（每台会加上自己的机器名后缀）' },
        files: { type: 'array', items: { type: 'string' }, description: '每台都要收到的文件或文件夹的【本机绝对路径】，会各传一份' },
        filePaths: { type: 'array', items: { type: 'string' }, description: 'files 的别名' },
        mode: { type: 'string', enum: ['auto', 'network', 'usb'], description: '传输方式；usb = 只生成一个 U 盘包，不自动派' },
        wait: { type: 'string', enum: ['all', 'any', 'none'], description: '汇总等待方式，默认 all' },
        timeoutMinutes: { type: 'number', description: '单台最长等待分钟数' },
        force: { type: 'boolean', description: '即使同指纹任务在跑也要再派一份' },
      },
      required: ['prompt'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => toolText(v) },
    async execute(args, exec) {
      const prompt = String(args?.prompt || '').trim();
      if (!prompt) return plain({ ok: false, message: '要说清楚让这些电脑干什么（prompt 不能为空）。' });
      const files = Array.isArray(args?.files) ? args.files : Array.isArray(args?.filePaths) ? args.filePaths : [];
      const label = String(args?.label || '').trim() || '并行任务';
      const mode = ['auto', 'network', 'usb'].includes(args?.mode) ? args.mode : 'auto';
      const waitMode = ['all', 'any', 'none'].includes(args?.wait) ? args.wait : 'all';
      const sessionId = exec?.agent?.session?.id || exec?.agent?.id || '';

      try {
        if (mode === 'usb') {
          const pack = await service.dispatch({
            mode: 'usb', prompt, filePaths: files, label, timeoutMinutes: args?.timeoutMinutes,
            sessionId, wait: true,
          });
          return plain({
            ok: true,
            kind: 'package',
            message: [
              `已生成 U 盘包：${pack.dir}`,
              `把它拷到每台目标电脑，然后在那台机器上（或回来用 lan_import）导入就能开工：`,
              ...(pack.targets || []).map((t) => `- ${t.name || t.host}`),
              '导入：lan_import(target="<那台机器的名字或 IP>", dir="<目标机上这个包的路径>")',
            ].join('\n'),
          });
        }

        const batch = await service.dispatchMany({
          targets: args?.targets,
          prompt,
          filePaths: files,
          label,
          timeoutMinutes: args?.timeoutMinutes,
          sessionId,
          force: Boolean(args?.force),
        });

        if (waitMode === 'none') {
          return plain({
            ok: true,
            fanoutId: batch.fanoutId,
            total: batch.total,
            pending: true,
            message: [
              `已并行派给 ${batch.total} 台：${batch.items.map((i) => i.host).join('、')}（批次 ${batch.fanoutId}）`,
              batch.failed.length ? `没派出去的：${batch.failed.map((f) => `${f.target}（${f.error}）`).join('；')}` : '',
              '进度和每台的结论在左侧栏「局域网派活 → 任务」里；跑完会各自回注这个对话。',
            ].filter(Boolean).join('\n'),
          });
        }

        const st = await service.waitFanout({ fanoutId: batch.fanoutId, mode: waitMode, graceMs: 120000 });
        const lines = [];
        const stateText = (s) => ({ done: '✅ 完成', error: '⚠️ 失败', timeout: '⏰ 超时', canceled: '⏹ 已取消', interrupted: '◻ 中断' }[s] || '⏳ 进行中');
        for (const it of st.items) {
          lines.push(`${stateText(it.state)} ${it.host}：${it.state === 'done' ? clampText(String(it.answer || '').replace(/\s+/g, ' ').trim(), 260) : (it.error || it.phase || '')}`);
        }
        const doneCount = st.finished;
        const tail = st.timedOut || doneCount < st.total
          ? `还有 ${st.total - doneCount} 台在跑，结果会陆续回注这个对话；也可以直接问「那批任务怎么样了」，或看面板。`
          : '';
        return plain({
          ok: true,
          fanoutId: batch.fanoutId,
          total: st.total,
          finished: doneCount,
          pending: st.finished < st.total,
          items: st.items.map(({ jobId, host, state, answer, error }) => ({ jobId, host, state, answer, error })),
          message: [
            `并行派给 ${batch.total} 台（批次 ${batch.fanoutId}）：${batch.items.map((i) => i.host).join('、')}`,
            batch.failed.length ? `没派出去的：${batch.failed.map((f) => `${f.target}（${f.error}）`).join('；')}` : '',
            '',
            ...lines,
            tail,
          ].filter((x) => x !== '').join('\n'),
        });
      } catch (e) {
        return plain({ ok: false, message: `并行派活失败：${e?.message || String(e)}` });
      }
    },
  }));

  // ── lan_jobs ───────────────────────────────────────────────────────────
  disposers.push(tools.register({
    name: 'lan_jobs',
    description:
      '查看派出去的任务：不带 jobId 列出任务（本对话派的排最前），带 jobId 看某一条。'
      + '会顺手去被控机拉一次最新状态——远端已经跑完的，这里会把结论和产物直接收回来。'
      + '用户问「刚才那个任务完成了吗 / 结果如何」时就用它。也支持取消、删除记录、清空已结束的记录。',
    parameters: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: '任务 ID（lan_dispatch 返回的 jobId）；不填就列任务' },
        cancel: { type: 'boolean', description: '为 true 时取消该任务' },
        remove: { type: 'boolean', description: '为 true 时把这条任务记录从列表删除（已结束的才能删；结果目录不会删）' },
        clearFinished: { type: 'boolean', description: '为 true 时一次性清掉所有已结束的任务记录' },
        allSessions: { type: 'boolean', description: '为 true 时列出所有对话的任务（默认先列本对话的）' },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (_a, v) => toolText(v) },
    async execute(args, exec) {
      const id = String(args?.jobId || '').trim();
      if (args?.clearFinished) {
        const n = service.clearFinishedJobs();
        return plain({ ok: true, message: n ? `已清掉 ${n} 条已结束的任务记录（结果目录都还在）。` : '没有可清理的已结束任务。' });
      }
      if (id && args?.remove) {
        try {
          const rec = service.removeJob(id);
          return plain({ ok: true, jobId: id, message: `已把任务「${rec.label}」从列表里删掉；结果目录 ${rec.outDir || '(无)'} 没动。` });
        } catch (e) {
          return plain({ ok: false, message: e?.message || String(e) });
        }
      }
      if (id) {
        if (args?.cancel) {
          try {
            const rec = service.cancelJob(id);
            return plain({ ok: true, jobId: id, message: `已取消任务「${rec.label}」。` });
          } catch (e) {
            return plain({ ok: false, message: e?.message || String(e) });
          }
        }
        try {
          const rec = await service.jobDetail(id);
          if (['done', 'error', 'timeout', 'canceled'].includes(rec.state) && rec.outDir) {
            return plain(service.describeRecord(rec));
          }
          const live = Array.isArray(rec.activity) && rec.activity.length
            ? `\n对方最近在干：\n${rec.activity.slice(-5).map((a) => `  · ${a.kind === 'tool' ? '[工具]' : a.kind === 'assistant' ? '[思考]' : '[阶段]'} ${a.text}`).join('\n')}`
            : '';
          return plain({
            ok: true,
            jobId: id,
            state: rec.state,
            message: `「${rec.label}」当前状态：${rec.state} · ${rec.phase}\n${rec.peer ? `目标机：${rec.peer.name}（${rec.peer.host}）\n` : ''}已发 ${fmtBytes(rec.bytesSent)} / ${fmtBytes(rec.bytesTotal)}，回收产物 ${rec.artifactsDone}/${rec.artifactsTotal}。${rec.toolCalls ? `\n对方已调用工具 ${rec.toolCalls} 次。` : ''}${live}\n进度条和实时活动在左侧栏「局域网派活」面板里。`,
          });
        } catch (e) {
          return plain({ ok: false, message: e?.message || String(e) });
        }
      }
      const sessionId = exec?.agent?.session?.id || exec?.agent?.id || '';
      // 先让还没收尾的任务去被控机问一次：远端跑完了就把结论和产物收回来。
      try {
        await service.syncJobs({ sessionId: args?.allSessions ? '' : sessionId, limit: 6 });
      } catch (e) {
        log?.debug?.(`同步任务状态失败: ${e?.message || e}`);
      }
      const all = [...service.master.jobs.values()]
        .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
      const sk = sessionKey(sessionId);
      const mine = sk ? all.filter((j) => sessionKey(j.sessionId) === sk) : [];
      const list = (args?.allSessions || !mine.length ? all : mine).slice(0, 20);
      if (!list.length) return plain({ ok: true, jobs: [], message: '还没有派过任务。' });
      const icon = (s) => (s === 'done' ? '✅' : s === 'error' ? '❌' : s === 'canceled' ? '⚪' : '⏳');
      const lines = list.map((j) => {
        const tag = sk && sessionKey(j.sessionId) === sk ? '  ← 这个对话' : '';
        return `· ${icon(j.state)} ${j.label} → ${j.peer?.name || '?'}（${j.state}）${tag}${j.outDir ? `\n  结果：${j.outDir}` : ''}`;
      });
      const active = list.filter((j) => ['queued', 'preparing', 'uploading', 'running'].includes(j.state)).length;
      return plain({
        ok: true,
        jobs: list.map((j) => ({ jobId: j.id, label: j.label, state: j.state, peer: j.peer, outDir: j.outDir, mine: sk ? sessionKey(j.sessionId) === sk : false })),
        message: [
          mine.length && !args?.allSessions ? '这个对话派出去的任务：' : '派出去的任务：',
          ...lines,
          active ? `\n其中 ${active} 个还在跑。` : '',
        ].filter(Boolean).join('\n'),
      });
    },
  }));

  // ── lan_prepare ────────────────────────────────────────────────────────
  disposers.push(tools.register({
    name: 'lan_prepare',
    description: '把任务说明和文件打包成一个离线任务包（带 sha256 清单），用于 U 盘/共享盘人工拷到另一台电脑后再导入执行。',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '任务说明' },
        files: { type: 'array', items: { type: 'string' }, description: '要打包的本机文件或文件夹' },
        label: { type: 'string', description: '任务名' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (_a, v) => toolText(v) },
    async execute(args) {
      const pkg = await service.master.preparePackage({
        prompt: String(args?.prompt || ''),
        filePaths: Array.isArray(args?.files) ? args.files.map(String) : [],
        label: String(args?.label || '') || undefined,
      });
      return plain({
        ok: true,
        packageDir: pkg.dir,
        message: `任务包已生成：${pkg.dir}\n包含 ${pkg.manifest.files.length} 个文件，共 ${fmtBytes(pkg.bytes)}，清单里带 sha256。\n把整个文件夹拷到目标电脑后，在目标机（或本机用 lan_import）导入执行。`,
      });
    },
  }));

  // ── lan_import ─────────────────────────────────────────────────────────
  disposers.push(tools.register({
    name: 'lan_import',
    description: '让目标电脑导入一个已经拷过去的任务包（U 盘/共享盘上的目录），自动校验 sha256 完整性后开始执行，并把结果收回。',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string', description: '目标主机名/ID/IP' },
        dir: { type: 'string', description: '任务包在【目标电脑上】的路径，例如 E:\\task-package' },
        label: { type: 'string', description: '任务名，可省略' },
        wait: { type: 'boolean', description: '是否等执行完成，默认 true' },
      },
      required: ['target', 'dir'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (_a, v) => toolText(v) },
    timeoutMs: 24 * 60 * 60 * 1000,
    async execute(args, exec) {
      const peer = await service.resolveTarget(args?.target);
      if (!peer) return plain({ ok: false, message: `没找到目标主机「${args?.target}」，先用 lan_scan 扫描。` });
      let res;
      try {
        res = await remote.importPackage({ state, host: peer.host, port: peer.port, dir: args?.dir, label: args?.label });
      } catch (e) {
        return plain({
          ok: false,
          message: `导入失败：${e?.message || e}\n\n如果提示完整性校验失败：说明拷过去的文件不完整或被改过，重新拷一遍再试；也可以先用 lan_prepare 重新打包。`,
        });
      }
      if (!res?.ok) return plain({ ok: false, integrity: res?.integrity, message: `导入失败：${res?.error || '未知原因'}` });

      const rec = service.master.newRecord({ peer, label: args?.label || res.job?.label || 'U盘导入任务', prompt: '', files: res.job?.files || [] });
      rec.remoteJobId = res.jobId;
      rec.state = 'running';
      rec.filesTotal = (res.job?.files || []).length;
      rec.bytesTotal = (res.job?.files || []).reduce((a, f) => a + (f.size || 0), 0);
      rec.bytesSent = rec.bytesTotal;
      const integrityLine = `完整性校验通过：${res.integrity?.total || 0} 个文件。`;
      const timeoutMinutes = state.settings.defaultTimeoutMinutes || 30;
      const agent = exec?.agent;

      if (args?.wait === false) {
        service.track({
          rec,
          peer,
          timeoutMinutes,
          onFinish: agent
            ? (done) => service.notifyAgent(agent, service.describeRecord(done).message).catch(() => {})
            : undefined,
        });
        return plain({ ok: true, jobId: rec.id, message: `${integrityLine}\n已在 ${peer.name} 上开始执行，完成后结果会自动发回本对话。` });
      }
      const job = await service.master.waitForJob({ rec, peer, timeoutMinutes });
      if (!job) return plain({ ok: false, jobId: rec.id, message: `${integrityLine}\n但等待被中断，远端可能仍在执行。` });
      await service.master.finish({ rec, peer, remoteJob: job });
      rec._finished = true;
      const d = service.describeRecord(rec);
      return plain({ ...d, message: `${integrityLine}\n${d.message}` });
    },
  }));

  // ── lan_upgrade ────────────────────────────────────────────────────────
  disposers.push(tools.register({
    name: 'lan_upgrade',
    description:
      '把本机插件的最新安装包直接推给另一台电脑，由它自己解压覆盖并装好（不用你去那台机器敲命令）。'
      + '默认用插件目录 dist/ 下最新的 zip；装完对方需要重启 DSH 才生效。',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string', description: '目标主机名/ID/IP' },
        zipPath: { type: 'string', description: '指定要推的安装包路径（默认取 dist 目录里最新的）' },
      },
      required: ['target'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (_a, v) => toolText(v) },
    timeoutMs: 10 * 60 * 1000,
    async execute(args) {
      let res;
      try {
        res = await service.upgradeHost(args?.target, { zipPath: args?.zipPath });
      } catch (e) {
        const msg = String(e?.message || e);
        if (e?.statusCode === 404 || /HTTP 404/.test(msg)) {
          return plain({
            ok: false,
            message: `对方这台的版本太旧，还没有「接收安装包」的接口（1.6.4 起才有），所以推不过去。\n`
              + `这一步只能在那边手动装一次：把 dist 里的 zip 拷过去解压，或者双击上次生成的一键脚本；装好之后（版本 ≥1.6.4）以后就能一直用「更新插件」一键推了。`,
          });
        }
        return plain({ ok: false, message: `更新失败：${msg}` });
      }
      const lines = [
        res.ok
          ? `✅ ${res.host}（${res.addr}）已从 ${res.fromVersion || '未知'} 更新到 ${res.toVersion}（${res.mode === 'inplace' ? '原地覆盖' : '重新安装'}）。`
          : `⚠️ ${res.host}（${res.addr}）更新没完成：${res.error || '未知原因'}`,
        res.installDir ? `安装位置：${res.installDir}` : '',
        res.manual ? `还需要在那台电脑上用普通 PowerShell 跑一次：${res.manual}` : '',
        res.ok ? '在那台电脑上重启一次 DSH 就生效（会话记录不会丢）。' : '',
        ...(res.steps || []).map((s) => `· ${s}`),
      ].filter(Boolean);
      return plain({ ...res, message: lines.join('\n') });
    },
  }));

  // ── lan_config ─────────────────────────────────────────────────────────
  disposers.push(tools.register({
    name: 'lan_config',
    description:
      '查看或修改本机派活插件设置（机器名、谁能派活、共享口令、执行用 agent 预设、默认超时、被控时的工作文件夹、进度播报间隔）。改完立即生效。'
      + 'security 决定别的电脑怎么才被允许让本机干活：approve=需要你在面板点一次允许（默认）、code=给 6 位配对码、open=同网段谁都能派（危险）。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '本机在别人列表里显示的名字' },
        secret: { type: 'string', description: '共享口令：两台机器的 secret 必须一模一样，留空表示不校验' },
        agentPreset: { type: 'string', description: '目标机执行任务时用的 agent 预设，默认 standard（一般不用改）' },
        defaultTimeoutMinutes: { type: 'number', description: '默认最长等待分钟数' },
        security: {
          type: 'string',
          enum: ['approve', 'code', 'open'],
          description: '派活准入：approve 需要本机确认（默认，最安全）、code 用 6 位配对码、open 同网段全放行（危险）',
        },
        workDir: { type: 'string', description: '本机被别的电脑派活时，任务文件放哪个文件夹（留空=默认 %DSH_HOME%/dsh-lan/jobs）。换目录后「被控端工作」工作区会跟着指过去' },
        workerApproval: {
          type: 'string',
          enum: ['never', 'ask'],
          description: '被控时的权限模式：never=自动审查（默认，不打断连续执行）、ask=每一步都要本机人工确认（人不在旁边时会卡住）',
        },
        workerPreset: {
          type: 'string',
          description: '被控任务的权限预设（沙箱模式）。非 NTFS 盘（exFAT/FAT32）上 DSH 没法给工作目录授权，命令工具会起不来，这时把它设成完全放行（danger-full-access）就正常了；留空=用默认',
        },
        workerWorkspaceName: { type: 'string', description: '被控任务会话归到的工作区名字，默认「被控端工作」' },
        keepTaskSessions: { type: 'boolean', description: '被控任务跑完后，那段对话是否留在本机侧栏（默认 true。关掉的话只剩磁盘上的会话文件，DSH 里看不到）' },
        maxKeptSessions: { type: 'number', description: '最多同时保留多少条被控任务会话（默认 12，超出释放最老的）' },
        progressIntervalSeconds: { type: 'number', description: '本机派活时每隔多少秒往对话里播报一次对方进度（0=不播报，默认 60）' },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (_a, v) => toolText(v) },
    async execute(args) {
      const cfg = service.config({
        name: args?.name,
        secret: typeof args?.secret === 'string' ? args.secret : undefined,
        agentPreset: args?.agentPreset,
        defaultTimeoutMinutes: args?.defaultTimeoutMinutes,
        security: args?.security,
        workDir: typeof args?.workDir === 'string' ? args.workDir : undefined,
        workerApproval: args?.workerApproval,
        workerPreset: typeof args?.workerPreset === 'string' ? args.workerPreset : undefined,
        workerWorkspaceName: args?.workerWorkspaceName,
        keepTaskSessions: typeof args?.keepTaskSessions === 'boolean' ? args.keepTaskSessions : undefined,
        maxKeptSessions: args?.maxKeptSessions,
        progressIntervalSeconds: args?.progressIntervalSeconds,
      });
      const sec = cfg.security || {};
      return plain({
        ok: true,
        config: cfg,
        message: [
          `本机名：${cfg.name}`,
          `派活端口：${cfg.port}`,
          `派活准入：${sec.modeTitle || sec.mode}${sec.mode === 'code' ? `（配对码 ${sec.pairCode}，说给对方就行）` : ''}`,
          sec.pending && sec.pending.length
            ? `有 ${sec.pending.length} 台主机在等你确认：${sec.pending.map((r) => `${r.name}（${r.addr}）`).join('、')} —— 在左侧栏「局域网派活 → 主机 → 安全」点「允许」。`
            : '暂无待确认的派活请求。',
          sec.trusted && sec.trusted.length ? `已授权 ${sec.trusted.length} 台：${sec.trusted.map((t) => t.name).join('、')}` : '还没有授权任何主机。',
          `共享口令：${cfg.secret}${cfg.hasSecret ? '（两台机器要一致）' : '（可选，填了之后对方还得带同一个口令）'}`,
          `执行用 agent 预设：${cfg.agentPreset}`,
          `默认超时：${cfg.defaultTimeoutMinutes} 分钟`,
          `被控工作文件夹：${cfg.workDir}${cfg.workDirCustom ? '（自定义）' : '（默认）'}`,
          ...(cfg.workDirWarning ? [`⚠️ ${cfg.workDirWarning}`] : []),
          `被控任务会话：归到工作区「${cfg.workerWorkspaceName}」下，跑完对话仍然留在那台电脑的 DSH 里`,
          `被控权限模式：${cfg.workerApproval === 'ask' ? '每步都要人工确认' : '自动审查（默认，不打断）'}`,
          `被控任务权限预设：${cfg.workerPreset ? `${cfg.workerPreset}（沙箱 ${(cfg.presets?.options || []).find((o) => o.value === cfg.workerPreset)?.sandbox || '?'}）` : '跟随本机默认'}${(cfg.presets?.options || []).map((o) => o.value).join(',') ? `——可选：${(cfg.presets?.options || []).map((o) => o.value).join(' / ')}` : ''}`,
          cfg.keepTaskSessions === false
            ? '任务跑完后的对话：不保留（只在磁盘上留会话文件，DSH 里看不到）'
            : `任务跑完后的对话：保留在本机侧栏（现在留着 ${cfg.keptSessions} / ${cfg.maxKeptSessions} 条）`,
          `进度播报：每 ${cfg.progressIntervalSeconds} 秒往对话里报一次${cfg.progressIntervalSeconds ? '' : '（已关闭）'}`,
          '进度和主机管理都在 DSH 左侧栏的「局域网派活」面板里。',
        ].join('\n'),
      });
    },
  }));

  return () => {
    for (const d of disposers) { try { d(); } catch {} }
  };
}

export { stripAnsi };
