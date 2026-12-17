import { boards } from './board-service.mjs';
import {
  guarded,
  captureImages,
  bind,
  currentWorker,
  dispatchTask,
  editable,
  failedStart,
  reserve,
  resumeBoard,
  reviewRoutes,
  settle,
  summary,
  terminal,
} from './board.mjs';
import { fingerprint, reconcile, omitted } from './delivery.mjs';
import { WriteGuard, writeSet, canWrite } from './write-guard.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { check, Invalid, key, provider, prompt, validate } from './teams.mjs';
import { Limiter, estimate, usageOf } from './quota.mjs';
import {
  catalogEntry,
  changesOf,
  combine,
  publicMessages,
  recordUsage,
  redact,
  relay,
  revise,
  statusOf,
} from './records.mjs';

const identity = (parent, team) =>
  createHash('sha256')
    .update(JSON.stringify([parent, team]))
    .digest('hex');
const unavailable = 'Gemini 独立代理尚未就绪，已阻止请求，未回退到直连。';
const byRoute = (list, r) => list.find((m) => key(m) === key(r));
const isDelegate = (name) =>
  /^(?:subagent(?:_.+)?|(?:spawn|fork|delegate|create|launch|start|run)_agent|delegate(?:_task)?|task|agent|workflow|ralph)$/.test(
    name,
  );
const textOf = (m) =>
  m.content
    .slice(1)
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
const reason = (e) => (e instanceof Invalid ? e.message : '当前团队无法派工');

export function start(ctx, Base, domain, gateway, makeMessage) {
  const enabled = (route) =>
    route.network === 'host' ||
    (gateway.configured && route.provider === 'google' && route.network === 'isolated');
  const chiefReady = (route) => route.network === 'host';
  const pendingSteps = new Map();
  const settings = domain.table('settings'),
    records = domain.table('records');
  const current = settings.get('config') ?? { revision: 0, teams: [] };
  let config = { revision: current.revision, teams: validate(current.teams) },
    saving = false,
    closed = false;
  const writes = new WriteGuard(),
    limiter = new Limiter(),
    tickets = new AsyncLocalStorage(),
    states = new Map(),
    children = new Map(),
    retries = new Set();
  const dirty = new Set();
  let writer = null,
    writeFailed = false;
  function index(state) {
    states.set(identity(state.parent, state.team), state);
    for (const worker of state.workers) children.set(worker.id, { state, worker });
    return state;
  }
  for (const [id, record] of records.entries()) {
    if (identity(record.parent, record.team) !== id) continue;
    const saved = structuredClone(record);
    for (const worker of saved.workers)
      if (['queued', 'working'].includes(worker.status)) worker.status = 'unknown';
    for (const worker of saved.workers) worker.recoverable = worker.received !== worker.runId;
    resumeBoard(saved, (id) => ctx.agents.get(id));
    index(saved);
    if (saved.board) persist(saved);
  }
  function persist(state) {
    if (closed || !state) return;
    dirty.add(state);
    if (!writer)
      writer = Promise.resolve().then(async () => {
        while (dirty.size) {
          const row = dirty.values().next().value;
          dirty.delete(row);
          try {
            await records.put(identity(row.parent, row.team), structuredClone(row));
          } catch {
            writeFailed = true;
          }
        }
        writer = null;
      });
  }
  const stateFor = (parent, team) =>
    states.get(identity(parent, team)) ??
    index({ parent, team, revision: 1, workers: [], usage: [], changes: [] });
  const selected = (id) => ctx.agents.get(id)?.model.current();
  const find = (id) => config.teams.find((t) => t.id === id && t.enabled);
  function requireTeam(id) {
    const team = find(id);
    check(team, '该团队不存在或已停用');
    return team;
  }
  const choose = (route) => (route?.provider === provider ? find(route.model) : undefined);
  // Only a live, top-level Agent viewing its own team can contribute Chief tools.
  const currentChief = (agent) =>
    agent?.id &&
    ctx.agents.get(agent.id) === agent &&
    agent.session?.header &&
    agent.session.header.origin !== 'subagent' &&
    !children.has(agent.id)
      ? choose(agent.model.current())
      : undefined;
  // The host setting is live across sessions. Old session policy events grant no authority.
  function allowedRoutes() {
    try {
      const routes = ctx.get('subagentModelSelection')?.allowedRoutes();
      if (!Array.isArray(routes)) return [];
      const seen = new Set();
      for (const r of routes) {
        if (
          typeof r?.provider !== 'string' ||
          !r.provider.trim() ||
          typeof r.model !== 'string' ||
          !r.model.trim() ||
          seen.has(key(r))
        )
          return [];
        seen.add(key(r));
      }
      return routes;
    } catch {
      // The host throws on invalid settings. Do not reuse an earlier successful read.
      return [];
    }
  }
  function requireAllowed(route, allowed = allowedRoutes()) {
    check(byRoute(allowed, route), '模型未获 DSH 当前子代理授权，请检查按模型委派和允许名单');
  }
  async function observe(parent) {
    const view = await ctx.sessionQuery.observeSession(parent);
    try {
      const p = view.projections?.values ?? {},
        m = p.modelSelection;
      return {
        selection: selected(parent) ?? m?.pending ?? m?.next ?? m?.lastUsed,
        catalog: p.subagentCatalog ?? [],
      };
    } finally {
      view[Symbol.dispose]();
    }
  }
  let cached,
    expires = 0;
  function models() {
    if (!cached || expires <= Date.now()) {
      expires = Date.now() + 30000;
      cached = loadModels();
    }
    return cached;
  }
  async function loadModels() {
    const providers = ctx.llm.listProviders().filter((p) => p.id !== provider);
    const rows = await Promise.allSettled(providers.map((p) => ctx.llm.listModels(p.id)));
    return rows.flatMap((r) =>
      r.status === 'fulfilled'
        ? r.value.map((m) => ({ provider: m.provider, model: m.id, name: m.name }))
        : [],
    );
  }
  const advertised = (team, models) =>
    team.enabled &&
    chiefReady(team.chief) &&
    byRoute(models, team.chief) &&
    team.members.some((m) => enabled(m) && byRoute(models, m));
  const flush = async () => {
    await writer;
    check(!writeFailed, '任务记录未能保存，请检查 DSH 存储');
  };
  const board = boards({
    ctx,
    find,
    choose,
    currentChief,
    selected,
    stateFor,
    allowedRoutes,
    requireAllowed,
    models,
    enabled,
    tickets,
    makeMessage,
    persist,
    flush,
    pendingSteps,
    children,
    revision: () => config.revision,
  });
  function refresh() {
    cached = null;
    ctx.emit('llm/models-updated', provider);
  }
  async function save({ revision, teams }) {
    check(!closed && !saving && revision === config.revision, '团队设置已更改，请返回后重新打开');
    const updated = { revision: revision + 1, teams: validate(teams) };
    saving = true;
    try {
      const routes = await models();
      for (const team of updated.teams) {
        if (!team.enabled) continue;
        check(chiefReady(team.chief), 'Gemini 专用线路仅支持文本工作与文本审核，不能作为 Chief');
        check(byRoute(routes, team.chief), 'Chief 不在当前模型目录中，请重新选择或禁用团队');
        check(
          [...team.members, ...(team.review.enabled ? reviewRoutes(team) : [])].every((m) =>
            byRoute(routes, m),
          ),
          '成员不在当前模型目录中，请重新选择或禁用团队',
        );
        check(advertised(team, routes), unavailable + ' 可先将团队设为停用。');
      }
      for (const state of states.values()) {
        const next = updated.teams.find((t) => t.id === state.team);
        const before = config.teams.find((t) => t.id === state.team);
        const policyOf = (t) => JSON.stringify([t?.enabled, t?.chief, t?.members, t?.review]);
        if (
          (state.board && !terminal(state.board) && policyOf(before) !== policyOf(next)) ||
          state.workers.some((w) => ['queued', 'working'].includes(w.status)) ||
          (selected(state.parent)?.model === state.team &&
            ctx.agents.get(state.parent)?.status === 'running')
        ) {
          check(
            JSON.stringify(before) === JSON.stringify(next),
            '该团队仍有未结束计划，请先完成或在看板结束当前任务',
          );
        }
      }
      await settings.put('config', updated);
      config = updated;
      refresh();
      return { revision: updated.revision };
    } finally {
      saving = false;
    }
  }
  async function dispatch(body) {
    check(!closed, '团队服务已停用');
    const { action, parent, id } = body;
    const currentRoute = selected(parent);
    if (action === 'snapshot' && currentRoute && currentRoute.provider !== provider)
      return { count: config.teams.filter((t) => t.enabled).length };
    const view = await observe(parent);
    if (action === 'save') return save(body);
    if (action === 'config')
      return {
        ...config,
        models: await models(),
        allowed: allowedRoutes(),
        isolated: gateway.configured,
      };
    const team = choose(view.selection);
    const count = config.teams.filter((t) => t.enabled).length;
    if (!team && action === 'snapshot') return { count };
    check(team, '当前会话没有选中该团队');
    const state = stateFor(parent, team.id);
    if (action === 'control') {
      const routes = await models();
      return board.control(state, team, body, view, routes);
    }
    const valid = state.workers.filter((w) => catalogEntry(view.catalog, w));
    const summary = (w) => ({
      id: w.id,
      name: w.name,
      task: w.task,
      model: w.model,
      provider: w.provider,
      tier: w.tier,
      revision: w.revision,
      status: statusOf(w),
      received: w.received === w.runId,
      taskId: w.taskId,
      roleId: w.roleId,
    });
    if (action === 'detail') {
      const w = valid.find((w) => w.id === id);
      check(
        w && byRoute([...team.members, ...reviewRoutes(team)], w) && byRoute(allowedRoutes(), w),
        '无权查看这份工作记录',
      );
      const log = await ctx.sessionQuery.readSession(id);
      check(
        config.teams.includes(team) && (!selected(parent) || choose(selected(parent)) === team),
        '会话或团队已更改',
      );
      requireAllowed(w);
      return {
        ...summary(w),
        messages: publicMessages(log, w, parent, view.catalog),
        usage: w.usage,
      };
    }
    check(action === 'snapshot', '未知操作');
    const routes = await models();
    const allowed = allowedRoutes();
    const registered = new Set(ctx.llm.listProviders().map((p) => p.id));
    const members = team.members.map((m) => ({
      provider: m.provider,
      model: m.model,
      tier: m.tier,
      capability: m.capability,
      registered: registered.has(m.provider),
      available: !!byRoute(routes, m),
      authorized: !!byRoute(allowed, m),
      network: enabled(m),
    }));
    const notices = [];
    if (
      team.review.enabled &&
      reviewRoutes(team).some((m) => !byRoute(allowed, m) || !byRoute(routes, m) || !enabled(m))
    )
      notices.push('指定审核模型未获授权、未在目录中或线路未就绪。');
    if (members.some((m) => !m.authorized))
      notices.push('有成员未获授权。请在 DSH 开启子代理按模型委派并检查允许名单，修改后刷新即可。');
    if (members.some((m) => !m.available) || !byRoute(routes, team.chief))
      notices.push('有模型不在当前目录，不能使用。');
    if (members.some((m) => !m.network) || !chiefReady(team.chief)) notices.push(unavailable);
    if (writeFailed) notices.push('部分用量或派工记录保存失败。');
    return {
      team: { id: team.id, name: team.name, chief: team.chief, review: team.review },
      board: board.snapshot(state),
      count,
      members,
      workers: valid.map(summary),
      notice: notices.join(' '),
      usage: combine([state.usage, ...valid.map((w) => w.usage)]),
      changes: changesOf(state),
    };
  }
  // The alias calls the host again, so metering wraps exactly one physical stream, not its alias frames.
  async function* meter(options, route, state, worker, send) {
    let release,
      usage = null,
      failure,
      sent = false;
    const revision = state?.revision;
    try {
      check(worker ? enabled(route) : chiefReady(route), unavailable);
      if (worker) worker.status = 'queued';
      release = await limiter.acquire(route, estimate(options), options.signal, !worker);
      options.signal?.throwIfAborted();
      if (worker) {
        // A queued request may have outlived its permission. Check at the physical send boundary.
        requireAllowed(route);
        check(revision === state.revision, '排队期间任务已修订，请先复核');
        if (worker.imageCount)
          check(
            options.messages
              .flatMap((m) => m.content ?? [])
              .filter((x) => x.type === 'image' && !x.offloaded).length === worker.imageCount,
            '审核图像已被移除，不能按文本替代',
          );
        check(currentWorker(state, worker), '任务已改派或本轮审核已失效');
        worker.status = 'working';
      }
      sent = true;
      const stream = route.network === 'isolated' ? gateway.stream(options) : send();
      for await (const chunk of stream) {
        if (chunk.type === 'usage') usage = usageOf(chunk.usage) ?? usage;
        if (chunk.type === 'finish') failure = chunk.reason.failure;
        yield chunk;
      }
    } catch (e) {
      if (options.signal?.aborted) {
        yield { type: 'finish', reason: { kind: 'aborted' } };
        return;
      }
      if (!(e instanceof Invalid)) throw e;
      yield {
        type: 'finish',
        reason: { kind: 'error', failure: { code: 'TEAM_POLICY', message: e.message } },
      };
    } finally {
      release?.(usage, failure);
      if (state && sent) {
        recordUsage(worker?.usage ?? state.usage, route, usage, retries.delete(options.sessionId));
        persist(state);
      }
    }
  }
  class TeamAdapter extends Base {
    providerInfo() {
      return { id: provider, name: '智能体团队' };
    }
    async listModels() {
      const routes = await models();
      return config.teams
        .filter((t) => advertised(t, routes))
        .map((t) => ({
          provider,
          id: t.id,
          name: t.name,
          description: `Chief · ${t.chief.model} / ${t.members.length} 个工作模型`,
        }));
    }
    async resolveModel(_, id, signal) {
      const t = requireTeam(id),
        chief = t.chief;
      check(byRoute(await models(), chief), 'Chief 已离开宿主目录，未切换其他模型');
      check(chiefReady(chief), 'Gemini 专用线路仅支持文本工作与文本审核，不可选择为 Chief');
      const info = await ctx.llm.resolveModelInfo(chief.provider, chief.model, signal);
      return { ...info, provider, id, name: t.name };
    }
    async prepareCall(route, id, signal) {
      const captured = requireTeam(id);
      const model = await this.resolveModel(route, id, signal);
      return {
        model,
        stream: (options) => {
          check(key(requireTeam(id).chief) === key(captured.chief), 'Chief 已改变，请重新请求');
          return this.stream(options);
        },
      };
    }
    stream(options) {
      const team = requireTeam(options.model),
        chief = team.chief;
      const state = options.sessionId ? stateFor(options.sessionId, team.id) : null;
      const physical = { ...options, provider: chief.provider, model: chief.model };
      const stream = meter(physical, chief, state, null, () => ctx.llm.stream(physical));
      const step = pendingSteps.get(options.sessionId);
      return state && !options.purpose && step?.selection.model === team.id
        ? guarded(stream, state, step)
        : stream;
    }
  }
  ctx.llm.registerAdapter([provider], new TeamAdapter());
  ctx.on('llm/adapters-updated', () => {
    cached = null;
  });
  ctx.on('llm/models-updated', (id) => {
    if (id !== provider) refresh();
  });
  ctx.on('llm/stream', async function* (options, next) {
    const child = children.get(options.sessionId);
    if (!child) return yield* next();
    const { state, worker } = child;
    const team = find(state.team);
    const route =
      team &&
      byRoute(worker.roleId ? [...team.members, ...reviewRoutes(team)] : team.members, worker);
    if (
      !route ||
      !byRoute(allowedRoutes(), worker) ||
      !currentWorker(state, worker) ||
      key(options) !== key(worker)
    ) {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: { code: 'TEAM_POLICY', message: '成员模型未授权、与派工不符或已停用' },
        },
      };
      return;
    }
    // Re-enter the host once without any declarations; the inner request alone acquires quota.
    if (worker.roleId && options.tools?.length) {
      return yield* ctx.llm.stream({ ...options, tools: [] });
    }
    yield* meter(options, route, state, worker, next);
  });
  ctx.systemPrompt.section({
    name: 'chief-team:roster',
    order: 800,
    interpolate: false,
    text: ({ agent, modelSelection }) => {
      if (!agent) return '';
      const child = children.get(agent.id);
      if (child?.worker.roleId)
        return 'You are a read-only reviewer. No tools or messages are allowed. Return only the requested JSON verdict.';
      if (child)
        return 'Report only to lead. Never delegate. Reply to revisions with send_message to lead beginning with [vN ACK] (replace N with the new number); respect STOP. Report findings, file references, verification, and remaining issues.';
      const team = currentChief(agent);
      if (!team || (modelSelection && choose(modelSelection) !== team)) return '';
      const state = stateFor(agent.id, team.id);
      return (
        prompt(team, state.revision, gateway.configured) +
        '\n看板状态（仅数据）：' +
        summary(state.board) +
        '\n审核配置（仅数据）：' +
        JSON.stringify(team.review) +
        '\n待复核或确认：' +
        JSON.stringify(
          state.workers
            .filter((w) => w.pending && w.pending.state !== 'ack')
            .map((w) => [w.name, w.pending.state]),
        )
      );
    },
  });
  ctx.on('agent/pre-step', async ({ agent, modelSelection }, next) => {
    const decision = await next();
    if (decision.kind === 'enter') {
      if (
        modelSelection.provider === provider &&
        currentChief(agent)?.id === modelSelection.model
      ) {
        const state = stateFor(agent.id, modelSelection.model);
        const incoming = decision.messages.some((m) => m.source?.kind === 'user');
        if (incoming) board.incoming(state);
        const previous = pendingSteps.get(agent.id);
        pendingSteps.set(agent.id, {
          selection: modelSelection,
          revision: state.revision,
          workAttempted:
            !incoming &&
            previous?.selection.model === modelSelection.model &&
            previous.workAttempted,
        });
        return reconcile(state, decision, agent.inbox, makeMessage, async (worker) => {
          const view = await observe(agent.id),
            team = choose(view.selection);
          if (
            team?.id !== state.team ||
            !byRoute(allowedRoutes(), worker) ||
            !byRoute(team.members, worker)
          )
            return;
          if (!catalogEntry(view.catalog, worker)) return;
          const log = await ctx.sessionQuery.readSession(worker.id);
          if (choose(selected(agent.id)) !== team) return;
          requireAllowed(worker);
          publicMessages(log, worker, state.parent, view.catalog);
          return log;
        });
      } else pendingSteps.delete(agent.id);
    }
    return decision;
  });
  ctx.on('agent/turn-stopping', ({ agent, signal }) => {
    const team = choose(pendingSteps.get(agent.id)?.selection);
    if (team && !signal.aborted) board.remind(stateFor(agent.id, team.id));
  });
  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle') pendingSteps.delete(agent.id);
  });
  ctx.on('agent/disposed', ({ agent }) => {
    pendingSteps.delete(agent.id);
    retries.delete(agent.id);
  });
  function checkDispatch(exec) {
    const { name, agent, arguments: args } = exec;
    if (!agent) return;
    const child = children.get(agent.id),
      step = pendingSteps.get(agent.id),
      selection = step?.selection ?? agent.model.current();
    if (!child && selection?.provider !== provider) return;
    if (!child) check(currentChief(agent)?.id === selection.model, 'Chief 或当前团队已更改');
    if (child) {
      check(!child.worker.roleId, '审核子会话只读，禁止使用任何工具');
      check(currentWorker(child.state, child.worker), '任务已停止、改派或过期');
      check(
        !['ask_user_question', 'present'].includes(name),
        '只有 Chief 可以向用户提问或展示成果',
      );
      check(!writeSet(name, args) || canWrite(child.worker), '请先确认最新修订或停止写入');
    }
    if (!child) {
      const state = stateFor(agent.id, selection.model);
      if (
        ![
          'team_plan',
          'team_status',
          'team_submit',
          'team_retry',
          'team_route',
          'team_reopen',
        ].includes(name) &&
        !isDelegate(name) &&
        !['ask_user_question', 'list_subagent_models', 'wait_agent'].includes(name)
      ) {
        check(editable(state.board), '请先用 team_plan 提交计划；审核和暂停期间不能执行工作工具');
        check(!['present', 'submit', 'finish'].includes(name), '请用 team_submit 统一交付');
      }
    }
    if (isDelegate(name)) {
      check(!child && name === 'subagent', '仅 Chief 可使用 subagent 派工');
      const team = requireTeam(selection.model),
        route = byRoute(team.members, args);
      check(route, '必须明确选择当前团队的 provider 和 model');
      check(enabled(route), unavailable);
      check(
        typeof args.name === 'string' &&
          /^[a-z][a-z0-9-]{0,31}$/.test(args.name) &&
          args.name !== 'lead',
        '成员需唯一的英文短名',
      );
      const state = stateFor(agent.id, team.id);
      check(!step || step.revision === state.revision, '需求已更新，读取新指令后再派工');
      check(!state.workers.some((w) => w.name === args.name), '该名称已派工，请复用 send_message');
      const task = dispatchTask(state, args);
      requireAllowed(route);
      return {
        state,
        route,
        taskId: task.id,
        epoch: task.epoch,
        planId: state.board.id,
        name: args.name,
        task: redact(args.description ?? '').slice(0, 500),
        revision: state.revision,
      };
    }
    if (name === 'send_message' || name === 'interrupt_agent') {
      if (child)
        check(name === 'send_message' && args.agent === 'lead', '工作模型只能向 Chief 汇报');
      else {
        const team = requireTeam(selection.model),
          state = stateFor(agent.id, team.id);
        const target = state.workers.find((w) => w.name === args.agent);
        check(
          target && !target.roleId && currentWorker(state, target) && byRoute(team.members, target),
          '不能控制其他团队、审核者或过期任务',
        );
        if (name === 'send_message') requireAllowed(target);
        if (name === 'send_message' && target.pending?.state === 'review')
          check(
            new RegExp(`^\\[v${state.revision} (UPDATE|KEEP|STOP)\\]`, 'i').test(args.message),
            '请标明当前修订号和 UPDATE、KEEP 或 STOP',
          );
      }
    }
  }
  ctx.on('tools/pre-execute', async (exec, next) => {
    try {
      checkDispatch(exec);
    } catch (e) {
      return { kind: 'deny', reason: reason(e) };
    }
    return next(); // DSH independently validates its live delegation setting.
  });
  ctx.on('tools/execute', async (exec, next) => {
    const ticket = checkDispatch(exec);
    if (ticket) {
      const [routes, view] = await Promise.all([models(), observe(ticket.state.parent)]);
      check(
        byRoute(routes, ticket.route) &&
          byRoute(allowedRoutes(), ticket.route) &&
          choose(view.selection)?.id === ticket.state.team,
        '派工模型未授权或已离开目录',
      );
      exec.signal.throwIfAborted();
      reserve(ticket.state, ticket);
      persist(ticket.state);
      try {
        await flush();
        exec.signal.throwIfAborted();
        requireAllowed(ticket.route);
        check(choose(selected(ticket.state.parent))?.id === ticket.state.team, '会话已切换团队');
        return await tickets.run(ticket, next);
      } finally {
        if (!ticket.claimed) {
          failedStart(ticket.state, ticket);
          persist(ticket.state);
        }
      }
    }
    const id = exec.agent?.id,
      child = children.get(id);
    const managed = child || pendingSteps.has(id) || choose(exec.agent?.model.current());
    const paths = managed && writeSet(exec.name, exec.arguments);
    if (!paths) return next();
    const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal);
    checkDispatch(exec);
    check(canWrite(child?.worker), '任务已修订，请暂停写入');
    const release = writes.acquire(cwd, paths);
    try {
      return await next();
    } finally {
      release();
    }
  });
  ctx.on('tools/result', (exec, result) => {
    const agent = exec.agent;
    if (!agent || result.isError || !result.content?.some((x) => x.type === 'image')) return;
    const child = children.get(agent.id),
      team = choose(pendingSteps.get(agent.id)?.selection);
    if (child && (!currentWorker(child.state, child.worker) || child.worker.roleId)) return;
    const state = child?.state ?? (team && stateFor(agent.id, team.id));
    if (state && captureImages(state.board, child?.worker, result.content)) persist(state);
  });
  ctx.on('subagent/start', (event) => {
    if (event.provider !== 'spawn' || !event.local) return;
    const ticket = tickets.getStore(),
      known = children.get(event.id);
    if (known) {
      if (known.worker.roleId || !currentWorker(known.state, known.worker))
        known.worker.retired = true;
      known.worker.runId = event.runId;
      known.worker.status = 'working';
      known.worker.recoverable = false;
      delete known.worker.lastMessage;
      delete known.worker.reported;
      persist(known.state);
      return;
    }
    if (!ticket || ticket.claimed || ticket.state.parent !== event.parentSessionId) return;
    const { route, state, name, task, revision } = ticket;
    ticket.claimed = true;
    const worker = {
      id: event.id,
      runId: event.runId,
      name,
      task,
      revision,
      model: route.model,
      provider: route.provider,
      tier: route.tier ?? 'standard',
      planId: ticket.planId,
      ...(ticket.roleId
        ? { roleId: ticket.roleId, attempt: ticket.attempt, imageCount: ticket.imageCount ?? 0 }
        : { taskId: ticket.taskId, epoch: ticket.epoch }),
      status: 'working',
      usage: [],
    };
    if (!worker.roleId && !bind(state, worker)) failedStart(state, ticket);
    state.workers.push(worker);
    children.set(worker.id, { state, worker });
    persist(state);
  });
  ctx.on('subagent/end', (event) => {
    const known = children.get(event.id);
    if (!known || known.worker.runId !== event.runId) return;
    known.worker.digest = fingerprint(event.lastAssistantMessage);
    known.worker.status =
      event.stopReason === 'completed'
        ? 'done'
        : /abort|interrupt|cancel/.test(event.stopReason)
          ? 'stopped'
          : 'failed';
    if (known.worker.roleId) {
      known.worker.received = event.runId;
      known.worker.recoverable = false;
    }
    const next = settle(
      known.state,
      known.worker,
      !!event.lastAssistantMessage?.some(
        (x) => x.type === 'text' && x.text?.trim() && !/^\s*\[v\d+ ACK\]/i.test(x.text),
      ) || !!known.worker.reported,
    );
    persist(known.state);
    if (next) queueMicrotask(() => board.wake(known.state, next));
  });
  ctx.on('session/event', (session, event) => {
    const child = children.get(session.id);
    if (event.type === 'llm/retry-started' && (child || choose(selected(session.id))))
      retries.add(session.id);
    if (
      event.type === 'user/message' &&
      ['subagent-settled', 'chief-team-delivery'].includes(event.data.source?.kind)
    ) {
      const pair = children.get(event.data.source.senderSessionId);
      if (
        pair &&
        pair.state.parent === session.id &&
        (!event.data.source.runId || pair.worker.runId === event.data.source.runId)
      ) {
        if (
          omitted(event.data) &&
          pair.worker.status === 'done' &&
          pair.worker.lastMessage !== pair.worker.digest
        ) {
          pair.worker.recoverable = true;
        } else {
          pair.worker.received = pair.worker.runId;
          pair.worker.recoverable = false;
        }
        persist(pair.state);
      }
    }
    if (event.type !== 'agent/inbox/spliced') return;
    const { target, inserted } = event.data;
    if (!inserted?.length) return;
    const team = !child && choose(selected(session.id));
    if (!child && !team) return;
    const state = child?.state ?? stateFor(session.id, team.id);
    for (const message of inserted) {
      const source = message.source;
      if (!child && target === 'next-step' && source.kind === 'user') {
        revise(state);
        board.revised(state);
        persist(state);
      } else if (source.kind === 'agent-message') {
        const worker = child
          ? source.senderSessionId === state.parent && child.worker
          : state.workers.find((w) => w.id === source.senderSessionId);
        if (worker && !child) {
          worker.lastMessage = fingerprint(message.content.slice(1));
          if (textOf(message).trim() && !/^\s*\[v\d+ ACK\]/i.test(textOf(message)))
            worker.reported = true;
        }
        if (worker && relay(worker, textOf(message), !!child)) persist(state);
      }
    }
  });
  return {
    dispatch,
    async close() {
      board.close();
      closed = true;
      limiter.close();
      await gateway.close();
      await writer;
      tickets.disable();
    },
  };
}
