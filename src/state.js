import os from 'node:os';
import path from 'node:path';
import { stateRoot, readJson, writeJson, ensureDir, randomId } from './util.js';

export const DEFAULT_PORTS = { lan: 19390, discovery: 19389, panel: 20390 };

export function loadState(config = {}) {
  const root = ensureDir(stateRoot());
  const file = path.join(root, 'state.json');
  const prev = readJson(file, {}) || {};

  const state = {
    version: 1,
    id: prev.id || randomId('m-'),
    name: String(config.name || prev.name || os.hostname()),
    secret: String(config.secret ?? prev.secret ?? ''),
    lanPort: Number(config.lanPort || prev.lanPort || DEFAULT_PORTS.lan),
    discoveryPort: Number(config.discoveryPort || prev.discoveryPort || DEFAULT_PORTS.discovery),
    panelPort: Number(config.panelPort || prev.panelPort || DEFAULT_PORTS.panel),
    settings: {
      autoOpenPanel: false,
      webPanel: false,
      maxConcurrentJobs: 2,
      defaultTimeoutMinutes: 30,
      agentPreset: 'standard',
      security: 'approve',
      // 被控方：别人派过来的任务文件放哪（空 = 默认 <DSH_HOME>/dsh-lan/jobs）
      workDir: '',
      // 被控方：这些任务的会话归到哪个工作区（名字固定「被控端工作」，路径默认同 workDir）
      workerWorkspaceName: '被控端工作',
      // 被控方：权限模式 —— 'never' 自动审查（默认，不打断）；'ask' 每步都要人工确认
      workerApproval: 'never',
    // 空 = 用这台机器当前会话的默认权限预设；填了就用 permissionPresets 里的同名预设
    // （非 NTFS 盘要命令工具能跑，得选一个「完全放行」类的预设）。
    workerPreset: '',
      // 被控方：任务跑完后，那段对话要不要留在本机侧栏（关掉就只在磁盘上留文件）
      keepTaskSessions: true,
      // 被控方：最多同时保留多少条任务会话（超了先释放最老的，防止内存越攒越多）
      maxKeptSessions: 12,
      // 主控方：任务跑着的时候每隔多少秒往对话里播报一次进度（0 = 不播报）
      progressIntervalSeconds: 60,
      ...(prev.settings || {}),
      ...(config.settings || {}),
    },
    peers: Array.isArray(prev.peers) ? prev.peers : [],
    // 每个对话上次派给了哪台机器，下次同一对话派活直接沿用，不再弹窗问。
    sessionPrefs: prev.sessionPrefs && typeof prev.sessionPrefs === 'object' ? prev.sessionPrefs : {},
    lastHost: String(prev.lastHost || ''),
    hosts: Array.isArray(prev.hosts) ? prev.hosts : [],
    hidden: Array.isArray(prev.hidden) ? prev.hidden : [],
    pairCode: String(prev.pairCode || ''),
    trusted: Array.isArray(prev.trusted) ? prev.trusted : [],
    tokens: prev.tokens && typeof prev.tokens === 'object' ? prev.tokens : {},
    hostCodes: prev.hostCodes && typeof prev.hostCodes === 'object' ? prev.hostCodes : {},
    // 断点续传：按「任务指纹」记住上次传到哪、远端那个任务号还在不在，重派时接着传。
    resume: prev.resume && typeof prev.resume === 'object' ? prev.resume : {},
    fanouts: prev.fanouts && typeof prev.fanouts === 'object' ? prev.fanouts : {},
  };

  const save = () => writeJson(file, state);
  save();
  return { state, save, file, root };
}
