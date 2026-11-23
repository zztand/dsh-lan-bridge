import dgram from 'node:dgram';
import { localAddresses } from './util.js';

const PROBE = 'dsh-lan-bridge-probe';
const HELLO = 'dsh-lan-bridge-hello';
const STALE_MS = 10 * 60 * 1000;

export function createDiscovery({ port, identity, log }) {
  const peers = new Map();
  let responder = null;
  let prober = null;

  function remember(peer, host) {
    if (!peer?.id || peer.id === identity().id) return;
    const rec = {
      id: peer.id,
      name: peer.name || host,
      host,
      port: Number(peer.port) || 19390,
      platform: peer.platform || '',
      version: peer.version || '',
      busy: Number(peer.busy) || 0,
      lastSeen: Date.now(),
    };
    peers.set(rec.id, rec);
  }

  function list() {
    const now = Date.now();
    return [...peers.values()]
      .map((p) => ({ ...p, online: now - p.lastSeen < STALE_MS }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  function startResponder() {
    responder = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    responder.on('error', (err) => {
      log?.warn?.(`[discovery] responder error: ${err.message}`);
      try { responder.close(); } catch {}
      responder = null;
    });
    responder.on('message', (msg, rinfo) => {
      const text = msg.toString('utf8');
      if (!text.includes(PROBE)) return;
      try {
        const me = identity();
        const payload = JSON.stringify({ t: HELLO, peer: { ...me, host: rinfo.address } });
        responder.send(payload, rinfo.port, rinfo.address, () => {});
      } catch {}
    });
    responder.bind(port, () => {
      try { responder.setBroadcast(true); } catch {}
      log?.info?.(`[discovery] UDP 探针监听 ${port}`);
    });
  }

  function broadcastTargets() {
    const targets = new Set(['255.255.255.255']);
    for (const a of localAddresses()) {
      const ip = a.address.split('.').map(Number);
      const mask = (a.netmask || '255.255.255.0').split('.').map(Number);
      if (ip.length !== 4 || mask.length !== 4) continue;
      const b = ip.map((v, i) => (v & mask[i]) | (~mask[i] & 255));
      targets.add(b.join('.'));
    }
    return [...targets];
  }

  function probeOnce({ seconds = 2.5 } = {}) {
    return new Promise((resolve) => {
      if (prober) { try { prober.close(); } catch {} prober = null; }
      prober = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      const sock = prober;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { sock.close(); } catch {}
        if (prober === sock) prober = null;
        resolve(list());
      };
      sock.on('error', (err) => {
        log?.warn?.(`[discovery] prober error: ${err.message}`);
        finish();
      });
      sock.on('message', (msg, rinfo) => {
        try {
          const data = JSON.parse(msg.toString('utf8'));
          if (data.t !== HELLO || !data.peer) return;
          remember(data.peer, rinfo.address);
        } catch {}
      });
      const timer = setTimeout(finish, Math.max(400, seconds * 1000));
      sock.bind(0, () => {
        try { sock.setBroadcast(true); } catch {}
        const payload = Buffer.from(JSON.stringify({ t: PROBE, peer: identity() }));
        for (const addr of broadcastTargets()) {
          sock.send(payload, port, addr, () => {});
        }
        // 本机回环：让"派给自己"这种测试也能发现
        sock.send(payload, port, '127.0.0.1', () => {});
      });
    });
  }

  function probeDirect(host, { timeoutMs = 1500 } = {}) {
    return new Promise((resolve) => {
      const sock = dgram.createSocket('udp4');
      let done = false;
      const finish = (peer) => {
        if (done) return;
        done = true;
        try { sock.close(); } catch {}
        resolve(peer || null);
      };
      sock.on('message', (msg, rinfo) => {
        try {
          const data = JSON.parse(msg.toString('utf8'));
          if (data.t === HELLO && data.peer) {
            remember(data.peer, rinfo.address);
            finish({ ...data.peer, host: rinfo.address });
          }
        } catch {}
      });
      sock.on('error', () => finish(null));
      const timer = setTimeout(() => finish(null), timeoutMs);
      sock.bind(0, () => {
        const payload = Buffer.from(JSON.stringify({ t: PROBE, peer: identity() }));
        sock.send(payload, port, host, () => {});
      });
      sock.unref?.();
      void timer;
    });
  }

  function stop() {
    for (const s of [responder, prober]) {
      if (!s) continue;
      try { s.close(); } catch {}
    }
    responder = null;
    prober = null;
  }

  return { startResponder, probeOnce, probeDirect, list, remember, stop };
}
