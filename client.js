/**
 * dsh-lan-bridge 的客户端部分：DSH 左侧栏「局域网派活」面板。
 * 只做两件事：在左侧栏加一个图标、在中央区渲染管理面板。
 * 数据全部走同源相对路径 /dsh-lan/*（由 host 侧挂在 DSH 自己的 web 服务上）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-lan-bridge',
  factory(require) {
    const React = require('react');
    const el = React.createElement;
    const { useState, useEffect, useRef, useCallback, useMemo } = React;

    const API = '/dsh-lan';
    const POLL_MS = 1200;

    // 浏览器端的槽位上下文：面板里要用它把「进度」直接切到前台。
    let clientCtx = null;

    // ── 小工具 ──────────────────────────────────────────────────────────
    function fmtBytes(n) {
      const v = Number(n) || 0;
      if (v < 1024) return `${v} B`;
      const units = ['KB', 'MB', 'GB', 'TB'];
      let x = v / 1024;
      let i = 0;
      while (x >= 1024 && i < units.length - 1) { x /= 1024; i += 1; }
      return `${x >= 100 ? Math.round(x) : x.toFixed(1)} ${units[i]}`;
    }

    function fmtDuration(sec) {
      const s = Math.max(0, Math.round(Number(sec) || 0));
      if (s < 60) return `${s} 秒`;
      const m = Math.floor(s / 60);
      if (m < 60) return `${m} 分 ${s % 60} 秒`;
      const hh = Math.floor(m / 60);
      return `${hh} 小时 ${m % 60} 分`;
    }

    function timeText(iso) {
      if (!iso) return '';
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return '';
      const now = Date.now();
      const diff = (now - d.getTime()) / 1000;
      if (diff < 60) return '刚刚';
      if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
      if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
      return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    }

    const STATE_TEXT = {
      preparing: '准备中',
      running: '远端执行中',
      done: '已完成',
      error: '失败',
      timeout: '超时',
      canceled: '已取消',
      interrupted: '上次中断',
    };

    const STATE_COLOR = {
      preparing: '#8a8f98',
      running: '#3d8bfd',
      done: '#2ea043',
      error: '#d9534f',
      timeout: '#c78f2b',
      canceled: '#8a8f98',
      interrupted: '#d29922',
    };

    async function apiGet(path) {
      const res = await fetch(`${API}/${path}`, { headers: { 'x-dsh-lan-ui': '1' } });
      const text = await res.text();
      let body = null;
      try { body = text ? JSON.parse(text) : null; } catch { throw new Error(`接口返回了非 JSON（${res.status}）：${text.slice(0, 120)}`); }
      if (!res.ok) throw new Error((body && body.error) || `请求失败 ${res.status}`);
      return body;
    }

    async function apiPost(path, payload) {
      const res = await fetch(`${API}/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-dsh-lan-ui': '1' },
        body: JSON.stringify(payload || {}),
      });
      const text = await res.text();
      let body = null;
      try { body = text ? JSON.parse(text) : null; } catch { throw new Error(`接口返回了非 JSON（${res.status}）：${text.slice(0, 120)}`); }
      if (!res.ok) throw new Error((body && body.error) || `请求失败 ${res.status}`);
      return body;
    }

    function uploadFile(file, onProgress) {
      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `${API}/upload?name=${encodeURIComponent(file.name)}`);
        xhr.setRequestHeader('x-dsh-lan-ui', '1');
        xhr.setRequestHeader('content-type', 'application/octet-stream');
        xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total); };
        xhr.onload = () => {
          let body = null;
          try { body = xhr.responseText ? JSON.parse(xhr.responseText) : null; } catch { return reject(new Error('上传返回了非 JSON')); }
          if (xhr.status >= 200 && xhr.status < 300 && body && body.ok) return resolve(body);
          reject(new Error((body && body.error) || `上传失败 ${xhr.status}`));
        };
        xhr.onerror = () => reject(new Error('上传中断（网络或服务异常）'));
        xhr.send(file);
      });
    }

    // ── 样式 ────────────────────────────────────────────────────────────
    const CSS = `
      .lanb { display: flex; flex-direction: column; height: 100%; min-height: 0; font-size: 13px; color: var(--dsw-alias-label-primary, inherit); }
      .lanb-head { display: flex; align-items: center; gap: 10px; padding: 12px 16px; border-bottom: 1px solid var(--dsw-alias-separator, rgba(127,127,127,.25)); flex-wrap: wrap; }
      .lanb-title { font-weight: 600; font-size: 14px; }
      .lanb-sub { opacity: .6; font-size: 12px; }
      .lanb-dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
      .lanb-subtabs { display: flex; gap: 6px; margin: 10px 0 12px; }
      .lanb-subtab { padding: 6px 12px; border-radius: 8px; font-size: 12.5px; cursor: pointer; border: 1px solid rgba(140,140,160,.28); color: inherit; opacity: .75; }
      .lanb-subtab[data-active="1"] { opacity: 1; font-weight: 600; border-color: rgba(120,170,255,.75); background: rgba(120,170,255,.12); }
      .lanb-tabs { display: flex; gap: 4px; padding: 8px 16px 0; }
      .lanb-tab { padding: 6px 12px; border-radius: 8px 8px 0 0; cursor: pointer; border: 1px solid transparent; border-bottom: none; opacity: .7; }
      .lanb-tab[data-active="1"] { opacity: 1; font-weight: 600; background: var(--dsw-alias-bg-elevated, rgba(127,127,127,.12)); border-color: var(--dsw-alias-separator, rgba(127,127,127,.25)); }
      .lanb-body { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 14px 16px 28px; }
      .lanb-card { border: 1px solid var(--dsw-alias-separator, rgba(127,127,127,.25)); border-radius: 10px; padding: 12px; margin-bottom: 10px; background: var(--dsw-alias-bg-elevated, rgba(127,127,127,.06)); }
      .lanb-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .lanb-grow { flex: 1 1 auto; min-width: 0; }
      .lanb-btn { padding: 5px 12px; border-radius: 8px; border: 1px solid var(--dsw-alias-separator, rgba(127,127,127,.35)); background: transparent; color: inherit; cursor: pointer; font-size: 12px; }
      .lanb-btn:hover { background: rgba(127,127,127,.14); }
      .lanb-btn[disabled] { opacity: .45; cursor: not-allowed; }
      .lanb-btn-primary { background: #3d8bfd; border-color: #3d8bfd; color: #fff; font-weight: 600; }
      .lanb-btn-primary:hover { background: #2f7ae5; }
      .lanb-btn-danger { color: #d9534f; border-color: rgba(217,83,79,.5); }
      .lanb-input, .lanb-textarea, .lanb-select { width: 100%; box-sizing: border-box; padding: 7px 10px; border-radius: 8px; border: 1px solid var(--dsw-alias-separator, rgba(127,127,127,.35)); background: var(--dsw-alias-bg-base, transparent); color: inherit; font-size: 13px; font-family: inherit; }
      .lanb-textarea { min-height: 96px; resize: vertical; line-height: 1.5; }
      .lanb-label { font-size: 12px; opacity: .7; margin: 10px 0 4px; }
      .lanb-bar { position: relative; height: 6px; border-radius: 999px; background: rgba(127,127,127,.22); overflow: hidden; }
      .lanb-bar > i { position: absolute; inset: 0 auto 0 0; background: #3d8bfd; border-radius: 999px; transition: width .25s ease; }
 .lanb-bar-indet > i { width: 40% !important; animation: lanb-slide 1.1s ease-in-out infinite; }
 @keyframes lanb-slide { 0% { left: -40%; } 100% { left: 100%; } }
      .lanb-live { margin-top: 8px; padding: 8px 10px; border-radius: 8px; background: rgba(127,127,127,.08); font-size: 12px; line-height: 1.6; max-height: 150px; overflow: auto; }
      .lanb-live-row { display: flex; gap: 8px; align-items: baseline; }
      .lanb-live-kind { flex: 0 0 auto; font-size: 10px; padding: 0 6px; border-radius: 999px; border: 1px solid currentColor; opacity: .8; }
      .lanb-live-kind[data-kind="tool"] { color: #2f81f7; }
      .lanb-live-kind[data-kind="assistant"] { color: #2ea043; }
      .lanb-live-time { flex: 0 0 auto; opacity: .5; font-variant-numeric: tabular-nums; }
      .lanb-live-text { flex: 1 1 auto; word-break: break-word; opacity: .9; }
      .lanb-bar[data-state="done"] > i { background: #2ea043; }
      .lanb-bar[data-state="error"] > i { background: #d9534f; }
      .lanb-badge { font-size: 11px; padding: 2px 8px; border-radius: 999px; border: 1px solid currentColor; }
      .lanb-chips { display: flex; flex-wrap: wrap; gap: 6px; }
      .lanb-chip { font: inherit; font-size: 12px; padding: 4px 10px; border-radius: 999px; cursor: pointer;
        background: rgba(255,255,255,.04); color: inherit; border: 1px solid rgba(255,255,255,.14); }
      .lanb-chip:hover { border-color: #4c8dff; }
      .lanb-chip-on { background: rgba(76,141,255,.18); border-color: #4c8dff; color: #8fb8ff; }
      .lanb-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; opacity: .75; word-break: break-all; }
      .lanb-answer { white-space: pre-wrap; line-height: 1.55; font-size: 12px; max-height: 190px; overflow: auto; margin-top: 8px; padding: 8px; border-radius: 8px; background: rgba(127,127,127,.1); }
      .lanb-hint { font-size: 12px; opacity: .65; line-height: 1.6; }
  .lanb-warn { font-size: 12px; line-height: 1.6; color: #d29922; word-break: break-all; }
      .lanb-drop { padding: 8px; border-radius: 10px; border: 1px dashed var(--dsw-alias-separator, rgba(127,127,127,.35)); transition: border-color .15s, background .15s; }
      .lanb-drop-active { border-color: var(--dsw-alias-accent, #2f81f7); background: rgba(47,129,247,.08); }
      .lanb-msg { margin: 8px 0; padding: 8px 10px; border-radius: 8px; font-size: 12px; line-height: 1.5; }
      .lanb-msg[data-kind="ok"] { background: rgba(46,160,67,.14); color: #2ea043; }
      .lanb-msg[data-kind="err"] { background: rgba(217,83,79,.14); color: #d9534f; }
      .lanb-empty { text-align: center; padding: 28px 10px; opacity: .55; font-size: 12px; line-height: 1.7; }

      /* 对话标签页「远程任务」：和「对话/轨迹/上下文/编队」并排的一个视图 */
      .lanb-view-empty { max-width: 560px; margin: 56px auto; text-align: center; line-height: 1.9; }
      .lanb-view-empty-title { font-size: 15px; font-weight: 600; opacity: .85; margin-bottom: 8px; }
      .lanb-view-card { border: 1px solid var(--dsw-alias-separator, rgba(127,127,127,.25)); border-radius: 10px; padding: 12px 14px; margin-bottom: 10px; background: var(--dsw-alias-bg-elevated, rgba(127,127,127,.06)); }
      .lanb-view-card[data-active="1"] { border-color: rgba(61,139,253,.45); }
      .lanb-view-name { font-weight: 600; font-size: 13px; word-break: break-all; }
      .lanb-view-meta { font-size: 11.5px; opacity: .62; margin-top: 4px; word-break: break-all; }
      .lanb-view-live { margin-top: 8px; padding: 8px 10px; border-radius: 8px; background: rgba(127,127,127,.08); font-size: 12px; line-height: 1.6; max-height: 128px; overflow: auto; }

      /* ── 对话里的「远程任务」看板 ─────────────────────────────────────── */
      .lanb-rt { padding: 14px 18px 24px; width: 100%; max-width: 980px; margin: 0 auto; box-sizing: border-box;
        min-width: 0; align-self: stretch; flex: 1 1 auto; }
      .lanb-rt-top { display: flex; align-items: baseline; gap: 10px; margin-bottom: 14px; padding-bottom: 10px;
        border-bottom: 1px solid var(--dsw-alias-separator, rgba(127,127,127,.18)); }
      .lanb-rt-h { font-size: 15px; font-weight: 600; letter-spacing: .2px; }
      .lanb-rt-sub { font-size: 12px; opacity: .55; }
      .lanb-rt-grow { flex: 1 1 auto; }
      .lanb-rt-tiles { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; margin-bottom: 14px; }
      .lanb-rt-tile { border: 1px solid var(--dsw-alias-separator, rgba(127,127,127,.22)); border-radius: 10px;
        padding: 10px 12px; background: var(--dsw-alias-bg-elevated, rgba(127,127,127,.05)); }
      .lanb-rt-tile-n { font-size: 20px; font-weight: 650; line-height: 1.2; font-variant-numeric: tabular-nums; }
      .lanb-rt-tile-k { font-size: 11.5px; opacity: .55; margin-top: 2px; }
      .lanb-rt-tile[data-tone="run"] .lanb-rt-tile-n { color: #3d8bfd; }
      .lanb-rt-tile[data-tone="ok"] .lanb-rt-tile-n { color: #2ea043; }
      .lanb-rt-tile[data-tone="bad"] .lanb-rt-tile-n { color: #d9534f; }
      .lanb-rt-filters { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-bottom: 14px; }
      .lanb-rt-chip { font: inherit; font-size: 12px; padding: 4px 12px; border-radius: 999px; cursor: pointer;
        background: transparent; color: inherit; border: 1px solid var(--dsw-alias-separator, rgba(127,127,127,.28)); opacity: .75; }
      .lanb-rt-chip:hover { opacity: 1; }
      .lanb-rt-chip[data-on="1"] { background: rgba(61,139,253,.16); border-color: rgba(61,139,253,.55); color: #6ba1ff; opacity: 1; }
      .lanb-rt-batch { margin: 18px 0 8px; padding-bottom: 6px; border-bottom: 1px dashed var(--dsw-alias-separator, rgba(127,127,127,.25)); }
      .lanb-rt-batch-row { display: flex; align-items: center; gap: 8px; }
      .lanb-rt-batch-t { font-size: 12.5px; font-weight: 600; }
      .lanb-rt-batch-s { font-size: 11.5px; opacity: .55; }
      .lanb-rt-card2 { position: relative; border: 1px solid var(--dsw-alias-separator, rgba(127,127,127,.22)); border-radius: 10px;
        padding: 12px 14px 12px 16px; margin-bottom: 10px; overflow: hidden;
        background: var(--dsw-alias-bg-elevated, rgba(127,127,127,.045)); }
      .lanb-rt-card2::before { content: ""; position: absolute; left: 0; top: 0; bottom: 0; width: 3px; background: rgba(127,127,127,.35); }
      .lanb-rt-card2[data-tone="run"]::before { background: #3d8bfd; }
      .lanb-rt-card2[data-tone="ok"]::before { background: #2ea043; }
      .lanb-rt-card2[data-tone="bad"]::before { background: #d9534f; }
      .lanb-rt-card2[data-tone="warn"]::before { background: #d29922; }
      .lanb-rt-hd { display: flex; align-items: center; gap: 8px; }
      .lanb-rt-name { font-size: 13px; font-weight: 600; word-break: break-all; }
      .lanb-rt-pill { font-size: 11px; padding: 1px 8px; border-radius: 999px; border: 1px solid currentColor; white-space: nowrap; }
      .lanb-rt-dot { width: 7px; height: 7px; border-radius: 50%; background: #3d8bfd; animation: lanb-pulse 1.4s ease-in-out infinite; }
      @keyframes lanb-pulse { 0%,100% { opacity: .30; } 50% { opacity: 1; } }
      .lanb-rt-host { font-size: 11.5px; opacity: .6; padding: 1px 7px; border-radius: 6px; background: rgba(127,127,127,.14); white-space: nowrap; }
      .lanb-rt-phase { font-size: 12px; margin-top: 6px; opacity: .8; }
      .lanb-rt-bar2 { height: 6px; border-radius: 999px; background: rgba(127,127,127,.20); overflow: hidden; margin-top: 8px; }
      .lanb-rt-bar2 > i { display: block; height: 100%; border-radius: 999px; background: linear-gradient(90deg,#3d8bfd,#6ba1ff);
        transition: width .35s ease; }
      .lanb-rt-bar2[data-tone="ok"] > i { background: linear-gradient(90deg,#2ea043,#4ac463); }
      .lanb-rt-bar2[data-tone="bad"] > i { background: #d9534f; }
      .lanb-rt-bar2[data-indet="1"] > i { width: 40% !important; animation: lanb-slide 1.15s ease-in-out infinite; }
      .lanb-rt-facts { display: flex; flex-wrap: wrap; gap: 4px 14px; font-size: 11.5px; opacity: .62; margin-top: 8px; }
      .lanb-rt-facts b { font-weight: 600; opacity: .9; font-variant-numeric: tabular-nums; }
      .lanb-rt-live { margin-top: 9px; padding: 7px 10px; border-radius: 8px; background: rgba(127,127,127,.09); font-size: 11.5px; line-height: 1.7; }
      .lanb-rt-live-row { display: flex; gap: 6px; }
      .lanb-rt-answer { margin-top: 9px; padding: 9px 11px; border-radius: 8px; background: rgba(46,160,67,.08);
        border: 1px solid rgba(46,160,67,.22); font-size: 12px; line-height: 1.7; white-space: pre-wrap;
        max-height: 190px; overflow: auto; word-break: break-word; }
      .lanb-rt-err { margin-top: 9px; padding: 8px 11px; border-radius: 8px; background: rgba(217,83,79,.09);
        border: 1px solid rgba(217,83,79,.25); font-size: 12px; line-height: 1.7; white-space: pre-wrap; word-break: break-word; }
      .lanb-rt-out { margin-top: 8px; font-size: 11px; opacity: .5; font-family: ui-monospace, Consolas, monospace; word-break: break-all; }
      .lanb-rt-acts { display: flex; gap: 6px; margin-left: auto; flex: 0 0 auto; }
      .lanb-rt-empty { display: flex; flex-direction: column; align-items: center; text-align: center; gap: 10px;
        padding: 44px 20px 38px; }
      .lanb-rt-empty-art { color: #3d8bfd; opacity: .85; }
      .lanb-rt-empty-t { font-size: 17px; font-weight: 600; }
      .lanb-rt-empty-s { font-size: 13px; opacity: .68; max-width: 580px; line-height: 1.75; }
      .lanb-rt-steps { display: grid; grid-template-columns: repeat(auto-fit, minmax(212px, 1fr)); gap: 10px;
        width: 100%; max-width: 780px; margin-top: 10px; }
      .lanb-rt-step { display: flex; gap: 9px; text-align: left; padding: 12px 13px; border-radius: 12px;
        border: 1px solid var(--dsw-alias-separator, rgba(127,127,127,.22));
        background: var(--dsw-alias-bg-elevated, rgba(127,127,127,.05)); }
      .lanb-rt-step-n { flex: 0 0 auto; width: 20px; height: 20px; border-radius: 50%; background: #3d8bfd;
        color: #fff; font-size: 12px; line-height: 20px; text-align: center; font-weight: 600; }
      .lanb-rt-step-t { font-size: 12.5px; line-height: 1.65; opacity: .82; }
      .lanb-rt-step-t b { display: block; font-size: 13px; opacity: 1; margin-bottom: 2px; }
      .lanb-rt-empty-acts { display: flex; gap: 8px; margin-top: 14px; flex-wrap: wrap; justify-content: center; }
      .lanb-rt-empty .lanb-btn-primary { background: #3d8bfd; border-color: #3d8bfd; color: #fff; }
    `;

    const STYLE_ID = 'dsh-lan-bridge-style';

    // ── 侧栏图标 ────────────────────────────────────────────────────────
    function Icon(props) {
      const size = typeof props?.size === 'number' ? props.size : 20;
      return el(
        'svg',
        { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        el('rect', { x: 2.5, y: 4, width: 7.5, height: 7, rx: 1.4 }),
        el('rect', { x: 14, y: 13, width: 7.5, height: 7, rx: 1.4 }),
        el('path', { d: 'M10.5 7.5h2.2a2.3 2.3 0 0 1 2.3 2.3v3.2' }),
        el('path', { d: 'M13.6 15.4l1.4-1.4 1.4 1.4' }),
      );
    }

    // ── 出错的兜底：面板崩了要看得见原因，而不是一片空白 ────────────────
    class PanelBoundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { error: null };
      }

      static getDerivedStateFromError(error) {
        return { error };
      }

      componentDidCatch(error, info) {
        try {
          window.__lanbLastError = {
            message: error && error.message ? error.message : String(error),
            stack: error && error.stack ? error.stack : '',
            componentStack: info && info.componentStack ? info.componentStack : '',
            at: new Date().toISOString(),
          };
          console.error('[dsh-lan-bridge] 面板渲染出错', error, info);
        } catch {}
      }

      render() {
        const err = this.state.error;
        if (!err) return this.props.children;
        const text = err && err.message ? err.message : String(err);
        return el('div', { className: 'lanb', style: { padding: 18 } },
          el('div', { className: 'lanb-title' }, '局域网派活面板出错了'),
          el('div', { className: 'lanb-msg', 'data-kind': 'err', style: { marginTop: 10, whiteSpace: 'pre-wrap', fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 12 } }, text),
          el('div', { className: 'lanb-hint', style: { marginTop: 10 } },
            '把这个错误发给我就能修。也可以先刷新页面（Ctrl+Shift+R）；在浏览器控制台执行 copy(window.__lanbLastError.stack) 可以复制完整堆栈。'),
          el('div', { className: 'lanb-row', style: { marginTop: 12 } },
            el('button', {
              className: 'lanb-btn lanb-btn-primary',
              onClick: () => { this.setState({ error: null }); },
            }, '重试渲染'),
            el('button', {
              className: 'lanb-btn',
              onClick: () => { try { window.location.reload(); } catch {} },
            }, '刷新页面'),
          ),
        );
      }
    }

    // ── 面板 ────────────────────────────────────────────────────────────
    function Panel() {
      const [tab, setTab] = useState('dispatch');
      const [state, setState] = useState(null);
      const [error, setError] = useState('');
      const [message, setMessage] = useState(null);
      const [busy, setBusy] = useState(false);
      const [uploadPct, setUploadPct] = useState(0);
      const [openAnswer, setOpenAnswer] = useState({});
      // 任务卡片：默认「正在跑」展开、其它收起，点标题可以自己翻。
      const [expanded, setExpanded] = useState({});
      // 主机页分两半：本机当主控（派活出去）/ 本机当被控（别人派给我）。
      const [roleTab, setRoleTab] = useState('master');
      const [workDirDraft, setWorkDirDraft] = useState(null);
      const [progressDraft, setProgressDraft] = useState(null);
      const mounted = useRef(true);

      const [form, setForm] = useState({ target: '', prompt: '', label: '', timeoutMinutes: 30, paths: '' });
      // 并行派活：勾了几台就同时发给几台（同一个任务一起开工）。
      const [fanoutHosts, setFanoutHosts] = useState([]);
      const [pickedFiles, setPickedFiles] = useState([]);
      const [dragging, setDragging] = useState(false);
      const fileRef = useRef(null);
      const [newHost, setNewHost] = useState({ name: '', address: '', note: '', code: '' });
      const [cfg, setCfg] = useState({ name: '', secret: '', agentPreset: '' });

      const refresh = useCallback(async () => {
        try {
          const s = await apiGet('state');
          if (!mounted.current) return;
          setState(s);
          setError('');
          setCfg((prev) => ({ name: prev.name || (s.self && s.self.name) || '', secret: prev.secret, agentPreset: prev.agentPreset || (s.settings && s.settings.agentPreset) || '' }));
        } catch (e) {
          if (!mounted.current) return;
          setError(e.message || String(e));
        }
      }, []);

      useEffect(() => {
        mounted.current = true;
        refresh();
        const timer = setInterval(refresh, POLL_MS);
        return () => { mounted.current = false; clearInterval(timer); };
      }, [refresh]);

      const hosts = useMemo(() => (state && Array.isArray(state.hosts) ? state.hosts : []), [state]);
      const jobs = useMemo(() => (state && Array.isArray(state.jobs) ? state.jobs : []), [state]);
      const savedHosts = useMemo(() => hosts.filter((x) => x.saved), [hosts]);
      const onlineHosts = useMemo(() => hosts.filter((x) => x.online), [hosts]);
      // 所有 hook 都集中在函数开头：React 要求每次渲染的 hook 顺序完全一致，
      // 放在渲染体中间（哪怕是本文件历史上那个位置）迟早会踩坑。
      const hiddenHosts = useMemo(() => (state && Array.isArray(state.hiddenHosts) ? state.hiddenHosts : []), [state]);

      // 新任务一开跑就把「进度」切到前台：从对话里派活也能立刻看到进度条。
      const seenJobs = useRef({});
      useEffect(() => {
        const live = jobs.filter((j) => j.state === 'running' || j.state === 'preparing');
        const fresh = live.find((j) => !seenJobs.current[j.id]);
        for (const j of live) seenJobs.current[j.id] = true;
        if (!fresh) return;
        if (state && state.settings && state.settings.autoFocusPanel === false) return;
        try { clientCtx?.layout?.selectPanel?.('lan-bridge'); } catch {}
      }, [jobs]);

      useEffect(() => {
        if (form.target) return;
        const first = savedHosts.find((x) => x.online) || savedHosts[0] || hosts[0];
        if (first) setForm((f) => ({ ...f, target: first.id || `${first.host}:${first.port}` }));
      }, [hosts, savedHosts, form.target]);

      const flash = (kind, text) => {
        setMessage({ kind, text });
        setTimeout(() => setMessage((m) => (m && m.text === text ? null : m)), 9000);
      };

      const targetOf = (key) => hosts.find((x) => (x.id && x.id === key) || `${x.host}:${x.port}` === key || x.host === key) || null;

      async function doDispatch() {
        const target = targetOf(form.target);
        if (!target && !form.target && !fanoutHosts.length) return flash('err', '先选一台目标主机。');
        if (!form.prompt.trim()) return flash('err', '写一下要对方干什么（提示词不能为空）。');
        setBusy(true);
        setUploadPct(0);
        try {
          const paths = [];
          const files = pickedFiles;
          for (let i = 0; i < files.length; i += 1) {
            const r = await uploadFile(files[i], (p) => setUploadPct(Math.round(((i + p) / files.length) * 100)));
            paths.push(r.path);
          }
          setUploadPct(0);
          // 直接粘的路径（文件或文件夹，多个用换行/分号分隔）由本机后端直接读，不走上传。
          const pasted = String(form.paths || '')
            .split(/[\r\n;；]+/)
            .map((s) => s.trim().replace(/^["']|["']$/g, ''))
            .filter(Boolean);
          const res = await apiPost('dispatch', {
            target: target ? `${target.host}:${target.port}` : form.target,
            targets: fanoutHosts.length >= 1 ? fanoutHosts : undefined,
            prompt: form.prompt,
            files: [...pasted, ...paths],
            label: form.label,
            timeoutMinutes: Number(form.timeoutMinutes) || 30,
          });
          flash('ok', res.message || '已派发。');
          setForm((f) => ({ ...f, prompt: '', label: '', paths: '' }));
          setPickedFiles([]);
          setFanoutHosts([]);
          if (fileRef.current) fileRef.current.value = '';
          setTab('jobs');
          refresh();
        } catch (e) {
          flash('err', e.message || String(e));
        } finally {
          setBusy(false);
          setUploadPct(0);
        }
      }

      async function act(path, payload, okText) {
        try {
          const r = await apiPost(path, payload);
          flash('ok', r.message || okText || '完成');
          refresh();
          return r;
        } catch (e) {
          flash('err', e.message || String(e));
          return null;
        }
      }

      async function saveConfig() {
        await act('config', {
          name: cfg.name || undefined,
          secret: cfg.secret === '' ? undefined : cfg.secret,
          agentPreset: cfg.agentPreset || undefined,
        }, '设置已保存');
        setCfg((c) => ({ ...c, secret: '' }));
      }


      const saveWorkDir = async (dir) => {
        await act('config', { workDir: typeof dir === 'string' ? dir : (workDirDraft || '') }, '工作文件夹已更新');
        setWorkDirDraft(null);
      };

      const saveProgress = async () => {
        const n = Number(progressDraft);
        await act('config', { progressIntervalSeconds: Number.isFinite(n) ? n : 60 }, '播报频率已保存');
        setProgressDraft(null);
      };

      // ── 顶部 ─────────────────────────────────────────────────────────
      const head = el('div', { className: 'lanb-head' },
        el('div', { className: 'lanb-grow' },
          el('div', { className: 'lanb-title' }, '局域网派活'),
          el('div', { className: 'lanb-sub' },
            state
              ? `本机 ${state.self.name} · 端口 ${state.self.port} · ${savedHosts.length} 台工作主机（${onlineHosts.length} 台在线）`
              : error ? '未连接到本机插件服务' : '正在读取状态…',
          ),
        ),
        el('button', { className: 'lanb-btn', onClick: () => refresh() }, '刷新'),
      );

      const tabs = el('div', { className: 'lanb-tabs' },
        ...[['dispatch', `派活${jobs.filter((j) => j.state === 'running' || j.state === 'preparing').length ? `（${jobs.filter((j) => ['running', 'preparing'].includes(j.state)).length}）` : ''}`],
            ['jobs', `任务${jobs.length ? `（${jobs.length}）` : ''}`],
            ['hosts', `主机${hosts.length ? `（${hosts.length}）` : ''}`]].map(([key, label]) =>
          el('div', { key, className: 'lanb-tab', 'data-active': tab === key ? '1' : '0', onClick: () => setTab(key) }, label),
        ),
      );

      const banner = error
        ? el('div', { className: 'lanb-msg', 'data-kind': 'err' },
            `连接不上本机插件接口：${error}`,
            el('div', { className: 'lanb-hint', style: { marginTop: 6 } },
              '如果刚装好插件，请刷新页面（Ctrl+R）后再打开这个面板；仍然不行就看 %DSH_HOME%\\dsh-lan\\bridge.log。'),
          )
        : null;

      const msg = message ? el('div', { className: 'lanb-msg', 'data-kind': message.kind }, message.text) : null;

      const sec = (state && state.security) || { mode: 'approve', modeTitle: '', pairCode: '', pending: [], trusted: [] };
      const pendingList = Array.isArray(sec.pending) ? sec.pending : [];
      const trustedList = Array.isArray(sec.trusted) ? sec.trusted : [];

      const pendingBanner = pendingList.length
        ? el('div', {
            className: 'lanb-msg',
            'data-kind': 'warn',
            style: { cursor: 'pointer' },
            onClick: () => setTab('hosts'),
          }, `🔔 有 ${pendingList.length} 台电脑请求让本机干活：${pendingList.map((r) => r.name || r.addr).join('、')} —— 点这里去「主机 → 安全」点「允许」。`)
        : null;

      // ── 派活页 ───────────────────────────────────────────────────────
      const dispatchTab = el('div', null,
        el('div', { className: 'lanb-hint', style: { marginBottom: 10 } },
          '不想在这儿填也行：直接在对话里说「把这个任务派给 XX 电脑」，我会自己认出要带的文件并传过去，进度会出现在这个面板里。'),
        el('div', { className: 'lanb-card' },
          el('div', { className: 'lanb-label', style: { marginTop: 0 } }, '派给哪台电脑'),
          el('select', {
            className: 'lanb-select',
            value: form.target,
            onChange: (e) => setForm((f) => ({ ...f, target: e.target.value })),
          },
            hosts.length === 0 ? el('option', { value: '' }, '还没有主机，去“主机”页添加') : null,
            hosts.map((x) => el('option', { key: `${x.host}:${x.port}`, value: x.id || `${x.host}:${x.port}` },
              `${x.online ? '🟢' : '⚪'} ${x.name}（${x.host}:${x.port}）${x.saved ? '' : ' · 扫描到'}`,
            )),
          ),
          el('div', { className: 'lanb-label' }, '也可以一次分给好几台（并行跑，各拿一份文件）'),
          el('div', { className: 'lanb-chips' },
            hosts.filter((x) => x.online).length === 0
              ? el('span', { className: 'lanb-hint' }, '现在没有在线的主机')
              : hosts.filter((x) => x.online).map((x) => {
                const key = `${x.host}:${x.port}`;
                const on = fanoutHosts.includes(key);
                return el('button', {
                  key,
                  className: `lanb-chip${on ? ' lanb-chip-on' : ''}`,
                  onClick: () => setFanoutHosts((list) => (on ? list.filter((k) => k !== key) : [...list, key])),
                }, `${on ? '✓ ' : ''}${x.name}`);
              }),
          ),
          fanoutHosts.length
            ? el('div', { className: 'lanb-hint', style: { marginTop: 6 } },
                `已勾 ${fanoutHosts.length} 台：会同时开工，各自跑一份；任务页里会汇总成一组。`)
            : null,
          el('div', { className: 'lanb-label' }, '让目标电脑做什么'),
          el('textarea', {
            className: 'lanb-textarea',
            placeholder: '例如：读 in/report.csv，按地区汇总销售额，生成 summary.md，并给出三条结论。',
            value: form.prompt,
            onChange: (e) => setForm((f) => ({ ...f, prompt: e.target.value })),
          }),
          el('div', { className: 'lanb-label' }, '要一起带过去的文件（可选；拖进来、选文件，或直接粘路径都行）'),
          el('div', {
            className: `lanb-drop${dragging ? ' lanb-drop-active' : ''}`,
            onDragOver: (e) => { e.preventDefault(); setDragging(true); },
            onDragLeave: () => setDragging(false),
            onDrop: (e) => {
              e.preventDefault();
              setDragging(false);
              const list = Array.from(e.dataTransfer?.files || []);
              if (list.length) setPickedFiles(list);
            },
          },
            el('input', {
              ref: fileRef,
              type: 'file',
              multiple: true,
              className: 'lanb-input',
              onChange: (e) => setPickedFiles(Array.from(e.target.files || [])),
            }),
            el('textarea', {
              className: 'lanb-textarea',
              style: { marginTop: 8, minHeight: 52 },
              placeholder: '也可以直接粘本机路径，一行一个，例如：\nD:\\论文\\数据\nD:\\论文\\模板.docx',
              value: form.paths,
              onChange: (e) => setForm((f) => ({ ...f, paths: e.target.value })),
            }),
            el('div', { className: 'lanb-hint', style: { marginTop: 6 } },
              pickedFiles.length
                ? `已选 ${pickedFiles.length} 个文件，共 ${fmtBytes(pickedFiles.reduce((a, f) => a + f.size, 0))}`
                : '拖文件进来、或粘路径（文件夹也行，会原样打包过去）。'),
          ),
          el('div', { className: 'lanb-row', style: { marginTop: 10 } },
            el('div', { className: 'lanb-grow' },
              el('div', { className: 'lanb-label', style: { margin: '0 0 4px' } }, '任务名（可留空）'),
              el('input', { className: 'lanb-input', value: form.label, placeholder: '例如：月底汇总', onChange: (e) => setForm((f) => ({ ...f, label: e.target.value })) }),
            ),
            el('div', { style: { width: 110 } },
              el('div', { className: 'lanb-label', style: { margin: '0 0 4px' } }, '超时（分钟）'),
              el('input', { className: 'lanb-input', type: 'number', min: 1, value: form.timeoutMinutes, onChange: (e) => setForm((f) => ({ ...f, timeoutMinutes: e.target.value })) }),
            ),
          ),
          busy && uploadPct > 0
            ? el('div', { style: { marginTop: 10 } },
                el('div', { className: 'lanb-bar' }, el('i', { style: { width: `${uploadPct}%` } })),
                el('div', { className: 'lanb-hint', style: { marginTop: 4 } }, `正在上传任务文件 ${uploadPct}%`),
              )
            : null,
          el('div', { className: 'lanb-row', style: { marginTop: 12 } },
            el('button', { className: 'lanb-btn lanb-btn-primary', disabled: busy, onClick: doDispatch }, busy ? '正在派发…' : '派发任务'),
            el('span', { className: 'lanb-hint' }, '派出去之后可以在“任务”页看进度，完成后结论会留在这里。'),
          ),
        ),
        el('div', { className: 'lanb-hint', style: { marginTop: 4 } },
          '另一种触发方式：直接在对话里说“把这个任务派给 XX 电脑”，我会弹出选择框确认后再执行。',
        ),
      );

      // ── 任务页 ───────────────────────────────────────────────────────
      const jobCard = (j) => {
        const indeterminate = j.indeterminate || (j.percent === null && (j.state === 'running' || j.state === 'preparing'));
        const pct = indeterminate ? 100 : Number(j.percent) || 0;
        const stateText = STATE_TEXT[j.state] || j.state;
        const color = STATE_COLOR[j.state] || '#8a8f98';
        const running = j.state === 'running' || j.state === 'preparing';
        const speed = j.speedBps > 0 ? `${fmtBytes(j.speedBps)}/s` : '';
        const eta = j.etaSeconds ? `剩 ${fmtDuration(j.etaSeconds)}` : '';
        const isOpen = expanded[j.id] != null ? expanded[j.id] : running;
        const toggle = () => setExpanded((o) => ({ ...o, [j.id]: !isOpen }));
        return el('div', { key: j.id, className: 'lanb-card' },
          el('div', { className: 'lanb-row', style: { cursor: 'pointer' }, onClick: toggle },
            el('span', { className: 'lanb-sub', style: { width: 14, flex: '0 0 14px' } }, isOpen ? '▾' : '▸'),
            el('div', { className: 'lanb-grow' },
              el('div', { style: { fontWeight: 600 } }, j.label || '(未命名任务)'),
              el('div', { className: 'lanb-sub' },
                `${j.peer ? `${j.peer.name} · ${j.peer.host}` : '未知主机'} · ${timeText(j.startedAt)}${j.filesTotal ? ` · ${j.filesTotal} 个文件 ${fmtBytes(j.bytesTotal)}` : ''}`,
              ),
            ),
            el('span', { className: 'lanb-badge', style: { color } }, stateText),
            running
              ? null
              : el('button', {
                  className: 'lanb-btn lanb-btn-danger',
                  style: { marginLeft: 6 },
                  onClick: (e) => { if (e && e.stopPropagation) e.stopPropagation(); act('jobs', { action: 'remove', jobId: j.id }, '已删除'); },
                }, '删除'),
          ),
          running
            ? el('div', { style: { marginTop: 8 } },
                el('div', { className: `lanb-bar${indeterminate ? ' lanb-bar-indet' : ''}`, 'data-state': j.state }, el('i', { style: { width: `${pct}%` } })),
                el('div', { className: 'lanb-hint', style: { marginTop: 4, display: 'flex', gap: 10, flexWrap: 'wrap' } },
                  el('span', null, j.phase || ''),
                  indeterminate ? el('span', null, '执行中…') : null,
                  j.bytesTotal ? el('span', null, `${fmtBytes(j.bytesSent)} / ${fmtBytes(j.bytesTotal)}`) : null,
                  speed ? el('span', null, speed) : null,
                  eta ? el('span', null, eta) : null,
                  j.remoteElapsedSeconds ? el('span', null, `远端已跑 ${fmtDuration(j.remoteElapsedSeconds)}`) : null,
                  j.toolCalls ? el('span', null, `调用工具 ${j.toolCalls} 次`) : null,
                ),
              )
            : null,
          // 远端实时活动：面板每秒多刷新一次，这里就是“那边正在干什么”的滚动字幕。
          running && Array.isArray(j.activity) && j.activity.length
            ? el('div', { className: 'lanb-live' },
                ...j.activity.slice(-6).map((a, i) => el('div', { key: i, className: 'lanb-live-row' },
                  el('span', { className: 'lanb-live-kind', 'data-kind': a.kind || 'step' },
                    a.kind === 'tool' ? '工具' : a.kind === 'assistant' ? '思考' : '阶段'),
                  el('span', { className: 'lanb-live-time' }, timeText(a.at)),
                  el('span', { className: 'lanb-live-text' }, a.text || ''),
                )),
              )
            : null,
          j.liveError ? el('div', { className: 'lanb-hint', style: { marginTop: 6, color: '#d9534f' } }, j.liveError) : null,
          j.error ? el('div', { className: 'lanb-msg', 'data-kind': 'err', style: { marginTop: 8 } }, j.error) : null,
          isOpen || running
            ? null
            : el('div', { className: 'lanb-hint', style: { marginTop: 6 } },
                j.state === 'done' ? '已完成，点标题展开看结论和结果目录。' : '点标题展开详情。'),
          isOpen
            ? el('div', null,
                j.answer
                  ? el('div', null,
                      el('div', { className: 'lanb-row', style: { marginTop: 8 } },
                        el('button', { className: 'lanb-btn', onClick: () => setOpenAnswer((o) => ({ ...o, [j.id]: !o[j.id] })) },
                          openAnswer[j.id] ? '收起结论' : '看结论'),
                        j.outDir ? el('button', {
                          className: 'lanb-btn',
                          onClick: async () => {
                            const ok = await copyText(j.outDir);
                            flash(ok ? 'ok' : 'err', ok ? '结果目录已复制' : '复制没成功，可以点「打开目录」或手动选中路径复制');
                          },
                        }, '复制结果目录') : null,
                        j.outDir ? el('button', { className: 'lanb-btn', onClick: () => act('reveal', { dir: j.outDir }, '已在资源管理器里打开') }, '打开目录') : null,
                      ),
                      openAnswer[j.id] ? el('div', { className: 'lanb-answer' }, j.answer) : null,
                    )
                  : null,
                j.outDir ? el('div', { className: 'lanb-mono', style: { marginTop: 6 } }, j.outDir) : null,
              )
            : null,
          running
            ? el('div', { style: { marginTop: 8 } },
                el('button', { className: 'lanb-btn lanb-btn-danger', onClick: () => act('cancel', { jobId: j.id }, '已取消') }, '取消任务'),
              )
            : null,
        );
      };

      // 并行批次：同一批（fanoutId 相同）的任务排在一起，头上给一个总进度。
      const ENDED_STATES = ['done', 'error', 'timeout', 'canceled', 'interrupted'];
      const groupJobs = (list) => {
        const out = [];
        const byId = new Map();
        for (const j of list) {
          const fid = j.fanoutId || '';
          if (!fid) { out.push({ fanoutId: '', items: [j], doneCount: 0, runningCount: 0 }); continue; }
          let g = byId.get(fid);
          if (!g) { g = { fanoutId: fid, items: [], doneCount: 0, runningCount: 0 }; byId.set(fid, g); out.push(g); }
          g.items.push(j);
        }
        for (const g of out) {
          if (!g.fanoutId) continue;
          g.doneCount = g.items.filter((x) => ENDED_STATES.includes(x.state)).length;
          g.runningCount = g.items.length - g.doneCount;
        }
        return out;
      };

      const jobsTab = el('div', null,
        el('div', { className: 'lanb-row', style: { marginBottom: 10 } },
          el('div', { className: 'lanb-grow lanb-hint' }, '任务进度每 1.2 秒自动刷新；关掉页面也不影响，任务在后台继续跑。点任务标题可折叠。'),
          jobs.some((j) => j.state !== 'running' && j.state !== 'preparing')
            ? el('button', { className: 'lanb-btn', onClick: () => act('jobs', { action: 'clear' }, '已清理') }, '清空已结束')
            : null,
          el('button', { className: 'lanb-btn', onClick: () => setTab('dispatch') }, '＋ 派新任务'),
        ),
        jobs.length ? groupJobs(jobs).map((g, i) => (g.fanoutId
          ? el('div', { key: `${g.fanoutId}-${i}`, className: 'lanb-card lanb-batch' },
              el('div', { className: 'lanb-row' },
                el('div', { className: 'lanb-grow' },
                  el('div', { style: { fontWeight: 600 } }, '并行批次 · ', g.items.length, ' 台'),
                  el('div', { className: 'lanb-sub' }, g.items[0].label.replace(/ · [^·]+$/, ''), ' · ',
                    g.doneCount, '/', g.items.length, ' 台已收尾', g.runningCount ? `，${g.runningCount} 台在跑` : ''),
                ),
              ),
              el('div', { className: 'lanb-bar', style: { marginTop: 8 } },
                el('i', { style: { width: `${Math.round((g.doneCount / g.items.length) * 100)}%` } })),
              ...g.items.map(jobCard),
            )
          : jobCard(g.items[0])))
          : el('div', { className: 'lanb-empty' }, '还没有派过任务。', el('br'), '去“派活”页填个提示词试试。'),
      );

      // ── 主机页 ───────────────────────────────────────────────────────
      const hostRow = (x) => el('div', { key: `${x.host}:${x.port}`, className: 'lanb-card' },
        el('div', { className: 'lanb-row' },
          el('span', { className: 'lanb-dot', style: { background: x.online ? '#2ea043' : '#8a8f98' } }),
          el('div', { className: 'lanb-grow' },
            el('div', { style: { fontWeight: 600 } }, x.name, x.saved ? null : el('span', { className: 'lanb-sub' }, '（扫描到，未保存）')),
            el('div', { className: 'lanb-sub' },
              `${x.host}:${x.port}${x.note ? ` · ${x.note}` : ''}${x.busy ? ` · 正在跑 ${x.busy} 个任务` : ''}${x.lastSeenAt ? ` · ${timeText(x.lastSeenAt)}见过` : ''}`,
            ),
            x.hasToken
              ? el('div', { className: 'lanb-sub', style: { color: '#2ea043' } }, '已授权：可以派活')
              : x.hasCode
                ? el('div', { className: 'lanb-sub', style: { color: '#2ea043' } }, '有配对码：可以派活')
                : x.needsApproval
                  ? el('div', { className: 'lanb-sub', style: { color: '#d29922' } }, '🔒 对方要求先授权：第一次派活时它那边会弹请求，你点「允许」即可')
                  : null,
          ),
          el('button', { className: 'lanb-btn', onClick: () => act('hosts', { action: 'test', id: x.id, host: `${x.host}:${x.port}` }, '测试完成') }, '测试'),
          el('button', {
            className: 'lanb-btn',
            title: '把本机最新插件包推给它，由它自己覆盖安装（装完要在那台电脑重启 DSH）',
            onClick: () => act('upgrade', { host: x.id || `${x.host}:${x.port}` }, '更新完成'),
          }, '更新插件'),
          x.saved
            ? el('button', {
                className: 'lanb-btn lanb-btn-danger',
                onClick: () => act('hosts', { action: 'remove', id: x.id || `${x.host}:${x.port}`, host: `${x.host}:${x.port}` }, '已删除'),
              }, '删除')
            : el('div', { className: 'lanb-row', style: { gap: 6 } },
                el('button', { className: 'lanb-btn', onClick: () => act('hosts', { action: 'add', address: `${x.host}:${x.port}`, name: x.name }, '已保存') }, '保存'),
                el('button', {
                  className: 'lanb-btn',
                  title: '从扫描结果里收起来，不再占列表',
                  onClick: () => act('hosts', { action: 'hide', addr: `${x.host}:${x.port}`, host: `${x.host}:${x.port}` }, '已收起'),
                }, '不再显示'),
              ),
        ),
      );

      const securityCard = el('div', { className: 'lanb-card', style: { marginTop: 14 } },
        el('div', { className: 'lanb-label', style: { marginTop: 0 } }, '谁能让我干活（安全）'),
        el('div', { className: 'lanb-hint', style: { marginBottom: 8 } },
          '默认「需要我确认」：陌生的电脑第一次派活会被挂起，你在这里点一次「允许」它才能跑，之后就记住了。'
          + '光是被扫到、被添加，并不会让别人控制这台电脑。'),
        el('div', { className: 'lanb-row', style: { flexWrap: 'wrap', gap: 8 } },
          ...[['approve', '需要我确认（推荐）'], ['code', '配对码'], ['open', '完全放行']].map(([mode, label]) =>
            el('button', {
              key: mode,
              className: 'lanb-btn' + (sec.mode === mode ? ' lanb-btn-primary' : ''),
              onClick: () => act('pair', { action: 'mode', mode }, '已切换'),
            }, (sec.mode === mode ? '● ' : '○ ') + label),
          ),
        ),
        sec.mode === 'open'
          ? el('div', { className: 'lanb-msg', 'data-kind': 'err', style: { marginTop: 8 } },
              '⚠️ 现在是「完全放行」：同一局域网里任何装了本插件的 DSH 都能直接在这台电脑上跑任务（等于把远程执行权限交出去了）。只在完全信任的网段这么用。')
          : null,
        el('div', { className: 'lanb-row', style: { marginTop: 10, alignItems: 'center' } },
          el('div', { className: 'lanb-grow' },
            el('div', { className: 'lanb-label', style: { margin: '0 0 4px' } }, '配对码（对方要求配对码时，把这 6 位给它）'),
            el('div', { className: 'lanb-mono', style: { fontSize: 22, letterSpacing: 4 } }, sec.pairCode || '——————'),
          ),
          el('button', { className: 'lanb-btn', onClick: () => act('pair', { action: 'rotate' }, '已换新') }, '换一个'),
        ),
        pendingList.length
          ? el('div', null,
              el('div', { className: 'lanb-label', style: { color: '#d29922' } }, `待你确认的派活请求（${pendingList.length}）`),
              pendingList.map((r) => el('div', {
                key: r.id,
                className: 'lanb-row',
                style: { padding: '8px 0', borderTop: '1px solid #21262d', alignItems: 'center' },
              },
                el('div', { className: 'lanb-grow' },
                  el('div', null, r.name || r.addr),
                  el('div', { className: 'lanb-sub' },
                    `${r.addr} ${r.at ? `· ${timeText(r.at)} 请求` : ''}${r.count > 1 ? ` · 已请求 ${r.count} 次` : ''}`),
                ),
                el('button', { className: 'lanb-btn lanb-btn-primary', onClick: () => act('pair', { action: 'approve', requestId: r.id }, '已允许') }, '允许'),
                el('button', { className: 'lanb-btn lanb-btn-danger', onClick: () => act('pair', { action: 'reject', requestId: r.id }, '已拒绝') }, '拒绝'),
              )),
            )
          : el('div', { className: 'lanb-hint', style: { marginTop: 10 } }, '暂时没有主机在等你确认。'),
        trustedList.length
          ? el('div', null,
              el('div', { className: 'lanb-label' }, `已授权的主机（${trustedList.length}）`),
              trustedList.map((t) => el('div', { key: t.id || t.addr, className: 'lanb-row', style: { padding: '4px 0' } },
                el('div', { className: 'lanb-grow lanb-sub' }, `${t.name || t.addr}（${t.addr}）`),
                el('button', { className: 'lanb-btn lanb-btn-danger', onClick: () => act('pair', { action: 'trusted-remove', id: t.id }, '已收回') }, '收回授权'),
              )),
            )
          : null,
      );

      // ── 主机页：本机当主控 ────────────────────────────────────────────────
      const masterSide = el('div', null,
        el('div', { className: 'lanb-card' },
          el('div', { className: 'lanb-label', style: { marginTop: 0 } }, '添加工作主机'),
          el('div', { className: 'lanb-row' },
            el('input', { className: 'lanb-input lanb-grow', placeholder: '名字，例如 实验室台式机', value: newHost.name, onChange: (e) => setNewHost((n) => ({ ...n, name: e.target.value })) }),
            el('input', { className: 'lanb-input lanb-grow', placeholder: 'IP 或 IP:端口，例如 192.168.1.20', value: newHost.address, onChange: (e) => setNewHost((n) => ({ ...n, address: e.target.value })) }),
            el('input', { className: 'lanb-input', style: { maxWidth: 150 }, placeholder: '配对码（可选）', value: newHost.code, onChange: (e) => setNewHost((n) => ({ ...n, code: e.target.value.trim() })) }),
          ),
          el('div', { className: 'lanb-row', style: { marginTop: 8 } },
            el('button', {
              className: 'lanb-btn lanb-btn-primary',
              onClick: async () => {
                const r = await act('hosts', { action: 'add', name: newHost.name, address: newHost.address, note: newHost.note, code: newHost.code }, '已添加');
                if (r && r.ok) setNewHost({ name: '', address: '', note: '', code: '' });
              },
            }, '添加'),
            el('button', { className: 'lanb-btn', onClick: () => act('scan', { seconds: 3 }, '扫描完成') }, '扫描局域网'),
            el('button', { className: 'lanb-btn', onClick: () => act('hosts', { action: 'refresh' }, '已刷新') }, '刷新在线状态'),
          ),
          el('div', { className: 'lanb-hint', style: { marginTop: 8 } },
            '对方电脑需要装同一个 dsh-lan-bridge 插件并开着 DSH；两台机器要在同一网段。第一次连不上多半是防火墙没放行 19390 端口（专用网络放行即可）。',
          ),
        ),
        hosts.length ? hosts.map(hostRow) : el('div', { className: 'lanb-empty' }, '还没有任何主机。', el('br'), '点“扫描局域网”找找看，或者手动填对方的 IP。'),
        hiddenHosts.length
          ? el('div', { className: 'lanb-card', style: { marginTop: 10 } },
              el('div', { className: 'lanb-label', style: { marginTop: 0 } }, `已收起的机器（${hiddenHosts.length}）`),
              el('div', { className: 'lanb-hint', style: { marginBottom: 6 } }, '这些是扫描到过、但你不想看到的机器；恢复后会重新出现在扫描结果里。'),
              hiddenHosts.map((item) => el('div', { key: `${item.host}:${item.port}`, className: 'lanb-row', style: { padding: '4px 0' } },
                el('div', { className: 'lanb-grow lanb-sub' }, `${item.name || item.host}（${item.host}:${item.port}）`),
                el('button', { className: 'lanb-btn', onClick: () => act('hosts', { action: 'unhide', host: `${item.host}:${item.port}` }, '已恢复') }, '恢复显示'),
              )),
            )
          : null,
        el('div', { className: 'lanb-card', style: { marginTop: 14 } },
          el('div', { className: 'lanb-label', style: { marginTop: 0 } }, '派活进度怎么回报给我'),
          el('div', { className: 'lanb-row' },
            el('div', { className: 'lanb-grow' },
              el('div', { className: 'lanb-label', style: { margin: '0 0 4px' } }, '每隔多少秒往对话里报一次对方进度'),
              el('input', {
                className: 'lanb-input',
                type: 'number',
                min: 0,
                max: 3600,
                value: progressDraft != null ? progressDraft : ((state && state.settings && state.settings.progressIntervalSeconds) ?? 60),
                onChange: (e) => setProgressDraft(e.target.value),
              }),
            ),
            el('button', { className: 'lanb-btn', onClick: saveProgress }, '保存'),
          ),
          el('div', { className: 'lanb-hint', style: { marginTop: 8 } },
            '填 0 就不往对话里播报（只保留完成时的结论）。对方的实时动作在「任务」页也能看到，这里只是让它在对话里定期出现。',
          ),
        ),
      );

      // ── 主机页：本机当被控（别人派活给我） ────────────────────────────────
      const workerSide = el('div', null,
        securityCard,
        el('div', { className: 'lanb-card', style: { marginTop: 14 } },
          el('div', { className: 'lanb-label', style: { marginTop: 0 } }, '被控时任务文件放这里'),
          el('div', { className: 'lanb-row' },
            el('input', {
              className: 'lanb-input lanb-grow',
              placeholder: state && state.settings ? state.settings.workDirDefault : '',
              value: workDirDraft != null ? workDirDraft : ((state && state.settings && state.settings.workDirCustom) || ''),
              onChange: (e) => setWorkDirDraft(e.target.value),
            }),
            el('button', { className: 'lanb-btn lanb-btn-primary', onClick: () => saveWorkDir() }, '保存'),
            el('button', { className: 'lanb-btn', onClick: () => { setWorkDirDraft(''); saveWorkDir(''); } }, '用默认'),
          ),
          el('div', { className: 'lanb-hint', style: { marginTop: 8 } },
            '现在生效：',
            el('code', null, (state && state.settings && state.settings.workDir) || '—'),
          ),
          (state && state.settings && state.settings.workDirWarning)
            ? el('div', { className: 'lanb-warn', style: { marginTop: 6 } },
                '⚠️ ', state.settings.workDirWarning,
                ' —— 这种盘也可以继续用：把下面「被控任务权限预设」改成完全放行（danger-full-access），命令工具就能跑了。')
            : null,
          el('div', { className: 'lanb-hint', style: { marginTop: 4 } },
            '每个任务会在这个文件夹里建一个「年月日-时分秒-任务名」的子目录，收到的文件放它的 in/ 里。留空就用默认目录。',
          ),
          el('div', { className: 'lanb-hint', style: { marginTop: 4 } },
            '这些任务会话会统一归到工作区「',
            (state && state.settings && state.settings.workerWorkspaceName) || '被控端工作',
            '」下面，跑完也留在那台电脑的 DSH 里，随时能翻回来看。',
          ),
          el('div', { className: 'lanb-hint', style: { marginTop: 4 } },
            '建议用普通的用户文件夹（例如 D:\\lan-work），别放在 DSH 的工作区目录里——后者被沙箱管着，agent 在里面跑 pwsh 可能报权限错误。',
          ),
        ),
        el('div', { className: 'lanb-card', style: { marginTop: 14 } },
          el('div', { className: 'lanb-label', style: { marginTop: 0 } }, '被控权限模式'),
          el('div', { className: 'lanb-row', style: { gap: 8, flexWrap: 'wrap' } },
            el('button', {
              className: (state && state.settings && state.settings.workerApproval === 'ask') ? 'lanb-btn' : 'lanb-btn lanb-btn-primary',
              onClick: () => act('config', { workerApproval: 'never' }, '已改为自动审查'),
            }, '自动审查（默认）'),
            el('button', {
              className: (state && state.settings && state.settings.workerApproval === 'ask') ? 'lanb-btn lanb-btn-primary' : 'lanb-btn',
              onClick: () => act('config', { workerApproval: 'ask' }, '已改为每步确认'),
            }, '每一步都要我确认'),
          ),
          el('div', { className: 'lanb-hint', style: { marginTop: 8 } },
            (state && state.settings && state.settings.workerApproval === 'ask')
              ? '现在：每个需要批准的动作都要在这台电脑上点一下。人不在旁边时任务会卡住，慎用。'
              : '现在：别人派来的任务直接跑，不会每步问你（默认）。安全性靠上面的「谁能让我干活」控制。',
          ),
          el('div', { className: 'lanb-label', style: { marginTop: 12 } }, '被控任务权限预设（沙箱）'),
          el('div', { className: 'lanb-row', style: { gap: 8, flexWrap: 'wrap' } },
            el('button', {
              className: (state && state.settings && !state.settings.workerPreset) ? 'lanb-btn lanb-btn-primary' : 'lanb-btn',
              onClick: () => act('config', { workerPreset: '' }, '已改回跟随默认'),
            }, '跟随本机默认'),
            ...((state && state.settings && state.settings.presets && state.settings.presets.options) || [])
              .filter((o) => o.value !== 'auto')
              .map((o) => el('button', {
                key: o.value,
                className: (state && state.settings && state.settings.workerPreset === o.value) ? 'lanb-btn lanb-btn-primary' : 'lanb-btn',
                title: '沙箱：' + (o.sandbox || '?') + '，审批：' + (o.approval || '?'),
                onClick: () => act('config', { workerPreset: o.value }, '已改用预设 ' + o.value),
              }, o.value + (o.sandbox === 'danger-full-access' ? '（完全放行）' : ''))),
          ),
          el('div', { className: 'lanb-hint', style: { marginTop: 6 } },
            '一般不用动。只有把被控工作文件夹放在非 NTFS 盘（exFAT/FAT32 移动硬盘、U 盘）时才需要选「完全放行」，'
            + '因为这种盘不支持 DSH 沙箱要用的 NTFS 权限，默认预设下命令工具会起不来（读写文件仍然正常）。',
          ),
          el('label', { className: 'lanb-row', style: { marginTop: 10, gap: 6, alignItems: 'center', cursor: 'pointer' } },
            el('input', {
              type: 'checkbox',
              checked: !(state && state.settings && state.settings.keepTaskSessions === false),
              onChange: (e) => act('config', { keepTaskSessions: e.target.checked }, e.target.checked ? '任务跑完后对话会留在侧栏' : '任务跑完后对话不再保留'),
            }),
            el('span', { className: 'lanb-hint' }, '任务跑完后，把这段对话留在本机侧栏（推荐，随时能翻回来看它干了什么）'),
          ),
          el('div', { className: 'lanb-hint', style: { marginTop: 4 } },
            `现在保留 ${(state && state.settings && state.settings.keptSessions) || 0} / ${(state && state.settings && state.settings.maxKeptSessions) || 12} 条；超出后自动释放最老的一条。`,
          ),
        ),
        el('div', { className: 'lanb-card', style: { marginTop: 14 } },
          el('div', { className: 'lanb-label', style: { marginTop: 0 } }, '本机设置'),
          el('div', { className: 'lanb-row' },
            el('div', { className: 'lanb-grow' },
              el('div', { className: 'lanb-label', style: { margin: '0 0 4px' } }, '本机在别人列表里的名字'),
              el('input', { className: 'lanb-input', value: cfg.name, onChange: (e) => setCfg((c) => ({ ...c, name: e.target.value })) }),
            ),
            el('div', { className: 'lanb-grow' },
              el('div', { className: 'lanb-label', style: { margin: '0 0 4px' } }, '共享口令（两台机器填一样；留空不校验）'),
              el('input', { className: 'lanb-input', type: 'password', value: cfg.secret, placeholder: state && state.settings && state.settings.hasSecret ? '已设置，改就填新的' : '未设置', onChange: (e) => setCfg((c) => ({ ...c, secret: e.target.value })) }),
            ),
          ),
          el('div', { className: 'lanb-row', style: { marginTop: 8 } },
            el('button', { className: 'lanb-btn', onClick: saveConfig }, '保存设置'),
            el('span', { className: 'lanb-hint' }, `目标机执行用预设：${(state && state.settings && state.settings.agentPreset) || 'standard'}`),
          ),
          el('label', { className: 'lanb-row', style: { marginTop: 10, gap: 8, alignItems: 'center', cursor: 'pointer' } },
            el('input', {
              type: 'checkbox',
              checked: !(state && state.settings && state.settings.autoFocusPanel === false),
              onChange: (e) => act('config', { autoFocusPanel: Boolean(e.target.checked) }, '已保存'),
            }),
            el('span', { className: 'lanb-hint' }, '任务开始运行时，自动把「局域网派活」面板切到前台（这样从对话里派活也能立刻看到进度）'),
          ),
        ),
      );

      const hostsTab = el('div', null,
        el('div', { className: 'lanb-subtabs' },
          el('div', { className: 'lanb-subtab', 'data-active': roleTab === 'master' ? '1' : '0', onClick: () => setRoleTab('master') }, '本机当主控（我派活出去）'),
          el('div', { className: 'lanb-subtab', 'data-active': roleTab === 'worker' ? '1' : '0', onClick: () => setRoleTab('worker') }, '本机当被控（别人派给我）'),
        ),
        roleTab === 'master' ? masterSide : workerSide,
      );

      const body = el('div', { className: 'lanb-body' },
        banner, pendingBanner, msg,
        tab === 'dispatch' ? dispatchTab : tab === 'jobs' ? jobsTab : hostsTab,
      );

      return el('div', { className: 'lanb' }, head, tabs, body);
    }

    // 槽位里放的是「带兜底的面板」，这样渲染出错也能看到原因。
    function PanelHost() {
      return el(PanelBoundary, null, el(Panel));
    }

    // ── 对话标签页「远程任务」 ───────────────────────────────────────────
    // 注册到 conversation.view：和「对话 / 轨迹 / 上下文 / 编队」并排的一个视图，
    // 只显示「这个对话」派出去的任务，别的对话的活不会串过来。
    const ACTIVE_STATES = ['queued', 'preparing', 'uploading', 'running'];

    function sessionIdOf(props) {
      const direct = [props && props.sessionId, props && props.session && props.session.id, props && props.session && props.session.sessionId];
      for (const v of direct) if (typeof v === 'string' && v) return v;
      const hook = props && props.useSession;
      if (typeof hook === 'function') {
        try {
          const s = hook();
          const id = (s && (s.id || s.sessionId)) || '';
          if (typeof id === 'string' && id) return id;
        } catch {}
      }
      return '';
    }

    let viewProbed = false;

    // 会话 id 有「带 session- 前缀」和「裸 uuid」两种写法，比较时先归一化，避免因为写法不同而漏掉自己的任务。
    function sessionKey(v) {
      return String(v || '').trim().replace(/^session-/, '').toLowerCase();
    }

    async function copyText(text) {
      const payload = String(text || '');
      if (!payload) return false;
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(payload);
          return true;
        }
      } catch {}
      // 剪贴板 API 被拒（非安全上下文 / 权限没给）时的兜底
      try {
        if (typeof document !== 'undefined' && document.createElement && document.body) {
          const ta = document.createElement('textarea');
          ta.value = payload;
          ta.setAttribute('readonly', 'readonly');
          ta.style.position = 'fixed';
          ta.style.top = '-1000px';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
          document.body.removeChild(ta);
          return !!ok;
        }
      } catch {}
      return false;
    }

    const RT_FILTERS = [
      { id: 'all', text: '全部' },
      { id: 'run', text: '进行中' },
      { id: 'ok', text: '已完成' },
      { id: 'bad', text: '出问题' },
    ];
    const BAD_STATES = ['error', 'timeout', 'canceled', 'interrupted'];

    function toneOf(state) {
      if (ACTIVE_STATES.includes(state)) return 'run';
      if (state === 'done') return 'ok';
      if (BAD_STATES.includes(state)) return 'bad';
      return 'warn';
    }

    function agoText(iso) {
      const t = Date.parse(String(iso || ''));
      if (!Number.isFinite(t)) return '';
      const s = Math.max(0, Math.round((Date.now() - t) / 1000));
      if (s < 10) return '刚刚';
      if (s < 60) return `${s} 秒前`;
      if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
      if (s < 86400) return `${Math.round(s / 3600)} 小时前`;
      return `${Math.round(s / 86400)} 天前`;
    }

    // 对话头部的一个「看板」视图：只展示这个对话派出去的远程任务，纯只读，
    // 不参与对话、不写会话记忆——它只认槽位给的 session id。
    // 「远程任务」是纯看板：这个标签页显示时把下面的聊天输入框藏起来，切回「对话」时自动恢复。
    // 做法是：从我们自己的根节点往上找，找到第一个「既包含我们、又包含输入框」的祖先，
    // 然后把那个祖先里直接装着输入框的那块（也就是整个输入卡片）临时 display:none。
    const COMPOSER_HIDDEN_ATTR = 'data-lanb-composer-hidden';

    function hideComposerForView(root) {
      try {
        if (!root || typeof document === 'undefined' || !root.parentElement) return 'no-node';
        let node = root;
        for (let depth = 0; depth < 8; depth += 1) {
          node = node.parentElement;
          if (!node) return 'no-node';
          const inputs = node.querySelectorAll('textarea, [contenteditable="true"]');
          if (!inputs || !inputs.length) continue;
          for (const input of inputs) {
            if (root.contains(input)) continue;
            let wrap = input;
            while (wrap && wrap.parentElement && wrap.parentElement !== node) wrap = wrap.parentElement;
            if (!wrap || wrap.contains(root)) continue;
            if (wrap.getAttribute(COMPOSER_HIDDEN_ATTR) === '1') return `kept@${depth}`;
            wrap.setAttribute(COMPOSER_HIDDEN_ATTR, '1');
            try { wrap.style.display = 'none'; } catch {}
            return `hidden@${depth}`;
          }
        }
        return 'not-found';
      } catch (e) {
        return 'error';
      }
    }

    function restoreComposer() {
      try {
        if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
        const hidden = document.querySelectorAll(`[${COMPOSER_HIDDEN_ATTR}="1"]`);
        for (const node of hidden) {
          node.removeAttribute(COMPOSER_HIDDEN_ATTR);
          try { node.style.display = ''; } catch {}
        }
      } catch {}
    }

    function RemoteTasksView(props) {
      const sid = sessionIdOf(props);
      const sidKey = sessionKey(sid);
      const [snap, setSnap] = useState(null);
      const [note, setNote] = useState(null);
      const [copied, setCopied] = useState('');
      const [filter, setFilter] = useState('all');
      const [folded, setFolded] = useState({});
      const alive = useRef(true);
      const rootRef = useRef(null);

      const load = useCallback(() => {
        return apiGet('state')
          .then((s) => { if (alive.current) setSnap(s); })
          .catch(() => {});
      }, []);

      useEffect(() => {
        alive.current = true;
        // 自查一次：把这个槽位实际收到的 props 键名报给后端日志，便于定位会话 id 的来源。
        if (!viewProbed) {
          viewProbed = true;
          try {
            apiPost('probe', {
              keys: Object.keys(props || {}),
              sid,
              composer: hideComposerForView(rootRef.current),
              sample: { hasUseSession: typeof (props && props.useSession) === 'function', session: props && props.session ? Object.keys(props.session) : [] },
            }).catch(() => {});
          } catch {}
        }
        load();
        if (sidKey) {
          // 打开这个标签页时，先去被控机拉一次：本机可能刚开机，远端其实早就跑完了。
          apiPost('sync', { sessionId: sidKey }).then(load).catch(() => {});
        }
        // 纯看板：把下面的聊天输入框收起来（切回「对话」这个标签时会自动恢复）。
        const tick = () => {
          hideComposerForView(rootRef.current);
          load();
        };
        hideComposerForView(rootRef.current);
        const timer = setInterval(tick, 2500);
        return () => {
          alive.current = false;
          clearInterval(timer);
          restoreComposer();
        };
      }, [sidKey, load]);

      const jobs = useMemo(() => {
        const all = snap && Array.isArray(snap.jobs) ? snap.jobs : [];
        if (!sidKey) return [];
        return all.filter((j) => j && sessionKey(j.sessionId) === sidKey);
      }, [snap, sidKey]);

      const stats = useMemo(() => {
        const run = jobs.filter((j) => ACTIVE_STATES.includes(j.state)).length;
        const ok = jobs.filter((j) => j.state === 'done').length;
        const bad = jobs.filter((j) => BAD_STATES.includes(j.state)).length;
        return { total: jobs.length, run, ok, bad };
      }, [jobs]);

      const shown = useMemo(() => {
        if (filter === 'run') return jobs.filter((j) => ACTIVE_STATES.includes(j.state));
        if (filter === 'ok') return jobs.filter((j) => j.state === 'done');
        if (filter === 'bad') return jobs.filter((j) => BAD_STATES.includes(j.state));
        return jobs;
      }, [jobs, filter]);

      const groups = useMemo(() => {
        const out = [];
        const byFid = new Map();
        for (const j of shown) {
          const fid = j.fanoutId || '';
          if (!fid) { out.push({ id: `one-${j.id}`, batch: false, items: [j] }); continue; }
          let g = byFid.get(fid);
          if (!g) { g = { id: fid, batch: true, items: [] }; byFid.set(fid, g); out.push(g); }
          g.items.push(j);
        }
        // 还在跑的批次排前面
        const rank = (g) => (g.items.some((x) => ACTIVE_STATES.includes(x.state)) ? 0 : 1);
        return out.slice().sort((a, b) => rank(a) - rank(b));
      }, [shown]);

      const openPanel = () => {
        try {
          const layout = clientCtx && clientCtx.layout;
          if (layout && typeof layout.selectPanel === 'function') {
            layout.selectPanel('lan-bridge');
            return;
          }
        } catch {}
        setNote({ kind: 'err', text: '没能自动切过去，点左侧栏那个「局域网派活」图标就行。' });
      };

      const cancel = async (jobId, label) => {
        if (typeof window !== 'undefined' && window.confirm && !window.confirm(`确定取消「${label}」？远端正在跑的部分会停下。`)) return;
        try {
          await apiPost('cancel', { jobId });
          setNote({ kind: 'ok', text: `已取消「${label}」。` });
          load();
        } catch (e) {
          setNote({ kind: 'err', text: `取消失败：${e?.message || e}` });
        }
      };

      const openDir = async (dir) => {
        try {
          const r = await apiPost('reveal', { dir });
          setNote({ kind: 'ok', text: r.message || '已在资源管理器里打开。' });
        } catch (e) {
          setNote({ kind: 'err', text: `打不开目录：${e?.message || e}` });
        }
      };

      const doCopy = async (jobId, text) => {
        const ok = await copyText(text);
        if (ok) {
          setCopied(jobId);
          setTimeout(() => setCopied(''), 1600);
          setNote({ kind: 'ok', text: '结果目录已复制到剪贴板。' });
        } else {
          setNote({ kind: 'err', text: '复制没成功（浏览器没给剪贴板权限），可以直接点「打开目录」，或手动选中下面那行路径复制。' });
        }
      };

      const toggleFold = (jobId) => {
        setFolded((prev) => ({ ...(prev || {}), [jobId]: !(prev && prev[jobId]) }));
      };

      const head = el(
        'div',
        { className: 'lanb-rt-top' },
        el('span', { className: 'lanb-rt-h' }, '远程任务'),
        el('span', { className: 'lanb-rt-sub' },
          stats.total ? `${stats.total} 个任务 · 本对话专用` : '本对话专用'),
        el('span', { className: 'lanb-rt-grow' }),
        note ? el('span', { className: 'lanb-rt-sub', style: { color: note.kind === 'err' ? '#d9534f' : '#2ea043' } }, note.text) : null,
        el('button', { className: 'lanb-btn', onClick: load, type: 'button' }, '刷新'),
        el('button', { className: 'lanb-btn', onClick: openPanel, type: 'button' }, '打开左侧面板'),
      );

      const hostCount = snap && Array.isArray(snap.hosts) ? snap.hosts.filter((h) => h && h.online).length : 0;

      const emptyArt = el(
        'svg',
        { className: 'lanb-rt-empty-art', viewBox: '0 0 64 64', width: 60, height: 60, 'aria-hidden': true },
        el('rect', { x: 6, y: 13, width: 52, height: 32, rx: 8, fill: 'none', stroke: 'currentColor', strokeWidth: 2.4 }),
        el('path', { d: 'M16 26h9M16 33h20M31 40h9', stroke: 'currentColor', strokeWidth: 2.4, strokeLinecap: 'round' }),
        el('circle', { cx: 49, cy: 46, r: 10, fill: 'none', stroke: 'currentColor', strokeWidth: 2.4 }),
        el('path', { d: 'M49 41v5l3.4 2.2', stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round' }),
      );

      const emptyBlock = (title, sub, steps) => el(
        'div',
        { className: 'lanb-rt-empty' },
        emptyArt,
        el('div', { className: 'lanb-rt-empty-t' }, title),
        el('div', { className: 'lanb-rt-empty-s' }, sub),
        steps && steps.length
          ? el('div', { className: 'lanb-rt-steps' },
            steps.map((s, i) => el('div', { className: 'lanb-rt-step', key: `step-${i}` },
              el('span', { className: 'lanb-rt-step-n' }, String(i + 1)),
              el('span', { className: 'lanb-rt-step-t' }, el('b', null, s[0]), s[1]))))
          : null,
        el('div', { className: 'lanb-rt-empty-acts' },
          el('button', { className: 'lanb-btn lanb-btn-primary', onClick: openPanel, type: 'button' }, '打开面板派个活'),
          el('button', { className: 'lanb-btn', onClick: load, type: 'button' }, '刷新一下'),
        ),
      );

      if (!sidKey) {
        return el(
          'div',
          { className: 'lanb-rt', ref: rootRef },
          head,
          emptyBlock(
            '还没拿到这个对话的 id',
            '刷新一下页面通常就能显示。这期间任务照样在跑，左侧栏「局域网派活 → 任务」里看得见。',
          ),
        );
      }

      if (!jobs.length) {
        return el(
          'div',
          { className: 'lanb-rt', ref: rootRef },
          head,
          emptyBlock(
            '这个对话还没派过活',
            hostCount
              ? `本机现在有 ${hostCount} 台工作主机在线。在对话里说一句「把这个任务派给 XX 电脑」就行，不用在这里填表。`
              : '在对话里说一句「把这个任务派给 XX 电脑」就行，不用在这里填表；要带的文件我会自己找出来传过去。',
            [
              ['说一句就派', '把活说清楚、点名哪台电脑。没点名我会自己挑一台，不再弹窗问你。'],
              ['文件和进度', '要带的文件我会认出来并校验；这里实时显示进度、对方在干什么。'],
              ['跑完给结论', '结论和产物自动收回本对话，结果目录一点就复制。'],
            ],
          ),
        );
      }

      const card = (j) => {
        const tone = toneOf(j.state);
        const active = ACTIVE_STATES.includes(j.state);
        const percent = typeof j.percent === 'number' ? Math.max(0, Math.min(100, Math.round(j.percent))) : null;
        const indet = active && (j.indeterminate || percent === null);
        const facts = [];
        if (j.phase) facts.push(['阶段', j.phase]);
        if (active) {
          if (j.speedBps) facts.push(['速度', `${fmtBytes(j.speedBps)}/s`]);
          if (j.etaSeconds) facts.push(['预计还要', fmtDuration(j.etaSeconds)]);
          if (j.remoteElapsedSeconds) facts.push(['已跑了', fmtDuration(j.remoteElapsedSeconds)]);
          if (j.filesTotal) facts.push(['文件', `${j.filesDone || 0}/${j.filesTotal}`]);
          if (j.toolCalls) facts.push(['调用工具', `${j.toolCalls} 次`]);
        } else {
          if (Number.isFinite(Number(j.remoteRanSeconds))) facts.push(['远端跑了', fmtDuration(Number(j.remoteRanSeconds))]);
          if (j.toolCalls) facts.push(['调用工具', `${j.toolCalls} 次`]);
          if (j.artifactsTotal || j.artifactsDone) facts.push(['产物', `${j.artifactsDone || j.artifactsTotal} 个`]);
          const when = agoText(j.endedAt || j.startedAt);
          if (when) facts.push(['结束于', when]);
        }
        const live = active && Array.isArray(j.activity) ? j.activity.slice(-3) : [];
        const long = String(j.answer || '').length > 260;
        const foldedNow = !!(folded && folded[j.id]);
        return el(
          'div',
          { className: 'lanb-rt-card2', 'data-tone': tone, key: j.id },
          el('div', { className: 'lanb-rt-hd' },
            active ? el('span', { className: 'lanb-rt-dot' }) : null,
            el('span', { className: 'lanb-rt-name' }, j.label || '(未命名任务)'),
            el('span', { className: 'lanb-rt-pill', style: { color: STATE_COLOR[j.state] || 'inherit' } }, STATE_TEXT[j.state] || j.state),
            j.peer ? el('span', { className: 'lanb-rt-host' }, j.peer.name || j.peer.host || '') : null,
            el('span', { className: 'lanb-rt-acts' },
              active ? el('button', { className: 'lanb-btn lanb-btn-danger', onClick: () => cancel(j.id, j.label), type: 'button' }, '取消') : null,
              j.outDir ? el('button', { className: 'lanb-btn', onClick: () => doCopy(j.id, j.outDir), type: 'button' }, copied === j.id ? '已复制' : '复制结果目录') : null,
              j.outDir ? el('button', { className: 'lanb-btn', onClick: () => openDir(j.outDir), type: 'button' }, '打开目录') : null,
            ),
          ),
          active || percent !== null
            ? el('div', { className: 'lanb-rt-bar2', 'data-tone': tone, 'data-indet': indet ? '1' : '0' },
              el('i', { style: { width: percent === null ? '40%' : `${percent}%` } }))
            : null,
          facts.length
            ? el('div', { className: 'lanb-rt-facts' },
              facts.map(([k, v], i) => el('span', { key: `${j.id}-f${i}` }, k, '：', el('b', null, v))))
            : null,
          j.peer ? el('div', { className: 'lanb-rt-facts' }, el('span', null, `目标机：${j.peer.name || j.peer.host || ''}${j.peer.name && j.peer.host ? `（${j.peer.host}）` : ''}`)) : null,
          live.length
            ? el('div', { className: 'lanb-rt-live' },
              live.map((a, i) => el('div', { className: 'lanb-rt-live-row', key: `${j.id}-a${i}` },
                el('span', { className: 'lanb-live-kind', 'data-kind': a.kind }, a.kind === 'tool' ? '工具' : a.kind === 'assistant' ? '思考' : '阶段'),
                el('span', { className: 'lanb-live-text' }, a.text))))
            : null,
          j.liveError ? el('div', { className: 'lanb-rt-err' }, j.liveError) : null,
          !active && j.error && j.state !== 'done' ? el('div', { className: 'lanb-rt-err' }, j.error) : null,
          !active && j.answer
            ? el('div', { className: 'lanb-rt-answer', style: foldedNow ? { maxHeight: 92, overflow: 'hidden' } : null },
              String(j.answer))
            : null,
          long && !active
            ? el('button', { className: 'lanb-btn', style: { marginTop: 6 }, onClick: () => toggleFold(j.id), type: 'button' },
              foldedNow ? '展开结论全文' : '收起')
            : null,
          j.outDir ? el('div', { className: 'lanb-rt-out' }, j.outDir) : null,
        );
      };

      const batchHead = (g) => {
        const done = g.items.filter((x) => !ACTIVE_STATES.includes(x.state)).length;
        const open = !(folded && folded[g.id]);
        const name = String(g.items[0].label || '').replace(/ · [^·]+$/, '');
        return el('div', { className: 'lanb-rt-batch', key: `${g.id}-h` },
          el('div', { className: 'lanb-rt-batch-row' },
            el('span', { className: 'lanb-rt-batch-t' }, `并行批次 · ${g.items.length} 台`),
            el('span', { className: 'lanb-rt-batch-s' }, name),
            el('span', { className: 'lanb-rt-batch-s' }, `${done}/${g.items.length} 台已收尾`),
            el('span', { className: 'lanb-rt-grow' }),
            el('button', { className: 'lanb-btn', onClick: () => toggleFold(g.id), type: 'button' }, open ? '收起' : '展开'),
          ),
          el('div', { className: 'lanb-rt-bar2', 'data-tone': done === g.items.length ? 'ok' : 'run' },
            el('i', { style: { width: `${Math.round((done / g.items.length) * 100)}%` } })),
        );
      };

      const body = el(
        'div',
        null,
        el('div', { className: 'lanb-rt-tiles' },
          el('div', { className: 'lanb-rt-tile', 'data-tone': 'run' },
            el('div', { className: 'lanb-rt-tile-n' }, String(stats.run)), el('div', { className: 'lanb-rt-tile-k' }, '进行中')),
          el('div', { className: 'lanb-rt-tile', 'data-tone': 'ok' },
            el('div', { className: 'lanb-rt-tile-n' }, String(stats.ok)), el('div', { className: 'lanb-rt-tile-k' }, '已完成')),
          el('div', { className: 'lanb-rt-tile', 'data-tone': 'bad' },
            el('div', { className: 'lanb-rt-tile-n' }, String(stats.bad)), el('div', { className: 'lanb-rt-tile-k' }, '出问题')),
          el('div', { className: 'lanb-rt-tile' },
            el('div', { className: 'lanb-rt-tile-n' }, String(stats.total)), el('div', { className: 'lanb-rt-tile-k' }, '总任务')),
        ),
        el('div', { className: 'lanb-rt-filters' },
          RT_FILTERS.map((f) => el('button', {
            key: f.id,
            className: 'lanb-rt-chip',
            'data-on': filter === f.id ? '1' : '0',
            onClick: () => setFilter(f.id),
            type: 'button',
          }, f.text)),
          el('span', { className: 'lanb-rt-grow' }),
          el('span', { className: 'lanb-rt-sub' }, '每 2.5 秒自动刷新'),
        ),
        shown.length
          ? groups.map((g) => (g.batch
            ? el('div', { key: g.id },
              batchHead(g),
              (folded && folded[g.id]) ? null : el('div', null, g.items.map(card)))
            : card(g.items[0])))
          : el('div', { className: 'lanb-view-empty' },
            el('div', { className: 'lanb-view-empty-title' }, '这个筛选下没有任务'),
            el('div', { className: 'lanb-hint' }, '点上面「全部」看所有任务。'),
          ),
      );

      return el('div', { className: 'lanb-rt', ref: rootRef }, head, body);
    }

    return {
      inject: ['slots', 'layout'],
      apply(ctx) {
        clientCtx = ctx;
        ctx.effect(() => {
          if (typeof document === 'undefined') return () => {};
          if (!document.getElementById(STYLE_ID)) {
            const styleEl = document.createElement('style');
            styleEl.id = STYLE_ID;
            styleEl.textContent = CSS;
            document.head.appendChild(styleEl);
          }
          return () => {
            try { document.getElementById(STYLE_ID)?.remove(); } catch {}
          };
        });

        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            { name: 'sidebar.panellist', id: 'lan-bridge', order: 40, label: () => '局域网派活' },
            Icon,
          ),
        );
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: 'lan-bridge' }, PanelHost),
        );

        // 对话头部的「远程任务」标签页：和「对话 / 轨迹 / 上下文 / 编队」并排，只显示本对话的任务。
        ctx.slots.inject('conversation.view', () =>
          ctx.slots.register(
            { name: 'conversation.view', id: 'lan-bridge-remote-tasks', order: 40, label: () => '远程任务' },
            RemoteTasksView,
          ),
        );
      },
    };
  },
});
