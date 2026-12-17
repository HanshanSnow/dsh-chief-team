import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { boot } from './plugin.mjs';
import { planned } from './plan-calls.mjs';
import { checkRequest, checkScope, roster } from './scope.mjs';

// Run the real service, session store, agent loop and tool registry against synthetic adapters.
export async function checkPermissions(env) {
  const { ctx, root, ScriptedModel, user, route, toolChunks, textChunks, usage, done, setPolicy } = env;
  const queued = env.scenario === 'queued-revocation';
  const { call, team } = await boot(env);
  const light = route('light'),
    reviewer = route('flagship');
  const requests = [],
    results = [],
    children = [],
    reviewCalls = [];
  const gate = Promise.withResolvers();
  let actions = [];
  class Model extends ScriptedModel {
    async resolveModel(p, m) {
      return { ...(await super.resolveModel(p, m)), context: { contextWindow: 128000 } };
    }
    async *stream(o) {
      if (requests.length > 45) throw Error('Unexpected loop');
      requests.push(o);
      if (o.sessionId === root) {
        const batch = actions.splice(0);
        for (const [index, [tool, args]] of batch.entries()) yield* toolChunks(tool, args, index);
        if (!batch.length) yield* textChunks('Idle');
        yield usage;
        yield done(batch.length ? 'tool-calls' : 'stop');
        return;
      }
      if (o.model === 'flagship') {
        reviewCalls.push(o);
        // Lose reviewer permission while a verdict is already in flight.
        await setPolicy([light]);
        yield* textChunks(JSON.stringify({ pass: true, note: 'Checked' }));
      } else {
        if (queued) await gate.promise;
        yield* textChunks('Authorized work');
      }
      yield usage;
      yield done('stop');
    }
  }
  ctx.llm.registerAdapter(['test'], new Model());
  ctx.on('tools/result', (e, r) =>
    results.push({ tool: e.name, error: !!r.isError, text: JSON.stringify(r.content) }),
  );
  ctx.on('subagent/start', (e) => children.push(e));
  const h = await ctx.agents.create({
    sessionId: root,
    meta: { cwd: process.cwd() },
    agentOptions: route('chief'),
  });
  const { agent } = h;
  const run = async (...batch) => {
    const before = results.length;
    actions = batch;
    agent.followup(user('Test the current permission boundary.'));
    do {
      await agent.whenIdle();
    } while (await ctx.subagents.waitForTreeWork(agent));
    await agent.whenIdle();
    assert.equal(actions.length, 0, 'The adapter did not receive the test turn');
    return results.slice(before);
  };
  const spawn = (name) => [
    'subagent',
    { ...light, name, description: 'Read', prompt: 'Return evidence.' },
  ];
  const snapshot = () => call('snapshot');
  const control = (b, op, args) =>
    call(
      'control',
      {
        team: team.model,
        plan: b.id,
        seq: b.seq,
        controlKey: b.controlKey,
        op,
        ...args,
      },
      400,
    );
  const denied = async (...batch) => {
    const outcomes = await run(...batch);
    assert.equal(outcomes.length, batch.length, JSON.stringify(outcomes));
    for (const result of outcomes) {
      assert(result.error, JSON.stringify(result));
      assert.match(result.text, /模型未获 DSH 当前子代理授权/);
    }
  };
  try {
    await call('save', {
      revision: 0,
      teams: [
        {
          id: team.model,
          name: '授权检查',
          chief: route('chief'),
          enabled: true,
          members: [light, reviewer].map((m) => ({
            ...m,
            concurrent: 1,
            tier: 'light',
            cost: 'economy',
            capability: 'Inspect',
          })),
          review: {
            enabled: !queued,
            limit: 3,
            roles: [{ id: 'tech', name: '技术审核', desc: 'Check', route: reviewer }],
          },
        },
      ],
    });
    if (!queued) {
      await run();
      checkRequest(requests[0], false);
      checkScope(ctx, agent, false);
      assert.deepEqual(roster(requests[0]), []);
    }
    agent.model.select(team);
    if (queued) {
      const completion = run(
        ['team_plan', planned(['one', 'light'], ['two', 'light'])],
        spawn('one'),
        spawn('two'),
      );
      for (let i = 0; i < 300; i++) {
        if (
          (await snapshot()).workers.some((w) => w.status === 'queued') &&
          requests.some((o) => o.model === 'light')
        )
          break;
        await sleep(15);
      }
      const before = await snapshot();
      assert.equal(children.length, 2, JSON.stringify(results));
      assert.equal(before.workers.filter((w) => w.status === 'queued').length, 1);
      await setPolicy([reviewer]);
      gate.resolve();
      await completion;
      assert.equal(requests.filter((o) => o.model === 'light').length, 1);
      const after = await snapshot();
      assert.equal(after.usage.find((row) => row.model === 'light').calls, 1);
      assert.equal(after.board.tasks.filter((t) => t.status === 'done').length, 1);
      assert.equal(after.board.tasks.filter((t) => t.status === 'waiting').length, 1);
      console.log(
        'PASS queued revocation: two activations, only the already-sent request incurred usage',
      );
      return;
    }
    // This earlier-release event is historical data only and must never restore access.
    agent.session.append('subagent/model-selection-policy', { allowedModels: [light, reviewer] });
    const plan = ['team_plan', planned('light')];
    for (const [routes, enabled] of [
      [undefined, true],
      [[light], false],
      [[], true],
      [[light, light], true],
    ]) {
      await setPolicy(routes, enabled);
      if (routes === undefined) assert.equal(ctx.get('subagentModelSelection'), undefined);
      if (enabled && routes) assert.throws(() => ctx.get('subagentModelSelection').allowedRoutes());
      assert.deepEqual((await call('config')).allowed, []);
      assert((await snapshot()).members.every((m) => !m.authorized));
      await denied(plan);
      assert.equal((await snapshot()).board, null);
    }
    await setPolicy([{ ...light, provider: 'other' }]);
    await denied(plan);
    await setPolicy([light]);
    assert.equal((await snapshot()).members.filter((m) => m.authorized).length, 1);
    assert.equal((await run(plan))[0].error, false);
    const b = (await snapshot()).board;
    await control(b, 'assign', { task: 'light', ...reviewer });
    await denied(['team_route', { id: 'light', ...reviewer }]);
    await setPolicy([reviewer]);
    await denied(spawn('light'));
    assert.equal(children.length, 0);
    assert.equal((await snapshot()).board.tasks[0].status, 'waiting');
    await setPolicy([light]);
    await run(spawn('light'));
    const ready = await snapshot();
    assert.equal(ready.board.tasks[0].status, 'done', JSON.stringify(results));
    assert.equal(children.length, 1);
    const id = ready.workers[0].id;
    await call('detail', { id });
    await setPolicy([reviewer]);
    await call('detail', { id }, 400);
    await denied(['team_reopen', { ids: ['light'] }]);
    await setPolicy([light]);
    await call('detail', { id });
    const submit = ['team_submit', { base: 0, text: 'Candidate', choices: [] }];
    await denied(submit);
    assert.equal(reviewCalls.length, 0);
    await setPolicy([reviewer, light]);
    await run(submit);
    const final = (await snapshot()).board;
    assert.equal(reviewCalls.length, 1);
    checkRequest(reviewCalls[0], false);
    assert(!reviewCalls[0].tools?.length);
    assert.equal(final.step, 'blocked');
    assert.match(final.error, /模型未获 DSH 当前子代理授权/);
    assert.equal(final.rounds.length, 0);
    await control(final, 'retry', {});
    assert.equal(children.length, 2);
    console.log(
      'PASS live permissions: absent, disabled, empty, duplicate, wrong provider, stale policy, grant, revoke, reassign, dispatch, records, review, retry',
    );
  } finally {
    gate.resolve();
    await h.dispose();
  }
}
