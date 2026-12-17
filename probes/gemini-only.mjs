// Isolated routing proof. Real DSH adapters; synthetic keys, no client launch or live network.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';
import { Socket } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker, isMainThread, parentPort } from 'node:worker_threads';

assert.equal(process.env.ELECTRON_RUN_AS_NODE, '1', 'Use run-offline.mjs');
assert.equal(process.env.DSH_HOME, process.cwd());
assert.match(basename(process.cwd()), /^\.dsh-probe-[a-zA-Z0-9]{6}$/);
const load = createRequire(join(dirname(process.execPath), 'resources/app.asar/dsh/package.json'));
const pkg = id => import(pathToFileURL(load.resolve('@deepseek-ai/' + id)).href);
const google = 'https://generativelanguage.googleapis.com';
const model = 'gemini-3-flash-preview'; // pinned test fixture, not a model recommendation
const apiPath = `/v1beta/models/${model}:streamGenerateContent`;
const proxy = 'http://127.0.0.1:18427'; // deliberately unreachable; not a user setting
const hops = [];
const calls = new AsyncLocalStorage();
// Block before DNS in BOTH threads. Do not collect payloads or keys.
Socket.prototype.connect = function (args) {
  const { host, port } = Array.isArray(args) ? args[0] : args;
  hops.push([calls.getStore(), host, Number(port)]);
  queueMicrotask(() => this.destroy(new Error('OFFLINE: blocked at first TCP hop')));
  return this;
};
assert.equal(load('@deepseek-ai/dsh-llm-pi-ai/package.json').version, '0.3.0-rc.3');
const { getGlobalDispatcher, setGlobalDispatcher } = load('undici');
const { Context } = await pkg('cordis');
const { createLaunchEnvironmentSnapshot, DSH_LAUNCH_ENVIRONMENT_KEY } = await pkg('dsh-launch-environment');
const snapshot = values => createLaunchEnvironmentSnapshot([{ source: 'process', values }]);
const { createRouteDispatcher } = await pkg('dsh-http-proxy');
const llm = await pkg('dsh-llm');
const pi = await pkg('dsh-llm-pi-ai');
async function setup(provider, key) {
  const ctx = new Context();
  ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, snapshot({ [key]: 'synthetic-only' }));
  await ctx.plugin(llm.default ?? llm);
  await ctx.plugin(pi.default ?? pi, { providers: { [provider]: { apiKeyEnv: key } } });
  return ctx;
}
async function tryStream(ctx, provider, model) {
  const run = ctx.llm.stream({ provider, model,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'offline' }] }],
  });
  const frames = await Array.fromAsync(run).catch(() => null);
  if (frames) assert.equal(frames.at(-1)?.reason?.kind, 'error');
}

// Test fixture for shared readiness. The launcher is injected, never an executable or subscription.
function onDemand(launch) {
  let pending;
  return () => pending ??= Promise.resolve().then(launch).catch(error => {
    pending = undefined;
    throw error;
  });
}

async function hostTest() {
  const normal = getGlobalDispatcher();
  const ctx = await setup('deepseek', 'DEEPSEEK_API_KEY');
  const gate = Promise.withResolvers();
  let worker, starts = 0;
  const ready = onDemand(async () => {
    if (++starts === 1) throw new Error('mock start failed');
    await gate.promise; // hold the retry to check progress on the ordinary route
    worker = new Worker(new URL(import.meta.url));
    const [message] = await once(worker, 'message');
    assert.equal(message, 'ready');
    return worker;
  });
  const route = async (provider, id) => {
    if (provider === 'deepseek') {
      return calls.run(id, () => tryStream(ctx, provider, 'deepseek-flash'));
    }
    assert.equal(provider, 'google');
    const isolated = await ready();
    isolated.postMessage(id);
  };
  try {
    await route('deepseek', 'direct-only');
    assert.equal(starts, 0);
    const before = hops.length;
    await assert.rejects(route('google', 'cold'), /mock start failed/);
    assert.equal(hops.length, before, 'failed startup must not produce a direct attempt');
    const first = route('google', 'first'), second = route('google', 'second');
    await route('deepseek', 'waiting');
    assert.equal(starts, 2, 'only one additional launch for both callers');
    assert(!worker && hops.length > before, 'direct call should not wait for startup');
    gate.resolve();
    await Promise.all([first, second]);
    const result = once(worker, 'message');
    await Promise.all([route('google', 'warm'), route('deepseek', 'running')]);
    const [report] = await result;
    assert.equal(starts, 2);
    assert.equal(report.denied, 5);
    assert.deepEqual(new Set(report.hops.map(h => h[0])), new Set(['first', 'second', 'warm']));
    for (const [, ...hop] of report.hops) assert.deepEqual(hop, ['127.0.0.1', 18427]);
    assert.deepEqual(new Set(hops.map(h => h[0])), new Set(['direct-only', 'waiting', 'running']));
    for (const [, ...hop] of hops) assert.deepEqual(hop, ['api.deepseek.com', 443]);
    assert.equal(getGlobalDispatcher(), normal);
    assert.equal(process.env.HTTPS_PROXY, undefined);
    console.log('PASS gemini-only: shared mock start, isolated Google worker -> proxy only, DeepSeek direct during startup and use, 5 invalid targets rejected, TCP blocked');
  } finally {
    await worker?.terminate();
    await ctx.fiber.dispose();
  }
}

async function googleTest() {
  const previous = getGlobalDispatcher();
  const transport = await createRouteDispatcher(snapshot({ HTTPS_PROXY: proxy }));
  let denied = 0;
  const guard = transport.compose(dispatch => (opts, handler) => {
    if (new URL(opts.origin).origin !== google || opts.method !== 'POST' || opts.path.split('?')[0] !== apiPath) {
      denied++;
      throw new Error('Not an approved Gemini request');
    }
    return dispatch(opts, handler);
  });
  // Install only inside this dedicated test thread, never in the host.
  setGlobalDispatcher(guard);
  const ctx = await setup('google', 'GEMINI_API_KEY');
  try {
    for (const url of [
      `https://api.deepseek.com${apiPath}`, `${google}.invalid${apiPath}`,
      `${google}:9443${apiPath}`, `${google}/v1beta/models/other:streamGenerateContent`,
      `http://generativelanguage.googleapis.com${apiPath}`,
    ]) await assert.rejects(fetch(url, { method: 'POST' }));
    assert.equal(denied, 5);
    assert.equal(hops.length, 0);
    parentPort.postMessage('ready');
    const jobs = [];
    for (let n = 0; n < 3; ++n) {
      const [id] = await once(parentPort, 'message');
      jobs.push(calls.run(id, () => tryStream(ctx, 'google', model)));
    }
    await Promise.all(jobs);
  } finally {
    setGlobalDispatcher(previous);
    await ctx.fiber.dispose();
    await transport.close();
  }
  parentPort.postMessage({ denied, hops });
}
if (isMainThread) await hostTest();
else await googleTest();
