import { randomId, nowIso, clampText } from './util.js';
import { hello } from './remote.js';

const DEFAULT_LAN_PORT = 19390;

export function parseAddress(raw, fallbackPort = DEFAULT_LAN_PORT) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const cleaned = text.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(cleaned) || /^([^:]+)(?::(\d+))?$/.exec(cleaned);
  if (!m) return null;
  const host = m[1].trim();
  const port = Number(m[2] || fallbackPort);
  if (!host) return null;
  if (!Number.isFinite(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

export function describeHost(h) {
  return h ? `${h.name || h.host}（${h.host}:${h.port}）` : '';
}

/**
 * 工作主机簿：用户手动保存的主机 + 局域网自动发现的主机，合并成一个列表。
 * 派活时按 id / 名称 / IP / IP:端口 解析目标。
 */
export class HostBook {
  constructor({ state, save, log }) {
    this.state = state;
    this.save = save;
    this.log = log;
    this.probing = new Map();
    if (!Array.isArray(this.state.hosts)) this.state.hosts = [];
  }

  get saved() {
    if (!Array.isArray(this.state.hosts)) this.state.hosts = [];
    return this.state.hosts;
  }

  /** 被用户「不再显示」的地址（只影响扫描结果，不动已保存的主机）。 */
  get hidden() {
    if (!Array.isArray(this.state.hidden)) this.state.hidden = [];
    return this.state.hidden;
  }

  hiddenEntry(host, port = DEFAULT_LAN_PORT) {
    return this.hidden.find((h) => h.host === host && (h.port || DEFAULT_LAN_PORT) === port) || null;
  }

  isHidden(host, port = DEFAULT_LAN_PORT) {
    return Boolean(this.hiddenEntry(host, port));
  }

  /** 扫描到的机器不想看到就收起来：不删它的记录，但列表里不再出现。 */
  hide({ host, port = DEFAULT_LAN_PORT, name = '' } = {}) {
    if (!host) throw new Error('要隐藏哪台主机？给我地址。');
    if (this.saved.some((h) => h.host === host && (h.port || DEFAULT_LAN_PORT) === port)) {
      throw new Error('这台是已保存的工作主机，请在列表里直接「删除」。');
    }
    if (!this.hiddenEntry(host, port)) {
      this.hidden.push({ host, port, name: clampText(String(name || ''), 60), at: nowIso() });
      this.save();
      this.log?.info?.(`已隐藏扫描到的主机 ${host}:${port}`);
    }
    if (this.state.peers) {
      this.state.peers = this.state.peers.filter((p) => !(p.host === host && (p.port || DEFAULT_LAN_PORT) === port));
    }
    this.save();
    return { host, port, name };
  }

  unhide(key) {
    const t = String(key || '').trim();
    const idx = this.hidden.findIndex((h) => h.host === t || `${h.host}:${h.port || DEFAULT_LAN_PORT}` === t || String(h.name || '') === t);
    if (idx < 0) throw new Error(`没有这台被隐藏的主机：${key}`);
    const [entry] = this.hidden.splice(idx, 1);
    this.save();
    return entry;
  }

  hiddenList() {
    return this.hidden.map((h) => ({ ...h, port: h.port || DEFAULT_LAN_PORT }));
  }

  /** 已保存主机 + 本次发现但尚未保存的主机。 */
  merged(peers = []) {
    const discovered = new Map();
    for (const p of peers || []) {
      if (!p || p.id === this.state.id) continue;
      discovered.set(p.host, p);
    }
    const out = [];
    const used = new Set();
    for (const h of this.saved) {
      const live = discovered.get(h.host) || null;
      used.add(h.host);
      out.push({
        id: h.id,
        name: h.name || (live && live.name) || h.host,
        host: h.host,
        port: h.port || DEFAULT_LAN_PORT,
        note: h.note || '',
        saved: true,
        online: Boolean(live && live.online !== false) || h.online === true,
        peerId: (live && live.id) || h.peerId || '',
        lastSeenAt: (live && live.lastSeen) ? new Date(live.lastSeen).toISOString() : (h.lastSeenAt || ''),
        addedAt: h.addedAt || '',
        platform: (live && live.platform) || h.platform || '',
        needsApproval: Boolean((live && live.needsApproval) || h.needsApproval),
        busy: live ? Number(live.busy || 0) : 0,
      });
    }
    for (const [host, p] of discovered) {
      if (used.has(host)) continue;
      if (this.isHidden(host, p.port || DEFAULT_LAN_PORT)) continue;
      out.push({
        id: '',
        name: p.name || host,
        host,
        port: p.port || DEFAULT_LAN_PORT,
        note: '',
        saved: false,
        online: true,
        peerId: p.id || '',
        lastSeenAt: p.lastSeen ? new Date(p.lastSeen).toISOString() : '',
        addedAt: '',
        platform: p.platform || '',
        needsApproval: Boolean(p.needsApproval),
        busy: Number(p.busy || 0),
      });
    }
    out.sort((a, b) => (Number(b.saved) - Number(a.saved)) || String(a.name).localeCompare(String(b.name)));
    return out;
  }

  find(key) {
    const t = String(key || '').trim();
    if (!t) return null;
    const lower = t.toLowerCase();
    const parsed = parseAddress(t);
    const list = this.saved;
    return (
      list.find((h) => h.id === t) ||
      list.find((h) => `${h.host}:${h.port || DEFAULT_LAN_PORT}` === t) ||
      list.find((h) => h.host === t) ||
      list.find((h) => String(h.name || '').toLowerCase() === lower) ||
      list.find((h) => String(h.alias || '').toLowerCase() === lower) ||
      (parsed ? list.find((h) => h.host === parsed.host) : null) ||
      list.find((h) => String(h.name || '').toLowerCase().includes(lower)) ||
      null
    );
  }

  /** 把主机条目探测一次，返回在线信息（离线返回 null）。 */
  async probe(entry, { timeoutMs = 3000 } = {}) {
    const host = entry.host;
    const port = entry.port || DEFAULT_LAN_PORT;
    const key = `${host}:${port}`;
    if (this.probing.has(key)) return this.probing.get(key);
    const task = (async () => {
      try {
        const info = await hello({ state: this.state, host, port, timeoutMs });
        if (!info || info.ok === false) return null;
        return info;
      } catch (e) {
        this.log?.debug?.(`探测 ${key} 失败: ${e?.message || e}`);
        return null;
      } finally {
        this.probing.delete(key);
      }
    })();
    this.probing.set(key, task);
    return task;
  }

  async add({ name, address, note = '' } = {}) {
    const parsed = parseAddress(address);
    if (!parsed) throw new Error(`主机地址看不懂：${address}（示例：192.168.1.20 或 192.168.1.20:19390）`);
    const dup = this.saved.find((h) => h.host === parsed.host && (h.port || DEFAULT_LAN_PORT) === parsed.port);
    if (dup) throw new Error(`这台主机已经在列表里了：${describeHost(dup)}`);
    const info = await this.probe({ host: parsed.host, port: parsed.port });
    const entry = {
      id: randomId('h-'),
      name: clampText(String(name || '').trim() || (info && info.name) || parsed.host, 60),
      host: parsed.host,
      port: parsed.port,
      note: clampText(String(note || ''), 200),
      peerId: (info && info.id) || '',
      platform: (info && info.platform) || '',
      addedAt: nowIso(),
      lastSeenAt: info ? nowIso() : '',
      needsApproval: Boolean(info && info.needsApproval),
      online: Boolean(info),
    };
    this.saved.push(entry);
    this.save();
    return { entry, online: Boolean(info), info };
  }

  update(key, patch = {}) {
    const entry = this.find(key);
    if (!entry) throw new Error(`没有这台主机：${key}`);
    if (patch.name != null) entry.name = clampText(String(patch.name), 60) || entry.name;
    if (patch.note != null) entry.note = clampText(String(patch.note), 200);
    if (patch.address != null) {
      const parsed = parseAddress(patch.address);
      if (!parsed) throw new Error(`主机地址看不懂：${patch.address}`);
      entry.host = parsed.host;
      entry.port = parsed.port;
    }
    this.save();
    return entry;
  }

  remove(key) {
    const entry = this.find(key);
    if (!entry) throw new Error(`没有这台主机：${key}`);
    const idx = this.saved.indexOf(entry);
    if (idx >= 0) this.saved.splice(idx, 1);
    this.save();
    return entry;
  }

  /** 保存一台本次扫描到的主机（扫描结果一键入库）。 */
  adopt(hostOrAddress, name) {
    return this.add({ address: hostOrAddress, name });
  }

  /** 批量刷新在线状态，供面板与工具显示。 */
  async refresh({ timeoutMs = 2500 } = {}) {
    const results = await Promise.all(
      this.saved.map(async (h) => ({ h, info: await this.probe(h, { timeoutMs }) })),
    );
    for (const { h, info } of results) {
      h.online = Boolean(info);
      if (info) {
        h.lastSeenAt = nowIso();
        h.peerId = info.id || h.peerId;
        h.platform = info.platform || h.platform;
        if (!h.name && info.name) h.name = info.name;
      }
    }
    this.save();
    return results;
  }
}

export { DEFAULT_LAN_PORT };
