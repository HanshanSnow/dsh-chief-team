import { parentPort, workerData } from 'node:worker_threads';
import { ProxyAgent, setGlobalDispatcher } from 'undici';
import { Context } from '@deepseek-ai/cordis';
import {
  createLaunchEnvironmentSnapshot,
  DSH_LAUNCH_ENVIRONMENT_KEY,
} from '@deepseek-ai/dsh-launch-environment';
import * as llm from '@deepseek-ai/dsh-llm';
import * as pi from '@deepseek-ai/dsh-llm-pi-ai';

// This entry is only evaluated by a dedicated per-request Worker. Never change Host dispatchers.
const { request, apiKey, port, password } = workerData;
const client = new ProxyAgent({
  uri: `http://127.0.0.1:${port}`,
  token: 'Basic ' + Buffer.from('team:' + password).toString('base64'),
});
const allowed = `/v1beta/models/${request.model}:streamGenerateContent`;
setGlobalDispatcher(
  client.compose((dispatch) => (opts, handler) => {
    if (
      new URL(opts.origin).origin !== 'https://generativelanguage.googleapis.com' ||
      opts.method !== 'POST' ||
      opts.path.split('?')[0] !== allowed
    )
      throw Error('Gemini endpoint denied');
    return dispatch(opts, handler);
  }),
);
const ctx = new Context();
try {
  ctx.provide(
    DSH_LAUNCH_ENVIRONMENT_KEY,
    createLaunchEnvironmentSnapshot([{ source: 'process', values: { GEMINI_API_KEY: apiKey } }]),
  );
  await ctx.plugin(llm.default ?? llm);
  await ctx.plugin(pi.default ?? pi, { providers: { google: { apiKeyEnv: 'GEMINI_API_KEY' } } });
  const catalog = await ctx.llm.listModels('google');
  if (!catalog.some((m) => m.id === request.model)) throw Error('Unknown Google model');
  for await (const frame of ctx.llm.stream(request)) {
    if (frame.type === 'finish' && frame.reason.kind === 'error') {
      const f = frame.reason.failure ?? {};
      const limited = f.status === 429 || f.code === 'RATE_LIMIT';
      parentPort.postMessage({
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            code: limited ? 'RATE_LIMIT' : 'GEMINI_FAILED',
            message: limited ? 'Gemini 额度不足' : 'Gemini 专用线路或请求失败',
            ...(limited ? { status: 429 } : {}),
            ...(Number.isFinite(f.providerRetryAfterMs)
              ? { providerRetryAfterMs: f.providerRetryAfterMs }
              : {}),
          },
        },
      });
    } else parentPort.postMessage(frame);
  }
} catch {
  parentPort.postMessage({
    type: 'finish',
    reason: { kind: 'error', failure: { code: 'GEMINI_FAILED', message: 'Gemini 工作线程请求失败' } },
  });
} finally {
  await ctx.fiber.dispose();
  await client.destroy();
}
