import { check, key } from './teams.mjs';

const counters = ['input', 'output', 'cacheRead', 'cacheWrite', 'total'];
export function recordUsage(rows, route, usage, retry = false) {
  let row = rows.find((r) => key(r) === key(route));
  if (!row)
    rows.push(
      (row = { provider: route.provider, model: route.model, calls: 0, retries: 0, partial: false }),
    );
  row.calls++;
  if (retry) row.retries++;
  if (!usage) {
    row.partial = true;
    return;
  }
  for (const field of counters) row[field] = (row[field] ?? 0) + usage[field];
}
export function combine(groups) {
  const result = new Map();
  for (const row of groups.flat()) {
    const id = key(row),
      current = result.get(id);
    if (!current) {
      result.set(id, { ...row });
      continue;
    }
    current.partial ||= row.partial;
    for (const field of [...counters, 'calls', 'retries'])
      if (row[field] != null) current[field] = (current[field] ?? 0) + row[field];
  }
  return [...result.values()].sort((a, b) => (b.total ?? 0) - (a.total ?? 0));
}
// Do not return raw events, tool arguments, attachments, private thinking or provider metadata.
export const redact = (text) =>
  String(text)
    .replace(/https?:\/\/[^\s<>\u3000]+[?][^\s<>\u3000]*/gi, '[已隐藏带参数链接]')
    .replace(/\b(?:sk-[a-z0-9_-]{12,}|AIza[\w-]{26,}|Bearer\s+[\w.=-]+)\b/gi, '[已隐藏凭据]')
    .replace(/((?:api[_ -]?key|access[_-]?token|password|secret)\s*[:=]\s*)\S+/gi, '$1[已隐藏]');
// The parent catalog and child header must agree; a name or a label alone is not an identity.
export function catalogEntry(catalog, worker) {
  if (!worker.id || !worker.name || !Array.isArray(catalog)) return;
  const entries = catalog.filter((c) => c.id === worker.id);
  const [entry] = entries;
  if (
    entries.length === 1 &&
    entry.mode === 'continuable' &&
    entry.name === worker.name &&
    typeof entry.label === 'string' &&
    redact(entry.label).slice(0, 500) === worker.task
  )
    return entry;
}

export function publicMessages({ session, events, inheritedEventCount = 0 }, worker, parent, catalog) {
  const invalid = '成员身份无法核对';
  const entry = catalogEntry(catalog, worker);
  check(
    entry &&
      parent &&
      session?.id === worker.id &&
      session.origin === 'subagent' &&
      session.parentSession === parent,
    '成员不属于当前主会话或任务',
  );
  check(
    Number.isSafeInteger(inheritedEventCount) &&
      inheritedEventCount >= 0 &&
      inheritedEventCount < events.length,
    invalid,
  );
  const own = events.slice(inheritedEventCount);
  const matches = (r) => r?.provider === worker.provider && r?.model === worker.model;
  let descriptor,
    verified = false;
  // Both releases use v3. Older writers embedded an exact route; newer writers append it.
  // Re-selecting the same route is harmless, but mixed-model transcripts cannot be attributed.
  for (const { type, data } of own) {
    if (type === 'subagent/descriptor') {
      check(
        !descriptor &&
          data?.provider === 'spawn' &&
          data.mode === 'continuable' &&
          data.version === 3 &&
          entry.label === data.label,
        invalid,
      );
      descriptor = data;
      if ('agentProvider' in data || 'agentModel' in data) {
        check(matches({ provider: data.agentProvider, model: data.agentModel }), invalid);
        verified = true;
      }
    } else if (type === 'model/selection') {
      check(descriptor && matches(data), invalid);
      verified = true;
    } else if (type === 'request/header') {
      check(verified && matches(data?.header?.config), invalid);
    } else if (type === 'assistant/message' || type === 'user/message') {
      check(verified, invalid);
    }
  }
  check(verified, invalid);
  const messages = [];
  for (const { type, data } of own) {
    const assistant = type === 'assistant/message';
    if (!assistant && type !== 'user/message') continue;
    const message = assistant ? data.message : data;
    if (!assistant && !['user', 'agent-message', 'subagent'].includes(message.source?.kind)) continue;
    for (const block of message.content ?? []) {
      if (block.type === 'text' && block.text.trim())
        messages.push({ role: assistant ? '成员答复' : 'Chief 派工', text: redact(block.text) });
      if (assistant && block.type === 'tool-call')
        messages.push({ role: '工具调用', text: redact(block.name) });
      if (block.type === 'file')
        messages.push({
          role: '文件引用',
          text: redact(block.attachment?.name || block.attachment?.fileName || '附件'),
        });
    }
  }
  return messages;
}
export const statusOf = (worker, now = Date.now()) => {
  if (worker.retired) return ['working', 'queued'].includes(worker.status) ? 'stopping' : 'stopped';
  if (worker.pending) {
    if (worker.pending.action === 'STOP' && worker.pending.state === 'ack')
      return worker.status === 'done'
        ? 'stopped'
        : worker.status === 'working' || worker.status === 'queued'
          ? 'stopping'
          : worker.status;
    if (worker.pending.state === 'review') return 'outdated';
    if (worker.pending.state === 'sent')
      return now - worker.pending.time > 60000 ? 'timeout' : 'waiting';
  }
  return worker.status;
};
export function revise(state) {
  state.revision++;
  const revision = state.revision;
  const active = state.workers.filter(
    (w) => !w.roleId && !w.retired && !['failed', 'stopped', 'done'].includes(w.status),
  );
  const change = { revision, targets: active.map((w) => w.id) };
  state.changes.push(change);
  for (const w of active) w.pending = { revision, state: 'review' };
}
export function relay(worker, text, fromChief, now = Date.now()) {
  const pending = worker.pending;
  if (!pending) return false;
  const match = /^\s*\[v(\d+) (UPDATE|KEEP|STOP|ACK)\]/i.exec(text);
  if (!match || +match[1] !== pending.revision) return false;
  const action = match[2].toUpperCase();
  if (fromChief && action !== 'ACK' && pending.state === 'review') {
    Object.assign(pending, { state: 'sent', time: now, action });
    return true;
  }
  if (!fromChief && action === 'ACK' && pending.state === 'sent') {
    worker.revision = pending.revision;
    pending.state = 'ack';
    return true;
  }
  return false;
}
export function changesOf(state) {
  return state.changes.slice(-12).map(({ revision, targets }) => {
    const rows = targets
      .map((id) => state.workers.find((w) => w.id === id)?.pending)
      .filter((p) => p?.revision === revision);
    const count = (kind) => rows.filter((p) => p.state === kind).length;
    const late = rows.filter((p) => p.state === 'sent' && Date.now() - p.time > 60000).length;
    return {
      revision,
      status: !targets.length
        ? '已接收 · 无运行中成员'
        : !rows.length
          ? '已被新修订替代'
          : `已接收 · 待评估 ${count('review')} · 已发 ${count('sent') + count('ack')} · 已确认 ${count('ack')}${late ? ' · 超时 ' + late : ''}`,
    };
  });
}
