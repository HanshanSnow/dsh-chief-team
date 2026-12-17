// One end-to-end overlap: both models active, one retry, one denied model and a Steer during wait_agent.
import { checkExit } from './scope.mjs';
import { planned } from './plan-calls.mjs';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { setupExtra } from './plugin.mjs';
export async function composite(env) {
  const { ctx, root, mount, ScriptedModel, user, toolChunks, textChunks, usage, done, route } = env;
  await mount('llm-retry');
  const waiting = Promise.withResolvers(),
    held = Promise.withResolvers(),
    updated = Promise.withResolvers();
  const received = new Set(),
    ready = new Set(),
    acknowledged = new Set(),
    settled = new Set(),
    failures = [];
  const work = ['light', 'flagship'];
  let chiefs = 0,
    attempts = 0,
    limited = false,
    control = false,
    ordinary;
  const change = 'Change scope now. Keep the independent review.';
  const contains = (options, text) =>
    options.messages.some((m) => JSON.stringify(m.content).includes(text));
  class TeamModel extends ScriptedModel {
    async *stream(options) {
      if (control) {
        ordinary = options;
        yield* textChunks('Ordinary route');
        yield usage;
        yield done('stop');
        return;
      }
      if (++attempts > 26) throw Error('Unexpected repeated work');
      const { model } = options;
      let tools = false;
      if (model === 'chief') {
        chiefs++;
        if (chiefs === 1) {
          yield* toolChunks('team_plan', planned(...work), 0);
          for (const [i, id] of [...work, 'forbidden'].entries())
            yield* toolChunks(
              'subagent',
              {
                name: id,
                ...route(id),
                description: 'Review ' + id,
                prompt: 'Run the v1 review, read only.',
              },
              i + 1,
            );
          tools = true;
        } else if (chiefs === 2) {
          yield* toolChunks('wait_agent', { timeout_ms: 10000 }, 0);
          tools = true;
        } else if (chiefs === 3) {
          assert(contains(options, change));
          for (const [i, id] of work.entries())
            yield* toolChunks(
              'send_message',
              {
                agent: id,
                message: i
                  ? '[v2 KEEP] Continue the independent review.'
                  : '[v2 UPDATE] Review the revised scope.',
              },
              i,
            );
          tools = true;
        } else {
          for (const id of work) if (contains(options, 'Delivered_' + id)) settled.add(id);
          yield* textChunks(
            settled.size === 2 ? 'Final after both reports.' : 'Awaiting remaining reports.',
          );
        }
      } else {
        assert(work.includes(model));
        if (model === 'flagship' && !limited) {
          limited = true;
          yield { type: 'usage', usage: { inputTokens: 2, outputTokens: 0, totalTokens: 2 } };
          yield {
            type: 'finish',
            reason: {
              kind: 'error',
              failure: {
                code: 'RATE_LIMIT',
                status: 429,
                message: 'synthetic',
                providerRetryAfterMs: 30,
              },
            },
          };
          return;
        }
        if (!ready.has(model)) {
          ready.add(model);
          if (ready.size === 2) held.resolve();
          await updated.promise;
          yield* textChunks('First checkpoint.');
        } else if (!acknowledged.has(model)) {
          assert(contains(options, model === 'light' ? '[v2 UPDATE]' : '[v2 KEEP]'));
          acknowledged.add(model);
          yield* toolChunks('send_message', { agent: 'lead', message: '[v2 ACK] Scope confirmed.' }, 0);
          tools = true;
        } else yield* textChunks('Delivered_' + model + ' — verified report.txt');
      }
      yield usage;
      yield done(tools ? 'tool-calls' : 'stop');
    }
  }
  ctx.llm.registerAdapter(['test'], new TeamModel());
  const { call, team } = await setupExtra({ ...env, models: [...work, 'forbidden'] });
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    // DSH also sends the initial assignment as an agent-message. Only count actual revisions.
    if (
      agent.id !== root &&
      message.source.kind === 'agent-message' &&
      message.content.some((b) => b.type === 'text' && /\[v2 (UPDATE|KEEP)\]/.test(b.text))
    ) {
      received.add(agent.id);
      if (received.size === 2) updated.resolve();
    }
  });
  ctx.on('tools/execute', async (exec, next) => {
    const result = next();
    if (exec.name === 'wait_agent') waiting.resolve();
    return result;
  });
  ctx.on('tools/result', (exec, result) => {
    if (result.isError) failures.push(JSON.stringify(result.content));
  });
  const h = await ctx.agents.create({
    sessionId: root,
    meta: { cwd: process.cwd() },
    agentOptions: team,
  });
  const chief = h.agent;
  const timeout = setTimeout(() => {
    for (const p of [waiting, held, updated])
      p.reject(
        Error('Barrier timeout ' + JSON.stringify({ attempts, chiefs, ready: [...ready], failures })),
      );
  }, 7500);
  try {
    chief.followup(user('Run the combined check.'));
    await Promise.all([waiting.promise, held.promise]);
    await tick();
    const active = await call('snapshot');
    assert.equal(active.workers.length, 2);
    assert(active.workers.every((w) => w.status === 'working'));
    chief.steer(user(change));
    await updated.promise;
    do {
      await chief.whenIdle();
    } while (await ctx.subagents.waitForTreeWork(chief));
    await chief.whenIdle();
    const final = await call('snapshot');
    assert.equal(failures.length, 1, JSON.stringify(failures));
    assert.match(failures[0], /没有对应的待开始任务|模型未获 DSH 当前子代理授权/);
    assert.equal(settled.size, 2);
    assert.equal(acknowledged.size, 2);
    assert(
      final.workers.every((w) => w.received && w.status === 'done' && w.revision === 2),
      JSON.stringify(final.workers),
    );
    assert.match(final.changes[0].status, /已确认 2/);
    assert.equal(final.usage.find((r) => r.model === 'flagship').retries, 1);
    assert.equal(
      final.usage.reduce((s, r) => s + r.total, 0),
      13 * (attempts - 1) + 2,
    );
    for (const row of final.workers)
      assert((await call('detail', { id: row.id })).messages.some((m) => m.text.includes('report.txt')));
    control = true;
    chief.model.select(route('chief'));
    chief.followup(user('Direct comparison.'));
    await chief.whenIdle();
    assert.equal(ordinary?.model, 'chief');
    checkExit(ordinary);
    assert(!('team' in (await call('snapshot'))));
    console.log(
      'PASS composite: 2 active models + blocked third, 429 + Steer, UPDATE/KEEP, 2 ACKs, 2 reports, usage reconciled, ordinary control',
    );
  } finally {
    clearTimeout(timeout);
    updated.resolve();
    await h.dispose();
  }
}
