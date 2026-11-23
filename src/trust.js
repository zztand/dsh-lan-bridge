import crypto from 'node:crypto';
import { randomId, nowIso } from './util.js';

export const SECURITY_MODES = ['approve', 'code', 'open'];

export const SECURITY_TITLES = {
  approve: '需要我确认（默认，最安全）',
  code: '配对码（把 6 位数字给对方）',
  open: '完全放行（同一局域网谁都能派活，危险）',
};

function newCode() {
  return String(crypto.randomInt(100000, 1000000));
}

function newToken() {
  return crypto.randomBytes(24).toString('hex');
}

/**
 * 本机的「谁可以让我干活」账本。
 *
 * 三种模式：
 *  - approve：默认。陌生电脑第一次派活会挂起，必须本机使用者在面板上点「允许」，之后发一张令牌给它。
 *  - code：把面板上的 6 位配对码告诉对方，对方带着它就能派活（团队里临时用比较省事）。
 *  - open：旧行为，同一局域网内任何装了本插件的机器都能派活。仅在你完全信任这个网段时用。
 *
 * 任何模式下 state.secret 仍然可以作为「共享口令」通关，方便老配置继续用。
 */
export class TrustBook {
  constructor({ state, save, log }) {
    this.state = state;
    this.save = save;
    this.log = log;
    this.pending = new Map();
  }

  get mode() {
    const m = String(this.state.settings?.security || 'approve');
    return SECURITY_MODES.includes(m) ? m : 'approve';
  }

  setMode(mode) {
    const m = String(mode || '').trim();
    if (!SECURITY_MODES.includes(m)) throw new Error(`不认识的模式「${mode}」，只能是 ${SECURITY_MODES.join(' / ')}`);
    this.state.settings.security = m;
    this.save?.();
    this.log?.info?.(`安全模式改为：${SECURITY_TITLES[m]}`);
    return this.view();
  }

  get pairCode() {
    if (!this.state.pairCode) {
      this.state.pairCode = newCode();
      this.save?.();
    }
    return String(this.state.pairCode);
  }

  rotatePairCode() {
    this.state.pairCode = newCode();
    this.save?.();
    return this.state.pairCode;
  }

  get trusted() {
    if (!Array.isArray(this.state.trusted)) this.state.trusted = [];
    return this.state.trusted;
  }

  findTrusted(idOrAddr) {
    const key = String(idOrAddr || '');
    return this.trusted.find((t) => t.id === key || t.addr === key || t.name === key) || null;
  }

  removeTrusted(idOrAddr) {
    const entry = this.findTrusted(idOrAddr);
    if (!entry) throw new Error(`没有这条授权：${idOrAddr}`);
    this.state.trusted = this.trusted.filter((t) => t !== entry);
    this.save?.();
    return { ok: true, name: entry.name };
  }

  /**
   * 入站请求是否放行。
   * @returns {{ok:true,mode:string,peer:object}|{ok:false,status:number,body:object}}
   */
  check({ peer, addr, headers }) {
    const mode = this.mode;
    const h = headers || {};
    const shared = String(this.state.secret || '');
    const givenSecret = String(h['x-dsh-lan-secret'] || '');

    // 共享口令（如果本机设了）在任何模式下都必须对上——否则「完全放行」会把口令架空。
    if (shared && givenSecret !== shared) {
      return {
        ok: false,
        status: 401,
        body: {
          ok: false,
          code: 'BAD_SECRET',
          error: '共享口令不匹配（两台机器要填同一个 secret）。',
        },
      };
    }

    if (mode === 'open') return { ok: true, mode, peer };

    if (mode === 'code') {
      const code = String(h['x-dsh-lan-code'] || '').trim();
      if (code && code === this.pairCode) return { ok: true, mode, peer };
      if (shared && givenSecret === shared) return { ok: true, mode, peer };
      return {
        ok: false,
        status: 401,
        body: {
          ok: false,
          code: 'BAD_CODE',
          error: '配对码不正确：请在派活的机器上填写本机面板显示的那 6 位数字（或两台机器填同一个共享口令）。',
        },
      };
    }

    // approve
    const token = String(h['x-dsh-lan-token'] || '');
    if (token) {
      const entry = this.trusted.find((t) => t.token === token);
      if (entry && (!peer?.id || !entry.id || entry.id === peer.id)) {
        entry.lastSeenAt = nowIso();
        if (peer?.name) entry.name = peer.name;
        this.save?.();
        return { ok: true, mode, peer: { ...peer, name: peer?.name || entry.name } };
      }
    }
    if (shared && givenSecret === shared) return { ok: true, mode, peer };

    const request = this.rememberPending({ peer, addr });
    this.log?.warn?.(`拒绝未授权主机 ${request.name || addr}（${addr}）派活，已挂起等待本机确认`);
    return {
      ok: false,
      status: 403,
      body: {
        ok: false,
        code: 'NEED_APPROVAL',
        requestId: request.id,
        requester: request.name || addr,
        error:
          `这台电脑还没授权「${request.name || addr}」派活。` +
          '需要在本机 DSH 左侧栏「局域网派活 → 主机 → 安全」里点一次「允许」，' +
          '或者把本机显示的 6 位配对码告诉对方。',
      },
    };
  }

  rememberPending({ peer, addr }) {
    const key = peer?.id || `addr:${addr}`;
    // 复用窗口：还在等确认的请求，或刚批准但对方还没来取令牌的那一条。
    // 这样一台机器连续几次被拒不会在面板里刷出一堆重复的「请求授权」，对方也不会因为
    // 错过一次批准就一直卡到超时。
    let req = [...this.pending.values()].find(
      (r) => r.key === key && (r.status === 'pending' || (r.status === 'approved' && !r.claimed)),
    );
    if (!req) {
      req = {
        id: randomId('r-'),
        key,
        peerId: peer?.id || '',
        name: peer?.name || '',
        addr,
        at: nowIso(),
        lastAt: nowIso(),
        count: 0,
        status: 'pending',
        token: '',
      };
      this.pending.set(req.id, req);
    }
    req.count += 1;
    req.lastAt = nowIso();
    if (peer?.name) req.name = peer.name;
    return req;
  }

  listPending() {
    return [...this.pending.values()]
      .filter((r) => r.status === 'pending')
      .sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt)))
      .map((r) => ({ id: r.id, name: r.name || r.addr, addr: r.addr, peerId: r.peerId, at: r.lastAt, count: r.count }));
  }

  approve(requestId) {
    const req = this.pending.get(String(requestId || ''));
    if (!req) throw new Error('这个请求已经失效了，让对方再派一次活即可。');
    // 同一台机器重复请求时只保留一条授权，避免 trusted 里堆一串同名条目。
    this.state.trusted = this.trusted.filter((t) => !(t.addr === req.addr && (!req.peerId || !t.id || t.id === req.peerId)));
    const token = newToken();
    const entry = {
      id: req.peerId || req.addr,
      name: req.name || req.addr,
      addr: req.addr,
      token,
      addedAt: nowIso(),
      lastSeenAt: nowIso(),
    };
    this.trusted.push(entry);
    this.save?.();
    req.status = 'approved';
    req.token = token;
    this.log?.info?.(`已允许 ${entry.name}（${entry.addr}）派活`);
    return { ok: true, name: entry.name, addr: entry.addr };
  }

  reject(requestId) {
    const req = this.pending.get(String(requestId || ''));
    if (!req) throw new Error('这个请求已经失效了。');
    req.status = 'rejected';
    this.log?.info?.(`已拒绝 ${req.name || req.addr}（${req.addr}）的派活请求`);
    return { ok: true, name: req.name || req.addr };
  }

  /** 派活的那台机器轮询：拿到批准后的令牌（只回给同一个 IP + 同一个 peer id）。 */
  status(requestId, { peer, addr }) {
    const req = this.pending.get(String(requestId || ''));
    if (!req) return { ok: false, status: 'expired', error: '请求已过期，请重新派活。' };
    const samePeer = !req.peerId || !peer?.id || req.peerId === peer.id;
    const sameAddr = !req.addr || !addr || req.addr === addr;
    if (!samePeer || !sameAddr) return { ok: false, status: 'denied', error: '这条授权请求不是发给你的。' };
    if (req.status === 'approved') {
      req.claimed = true;
      return { ok: true, status: 'approved', token: req.token };
    }
    if (req.status === 'rejected') return { ok: true, status: 'rejected', error: '对方拒绝了这台电脑的派活请求。' };
    return { ok: true, status: 'pending' };
  }

  view() {
    return {
      mode: this.mode,
      modeTitle: SECURITY_TITLES[this.mode],
      pairCode: this.pairCode,
      showCode: this.mode === 'code',
      pending: this.listPending(),
      trusted: this.trusted.map((t) => ({ id: t.id, name: t.name, addr: t.addr, addedAt: t.addedAt, lastSeenAt: t.lastSeenAt })),
      hasSecret: Boolean(this.state.secret),
    };
  }
}
