import { poolKey, Invalid } from './teams.mjs';
const day = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
export function usageOf(raw) {
  if (!raw) return null;
  const input = raw.inputTokens,
    output = raw.outputTokens,
    cacheRead = raw.cacheReadTokens ?? 0,
    cacheWrite = raw.cacheWriteTokens ?? 0;
  if (![input, output, cacheRead, cacheWrite].every((n) => Number.isSafeInteger(n) && n >= 0)) return null;
  const total =
    Number.isSafeInteger(raw.totalTokens) && raw.totalTokens >= 0
      ? raw.totalTokens
      : input + output + cacheRead + cacheWrite;
  return { input, output, cacheRead, cacheWrite, total };
}
export function estimate(options) {
  const text = JSON.stringify([options.system, options.messages, options.tools]);
  const input = Math.max(1, Math.ceil(Buffer.byteLength(text) / 2.5));
  // Allow bounded output headroom; Gemini counts prompt tokens only.
  const headroom =
    options.provider === 'google'
      ? 0
      : Math.min(options.maxTokens ?? 1024, Math.max(128, Math.ceil(input * 0.15)));
  return input + headroom;
}
export class Limiter {
  #pool = new Map();
  #closed = false;
  constructor(now = Date.now, timers = { set: setTimeout, clear: clearTimeout }) {
    this.now = now;
    this.timers = timers;
  }
  acquire(route, tokens, signal, chief = false) {
    if (this.#closed) return Promise.reject(new Invalid('团队服务已停用'));
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (route.tpm && tokens > route.tpm)
      return Promise.reject(new Invalid('预计输入超过单分钟额度，请缩短任务或上下文'));
    const id = poolKey(route);
    let p = this.#pool.get(id);
    if (!p)
      this.#pool.set(
        id,
        (p = { active: 0, history: [], queue: [], day: day.format(this.now()), daily: 0, cool: 0 }),
      );
    return new Promise((resolve, reject) => {
      const job = { route, tokens, signal, chief, resolve, reject, since: this.now() };
      job.abort = () => {
        const i = p.queue.indexOf(job);
        if (i >= 0) {
          p.queue.splice(i, 1);
          reject(signal.reason);
          this.#drain(p);
        }
      };
      signal?.addEventListener('abort', job.abort, { once: true });
      p.queue.push(job);
      this.#drain(p);
    });
  }
  #drain(p) {
    if (p.timer != null) this.timers.clear(p.timer);
    p.timer = null;
    const now = this.now(),
      stamp = day.format(now);
    if (p.day !== stamp) {
      p.day = stamp;
      p.daily = 0;
    }
    p.history = p.history.filter((x) => now - x.time < 60000);
    while (p.queue.length) {
      // After 8 s the oldest waiter has priority, even over a newer Chief request.
      const index =
        now - p.queue[0].since >= 8000
          ? 0
          : Math.max(
              0,
              p.queue.findIndex((j) => j.chief),
            );
      const job = p.queue[index],
        r = job.route;
      const leave = () => {
        p.queue.splice(index, 1);
        job.signal?.removeEventListener('abort', job.abort);
      };
      if (this.#closed || now - job.since >= 120000 || (r.rpd && p.daily >= r.rpd)) {
        leave();
        job.reject(
          new Invalid(
            this.#closed
              ? '团队服务已停用'
              : now - job.since >= 120000
                ? '额度等待超时'
                : '当天的请求额度已用尽',
          ),
        );
        continue;
      }
      const full =
        (r.rpm && p.history.length >= r.rpm) ||
        (r.tpm && p.history.reduce((a, x) => a + x.tokens, 0) + job.tokens > r.tpm);
      if (p.cool > now || full || (r.concurrent && p.active >= r.concurrent)) {
        const wake = Math.min(
          p.queue[0].since + 120000,
          full ? p.history[0].time + 60000 : Infinity,
          p.cool > now ? p.cool : Infinity,
        );
        p.timer = this.timers.set(() => this.#drain(p), Math.max(1, wake - now));
        return;
      }
      leave();
      const charge = { time: now, tokens: job.tokens };
      p.history.push(charge);
      p.active++;
      p.daily++;
      let finished = false;
      job.resolve((usage, failure) => {
        if (finished) return;
        finished = true;
        p.active--;
        if (usage)
          charge.tokens =
            r.provider === 'google' ? usage.input + usage.cacheRead + usage.cacheWrite : usage.total;
        if (failure?.status === 429 || failure?.code === 'RATE_LIMIT') {
          const delay = failure.providerRetryAfterMs;
          p.cool = Math.max(p.cool, this.now() + (Number.isFinite(delay) && delay >= 0 ? delay : 1000));
        }
        this.#drain(p);
      });
    }
  }
  close() {
    this.#closed = true;
    for (const p of this.#pool.values()) this.#drain(p);
  }
}
