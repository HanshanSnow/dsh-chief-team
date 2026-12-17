// Child-only test of DSH’s actual Google and DeepSeek pi-ai adapters. No live API or proxy.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';
import { Socket } from 'node:net';
import { dirname, join, basename } from 'node:path';
import { pathToFileURL } from 'node:url';

assert.equal(process.env.ELECTRON_RUN_AS_NODE, '1', 'Use run-offline.mjs');
assert.equal(process.env.DSH_HOME, process.cwd());
assert.match(basename(process.cwd()), /^\.dsh-probe-[a-zA-Z0-9]{6}$/);
const load = createRequire(join(dirname(process.execPath), 'resources/app.asar/dsh/package.json'));
const pkg = id => import(pathToFileURL(load.resolve('@deepseek-ai/' + id)).href);
assert.equal(load('@deepseek-ai/dsh-llm-pi-ai/package.json').version, '0.3.0-rc.3');

// Block every TCP connection before DNS, including the fake proxy. Never forward model bodies.
const current = new AsyncLocalStorage();
const hops = [];
const offline = new Error('TCP disabled by offline probe');
Socket.prototype.connect = function (opts) {
  const { host, port } = Array.isArray(opts) ? opts[0] : opts;
  hops.push([current.getStore(), host, Number(port)]);
  queueMicrotask(() => this.destroy(offline));
  return this;
};
const google = 'generativelanguage.googleapis.com';
const direct = 'api.deepseek.com';
const googleModel = 'gemini-3-flash-preview'; // catalog fixture, not a live model recommendation
const deepseekModel = 'deepseek-flash';
const keys = { GEMINI_API_KEY: 'synthetic-google-only', DEEPSEEK_API_KEY: 'synthetic-deepseek-only' };
const { Context } = await pkg('cordis');
const { createLaunchEnvironmentSnapshot, DSH_LAUNCH_ENVIRONMENT_KEY } = await pkg('dsh-launch-environment');
const { installProxyFromEnvironment, proxyRouteFor } = await pkg('dsh-http-proxy');
const env = createLaunchEnvironmentSnapshot([{ source: 'process', values: {
  ...keys, HTTPS_PROXY: 'http://127.0.0.1:18427', NO_PROXY: direct,
} }]);
const removeProxy = await installProxyFromEnvironment(env, message => assert.fail(message));
const ctx = new Context();
const nativeFetch = globalThis.fetch;
const calls = [];
const both = Promise.withResolvers();
const guard = setTimeout(() => both.reject(new Error('Adapters did not overlap')), 8000);
const googleFrame = {
  candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'OK-G' }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2, totalTokenCount: 9 },
};
const deepseekFrame = {
  id: 'test', object: 'chat.completion.chunk', created: 1, model: deepseekModel,
  choices: [{ index: 0, delta: { role: 'assistant', content: 'OK-D' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
};
try {
  // Inspect SDK requests before any I/O. Probe the installed dispatcher with just the origin,
  // dropping headers, path, query and body. TCP is blocked above even for unexpected requests.
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const host = url.hostname;
    assert([google, direct].includes(host));
    calls.push({ url, method: request.method, headers: request.headers, proxy: proxyRouteFor(url).proxied });
    if (calls.length === 2) both.resolve();
    await both.promise;
    await current.run(host, () => assert.rejects(nativeFetch(url.origin, { method: 'HEAD' }), e => e.cause === offline));
    const data = host === google ? googleFrame : deepseekFrame;
    const end = host === google ? '' : 'data: [DONE]\n\n';
    return new Response(`data: ${JSON.stringify(data)}\n\n${end}`, { headers: { 'content-type': 'text/event-stream' } });
  };
  ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, env);
  const llm = await pkg('dsh-llm');
  const pi = await pkg('dsh-llm-pi-ai');
  await ctx.plugin(llm.default ?? llm);
  await ctx.plugin(pi.default ?? pi, { providers: {
    google: { apiKeyEnv: 'GEMINI_API_KEY' }, deepseek: { apiKeyEnv: 'DEEPSEEK_API_KEY' },
  } });
  const run = (provider, model) => Array.fromAsync(ctx.llm.stream({
    provider, model, messages: [{ role: 'user', content: [{ type: 'text', text: 'offline' }] }],
  }));
  const [g, d] = await Promise.all([run('google', googleModel), run('deepseek', deepseekModel)]);
  for (const [frames, text, total] of [[g, 'OK-G', 9], [d, 'OK-D', 7]]) {
    assert.equal(frames.at(-1)?.reason?.kind, 'stop', JSON.stringify(frames.at(-1)?.reason));
    assert.equal(frames.filter(c => c.type === 'text-delta').map(c => c.text).join(''), text);
    assert.equal(frames.findLast(c => c.type === 'usage')?.usage.totalTokens, total);
  }
  assert.equal(calls.length, 2);
  for (const { url, method, headers, proxy } of calls) {
    const isGoogle = url.hostname === google;
    assert.equal(url.protocol, 'https:');
    assert.equal(method, 'POST');
    assert.equal(url.pathname, isGoogle ? `/v1beta/models/${googleModel}:streamGenerateContent` : '/chat/completions');
    assert.equal(proxy, isGoogle);
    assert.equal(headers.get('x-goog-api-key'), isGoogle ? keys.GEMINI_API_KEY : null);
    assert.equal(headers.get('authorization'), isGoogle ? null : `Bearer ${keys.DEEPSEEK_API_KEY}`);
    for (const k of Object.values(keys)) assert(!url.href.includes(k));
  }
  assert.deepEqual(hops.sort(), [[direct, direct, 443], [google, '127.0.0.1', 18427]]);
  console.log('PASS gemini-route: concurrent Google -> mock proxy / DeepSeek -> direct, separate auth, two synthetic streams, TCP blocked');
} finally {
  clearTimeout(guard);
  globalThis.fetch = nativeFetch;
  await ctx.fiber.dispose();
  await removeProxy();
}
