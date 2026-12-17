import { Worker } from 'node:worker_threads';
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment';
import { parse } from 'yaml';
import ipaddr from 'ipaddr.js';
import { launchCore } from './proxy.mjs';
import { check, Invalid } from './teams.mjs';
import { OnDemand } from './on-demand.mjs';

export async function* isolatedStream(
  options,
  proxy,
  apiKey,
  workerURL = new URL('./gemini-worker.js', import.meta.url),
) {
  const { signal, ...request } = options;
  signal?.throwIfAborted();
  check(
    request.provider === 'google' && /^gemini-[a-z0-9._-]+$/i.test(request.model),
    '仅支持官方 Gemini 模型',
  );
  check(
    !request.messages.some(
      (m) => Array.isArray(m.content) && m.content.some((b) => ['file', 'image'].includes(b.type)),
    ),
    '专用线路暂不支持二进制附件',
  );
  const thread = new Worker(workerURL, {
    env: {},
    execArgv: [],
    workerData: { request, port: proxy.port, password: proxy.password, apiKey },
  });
  const queue = [];
  let ended = false,
    notify;
  const end = () => {
    ended = true;
    notify?.();
  };
  thread.on('message', (frame) => {
    queue.push(frame);
    notify?.();
  });
  thread.on('error', end);
  thread.on('exit', end);
  signal?.addEventListener('abort', end, { once: true });
  try {
    while (true) {
      signal?.throwIfAborted();
      if (!queue.length) {
        check(!ended, 'Gemini 工作线程意外停止');
        await new Promise((r) => {
          notify = r;
        });
        continue;
      }
      const frame = queue.shift();
      yield frame;
      if (frame.type === 'finish') return;
    }
  } finally {
    signal?.removeEventListener('abort', end);
    await thread.terminate();
  }
}
export function createGateway(ctx) {
  const env = launchEnvironmentOf(ctx);
  const envValue = (name) => env.getFrom(name, ['process'])?.value;
  const file = envValue('DSH_CHIEF_MIHOMO'),
    digest = envValue('DSH_CHIEF_MIHOMO_SHA256'),
    selection = envValue('DSH_CHIEF_NODE');
  const configured = !!(
    file &&
    selection &&
    /^[a-f0-9]{64}$/i.test(digest) &&
    envValue('DSH_CHIEF_GEMINI') === '1'
  );
  async function ref(name) {
    const credential = await ctx.get('credentials')?.resolve(name);
    // Never let a project-controlled .env supply proxy endpoints or credentials.
    if (credential?.source === 'file' || credential?.source === 'env') return credential.value;
    return envValue(name);
  }
  const start = (signal) =>
    launchCore(
      { file, digest, selection, parse, ipaddr, readSecret: () => ref('CHIEF_TEAM_CUTECLOUD_URL') },
      signal,
    );
  const pool = new OnDemand(start),
    shutdown = new AbortController();
  return {
    configured,
    async *stream(options) {
      check(configured, 'Gemini 独立代理未配置');
      check(
        options.provider === 'google' && /^gemini-[a-z0-9._-]+$/i.test(options.model),
        '不支持此 Gemini 路由',
      );
      check(!options.purpose, '辅助调用不自动启动 Gemini 线路');
      const signal = AbortSignal.any([shutdown.signal, options.signal].filter(Boolean));
      signal.throwIfAborted();
      let lease;
      try {
        const record = await ctx.get('credentials')?.readRecord('llm-pi-ai/google');
        const apiKey = (record?.kind === 'api-key' && record.key) || (await ref('GEMINI_API_KEY'));
        check(apiKey, '请先为 Google 配置 Gemini 官方 API 密钥');
        lease = await pool.acquire(signal);
        yield* isolatedStream({ ...options, signal }, lease.core, apiKey);
      } catch (e) {
        if (signal.aborted) {
          yield { type: 'finish', reason: { kind: 'aborted' } };
          return;
        }
        throw e instanceof Invalid ? e : new Invalid('专用线路失败，Gemini 请求已停止，未改用直连');
      } finally {
        lease?.release();
      }
    },
    async close() {
      shutdown.abort();
      await pool.close();
    },
  };
}
