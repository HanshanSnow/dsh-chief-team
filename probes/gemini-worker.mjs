// Real built Worker, synthetic key and proxy, blocked before the first DNS/TCP operation.
import assert from 'node:assert/strict';
import { Worker, isMainThread, parentPort } from 'node:worker_threads';
import { registerHooks, createRequire } from 'node:module';
import { Socket } from 'node:net';
import { join, dirname, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
assert.match(basename(process.cwd()), /^\.dsh-probe-[a-zA-Z0-9]{6}$/);
const load = createRequire(join(dirname(process.execPath), 'resources/app.asar/dsh/package.json'));
if (isMainThread) {
  const run = async (model) => {
    const data = {
      request: {
        provider: 'google',
        model,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'offline' }] }],
      },
      apiKey: 'synthetic-key',
      port: 18357,
      password: 'synthetic',
    };
    const worker = new Worker(new URL(import.meta.url), { workerData: data, env: {}, execArgv: [] });
    const frames = [];
    worker.on('message', (frame) => frames.push(frame));
    await new Promise((resolve, reject) => {
      worker.on('exit', (code) => (code ? reject(Error('Worker failed')) : resolve()));
      worker.on('error', reject);
    });
    assert.equal(frames.at(-1).reason.kind, 'error');
    assert(!JSON.stringify(frames).includes('synthetic'));
    return frames.filter((f) => f.hop).map((f) => f.hop);
  };
  const sockets = await run('gemini-3-flash-preview');
  assert(sockets.length > 0);
  for (const hop of sockets) assert.deepEqual(hop, ['127.0.0.1', 18357]);
  assert.deepEqual(await run('gemini-not-in-catalog'), []);
  console.log(
    'PASS gemini-worker: bundled Google adapter isolated, localhost only, unknown model rejected, no TCP',
  );
} else {
  const url = new URL('../lib/gemini-worker.js', import.meta.url).href;
  Socket.prototype.connect = function (args) {
    const { host, port } = Array.isArray(args) ? args[0] : args;
    parentPort.postMessage({ hop: [host, Number(port)] });
    queueMicrotask(() => this.destroy(Error('blocked')));
    return this;
  };
  registerHooks({
    resolve(id, ctx, next) {
      if (ctx.parentURL === url && (id.startsWith('@deepseek-ai/') || id === 'undici'))
        return { url: pathToFileURL(load.resolve(id)).href, shortCircuit: true };
      return next(id, ctx);
    },
  });
  await import(url);
}
