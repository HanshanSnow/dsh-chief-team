// A genuine wait_agent and send_message exchange. Gates, not sleep times, establish the order.
import { planned } from './plan-calls.mjs';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { mountTeam, team } from './alias.mjs';

export async function testSteering({
  ctx,
  LlmAdapter,
  root,
  user,
  toolChunks,
  textChunks,
  done,
  usage,
  activate,
}) {
  const waiting = Promise.withResolvers();
  const held = Promise.withResolvers();
  const updated = Promise.withResolvers();
  const physical = [],
    inbox = [],
    tools = [];
  let waitFinished = false,
    gateTaken = false,
    admitted = 0,
    chiefs = 0,
    workers = 0;
  const next = 'Keep the next-turn question queued.';
  const change = 'Change the current work to revision two.';
  const resend = '[v2 UPDATE] Revision two: review only, no edits.';
  const ack = '[v2 ACK] Acknowledged revision two.';
  const contains = (list, phrase) => list.some((m) => JSON.stringify(m.content).includes(phrase));
  class ControlledAdapter extends LlmAdapter {
    async resolveModel(provider, id) {
      return { provider, id, name: id, context: { contextWindow: 8192 }, defaultMaxTokens: 256 };
    }
    async listModels(provider) {
      return ['chief', 'light'].map((id) => ({ provider, id, name: id }));
    }
    async *stream(options) {
      physical.push(options);
      if (physical.length > 15) throw new Error('Unexpected control loop');
      let tool;
      if (options.model === 'chief') {
        chiefs++;
        if (chiefs === 1)
          tool = [
            'subagent',
            {
              name: 'light',
              provider: 'test',
              model: 'light',
              description: 'Original check',
              prompt: 'Start revision one.',
            },
          ];
        if (chiefs === 2) tool = ['wait_agent', { timeout_ms: 10_000 }];
        if (chiefs === 3) tool = ['send_message', { agent: 'light', message: resend }];
      } else {
        workers++;
        if (workers === 2) tool = ['send_message', { agent: 'lead', message: ack }];
      }
      const planning = activate && tool?.[0] === 'subagent';
      if (planning) yield* toolChunks('team_plan', planned('light'), 0);
      if (tool) yield* toolChunks(...tool, planning ? 1 : 0);
      else
        yield* textChunks(
          options.model === 'chief'
            ? 'Chief checkpoint.'
            : workers === 1
              ? 'Initial checkpoint.'
              : 'Reviewed revision two.',
        );
      yield usage;
      yield done(tool ? 'tool-calls' : 'stop');
    }
  }
  ctx.llm.registerAdapter(['test'], new ControlledAdapter());
  const installed = activate ? await activate() : await mountTeam(ctx, LlmAdapter);
  ctx.on('llm/stream', async function* (options, send) {
    if (options.provider === 'test') {
      if (options.model === 'light' && !gateTaken) {
        gateTaken = true;
        held.resolve();
        await updated.promise;
      }
      admitted++;
    }
    yield* send();
  });
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    inbox.push({ id: agent.id, message });
    if (agent.id !== root && message.source.kind === 'agent-message' && contains([message], resend))
      updated.resolve();
  });
  ctx.on('tools/execute', async (exec, dispatch) => {
    const result = dispatch();
    if (exec.name === 'wait_agent') {
      waiting.resolve();
      await result;
      waitFinished = true;
    }
    return result;
  });
  ctx.on('tools/result', (exec, result) => {
    tools.push({ name: exec.name, error: result.isError, text: JSON.stringify(result.content) });
  });
  const handle = await ctx.agents.create({
    sessionId: root,
    meta: { cwd: process.cwd() },
    agentOptions: installed?.team ?? team,
  });
  const chief = handle.agent;
  const watchdog = setTimeout(() => {
    const error = new Error('Timed out waiting for test barriers: ' + JSON.stringify(tools));
    waiting.reject(error);
    held.reject(error);
    updated.reject(error);
  }, 6000);
  try {
    chief.followup(user('Start the steering check.'));
    await Promise.all([waiting.promise, held.promise]);
    await tick();
    assert.equal(workers, 0, 'a held request reached the physical adapter');
    chief.followup(user(next));
    await tick();
    assert(contains(chief.inbox.nextTurn, next));
    assert.equal(waitFinished, false, 'queue unexpectedly woke wait_agent');
    chief.steer(user(change));
    await updated.promise;
    do {
      await chief.whenIdle();
    } while (await ctx.subagents.waitForTreeWork(chief));
    await chief.whenIdle();
    assert.equal(waitFinished, true);
    assert(
      tools.every((t) => !t.error),
      JSON.stringify(tools),
    );
    assert.equal(tools.filter((t) => t.name === 'send_message').length, 2);
    const main = physical.filter((c) => c.sessionId === root);
    const child = physical.filter((c) => c.sessionId !== root);
    assert(contains(main[2].messages, change));
    assert(!contains(main[2].messages, next), 'queue jumped ahead of the current turn');
    assert(main.some((c) => contains(c.messages, next)));
    assert(!contains(child[0].messages, resend), 'already prepared request was rewritten');
    assert(contains(child[1].messages, resend), 'the next step did not use the revision');
    assert(main.some((c) => contains(c.messages, ack)));
    const notes = inbox.filter((i) => i.id === root).map((i) => i.message);
    assert(notes.some((m) => m.source.kind === 'agent-message' && contains([m], ack)));
    assert(
      notes.some((m) => m.source.kind === 'subagent-settled' && m.source.stopReason === 'completed'),
    );
    assert.equal(physical.length, admitted);
    if (installed) {
      const snapshot = await installed.call('snapshot');
      assert.equal(snapshot.changes.length, 1, JSON.stringify(snapshot));
      assert.equal(snapshot.workers[0].revision, 2, JSON.stringify(snapshot));
      assert.match(snapshot.changes[0].status, /已确认 1/);
      console.log('PASS plugin steering: 1 revision, 1 ACK; Queue did not create a revision');
    }
    console.log(
      `PASS steering: Queue waited, Steer woke wait_agent, worker received revision on step 2, explicit ACK + settlement; gated ${admitted}/${physical.length} calls`,
    );
    await handle.dispose();
  } finally {
    clearTimeout(watchdog);
    updated.resolve();
  }
}
