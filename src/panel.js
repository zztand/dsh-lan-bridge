export function panelHtml({ state }) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>DSH 局域网派活面板</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.6 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
    background: #0f1115; color: #e6e8ee; }
  header { padding: 14px 20px; border-bottom: 1px solid #23262e; display: flex; gap: 14px; align-items: baseline; }
  header h1 { font-size: 16px; margin: 0; font-weight: 600; }
  header .meta { color: #8b93a7; font-size: 12px; }
  main { padding: 16px 20px 40px; max-width: 980px; }
  h2 { font-size: 13px; text-transform: uppercase; letter-spacing: .08em; color: #8b93a7; margin: 22px 0 10px; }
  .job { border: 1px solid #23262e; border-radius: 10px; padding: 12px 14px; margin-bottom: 10px; background: #151821; }
  .job-top { display: flex; justify-content: space-between; gap: 12px; align-items: baseline; }
  .job-title { font-weight: 600; }
  .pill { font-size: 11px; padding: 2px 8px; border-radius: 999px; border: 1px solid #2f3542; color: #9aa4bb; }
  .pill.done { color: #7ee2a8; border-color: #2f6b4a; }
  .pill.error { color: #ff9b9b; border-color: #6b2f2f; }
  .pill.running { color: #9ecbff; border-color: #2f4a6b; }
  .bar { height: 8px; background: #23262e; border-radius: 999px; overflow: hidden; margin: 10px 0 6px; }
  .bar > i { display: block; height: 100%; background: linear-gradient(90deg, #4f8cff, #6ee7ff); width: 0%; transition: width .25s; }
  .stats { color: #8b93a7; font-size: 12px; display: flex; flex-wrap: wrap; gap: 12px; }
  .path { font-family: ui-monospace, Consolas, monospace; font-size: 12px; color: #9aa4bb; word-break: break-all; }
  .peer { display: flex; justify-content: space-between; padding: 6px 0; border-bottom: 1px dashed #23262e; }
  .dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: #4b5563; margin-right: 6px; }
  .dot.on { background: #38d39f; }
  .empty { color: #6b7280; font-size: 13px; }
  .answer { white-space: pre-wrap; font-size: 13px; color: #cfd6e6; margin-top: 8px; max-height: 180px; overflow: auto; }
</style>
</head>
<body>
<header>
  <h1>DSH 局域网派活面板</h1>
  <span class="meta" id="self"></span>
</header>
<main>
  <h2>正在传输 / 执行</h2>
  <div id="active"></div>
  <h2>在线主机</h2>
  <div id="peers"></div>
  <h2>最近任务</h2>
  <div id="jobs"></div>
</main>
<script>
const $ = (id) => document.getElementById(id);
function fmtBytes(n) {
  if (!n) return '0 B';
  const u = ['B','KB','MB','GB','TB']; let i = 0, v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return (v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)) + ' ' + u[i];
}
function fmtEta(s) {
  if (s == null) return '';
  if (s < 60) return s + ' 秒';
  return Math.floor(s / 60) + ' 分 ' + (s % 60) + ' 秒';
}
function pill(state) {
  const cls = state === 'done' ? 'done' : (state === 'error' || state === 'timeout') ? 'error' : 'running';
  return '<span class="pill ' + cls + '">' + state + '</span>';
}
function jobCard(j, showAnswer) {
  const pct = j.percent || 0;
  const speed = j.speedBps ? fmtBytes(j.speedBps) + '/s' : '';
  const eta = j.etaSeconds ? '剩余 ' + fmtEta(j.etaSeconds) : '';
  const sent = j.bytesTotal ? ('已发 ' + fmtBytes(j.bytesSent) + ' / ' + fmtBytes(j.bytesTotal)) : '';
  const recv = j.artifactsTotal ? ('回收 ' + j.artifactsDone + '/' + j.artifactsTotal) : '';
  const peer = j.peer ? (j.peer.name + ' · ' + j.peer.host) : '';
  return '<div class="job">'
    + '<div class="job-top"><span class="job-title">' + esc(j.label) + '</span>' + pill(j.state) + '</div>'
    + '<div class="bar"><i style="width:' + pct + '%"></i></div>'
    + '<div class="stats"><span>' + esc(j.phase || '') + '</span><span>' + esc(peer) + '</span>'
    + '<span>' + sent + '</span><span>' + speed + '</span><span>' + eta + '</span><span>' + recv + '</span></div>'
    + (j.outDir ? '<div class="path">输出：' + esc(j.outDir) + '</div>' : '')
    + (showAnswer && j.answer ? '<div class="answer">' + esc(j.answer) + '</div>' : '')
    + (j.error ? '<div class="answer" style="color:#ff9b9b">' + esc(j.error) + '</div>' : '')
    + '</div>';
}
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

async function tick() {
  try {
    const res = await fetch('/state', { cache: 'no-store' });
    const data = await res.json();
    $('self').textContent = data.self.name + ' · 派活端口 ' + data.self.port + ' · 本机 ID ' + data.self.id;
    const active = (data.jobs || []).filter((j) => j.state === 'running' || j.state === 'preparing' || j.state === 'timeout' || j.bytesSent < j.bytesTotal);
    const rest = (data.jobs || []).filter((j) => !active.includes(j)).slice(0, 8);
    $('active').innerHTML = active.length ? active.map((j) => jobCard(j, false)).join('') : '<div class="empty">暂无进行中的任务。在 DSH 对话里说“把这个任务派发给另一台电脑”即可开始。</div>';
    $('peers').innerHTML = (data.peers || []).length
      ? data.peers.map((p) => '<div class="peer"><span><span class="dot ' + (p.online ? 'on' : '') + '"></span>' + esc(p.name) + '</span><span class="path">' + esc(p.host) + ':' + p.port + (p.busy ? ' · 忙碌' : '') + (p.online ? '' : ' · 离线') + '</span></div>').join('')
      : '<div class="empty">还没发现其它主机。确认对方也装了 dsh-lan-bridge 并开着 DSH。</div>';
    $('jobs').innerHTML = rest.length ? rest.map((j) => jobCard(j, true)).join('') : '<div class="empty">还没有历史任务。</div>';
  } catch (e) {
    $('self').textContent = '无法连接本机面板服务：' + e.message;
  }
}
tick();
setInterval(tick, 900);
</script>
</body>
</html>`;
}
