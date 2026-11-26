import { loadState, DEFAULT_PORTS } from './src/state.js';
import { Logger } from './src/log.js';
import { Target } from './src/target.js';
import { Master } from './src/master.js';
import { HostBook } from './src/hosts.js';
import { LanService } from './src/service.js';
import { TrustBook } from './src/trust.js';
import { createDiscovery } from './src/discovery.js';
import { createLanServer, createPanelServer } from './src/api.js';
import { mountUiApi } from './src/uiapi.js';
import { listen } from './src/http.js';
import { registerTools } from './src/tools.js';
import { ensureWorkerWorkspace } from './src/workspace.js';
import { stateRoot, localAddresses } from './src/util.js';
import { VERSION } from './src/version.js';

export const name = 'dsh-lan-bridge';
export const inject = ['tools'];

async function bindWithFallback(server, host, startPort, attempts) {
  let lastError = null;
  for (let i = 0; i < attempts; i += 1) {
    const port = startPort + i;
    try {
      const addr = await listen(server, host, port);
      return Number(addr?.port) || port;
    } catch (e) {
      lastError = e;
      if (e?.code !== 'EADDRINUSE' && e?.code !== 'EACCES') throw e;
    }
  }
  throw lastError || new Error(`端口 ${startPort}..${startPort + attempts - 1} 都被占用`);
}

export function apply(ctx, config = {}) {
  const { state, save } = loadState(config);
  const root = stateRoot();
  const log = new Logger(root);
  let closed = false;
  let lanPort = 0;
  let panelPort = 0;
  const timers = new Set();
  const getPort = () => lanPort;

  const target = new Target({ ctx, state, log });
  const hosts = new HostBook({ state, save, log });
  const trust = new TrustBook({ state, save, log });
  const discovery = createDiscovery({
    port: webPort(state.discoveryPort),
    identity: () => ({
      id: state.id,
      name: state.name,
      port: lanPort || state.lanPort,
      platform: process.platform,
      version: VERSION,
      busy: typeof target.runningCount === 'function' ? target.runningCount() : 0,
    }),
    log,
  });
  const master = new Master({ ctx, state, discovery, log, getPort });
  master.saveState = save;
  try {
    const restored = master.restoreJobs();
    if (restored) log.info(`已恢复 ${restored} 条历史任务记录`);
  } catch (e) {
    log.warn(`恢复任务记录失败: ${e?.message || e}`);
  }
  // 边跑边盯：每 1.5 秒把远端任务的实时活动拉回来，面板和工具都能看到“那边在干什么”。
  try {
    master.startLivePolling(1500);
  } catch (e) {
    log.warn(`启动实时盯梢失败: ${e?.message || e}`);
  }
  target.notePeer = (peer, host) => {
    try {
      master.rememberPeer(peer, host);
      discovery.remember(peer, host);
    } catch (e) {
      log.warn(`记录主机失败: ${e?.message || e}`);
    }
  };

  const service = new LanService({ ctx, state, save, master, hosts, trust, target, log });

  // 被控端收到的任务会话要能「留得住、找得到」：把它们统一归到一个工作区。
  async function registerWorkerWorkspace() {
    const dir = target.root;
    const title = String(state.settings?.workerWorkspaceName || '被控端工作');
    const r = await ensureWorkerWorkspace(ctx, { dir, title, log });
    if (r.ok) {
      log.info(`被控端工作区${r.created ? '已创建' : '已就绪'}：${title}（${dir}）`);
    } else if (r.reason === 'no-registry') {
      log.warn('没有 workspaceRegistry 服务，被控端任务会话不会自动归到工作区（会话本身仍会保存）。');
    }
    return r;
  }
  service.registerWorkerWorkspace = registerWorkerWorkspace;
  // 面板要展示「被控任务的权限预设」下拉框：把当前进程能选的预设连同它的沙箱模式一起报出来。
  service.presetCatalog = () => {
    try {
      const pp = ctx.get ? ctx.get('permissionPresets') : undefined;
      if (!pp || typeof pp.catalog !== 'function') return null;
      const cat = pp.catalog();
      const options = (cat?.options || []).map((o) => {
        let spec = null;
        try { spec = pp.resolve(o.value); } catch {}
        return {
          value: o.value,
          name: o.name || o.value,
          description: o.description || '',
          sandbox: spec?.sandbox || '',
          approval: spec?.approval || '',
        };
      });
      return { defaultPreset: cat?.defaultPreset || '', options };
    } catch (e) {
      log?.warn?.('读取权限预设失败: ' + (e?.message || e));
      return null;
    }
  };
  (function mountWorkspace(attempt = 0) {
    if (closed) return;
    const registry = ctx.get('workspaceRegistry');
    if (registry && typeof registry.create === 'function') {
      registerWorkerWorkspace().catch(() => {});
      return;
    }
    if (attempt >= 20) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      mountWorkspace(attempt + 1);
    }, 500);
    timers.add(timer);
  })();

  const { server: lanServer } = createLanServer({ state, target, log, getPort, trust });
  const { server: panelServer } = createPanelServer({
    state,
    snapshot: () => service.snapshot(),
    log,
  });

  const disposeTools = registerTools({ ctx, service, state, log });

  // 侧栏面板的 JSON 接口挂在 DSH 自己的 web 服务上：同源、不占端口、不弹浏览器。
  let disposeUi = () => {};
  (function mountUi(attempt = 0) {
    if (closed) return;
    const webServer = ctx.get('webServer');
    if (webServer && typeof webServer.register === 'function') {
      disposeUi = mountUiApi({
        webServer,
        service,
        state,
        log,
        rootDir: root,
        connection: ctx.get('connection'),
      });
      return;
    }
    if (attempt >= 20) {
      log.warn('等不到 webServer 服务，侧栏面板接口没有挂上（工具仍然可用）。');
      return;
    }
    const timer = setTimeout(() => {
      timers.delete(timer);
      mountUi(attempt + 1);
    }, 500);
    timers.add(timer);
  })();

  // 让 agent 知道什么时候该派活、该派给谁：用户一句话就能触发，不用记工具名。
  let disposePrompt = () => {};
  (function mountPrompt(attempt = 0) {
    if (closed) return;
    const prompts = ctx.get('systemPrompt');
    if (prompts && typeof prompts.section === 'function') {
      try {
        disposePrompt = prompts.section({
          name: 'dsh-lan-bridge',
          order: 76.5,
          text: () => {
            let names = '';
            try {
              const list = service.listHosts().filter((h) => h.saved || h.online).slice(0, 12);
              names = list.map((h) => `${h.name}${h.online ? '（在线）' : '（离线）'}`).join('、');
            } catch {}
            return [
              '## 局域网派活（dsh-lan-bridge）',
              names ? `已登记的工作主机：${names}` : '还没有登记工作主机，需要时先调用 lan_scan 扫一下，或用 lan_hosts 添加。',
              '用户说「把这个任务派给 XX 电脑」「让 XX 跑一下」「用另一台机器做」这类话时，直接调用 lan_dispatch：',
              '- 用户点名了机器就把 target 传成那个名字；**没点名就别传 target**。这时插件只在一个情况下自动派：当前只有一台主机在线（别的都离线或本来就只有一台）。',
        '- **只要有两台及以上同时在线，就一定弹窗让用户选**——不要替用户猜，也不要用「这个对话上次派过哪台」当理由自行决定（上次那台只在弹窗里排第一个）。',
              '- 所以同一个对话里第二次派活通常不用再问「派给谁」；用户想换机器时会直接说名字（或者你也可以顺口说一句「这次派给 X，要换机器就说名字」）。',
              '- **要带的文件自己找，别让用户去面板里挑**：从对话上下文里认出用户提到的路径、刚讨论的文件、任务必需的数据/模板，把这些本机绝对路径直接放进 files（文件或文件夹都行，会自动打包并校验 sha256）。只有确实找不到路径时才问一句。',
              '- 用户说文件很大、U 盘拷贝、或两台机器不在同一网段时，用 mode:"usb" 生成 U 盘包，让用户拷到目标机后用 lan_import 导入。',
              '- 默认 wait:true 会等对方干完并拿到结论；预计很久就用 wait:false，结果会自动回到当前对话，期间可以用 lan_jobs 看进度。',
              '- 转后台时要讲清楚：任务已经交代完毕，被控机在自己跑，用户可以关掉 DSH 甚至关机；回来（或任何联网时）在这个对话里问「刚才那个任务完成了吗 / 结果如何」，就用 lan_jobs 去拉一次（它会顺手把远端进度和已完成任务的结果、产物收回来）。',
              '- 用户说「给对方电脑更新一下插件」时用 lan_upgrade（默认推 dist 目录里最新的安装包），对方自己解压覆盖，装完在那台机器上重启 DSH 生效。',
        '- 用户说「这件事分给几台一起跑 / 每台跑一份」时用 lan_fanout（同一段提示词 + 同一批文件发给多台，wait 可选 all/any/none）；只派一台别用它。',
        '- 派活失败的回执里如果写着「已经传到 N/M 个文件，重派同样的任务会接着传」，就照原样再派一次同样的任务（同目标机、同提示词、同文件），会续传而不是从头传。',
              '- 进度、实时活动（对方正在调用什么工具）、历史任务、工作主机管理都在 DSH 左侧栏「局域网派活」面板里；任务一开始跑，面板会自动切到进度页。另外对话标题下面那一排标签（对话 / 轨迹 / 上下文 / 编队）多了一个「远程任务」，只显示这个对话派出去的任务。不要让用户开浏览器。',
              '- 派活准入默认是「需要我确认」：如果报 403 / NEED_APPROVAL / 「对方还没有允许这台电脑派活」，就说清楚是本机（目标机）面板「主机 → 安全」需要点一次「允许」，或让对方改用配对码；不要反复重试，也不要建议关掉安全设置。',
            ].join('\n');
          },
        });
      } catch (e) {
        log.warn(`注册提示词段落失败: ${e?.message || e}`);
      }
      return;
    }
    if (attempt >= 10) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      mountPrompt(attempt + 1);
    }, 500);
    timers.add(timer);
  })();

  async function start() {
    try {
      lanPort = await bindWithFallback(lanServer, '0.0.0.0', Number(state.lanPort) || DEFAULT_PORTS.lan, 10);
      state.lanPort = lanPort;
      if (state.settings?.webPanel === true) {
        panelPort = await bindWithFallback(panelServer, '127.0.0.1', Number(state.panelPort) || DEFAULT_PORTS.panel, 10);
        state.panelPort = panelPort;
      }
      save();
      discovery.startResponder();
      if (closed) return stop();
      const addrs = localAddresses().map((a) => `${a.address}:${lanPort}`);
      log.info(`dsh-lan-bridge 已就绪：${state.name}（${state.id}）`);
      log.info(`派活接口：${['127.0.0.1:' + lanPort, ...addrs].join('  ')}　UDP 发现：${state.discoveryPort}`);
      log.info(`已保存工作主机 ${hosts.saved.length} 台；界面在 DSH 左侧栏「局域网派活」`);
      if (panelPort) log.info(`兼容用网页面板：http://127.0.0.1:${panelPort}/`);
      log.info(`派活准入：${trust.view().modeTitle}${state.secret ? '（另加共享口令）' : ''}`);
      if (trust.view().pending.length) log.warn(`有 ${trust.view().pending.length} 台主机在等本机确认授权`);
      hosts.refresh({ timeoutMs: 1500 }).catch(() => {});
    } catch (e) {
      log.error(`dsh-lan-bridge 启动失败: ${e?.stack || e?.message || e}`);
    }
  }

  function stop() {
    if (closed) return;
    closed = true;
    for (const t of timers) { try { clearTimeout(t); } catch {} }
    timers.clear();
    const closers = [
      () => master.stopLivePolling?.(),
      () => target.releaseAllSessions?.(),
      () => disposePrompt?.(),
      () => disposeUi?.(),
      () => lanServer.close(),
      () => panelServer.close(),
      () => discovery.stop(),
      () => disposeTools?.(),
    ];
    for (const closer of closers) {
      try { closer(); } catch {}
    }
  }

  ctx.effect(() => {
    start();
    return () => stop();
  });
  log.info('插件已加载，正在启动局域网派活服务…');
}

function webPort(port) {
  const n = Number(port);
  return Number.isFinite(n) && n > 0 && n < 65536 ? n : DEFAULT_PORTS.discovery;
}
