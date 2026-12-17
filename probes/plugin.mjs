import { checkRequest, checkScope, checkExit, roster } from './scope.mjs';
import { planned } from './plan-calls.mjs';
import assert from 'node:assert/strict';
import { registerHooks, createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { Readable } from 'node:stream';
export async function testPlugin({
  ctx,
  mount,
  load,
  root,
  ScriptedModel,
  route,
  actual,
  user,
  toolChunks,
  textChunks,
  usage,
  done,
}) {
  await mount('agent-team');
  await mount('tool-agent-team');
  const { plugin, call, team, mounted } = await boot({ ctx, mount, load, root });
  const member = (model) => ({
    ...route(model),
    tier: 'standard',
    capability: 'Review by ' + model,
    cost: 'balanced',
    rpm: 500,
  });
  const teams = [
    {
      id: 'engineering',
      name: '研发组',
      chief: route('chief'),
      enabled: true,
      members: ['flagship', 'light', 'forbidden'].map(member),
    },
    {
      id: 'other',
      name: '其他组',
      chief: route('chief'),
      enabled: true,
      members: [member('other-team')],
    },
  ];
  const { defineTool } = await import(pathToFileURL(load.resolve('@deepseek-ai/dsh-tools')).href);
  const bypass = [];
  for (const name of ['subagent_fork', 'workflow', 'ralph'])
    ctx.tools.register(
      defineTool({
        name,
        description: 'Delegation control check',
        parameters: {},
        output: {
          schema: { type: 'object', additionalProperties: false, properties: {} },
          render: () => [{ type: 'text', text: 'Ok' }],
        },
        execute: async () => {
          bypass.push(name);
          return {};
        },
      }),
    );
  let catalogReady = true;
  const results = [],
    notices = [];
  let first = true,
    childAttempt = false;
  class IntegrationModel extends ScriptedModel {
    async listModels(p) {
      return catalogReady ? super.listModels(p) : [];
    }
    async *stream(options) {
      actual.push(options);
      if (actual.length > 22) throw Error('loop');
      const { model, sessionId } = options;
      const args = (m) => ({
        name: m,
        description: 'Check ' + m,
        prompt: 'Run check ' + m,
        ...route(m),
      });
      if (sessionId === root && first) {
        first = false;
        yield* toolChunks('team_plan', planned('flagship', 'light'), 0);
        for (const [i, m] of ['flagship', 'light', 'forbidden', 'other-team'].entries())
          yield* toolChunks('subagent', args(m), i + 1);
        yield* toolChunks(
          'subagent',
          { name: 'omitted', description: 'No route', prompt: 'Check' },
          5,
        );
        for (const [i, name] of ['subagent_fork', 'workflow', 'ralph'].entries())
          yield* toolChunks(name, {}, i + 6);
        yield usage;
        yield done('tool-calls');
        return;
      }
      if (model === 'light' && !childAttempt) {
        childAttempt = true;
        yield* toolChunks('subagent', args('flagship'), 0);
        yield usage;
        yield done('tool-calls');
        return;
      }
      yield* textChunks('REPORT_' + model);
      yield usage;
      yield usage;
      yield done('stop');
    }
  }
  ctx.llm.registerAdapter(['test'], new IntegrationModel());
  let instance = mounted.instance;
  ctx.on('tools/result', (exec, result) => {
    results.push([exec.name, result.isError, JSON.stringify(result.content)]);
  });
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (agent.id === root && message.source.kind === 'subagent-settled') notices.push(message);
  });
  const handle = await ctx.agents.create({
    sessionId: root,
    meta: { cwd: process.cwd() },
    agentOptions: route('chief'),
  });
  const agent = handle.agent;
  try {
    const initial = await call('config');
    assert.equal(initial.models.length, 5);
    assert.equal(initial.teams.length, 0);
    await call('save', { revision: 0, teams });
    await call('save', { revision: 0, teams }, 400);
    assert.deepEqual(
      (await ctx.llm.listModels(team.provider)).map((m) => m.name),
      ['研发组', '其他组'],
    );
    assert.equal(
      (await ctx.llm.resolveModelInfo(team.provider, team.model)).context.contextWindow,
      8192,
    );
    catalogReady = false;
    ctx.emit('llm/models-updated', 'test');
    assert.deepEqual(await ctx.llm.listModels(team.provider), []);
    catalogReady = true;
    ctx.emit('llm/models-updated', 'test');
    assert.equal((await ctx.llm.listModels(team.provider)).length, 2);
    checkScope(ctx, undefined, false);
    checkScope(ctx, agent, false);
    await ctx.agentTeams.setEnabled(agent, true);
    const native = () =>
      ctx.tools
        .getAll(agent)
        .map((t) => t.name)
        .filter((n) => n.startsWith('team_task_'))
        .sort();
    const nativeNames = ['team_task_create', 'team_task_get', 'team_task_list', 'team_task_update'];
    assert.deepEqual(native(), nativeNames);
    agent.model.select(team);
    checkScope(ctx, agent, true);
    assert.deepEqual(native(), nativeNames);
    const capturedPlan = ctx.tools.get('team_plan', agent);
    agent.followup(user('Test actual team delegation.'));
    do {
      await agent.whenIdle();
    } while (await ctx.subagents.waitForTreeWork(agent));
    await agent.whenIdle();
    const snapshot = await call('snapshot');
    assert.equal(
      snapshot.workers.length,
      2,
      JSON.stringify({ snapshot, results, models: actual.map((o) => o.model) }),
    );
    assert.deepEqual(snapshot.workers.map((w) => w.model).sort(), ['flagship', 'light']);
    assert(snapshot.workers.every((w) => w.status === 'done'));
    assert.equal(snapshot.members.filter((m) => m.authorized).length, 2);
    assert.equal(notices.length, 2);
    assert.deepEqual(bypass, []);
    assert.equal(results.filter((r) => r[1]).length, 7, JSON.stringify(results));
    assert(results.some((r) => /没有对应的待开始任务|模型未获 DSH 当前子代理授权/.test(r[2])));
    assert(actual.every((o) => ['light', 'flagship', 'chief'].includes(o.model)));
    for (const o of actual) checkRequest(o, o.sessionId === root);
    assert(roster(actual[0]).at(-1).text.includes('Review by light'));
    assert(
      !actual
        .filter((o) => o.sessionId !== root)
        .some((o) => JSON.stringify(o.messages).includes('Review by light')),
    );
    assert.equal(
      snapshot.usage.reduce((sum, r) => sum + r.total, 0),
      actual.length * 13,
      JSON.stringify(snapshot.usage),
    );
    for (const row of snapshot.workers) {
      const detail = await call('detail', { id: row.id });
      assert(detail.received, 'no receipt');
      assert(
        detail.messages.some((m) => m.text === 'REPORT_' + row.model),
        JSON.stringify(detail),
      );
      assert(
        actual.some(
          (o) => o.sessionId === root && JSON.stringify(o.messages).includes('REPORT_' + row.model),
        ),
      );
      assert.equal(ctx.agents.get(row.id), undefined);
    }
    await call('detail', { id: 'unrelated' }, 400);
    agent.model.select({ ...team, model: 'other' });
    await call('detail', { id: snapshot.workers[0].id }, 400);
    assert.equal((await call('snapshot')).workers.length, 0);
    agent.followup(user('Verify the second team.'));
    await agent.whenIdle();
    checkRequest(actual.at(-1), true);
    const active = roster(actual.at(-1)).at(-1);
    assert.match(active.text, /Review by other-team/);
    assert.doesNotMatch(active.text, /Review by light/);
    assert.match(active.notice, /replaces the earlier instructions/);
    agent.model.select(route('chief'));
    checkScope(ctx, agent, false);
    assert.deepEqual(native(), nativeNames);
    await assert.rejects(capturedPlan.execute(planned('light'), { agent }), /只允许当前 Chief/);
    agent.followup(user('Ordinary conversation.'));
    await agent.whenIdle();
    assert.equal(actual.at(-1).model, 'chief');
    checkExit(actual.at(-1));
    assert(actual.at(-1).tools.some((t) => t.name === 'team_task_list'));
    await ctx.agentTeams.setEnabled(agent, false);
    assert.deepEqual(native(), []);
    assert.equal((await call('snapshot')).team, undefined);
    agent.model.select(team);
    await instance.dispose();
    checkScope(ctx, agent, false);
    assert.equal(mounted.api(), null);
    assert(!ctx.llm.listProviders().some((p) => p.id === team.provider));
    instance = await ctx.plugin(plugin);
    checkScope(ctx, agent, true);
    assert.deepEqual((await call('snapshot')).usage, snapshot.usage);
    await call('detail', { id: snapshot.workers[1].id });
    await call('save', {
      revision: 1,
      teams: [
        { ...teams[0], name: '新组名' },
        { ...teams[1], enabled: false },
      ],
    });
    assert.deepEqual(
      (await ctx.llm.listModels(team.provider)).map((m) => m.name),
      ['新组名'],
    );
    console.log(
      'PASS bundled plugin: 2 teams, 2 children, 7 denials, scope, native tools, prompt replacement/exit, distinct usage, persistence + disposal',
    );
  } finally {
    await handle.dispose();
    await instance.dispose();
  }
}

export async function loadTeamPlugin({ mount, load }) {
  await mount('storage');
  await mount('storage-json', { root: join(process.cwd(), 'storage') });
  await mount('storage-domain', { backend: 'json' });
  const url = new URL('../lib/index.js', import.meta.url).href;
  const hooks = registerHooks({
    resolve(id, context, next) {
      if (context.parentURL === url && ['ipaddr.js', 'yaml'].includes(id))
        return {
          url: pathToFileURL(
            createRequire(new URL('../dev/package.json', import.meta.url)).resolve(id),
          ).href,
          shortCircuit: true,
        };
      if (context.parentURL === url && (id.startsWith('@deepseek-ai/') || id === 'zod'))
        return { url: pathToFileURL(load.resolve(id)).href, shortCircuit: true };
      return next(id, context);
    },
  });
  try {
    return await import(url);
  } finally {
    hooks.deregister();
  }
}

export async function boot({ ctx, mount, load, root }) {
  const plugin = await loadTeamPlugin({ mount, load });
  let api;
  ctx.provide('webServer', {
    register(r) {
      assert.equal(r.kind, 'exact');
      assert.equal(r.path, '/chief-team/api');
      assert.equal(r.auth, 'required');
      api = r.handler;
      return () => {
        api = null;
      };
    },
  });
  // Fast in-process tests simulate an admitted peer. desktop-http uses the actual host.
  ctx.provide('connection', {});
  const peer = { signal: new AbortController().signal };
  const team = { provider: 'chief-team', model: 'engineering' };
  const call = async (action, body = {}, status = 200) => {
    const req = Object.assign(Readable.from([JSON.stringify({ action, parent: root, ...body })]), {
      method: 'POST',
      url: '/chief-team/api',
      headers: {
        'x-chief-team': '1',
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
        'x-chief-action': body.controlKey,
      },
    });
    let code, json;
    await api(
      req,
      {
        writeHead: (n) => {
          code = n;
        },
        end: (txt) => {
          json = JSON.parse(txt);
        },
      },
      peer,
    );
    assert.equal(code, status, JSON.stringify(json));
    return status === 200 ? json.value : json.message;
  };
  const instance = await ctx.plugin(plugin);
  assert(api, 'Missing plugin API');
  return { plugin, call, team, mounted: { instance, api: () => api } };
}
export async function setupExtra(env) {
  const { call, team } = await boot(env);
  const seed = await env.ctx.agents.create({
    sessionId: 'seed-team',
    meta: { cwd: process.cwd() },
    agentOptions: { provider: 'test', model: 'chief' },
  });
  try {
    await call('save', {
      parent: 'seed-team',
      revision: 0,
      teams: [
        {
          id: team.model,
          name: '研发组',
          enabled: true,
          chief: { provider: 'test', model: 'chief', concurrent: 1 },
          members: (env.models ?? ['light']).map((model) => ({
            provider: 'test',
            model,
            cost: 'balanced',
            tier: model === 'flagship' ? 'flagship' : 'light',
            capability: 'Read and verify',
          })),
        },
      ],
    });
  } finally {
    await seed.dispose();
  }
  return { call, team };
}
export async function testRecovery(env) {
  const { ctx, root, route, ScriptedModel, user, toolChunks, textChunks, usage, done } = env;
  const { plugin, call, team, mounted } = await boot(env);
  let first = true,
    drop = true;
  const replies = [];
  class ResumeModel extends ScriptedModel {
    async *stream(options) {
      if (options.model === 'chief') {
        replies.push(options.messages);
        if (first) {
          first = false;
          yield* toolChunks('team_plan', planned(['worker', 'light']), 0);
          yield* toolChunks(
            'subagent',
            {
              ...route('light'),
              name: 'worker',
              description: 'Write a report',
              prompt: 'Report the artifact name, no edits.',
            },
            1,
          );
          yield usage;
          yield done('tool-calls');
          return;
        }
      }
      yield* textChunks(
        options.model === 'light' ? 'Recovery marker: result.csv' : 'Waiting for evidence.',
      );
      yield usage;
      yield done('stop');
    }
  }
  ctx.llm.registerAdapter(['test'], new ResumeModel());
  // Simulate losing the real-time parent notice, without shutting down Desktop or the user profile.
  ctx.on('agent/pre-step', async ({ agent }, next) => {
    const decision = await next();
    if (!drop || agent.id !== root || decision.kind !== 'enter') return decision;
    return {
      ...decision,
      messages: decision.messages.filter((m) => m.source.kind !== 'subagent-settled'),
    };
  });
  const h = await ctx.agents.create({
    sessionId: root,
    meta: { cwd: process.cwd() },
    agentOptions: route('chief'),
  });
  try {
    await call('save', {
      revision: 0,
      teams: [
        {
          id: team.model,
          name: '离线补收',
          enabled: true,
          chief: route('chief'),
          members: [
            { ...route('light'), tier: 'light', capability: 'Review files', cost: 'balanced' },
          ],
        },
      ],
    });
    const agent = h.agent;
    agent.model.select(team);
    agent.followup(user('Test a missing parent notification.'));
    do {
      await agent.whenIdle();
    } while (await ctx.subagents.waitForTreeWork(agent));
    await agent.whenIdle();
    const before = await call('snapshot');
    assert.equal(before.workers[0].received, false);
    assert(!JSON.stringify(replies).includes('result.csv'));
    await mounted.instance.dispose();
    drop = false;
    const again = await ctx.plugin(plugin);
    try {
      await env.setPolicy([route('flagship')]);
      await call('detail', { id: before.workers[0].id }, 400);
      agent.followup(user('Do not recover while unauthorized.'));
      await agent.whenIdle();
      assert(!JSON.stringify(replies).includes('result.csv'));
      assert.equal((await call('snapshot')).workers[0].received, false);
      await env.setPolicy([route('light')]);
      agent.followup(user('Resume and recover.'));
      await agent.whenIdle();
      assert(JSON.stringify(replies.at(-1)).includes('result.csv'));
      assert.equal((await call('snapshot')).workers[0].received, true);
      agent.followup(user('Check for duplicates.'));
      await agent.whenIdle();
      const log = await ctx.sessionQuery.readSession(root);
      assert.equal(
        log.events.filter(
          (e) => e.type === 'user/message' && e.data.source.kind === 'chief-team-delivery',
        ).length,
        1,
      );
      console.log(
        'PASS delivery: missing notification, reload, revocation, regrant, verified final report recovered once, no extra worker',
      );
    } finally {
      await again.dispose();
    }
  } finally {
    await h.dispose();
  }
}
