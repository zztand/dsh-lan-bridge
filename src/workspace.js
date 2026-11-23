import path from 'node:path';

function idOf(ws) {
  return ws?.id ?? ws?.workspaceId ?? ws?.uid ?? null;
}

function titleOf(ws) {
  return ws?.title ?? ws?.name ?? '';
}

/**
 * 确保「被控端工作」工作区存在，路径就是任务根目录。
 * 被控端收到的所有任务会话都以这个目录作为 cwd，所以它们会一起出现在这个工作区下面。
 */
export async function ensureWorkerWorkspace(ctx, { dir, title, log }) {
  const registry = ctx.get ? ctx.get('workspaceRegistry') : undefined;
  if (!registry || typeof registry.create !== 'function') {
    return { ok: false, reason: 'no-registry' };
  }
  const target = path.resolve(dir || '.');
  let existing = null;
  try {
    if (typeof registry.resolveByPath === 'function') {
      existing = await registry.resolveByPath(target);
    }
  } catch (e) {
    log?.warn?.(`查找工作区失败: ${e?.message || e}`);
  }
  if (!existing && typeof registry.list === 'function') {
    try {
      const all = await registry.list();
      existing = (Array.isArray(all) ? all : [])
        .find((w) => String(w?.path || '').toLowerCase() === target.toLowerCase()) || null;
    } catch {}
  }
  if (existing) {
    return { ok: true, created: false, id: idOf(existing), title: titleOf(existing) || title, path: target };
  }
  try {
    const ws = await registry.create(target, title);
    return { ok: true, created: true, id: idOf(ws), title, path: target };
  } catch (e) {
    log?.warn?.(`创建工作区「${title}」失败: ${e?.message || e}`);
    return { ok: false, reason: e?.message || String(e) };
  }
}
