// Exercise the installed public DSH packages in a fresh Cordis context, not the user's Desktop profile.
import assert from 'node:assert/strict';
import { mountTeam, team, checkStreams } from './alias.mjs';
import { testSteering } from './steering.mjs';
const scenario = process.argv[2];
const alias = scenario === 'alias';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
assert.equal(process.env.ELECTRON_RUN_AS_NODE, '1', 'Use run-offline.mjs');
assert.equal(process.env.DSH_HOME, process.cwd(), 'Use an isolated test folder');
const load = createRequire(join(dirname(process.execPath), 'resources/app.asar/dsh/package.json'));
const pkg = (name) => import(pathToFileURL(load.resolve('@deepseek-ai/' + name)).href);
const version = load('@deepseek-ai/dsh-llm/package.json').version;
assert.equal(version, '0.3.0-rc.3', 'Run against the evaluated target version');
const { Context } = await pkg('cordis');
const { LlmAdapter, ToolCallId, createUserMessage } = await pkg('dsh-llm');
const { SessionId } = await pkg('dsh-session');
const { deriveTurnTokenUsage } = await pkg('dsh-token-meter/client');
const ctx = new Context();
const mount = async (name, config) => {
  const mod = await pkg('dsh-' + name);
  return ctx.plugin(mod.default ?? mod, config);
};
const root = SessionId('offline-root');
const route = (model) => ({ provider: 'test', model });
const workerModels = ['flagship', 'light'];
const actual = [],
  starts = [],
  ends = [],
  receipts = [],
  toolResults = [];
const textBlock = (text) => ({ type: 'text', text });
const user = (text) => createUserMessage({ source: { kind: 'user' }, content: [textBlock(text)] });
function* textChunks(text) {
  yield { type: 'block-start', index: 0, blockType: 'text' };
  yield { type: 'text-delta', index: 0, text };
  yield { type: 'block-end', index: 0, block: textBlock(text) };
}
let invocation = 0;
function* toolChunks(name, args, index) {
  const id = ToolCallId('delegate-' + ++invocation);
  const json = JSON.stringify(args);
  yield { type: 'block-start', index, blockType: 'tool-call' };
  yield { type: 'tool-call-delta', index, id, name, argumentsDelta: json };
  yield { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: json } };
}
const usage = { type: 'usage', usage: { inputTokens: 9, outputTokens: 4, totalTokens: 13 } };
const done = (kind) => ({ type: 'finish', reason: { kind } });
class ScriptedModel extends LlmAdapter {
  async resolveModel(provider, id) {
    return { provider, id, name: id, context: { contextWindow: 8192 }, defaultMaxTokens: 256 };
  }
  async listModels(provider) {
    return ['chief', ...workerModels, 'forbidden', 'other-team'].map((id) => ({
      provider,
      id,
      name: id,
    }));
  }
  async *stream(options) {
    const { model, sessionId, messages } = options;
    actual.push({ model, sessionId, messages, purpose: options.purpose });
    if (options.system === 'test-error') {
      yield {
        type: 'finish',
        reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'synthetic' } },
      };
      return;
    }
    if (options.system === 'test-cancel') {
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: 'partial' };
      options.signal.throwIfAborted();
      throw new Error('Lost cancellation signal');
    }
    if (actual.length > 15) throw new Error('Unexpected recursion');
    if (model === 'chief' && actual.length === 1) {
      const candidates = [...workerModels, 'forbidden', ...(alias ? ['other-team', 'omitted'] : [])];
      for (const [index, id] of candidates.entries()) {
        yield* toolChunks(
          'subagent',
          {
            name: id,
            description: `Check ${id}`,
            prompt: `Run check ${id}`,
            ...(id === 'omitted' ? {} : route(id)),
          },
          index,
        );
      }
      yield usage;
      yield { ...done('tool-calls'), replayState: { response: { marker: 'mock-private-state' } } };
      return;
    }
    yield* textChunks(model === 'chief' ? 'CHIEF_RECEIVED' : `REPORT_${model}`);
    yield usage;
    yield done('stop');
  }
}

try {
  for (const name of [
    'session-store',
    'session-data-persisted',
    'session-projection',
    'system-prompt',
    'llm',
    'tools',
    'tool-registry-native',
    'agent',
  ])
    await mount(name);
  await mount('session-persistence-jsonl', {
    root: join(process.cwd(), 'sessions'),
    compression: 'none',
  });
  await mount('session-query-sqlite', { path: ':memory:', openAt: 'never' });
  await mount('fs-local', { cwd: process.cwd() });
  await mount('working-directory', { defaultDirectory: process.cwd() });
  // Replace the actual host settings service, never synthesize a compatibility view.
  let settings;
  const setPolicy = async (allowedModels, enabled = true) => {
    await settings?.dispose();
    settings =
      allowedModels === undefined
        ? undefined
        : await mount('tool-subagent/model-selection-settings', { enabled, allowedModels });
  };
  await setPolicy([...workerModels, 'other-team'].map(route));
  await mount('token-meter');
  await mount('agent-loop', { agents: [] });
  await mount('subagent');
  await mount('subagent-spawn-in-process', { providerName: 'spawn' });
  await mount('tool-subagent', {
    provider: 'spawn',
    toolName: 'subagent',
    modelSelection: true,
    modelDiscovery: true,
  });
  await mount('tool-subagent-control', { interrupt: false });
  if (scenario === 'desktop-http') {
    const { checkDesktopHttp } = await import('./desktop-http.mjs');
    await checkDesktopHttp({ ctx, mount, load, root, ScriptedModel, route, actual });
  } else if (['permissions', 'queued-revocation'].includes(scenario)) {
    const { checkPermissions } = await import('./permissions.mjs');
    await checkPermissions({
      ctx,
      mount,
      load,
      root,
      ScriptedModel,
      user,
      route,
      toolChunks,
      textChunks,
      usage,
      done,
      scenario,
      setPolicy,
    });
  } else if (scenario.startsWith('board-')) {
    const { checkBoard } = await import('./board.mjs');
    await checkBoard({
      ctx,
      mount,
      load,
      root,
      ScriptedModel,
      user,
      route,
      toolChunks,
      textChunks,
      usage,
      done,
      scenario,
    });
  } else if (scenario === 'recovery') {
    const { testRecovery } = await import('./plugin.mjs');
    await testRecovery({
      setPolicy,
      ctx,
      mount,
      load,
      root,
      ScriptedModel,
      user,
      route,
      toolChunks,
      textChunks,
      usage,
      done,
    });
  } else if (scenario === 'composite') {
    const { composite } = await import('./composite.mjs');
    await composite({
      ctx,
      mount,
      load,
      root,
      ScriptedModel,
      user,
      route,
      toolChunks,
      textChunks,
      usage,
      done,
    });
  } else if (scenario === 'plugin-steering' || scenario === 'plugin-retry') {
    const { setupExtra } = await import('./plugin.mjs');
    const activate = () => setupExtra({ ctx, mount, load, root });
    if (scenario === 'plugin-retry') await testRetry(activate);
    else
      await testSteering({ ctx, LlmAdapter, root, user, toolChunks, textChunks, done, usage, activate });
  } else if (scenario === 'plugin') {
    const { testPlugin } = await import('./plugin.mjs');
    await testPlugin({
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
    });
  } else if (scenario === 'retry') {
    await testRetry();
  } else if (scenario === 'steering') {
    await testSteering({ ctx, LlmAdapter, root, user, toolChunks, textChunks, done, usage });
  } else {
    await testDelegation();
  }
  console.log('PASS native-team');
} finally {
  await ctx.fiber.dispose();
}

async function testDelegation() {
  ctx.llm.registerAdapter(['test'], new ScriptedModel());
  if (alias) await mountTeam(ctx, LlmAdapter);
  const seen = [];
  ctx.on('llm/stream', async function* (options, next) {
    const record = { provider: options.provider, model: options.model, usage: 0 };
    seen.push(record);
    for await (const chunk of next()) {
      if (chunk.type === 'usage') record.usage = chunk.usage.totalTokens;
      yield chunk;
    }
  });
  ctx.on('subagent/start', (event) => {
    starts.push(event);
  });
  ctx.on('subagent/end', (event) => {
    ends.push(event);
  });
  ctx.on('tools/result', (exec, result) => {
    toolResults.push({ name: exec.name, error: result.isError, text: JSON.stringify(result.content) });
  });
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (agent.id === root && message.source.kind === 'subagent-settled') receipts.push(message);
  });
  const handle = await ctx.agents.create({
    sessionId: root,
    meta: { cwd: process.cwd() },
    agentOptions: alias ? team : route('chief'),
  });
  const chief = handle.agent;
  chief.followup(user('Run the isolated delegation test.'));
  do {
    await chief.whenIdle();
  } while (await ctx.subagents.waitForTreeWork(chief));
  await chief.whenIdle();
  const calls = actual.filter((x) => x.sessionId !== root);
  console.log(
    JSON.stringify({
      version,
      scenario,
      parent: root,
      parentCalls: actual.length - calls.length,
      childModels: calls.map((c) => c.model).sort(),
      started: starts.length,
      finished: ends.length,
      notices: receipts.length,
      rejectedTools: toolResults.filter((r) => r.error).length,
    }),
  );
  assert.equal(starts.length, 2, JSON.stringify(toolResults));
  assert.equal(new Set(starts.map((s) => s.id)).size, 2);
  assert(starts.every((s) => s.parentSessionId === root && s.local && s.provider === 'spawn'));
  assert.deepEqual(calls.map((x) => x.model).sort(), workerModels);
  assert.equal(ends.length, 2);
  assert(ends.every((e) => e.stopReason === 'completed'));
  assert.equal(receipts.length, 2);
  for (const call of calls) {
    assert(starts.some((s) => s.id === call.sessionId));
    assert(
      receipts.some(
        (m) =>
          m.source.senderSessionId === call.sessionId &&
          JSON.stringify(m.content).includes(`REPORT_${call.model}`),
      ),
    );
    assert(
      actual.some(
        (x) => x.sessionId === root && JSON.stringify(x.messages).includes(`REPORT_${call.model}`),
      ),
    );
  }
  assert.equal(toolResults.filter((r) => r.error).length, alias ? 3 : 1, JSON.stringify(toolResults));
  if (alias) assert.equal(toolResults.filter((r) => r.text.includes('Not on this test team')).length, 2);
  assert.equal(
    actual.some((x) => x.model === 'other-team' || x.model === 'omitted'),
    false,
  );
  assert(
    toolResults.some(
      (r) => r.error && r.text.includes('not allowed by the current subagent model selection setting'),
    ),
    JSON.stringify(toolResults),
  );
  assert(!actual.some((x) => x.model === 'forbidden'));
  const replay = actual.some((x) =>
    x.messages.some((m) => m.source?.replayState?.response?.marker === 'mock-private-state'),
  );
  assert.equal(replay, !alias, 'Reassess alias boundaries after DSH replay changes.');
  const physicalOnly = seen.filter((x) => x.provider === 'test');
  assert.equal(physicalOnly.length, actual.length);
  assert.equal(
    physicalOnly.reduce((n, x) => n + x.usage, 0),
    actual.length * 13,
  );
  assert.equal(
    seen.filter((x) => x.provider === team.provider).length,
    alias ? actual.length - calls.length : 0,
  );
  console.log(
    `Private replay marker on second call: ${replay}; observed layers: ${seen.length}; physical calls: ${actual.length}`,
  );
  await checkRecordedTree();
  if (alias) await checkStreams(ctx, actual, toolResults);
  await handle.dispose();
}

// Observe completed subagents without resuming them. The alias is a label, not an extra billed call.
async function checkRecordedTree() {
  const rows = await ctx.subagents.listDescendants(root);
  assert.equal(rows.length, 2);
  assert(
    rows.every(
      (r) => r.kind === 'child' && r.parentId === root && r.depth === 1 && r.mode === 'continuable',
    ),
  );
  const totals = {};
  for (const sessionId of [root, ...rows.map((row) => row.id)]) {
    const { events } = await ctx.sessionQuery.readSession(sessionId);
    const calls = actual.filter((c) => c.sessionId === sessionId);
    const model = calls[0].model;
    const limit = calls.length * usage.usage.totalTokens;
    let start = -1,
      total = 0;
    for (const [i, event] of events.entries()) {
      if (event.type === 'turn/start') start = i;
      if (event.type !== 'turn/end') continue;
      assert(start >= 0);
      const report = deriveTurnTokenUsage(events.slice(start, i + 1));
      assert(report && report.routes?.length, 'Missing billed attempts in a completed turn');
      assert(report.routes.every((r) => r.model === (alias && sessionId === root ? team.model : model)));
      total += report.totalTokens;
      start = -1;
    }
    assert.equal(start, -1);
    assert.equal(total, limit);
    const observed = await ctx.sessionQuery.observeSession(sessionId);
    try {
      const buckets = observed.projections.values.tokenUsage;
      assert.equal(
        buckets.uncachedInputTokens +
          buckets.outputTokens +
          buckets.cacheReadTokens +
          buckets.cacheWriteTokens,
        total,
      );
    } finally {
      observed[Symbol.dispose]();
    }
    totals[model] = total;
    if (sessionId !== root) assert.equal(ctx.agents.get(sessionId), undefined, 'A read resumed a child');
  }
  assert.equal(
    Object.values(totals).reduce((a, b) => a + b),
    actual.length * 13,
  );
  console.log('PASS persisted tree + token totals by physical test model:', totals);
}

// One failed step, one host-managed retry. The first attempt also reports synthetic usage.
async function testRetry(activate) {
  await mount('llm-retry');
  let attempts = 0,
    physicalAdmissions = 0;
  class RateLimited extends ScriptedModel {
    async *stream() {
      if (++attempts === 1) {
        yield { type: 'usage', usage: { inputTokens: 2, outputTokens: 0, totalTokens: 2 } };
        const failure = {
          code: 'RATE_LIMIT',
          status: 429,
          message: 'Synthetic 429',
          providerRetryAfterMs: 30,
        };
        yield { type: 'finish', reason: { kind: 'error', failure } };
        return;
      }
      yield* textChunks('Recovered.');
      yield usage;
      yield done('stop');
    }
  }
  ctx.llm.registerAdapter(['test'], new RateLimited());
  const installed = activate ? await activate() : await mountTeam(ctx, LlmAdapter);
  ctx.on('llm/stream', async function* (options, send) {
    if (options.provider === 'test') physicalAdmissions++;
    yield* send();
  });
  const handle = await ctx.agents.create({
    sessionId: root,
    meta: { cwd: process.cwd() },
    agentOptions: installed?.team ?? team,
  });
  handle.agent.followup(user('Test host-managed retries.'));
  await handle.agent.whenIdle();
  const { events } = await ctx.sessionQuery.readSession(root);
  const retries = events.filter((e) => e.type === 'llm/retry');
  assert.equal(retries.length, 1);
  assert.equal(retries[0].data.delayMs, 30);
  assert.equal(retries[0].data.failure.status, 429);
  assert.equal(events.filter((e) => e.type === 'llm/retry-started').length, 1);
  assert.equal(attempts, 2);
  assert.equal(physicalAdmissions, 2);
  const report = deriveTurnTokenUsage(
    events.slice(
      events.findIndex((e) => e.type === 'turn/start'),
      events.findIndex((e) => e.type === 'turn/end') + 1,
    ),
  );
  assert.equal(report?.totalTokens, 15);
  if (installed) {
    const snapshot = await installed.call('snapshot');
    assert.equal(snapshot.usage.length, 1);
    const [row] = snapshot.usage;
    assert.deepEqual([row.calls, row.total, row.retries], [2, 15, 1]);
    console.log('PASS plugin retry: one row, two attempts, usage reconciled');
  }
  await handle.dispose();
  console.log(
    'PASS synthetic 429: Retry-After 30 ms, 1 host retry, 2 physical admissions, 2 + 13 = 15 tokens',
  );
}
