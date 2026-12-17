import { resolve, normalize } from 'node:path';
import { check } from './teams.mjs';

// Cooperative guard for DSH's declared file tools. It is not a filesystem sandbox.
export function writeSet(name, args) {
  if (name === 'edit' || name === 'write') return [args.file_path];
  if (name === 'str_replace_editor' && args.command !== 'view') return [args.path];
  if (name === 'apply_patch')
    return [
      ...String(args.input).matchAll(/^\*\*\* (?:Update File|Delete File|Add File|Move to): (.+)$/gm),
    ].map((m) => m[1].trim());
  return null;
}
export class WriteGuard {
  #held = new Set();
  acquire(cwd, paths) {
    check(paths.length > 0 && paths.every((p) => typeof p === 'string' && p.trim()), '无法确定写入范围');
    const keys = new Set(paths.map((p) => normalize(resolve(cwd, p)).toLowerCase()));
    check(
      [...keys].every((path) => !this.#held.has(path)),
      '其他团队任务正在写入同一路径，请先等待并复核文件',
    );
    for (const key of keys) this.#held.add(key);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const key of keys) this.#held.delete(key);
    };
  }
}
export function canWrite(worker) {
  if (!worker) return true;
  if (worker.roleId || worker.retired) return false;
  if (worker.pending?.state === 'review' || worker.pending?.state === 'sent') return false;
  return worker.pending?.action !== 'STOP';
}
