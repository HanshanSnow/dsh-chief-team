// The alias is intentionally restricted to this probe's in-memory test provider.
import assert from 'node:assert/strict';
export const team = { provider: 'probe-team', model: 'engineering' };
export const label = '离线研发组';
export const physical = { provider: 'test', model: 'chief' };
export const members = ['flagship', 'light', 'forbidden']; // includes a negative host-authorization test
export async function mountTeam(ctx, Base) {
  class Alias extends Base {
    async listModels(provider) { return [{ provider, id: team.model, name: label }]; }
    providerRetryPolicy() { return ctx.llm.providerRetryPolicy(physical.provider); }
    async resolveModel(provider, model, signal) {
      assert.equal(provider, team.provider);
      assert.equal(model, team.model);
      const real = await ctx.llm.resolveModelInfo(physical.provider, physical.model, signal);
      return { ...real, provider, id: model, name: label };
    }
    stream(options) {
      assert.notEqual(options.provider, physical.provider);
      return ctx.llm.stream({ ...options, ...physical });
    }
  }
  const count = async () => (await Promise.all(ctx.llm.listProviders().map(p => ctx.llm.listModels(p.id)))).flat().length;
  const before = await count();
  ctx.llm.registerAdapter([team.provider], new Alias());
  assert.equal(await count(), before + 1);
  assert.deepEqual(await ctx.llm.listModels(team.provider), [{ provider: team.provider, id: team.model, name: label }]);
  const info = await ctx.llm.resolveModelInfo(team.provider, team.model);
  assert.equal(info.context?.contextWindow, 8192);
  assert.equal(info.defaultMaxTokens, 256);
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.agent?.model.current()?.provider !== team.provider || exec.name !== 'subagent') return next();
    const { provider, model } = exec.arguments;
    if (provider !== physical.provider || !members.includes(model)) {
      return { kind: 'deny', reason: 'Not on this test team' };
    }
    return next(); // native tool still checks the session policy
  });
}

export async function checkStreams(ctx, calls, toolResults) {
  const request = { ...team, messages: [{ role: 'user', content: [{ type: 'text', text: 'Auxiliary test' }] }] };
  const before = toolResults.length;
  for (const purpose of ['session-title', 'compaction']) {
    const chunks = await Array.fromAsync(ctx.llm.stream({ ...request, purpose }));
    assert.deepEqual(chunks.map(c => c.type), ['block-start', 'text-delta', 'block-end', 'usage', 'finish']);
    assert.equal(chunks.at(-1).reason.kind, 'stop');
    assert.equal(chunks[3].usage.totalTokens, 13);
    assert.equal(calls.at(-1).purpose, purpose);
    assert.equal(calls.at(-1).model, 'chief');
  }
  const error = await Array.fromAsync(ctx.llm.stream({ ...request, system: 'test-error' }));
  assert.equal(error.length, 1);
  assert.equal(error[0].type, 'finish');
  assert.equal(error[0].reason.kind, 'error');
  assert.equal(error[0].reason.failure.code, 'RATE_LIMIT');
  const cancel = new AbortController();
  const frames = [];
  for await (const c of ctx.llm.stream({ ...request, signal: cancel.signal, system: 'test-cancel' })) {
    frames.push(c);
    if (c.type === 'text-delta') cancel.abort();
  }
  assert.equal(frames.at(-1).reason.kind, 'aborted');
  assert.equal(frames.filter(c => c.type === 'finish').length, 1);
  assert.equal(frames.some(c => c.type === 'usage'), false);
  assert.equal(toolResults.length, before);
  console.log('PASS alias-catalog, metadata, tools, text, usage, finish, abort, RATE_LIMIT, title, compaction');
}
