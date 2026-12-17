// A board belongs to one (parent session, team) record. Only the host holds the control key.
import { randomUUID } from 'node:crypto';
import { check, key } from './teams.mjs';
import { redact, statusOf } from './records.mjs';
export const terminal = (b) => !!b && ['passed', 'closed', 'delivered'].includes(b.step);
export const editable = (b) => !!b && ['work', 'revise'].includes(b.step);
export const routeOf = ({ provider, model }) => ({ provider, model });
export const taskOf = (b, id) => b?.tasks.find((t) => t.id === id);
export const reviewRoutes = (team) => team.review.roles.flatMap((r) => (r.route ? [r.route] : []));
export function clean(value, limit, name) {
  check(
    typeof value === 'string' &&
      value.trim() &&
      value.length <= limit &&
      !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value),
    name + ' 不能为空或过长',
  );
  return redact(value.trim());
}
export function record(b, text) {
  b.seq++;
  b.log.push({ at: Date.now(), text });
  if (b.log.length > 160) b.log.shift();
}
// Never reuse a native child name, even across successive plans in the same conversation.
function nextName(state, t, others = []) {
  const used = new Set([...state.workers.map((w) => w.name), ...others.map((x) => x.dispatchName)]);
  let i = 1,
    n = t.id;
  while (used.has(n)) n = t.id + '-' + ++i;
  return n;
}
export function plan(state, team, args, route) {
  check(!state.board, '当前计划尚未结束，不能用新计划覆盖用户指派');
  check(
    Array.isArray(args.tasks) && args.tasks.length >= 1 && args.tasks.length <= 128,
    '计划须有 1–128 项任务',
  );
  const tasks = [],
    ids = new Set();
  for (const row of args.tasks) {
    check(
      typeof row?.id === 'string' &&
        /^[a-z][a-z0-9-]{0,19}$/.test(row.id) &&
        row.id !== 'lead' &&
        !ids.has(row.id),
      '请使用唯一的 1–20 位小写英文、数字、短横线任务名',
    );
    ids.add(row.id);
    const t = {
      id: row.id,
      no: tasks.length + 1,
      phase: clean(row.phase, 64, 'Phase'),
      stage: clean(row.stage, 64, 'Stage'),
      description: clean(row.description, 600, '任务描述'),
      ...routeOf(route(row)),
      locked: false,
      epoch: 0,
      status: 'waiting',
      spent: 0,
    };
    t.dispatchName = nextName(state, t, tasks);
    tasks.push(t);
  }
  const b = {
    id: randomUUID(),
    seq: 0,
    title: clean(args.title, 120, '计划名'),
    tasks,
    started: Date.now(),
    step: 'work',
    log: [],
    policy: structuredClone(team.review),
    extra: 0,
    rounds: [],
    version: 0,
    revisions: 0,
  };
  state.board = b;
  record(b, 'Chief 已提交计划，共 ' + tasks.length + ' 项任务');
  return b;
}
export function dispatchTask(state, args) {
  const b = state.board;
  check(editable(b), '必须先提交 team_plan，审核或交付期间禁止派工');
  const t = b.tasks.find((t) => t.dispatchName === args.name);
  check(t && t.status === 'waiting', '没有对应的待开始任务，请调用 team_status 核对 dispatchName');
  check(
    key(t) === key(args),
    t.locked ? '用户已锁定此任务的模型，Chief 无权更改' : '派工模型与计划不符',
  );
  return t;
}
export function reserve(state, ticket) {
  const b = state.board,
    t = dispatchTask(state, { ...ticket.route, name: ticket.name });
  check(
    b.id === ticket.planId && t.epoch === ticket.epoch && ticket.revision === state.revision,
    '任务版本已变更',
  );
  t.status = 'starting';
  t.since = Date.now();
  t.epoch++;
  ticket.epoch = t.epoch;
  record(b, t.id + ' 正在准备派工');
}
function finishTime(t) {
  if (t.since != null) {
    t.spent += Math.max(0, Date.now() - t.since);
    delete t.since;
  }
}
function requeue(state, t) {
  finishTime(t);
  t.epoch++;
  t.status = 'waiting';
  delete t.child;
  t.dispatchName = nextName(
    state,
    t,
    state.board.tasks.filter((o) => o !== t),
  );
}
export function failedStart(state, ticket) {
  const b = state.board,
    t = taskOf(b, ticket.taskId);
  if (b?.id === ticket.planId && t?.status === 'starting' && t.epoch === ticket.epoch) {
    requeue(state, t);
    record(b, t.id + ' 启动失败，可重试');
  }
}
export function bind(state, w) {
  const b = state.board,
    t = taskOf(b, w.taskId);
  if (
    !editable(b) ||
    b.id !== w.planId ||
    !t ||
    t.status !== 'starting' ||
    t.epoch !== w.epoch ||
    key(t) !== key(w) ||
    state.revision !== w.revision
  ) {
    w.retired = true;
    return false;
  }
  t.child = w.id;
  t.status = 'running';
  record(b, `${t.id} 由 ${w.model} 开始执行`);
  return true;
}
export function currentWorker(state, w) {
  if (w.retired) return false;
  const b = state.board;
  if (w.roleId)
    return (
      b?.id === w.planId &&
      b?.step === 'review' &&
      b.attempt === w.attempt &&
      w.revision === state.revision
    );
  const t = taskOf(b, w.taskId);
  return (
    editable(b) &&
    b.id === w.planId &&
    t?.child === w.id &&
    t.status === 'running' &&
    t.epoch === w.epoch &&
    key(t) === key(w)
  );
}
export function settle(state, w, hasResult) {
  const b = state.board,
    t = taskOf(b, w.taskId);
  if (w.roleId || !t || w.planId !== b.id || w.id !== t.child) return;
  if (t.status === 'stopping' && w.retired) {
    requeue(state, t);
    record(b, `${t.id} 原模型已停止，等待 ${t.model} 接手`);
    return t;
  }
  if (!currentWorker(state, w)) return;
  finishTime(t);
  if (statusOf(w) === 'done' && hasResult) {
    t.status = 'done';
    record(b, t.id + ' 已收到工作结果');
  } else {
    w.retired = true;
    requeue(state, t);
    record(b, t.id + ' 未取得有效结果，等待重新派工');
  }
}
export function routeTask(state, id, model) {
  const b = state.board,
    t = taskOf(b, id);
  check(editable(b) && t?.status === 'waiting', '仅允许调整尚未派出的任务');
  check(!t.locked, '用户已锁定模型，Chief 无权更改');
  Object.assign(t, routeOf(model));
  t.epoch++;
  record(b, id + ' 由 Chief 调度至 ' + t.model);
}
export function reopen(state, ids) {
  const b = state.board;
  check(
    editable(b) && Array.isArray(ids) && ids.length > 0 && new Set(ids).size === ids.length,
    '没有可重开的任务',
  );
  const tasks = ids.map((id) => taskOf(b, id));
  check(
    tasks.every((t) => t?.status === 'done'),
    '只可重开已完成任务',
  );
  for (const t of tasks) {
    requeue(state, t);
    record(b, t.id + ' 需要返工，保留执行模型与累计耗时');
  }
}
// Caller must validate the HTTP capability and the exact selected parent before entering.
export function assign(state, id, route) {
  const b = state.board,
    t = taskOf(b, id);
  check(
    editable(b) && t && !['starting', 'stopping'].includes(t.status),
    '当前任务不可改派，请等待交接完成',
  );
  if (!route) {
    check(t.locked, '当前任务未锁定');
    t.locked = false;
    record(b, t.id + ' 用户已解除锁定');
    return;
  }
  let old;
  if (t.status === 'running' && key(t) !== key(route)) {
    old = state.workers.find((w) => w.id === t.child);
    check(old && currentWorker(state, old), '无法确认原模型身份');
    old.retired = true;
    t.epoch++;
    t.status = 'stopping';
  } else if (t.status === 'done') requeue(state, t);
  else if (t.status === 'waiting') t.epoch++;
  Object.assign(t, routeOf(route), { locked: true });
  record(b, `${id} 用户锁定 ${route.model}${old ? '，等待旧任务停止' : ''}`);
  return old;
}
export function resumeBoard(state, live) {
  const b = state.board;
  if (!b) return;
  if (['review', 'retry'].includes(b.step)) {
    b.step = 'blocked';
    b.error = '审核因重载中断，请重试或结束';
    delete b.attempt;
    record(b, b.error);
  }
  for (const t of b.tasks) {
    if (!['starting', 'stopping', 'running'].includes(t.status)) continue;
    const w = state.workers.find((w) => w.id === t.child);
    if (w && live(w.id)) {
      w.status = 'working';
      continue;
    }
    if (w) w.retired = true;
    // A crash has no trustworthy end time. Do not bill offline time as execution.
    delete t.since;
    requeue(state, t);
    record(b, t.id + ' 运行已中断，待按原指派重试');
  }
}
export function summary(b) {
  if (!b) return '当前没有计划。普通对话直接回复，执行团队任务前先调用 team_plan。';
  return JSON.stringify({
    title: b.title,
    step: b.step,
    base: b.version,
    review: b.policy.enabled
      ? b.policy.roles.map((r) => ({
          role: r.id,
          name: r.name,
          desc: r.desc,
          images: !!r.images,
          model: r.route?.model ?? '由 Chief 分配',
        }))
      : false,
    images: publicImages(b).map(({ id, child, ref }) => ({
      id,
      task: b.tasks.find((t) => t.child === child)?.id ?? 'chief',
      width: ref.width,
      height: ref.height,
    })),
    tasks: b.tasks.map(({ id, dispatchName, provider, model, locked, status }) => ({
      id,
      dispatchName,
      provider,
      model,
      locked,
      status,
    })),
    issues: b.rounds
      .at(-1)
      ?.reports.filter((r) => !r.pass)
      .map(({ name, note }) => ({ name, note })),
    error: b.error,
  });
}
export function pickRoles(policy, choices, resolve) {
  if (!policy.enabled) return [];
  const auto = policy.roles.filter((r) => !r.route);
  choices = choices ?? [];
  check(
    Array.isArray(choices) &&
      choices.length === auto.length &&
      auto.every((r) => choices.some((c) => c.role === r.id)),
    '须为每个自动审核职责且仅为这些职责指定一个审核模型',
  );
  return policy.roles.map((r) => ({
    ...r,
    route: resolve(r.route ?? choices.find((c) => c.role === r.id), !!r.route),
  }));
}
export function candidate(b, args) {
  check(editable(b) && b.tasks.every((t) => t.status === 'done'), '须先提交计划并完成全部任务');
  check(args.base === b.version, '交付版本已过期，请检查 team_status');
  const images = imageSelection(b, args.imageIds);
  const text = clean(args.text, 64000, '公开交付文本');
  check(text === args.text.trim(), '交付内容含凭据或带参数的链接，请移除后重试');
  if (b.version) {
    check(b.step === 'revise' && b.revisions < b.policy.limit + b.extra, '未获授权继续修改');
    check(
      text !== b.latest ||
        JSON.stringify(args.imageIds ?? []) !== JSON.stringify(b.latestImages ?? []),
      '内容未更新，不能再次送审',
    );
  }
  return { version: b.version + 1, text, images, imageIds: args.imageIds ?? [] };
}
export function verdict(blocks) {
  const text = blocks
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('')
    .trim();
  let result;
  try {
    result = JSON.parse(text);
  } catch {
    check(false, '审核结论不是合法 JSON');
  }
  check(
    typeof result?.pass === 'boolean' && Object.keys(result).length === 2,
    '审核结论须包含布尔 pass 和说明 note',
  );
  return { pass: result.pass, note: clean(result.note, 1200, '审核意见') };
}
export function finishRound(b, draft, reports) {
  check(draft.version === b.version + 1 && b.pending === draft, '交付版本已失效');
  if (b.policy.enabled) {
    check(
      b.step === 'review' &&
        reports.length === b.policy.roles.length &&
        b.policy.roles.every((role) =>
          reports.some((r) => r.id === role.id && typeof r.pass === 'boolean'),
        ),
      '缺少审核结论',
    );
    b.rounds.push({ version: draft.version, reports });
  }
  b.latest = draft.text;
  b.latestImages = draft.imageIds ?? [];
  b.version = draft.version;
  b.revisions = b.version - 1;
  delete b.pending;
  delete b.error;
  delete b.attempt;
  b.step = !b.policy.enabled
    ? 'delivered'
    : reports.every((r) => r.pass)
      ? 'passed'
      : b.revisions >= b.policy.limit + b.extra
        ? 'paused'
        : 'revise';
  if (terminal(b) || b.step === 'paused') b.ended = Date.now();
  record(
    b,
    `第 ${b.version} 版 · ` +
      {
        passed: '全部审核通过',
        delivered: '已交付',
        paused: '到达上限，等待用户决定',
        revise: '已退回，按意见修改后重新送审',
      }[b.step],
  );
}
export function decide(b, op) {
  check(b && ['paused', 'blocked'].includes(b.step), '当前不需要用户决定');
  if (op === 'end') {
    if (b.pending) {
      b.latest = b.pending.text;
      b.version = b.pending.version;
      delete b.pending;
    }
    b.step = 'closed';
    b.ended = Date.now();
    record(b, '用户结束并保留未通过的最新版');
    return;
  }
  check(op === 'continue' && b.step === 'paused', '只有已到上限的任务可追加一轮');
  b.extra++;
  b.step = 'revise';
  delete b.ended;
  record(b, '用户追加 1 次修改及复审');
}
export function handoff(b) {
  if (!b) return 'Chief 尚未提交计划，未开始派工或交付。请要求 Chief 使用 team_plan 提交计划。';
  if (b.step === 'blocked') return `审核未完成：${b.error}。请在任务看板重试或结束，不会自动通过。`;
  if (terminal(b) || b.step === 'paused') {
    const notes = b.rounds
      .at(-1)
      ?.reports.filter((r) => !r.pass)
      .map((r) => `- ${r.name}：${r.note}`)
      .join('\n');
    const prefix =
      b.step === 'paused'
        ? '已达到修改上限，审核未通过。是否继续迭代？请在看板选择「再迭代 1 次」或「结束并保留」。'
        : b.step === 'closed'
          ? '已结束，审核未通过。'
          : '';
    return [prefix, b.latest, notes ? '未通过项：\n' + notes : ''].filter(Boolean).join('\n\n');
  }
  return b.step === 'revise'
    ? '本版已退回，尚待修改和复审。'
    : '计划尚未完成交付，请在任务看板查看进度。';
}
// Images are selected only from tool results which DSH already admitted in this plan.
// No file path, URL, base64 blob or model-supplied attachment reference is accepted.
export function captureImages(b, worker, blocks) {
  if (!editable(b) || !b.policy.enabled || !b.policy.roles.some((r) => r.images)) return false;
  const images = (b.images ??= []);
  let added = false;
  for (const block of blocks ?? []) {
    const ref = block.attachment;
    if (
      block.type !== 'image' ||
      block.offloaded ||
      !/^sha256:[0-9a-f]{64}$/.test(ref?.attachmentId) ||
      !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(ref.mediaType) ||
      ![ref.bytes, ref.width, ref.height].every((n) => Number.isSafeInteger(n) && n > 0)
    )
      continue;
    if (
      images.some(
        (e) => e.ref.attachmentId === ref.attachmentId && e.child === (worker?.id ?? null),
      )
    )
      continue;
    const { attachmentId, mediaType, bytes, width, height } = ref;
    const image = {
      id: 'img-' + ((b.imageSeq ?? 0) + 1),
      ref: { attachmentId, mediaType, bytes, width, height },
      child: worker?.id ?? null,
    };
    b.imageSeq = (b.imageSeq ?? 0) + 1;
    images.push(image);
    if (images.length > 24) images.shift();
    added = true;
  }
  return added;
}
export const publicImages = (b) =>
  (b.images ?? []).filter(
    (x) => !x.child || b.tasks.some((t) => t.child === x.child && t.status === 'done'),
  );
export function imageSelection(b, ids) {
  const wanted = b.policy.enabled && b.policy.roles.some((r) => r.images);
  if (!wanted) {
    check(!ids?.length, '未授权发送图片');
    return [];
  }
  check(
    Array.isArray(ids) && ids.length >= 1 && ids.length <= 4 && new Set(ids).size === ids.length,
    '需要图像审核，请用 team_status 选择 1–4 个本计划的图片编号',
  );
  return ids.map((id) => {
    const image = publicImages(b).find((x) => x.id === id);
    check(image, '图片未授权、工作已改派或该图片已过期');
    return { type: 'image', attachment: structuredClone(image.ref) };
  });
}

const block = (text) => ({ type: 'text', text });
// Normal models, titles, compression and auxiliary requests never use this gate.
// A planned delivery must be the exact candidate, never an unchecked post-review rewrite.
function* present(b) {
  const text = handoff(b);
  yield { type: 'block-start', index: 0, blockType: 'text' };
  yield { type: 'text-delta', index: 0, text };
  yield { type: 'block-end', index: 0, block: block(text) };
  yield { type: 'finish', reason: { kind: 'stop' } };
}
export async function* guarded(stream, state, step = {}) {
  // Stop here before advancing the lazy metered stream: the final turn costs no extra Chief call.
  if (terminal(state.board) || ['paused', 'blocked'].includes(state.board?.step))
    return yield* present(state.board);
  const chunks = [];
  let tool = false;
  let partialTool = false;
  for await (const c of stream) {
    if (c.type === 'usage') {
      yield c;
      continue;
    }
    if (c.type !== 'finish') {
      chunks.push(c);
      if (c.type === 'tool-call-delta' || (c.type === 'block-start' && c.blockType === 'tool-call'))
        partialTool = true;
      if (c.type === 'block-end' && c.block.type === 'tool-call') {
        tool = true;
        // A rejected plan, work tool or delegation must not turn its next draft into a chat reply.
        if (!['team_status', 'list_subagent_models', 'ask_user_question'].includes(c.block.name))
          step.workAttempted = true;
      }
      continue;
    }
    if (['error', 'aborted'].includes(c.reason.kind)) {
      yield c;
      return;
    }
    if (tool) {
      // Keep DSH's original block indices and tool arguments, never leak draft prose in a tool preamble.
      const prose = new Set(
        chunks
          .filter((x) => x.type === 'block-start' && x.blockType === 'text')
          .map((x) => x.index),
      );
      for (const x of chunks) {
        if (!prose.has(x.index)) {
          yield x;
          continue;
        }
        if (x.type === 'block-start') {
          yield x;
          yield { type: 'text-delta', index: x.index, text: '正在处理团队任务。' };
        }
        if (x.type === 'block-end')
          yield { type: 'block-end', index: x.index, block: block('正在处理团队任务。') };
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
    } else if (
      !state.board &&
      !step.workAttempted &&
      !partialTool &&
      ['stop', 'max-tokens'].includes(c.reason.kind)
    ) {
      // Wait for finish: prose can precede a tool call. Preserve DSH's normal reply and replay data.
      yield* chunks;
      yield c;
    } else {
      yield* present(state.board);
    }
    return;
  }
}
