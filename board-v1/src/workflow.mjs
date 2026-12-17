// Pure, JSON-serializable task state. The caller must authenticate actors and supply the
// current roster. This module deliberately has no provider, model or filesystem access.
export function requireThat(ok, message) {
  if (!ok) throw new Error(message);
}
const must = requireThat;
const label = (s, max = 500) => typeof s === 'string' && s.trim().length > 0 && s.length <= max;
const key = (s) => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,60}$/.test(s);
export const pad = (n) => String(n).padStart(2, '0');
export function clock(s) {
  return [
    ...(s >= 3600 ? [pad(Math.floor(s / 3600))] : []),
    pad(Math.floor(s / 60) % 60),
    pad(s % 60),
  ].join(':');
}
export const getTask = (b, id) => b.tasks.find((t) => t.id === id);
export const getModel = (b, id) => b.roster.find((m) => m.id === id);
export const duration = (b, t) => t.spent + (t.start == null ? 0 : b.now - t.start);
export function tally(rows) {
  return {
    all: rows.length,
    done: rows.filter((t) => t.status === 'done').length,
    active: rows.filter((t) => ['running', 'stopping'].includes(t.status)).length,
    waiting: rows.filter((t) => t.status === 'waiting').length,
  };
}
function validRoute(b, id, role = 'work') {
  const m = getModel(b, id);
  must(m?.[role] && m.authorized && m.available, '模型未授权、不可用或职责不符，不能自动更换');
  return m;
}
export function initial(roster, policy) {
  must(
    Array.isArray(roster) &&
      roster.length &&
      roster.every((m) => key(m.id) && label(m.name)) &&
      new Set(roster.map((m) => m.id)).size === roster.length,
    '模型名册无效',
  );
  return {
    roster: structuredClone(roster),
    plan: null,
    tasks: [],
    now: 0,
    log: [],
    step: 'planning',
    policy: structuredClone(policy),
    reviews: [],
    artifacts: [],
    revisions: 0,
    extra: 0,
  };
}
export function log(b, text) {
  b.log.push({ at: b.now, text });
}
export function advance(b, second) {
  must(Number.isSafeInteger(second) && second >= b.now, '时钟不能回退');
  b.now = second;
}
export function plan(b, input) {
  must(b.step === 'planning' && !b.plan, '不得替换现行计划来绕过用户指派');
  must(
    label(input?.name) && key(input.id) && Array.isArray(input.phases) && input.phases.length,
    'Chief 必须先提交完整计划',
  );
  const ids = new Set(),
    tasks = [],
    phases = [];
  function unique(id) {
    must(key(id) && !ids.has(id), '计划编号重复或无效');
    ids.add(id);
  }
  for (const p of input.phases) {
    unique(p.id);
    must(label(p.name) && Array.isArray(p.stages) && p.stages.length, '缺少阶段或分组');
    const stages = [];
    for (const s of p.stages) {
      unique(s.id);
      must(label(s.name) && Array.isArray(s.tasks) && s.tasks.length, '分组需要任务');
      for (const t of s.tasks) {
        unique(t.id);
        must(label(t.title, 100) && label(t.desc, 1600), '任务标题和描述不能为空');
        validRoute(b, t.model);
        tasks.push({
          id: t.id,
          title: t.title,
          desc: t.desc,
          phase: p.id,
          stage: s.id,
          no: tasks.length + 1,
          model: t.model,
          locked: false,
          status: 'waiting',
          spent: 0,
          start: null,
          epoch: 0,
        });
      }
      stages.push({ id: s.id, name: s.name, number: stages.length + 1 });
    }
    phases.push({ id: p.id, name: p.name, stages });
  }
  must(tasks.length <= 256, '单份计划最多 256 项任务');
  b.plan = { id: input.id, name: input.name, phases };
  b.tasks = tasks;
  b.step = 'work';
  log(b, `Chief 提交计划：${tasks.length} 项任务`);
}
function current(b, id, epoch) {
  must(b.plan && b.step === 'work', '没有可执行的计划');
  const task = getTask(b, id);
  must(task && task.epoch === epoch, '未知任务或任务版本已过期');
  return task;
}
export function dispatch(b, id, model, epoch) {
  const t = current(b, id, epoch);
  must(t.status === 'waiting', '请等待原任务停止或完成');
  must(!t.locked || t.model === model, '用户已锁定模型，Chief 不能改派');
  validRoute(b, model);
  t.model = model;
  t.epoch++;
  t.status = 'running';
  t.start = b.now;
  log(b, `Task ${pad(t.no)} / ${getModel(b, model).name} 开始执行`);
  return { plan: b.plan.id, id, epoch: t.epoch, model };
}
export function complete(b, ticket) {
  const t = current(b, ticket.id, ticket.epoch);
  must(
    ticket.plan === b.plan.id && t.status === 'running' && t.model === ticket.model,
    '无效交付，不接受旧模型的结果',
  );
  t.spent = duration(b, t);
  t.start = null;
  t.status = 'done';
  log(b, `Task ${pad(t.no)} / ${t.title} 已完成`);
}
// Only expose these two operations to a verified user, never as model-callable tools.
export function pin(b, id, model, epoch) {
  const t = current(b, id, epoch);
  validRoute(b, model);
  must(t.status !== 'stopping', '原模型尚未停止');
  const prior = t.model;
  const same = prior === model;
  if (t.status === 'running' && !same) {
    t.stopping = { epoch: t.epoch, model: prior };
    t.status = 'stopping';
    t.epoch++;
  } else if (t.status === 'done') {
    t.status = 'waiting';
    t.epoch++;
  } else if (t.status === 'waiting') t.epoch++;
  t.model = model;
  t.locked = true;
  log(
    b,
    `用户锁定 Task ${pad(t.no)} / ${getModel(b, model).name}${t.stopping ? '，等待原模型停止' : ''}`,
  );
}
export function stopped(b, ticket) {
  const t = getTask(b, ticket.id);
  must(
    b.step === 'work' &&
      ticket.plan === b.plan.id &&
      t?.status === 'stopping' &&
      t.stopping?.epoch === ticket.epoch &&
      t.stopping.model === ticket.model,
    '停止回执不匹配',
  );
  t.spent = duration(b, t);
  t.start = null;
  t.status = 'waiting';
  delete t.stopping;
  log(b, `Task ${pad(t.no)} / 原模型已停止`);
}
export function unpin(b, id, epoch) {
  const t = current(b, id, epoch);
  must(t.locked && t.status !== 'stopping', '暂不能解除指派');
  t.locked = false;
  log(b, `用户将 Task ${pad(t.no)} 交还 Chief 调度`);
}
export function policyCheck(b, p) {
  must(
    typeof p?.enabled === 'boolean' && Number.isSafeInteger(p.limit) && p.limit >= 1 && p.limit <= 99,
    '自动修改上限须为 1 至 99 的整数',
  );
  must(
    Array.isArray(p.roles) && p.roles.length <= 12 && (!p.enabled || p.roles.length),
    '启用迭代时至少需要一个审核角色，最多 12 个',
  );
  const ids = new Set();
  for (const r of p.roles) {
    must(
      key(r.id) && !ids.has(r.id) && label(r.name, 48) && label(r.desc, 800),
      '请填写审核职责和验收标准，编号不能重复',
    );
    ids.add(r.id);
    if (r.model !== 'auto') validRoute(b, r.model, 'review');
  }
  return structuredClone(p);
}
export function configure(b, p) {
  must(['work', 'planning'].includes(b.step), '本次审核已开始，不能中途更换审核规则');
  b.policy = policyCheck(b, p);
  log(
    b,
    p.enabled ? `已配置 ${p.roles.length} 个审核角色 / 自动修改上限 ${p.limit} 次` : '已关闭迭代模式',
  );
}
export function submit(b, text) {
  must(
    b.plan && b.step === 'work' && b.tasks.length && b.tasks.every((t) => t.status === 'done'),
    '必须先提交计划并完成全部任务',
  );
  must(label(text, 100000), '交付物不能为空');
  policyCheck(b, b.policy);
  b.artifacts.push({ version: 1, text });
  b.step = b.policy.enabled ? 'review' : 'delivered';
  log(b, b.policy.enabled ? '已交付初稿给审核模型' : '迭代关闭，已直接交付');
}
export function decide(b, choice) {
  must(b.step === 'paused' && ['continue', 'end'].includes(choice), '需要用户在暂停时明确决定');
  if (choice === 'end') {
    b.step = 'closed';
    log(b, '用户结束迭代，保留未过项和最新成果');
  } else {
    b.step = 'revise';
    b.extra++;
    log(b, '用户明确追加 1 次修改与复审');
  }
}
const pending = new WeakSet();
// Each callback receives a snapshot, not the mutable state, and cannot approve another role's work.
// Errors leave the current version retryable without consuming a revision. A host must persist
// these checkpoints and authenticate the callback's run and role when connecting real models.
export async function runReview(b, io, signal) {
  must(!pending.has(b) && ['review', 'revise'].includes(b.step), '审核未启动或已经在进行');
  pending.add(b);
  try {
    while (['review', 'revise'].includes(b.step)) {
      signal?.throwIfAborted();
      const a = b.artifacts.at(-1);
      const v = a.version;
      if (b.step === 'revise') {
        must(b.revisions < b.policy.limit + b.extra, '未获授权继续迭代');
        const issues = b.reviews.at(-1).reports.filter((x) => !x.pass);
        const owners = b.tasks.map(({ id, model, locked }) => ({ id, model, locked }));
        for (const o of owners) validRoute(b, o.model);
        const update = await io.revise(structuredClone({ artifact: a, issues, owners }), signal);
        signal?.throwIfAborted();
        must(
          b.step === 'revise' &&
            b.artifacts.at(-1) === a &&
            update?.base === v &&
            label(update.text, 100000) &&
            update.text.trim() !== a.text.trim(),
          '修改结果缺失、过期或没有变化',
        );
        b.revisions++;
        b.artifacts.push({ version: v + 1, text: update.text });
        b.step = 'review';
        log(b, `修改 ${b.revisions} / 第 ${v + 1} 版已重新送审`);
        continue;
      }
      const batch = [];
      for (const r of b.policy.roles) {
        const model =
          r.model === 'auto'
            ? await io.choose(
                structuredClone(r),
                structuredClone(b.roster.filter((m) => m.review && m.authorized && m.available)),
                signal,
              )
            : r.model;
        validRoute(b, model, 'review');
        batch.push({ ...r, model });
      }
      must(batch.length > 0, '不能跳过审核');
      signal?.throwIfAborted();
      const results = await Promise.allSettled(
        batch.map(async (role) => {
          const response = await io.review(structuredClone({ role, artifact: a }), signal);
          must(
            response?.version === v &&
              response.role === role.id &&
              response.model === role.model &&
              typeof response.pass === 'boolean' &&
              label(response.note, 1200),
            '审核回执缺失、过期或身份不符',
          );
          return {
            role: role.id,
            name: role.name,
            model: role.model,
            pass: response.pass,
            note: response.note.trim(),
          };
        }),
      );
      signal?.throwIfAborted();
      const failure = results.find((r) => r.status === 'rejected');
      if (failure) throw failure.reason;
      must(b.step === 'review' && b.artifacts.at(-1) === a, '成果版本已更新，请重新核对');
      for (const role of batch) validRoute(b, role.model, 'review');
      const reports = results.map((r) => r.value),
        pass = reports.every((r) => r.pass);
      b.reviews.push({ version: v, reports });
      log(
        b,
        `第 ${v} 版 / ${reports.filter((r) => r.pass).length} 项通过，${reports.filter((r) => !r.pass).length} 项退回`,
      );
      b.step = pass ? 'passed' : b.revisions >= b.policy.limit + b.extra ? 'paused' : 'revise';
    }
    log(b, b.step === 'paused' ? '已交付最新版及未过项，等待用户决定' : '全部审核通过，已交付最新版');
    return b.step;
  } finally {
    pending.delete(b);
  }
}
