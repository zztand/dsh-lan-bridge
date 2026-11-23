const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(text) {
  return String(text ?? '').replace(ANSI, '');
}

export function firstLine(text, max = 160) {
  const s = stripAnsi(text).trim().split(/\r?\n/).find((l) => l.trim()) || '';
  return s.length > max ? `${s.slice(0, max)}…` : s;
}
