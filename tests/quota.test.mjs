import test from 'node:test';
import assert from 'node:assert/strict';
import { Limiter, usageOf, estimate } from '../src/host/quota.mjs';

function clock(start = 0) {
  let t = start,
    seq = 0;
  const pending = new Map();
  const timers = {
    set(fn, delay) {
      pending.set(++seq, { fn, at: t + delay });
      return seq;
    },
    clear: (n) => pending.delete(n),
  };
  const limiter = new Limiter(() => t, timers);
  return {
    limiter,
    pending,
    step(ms) {
      const end = t + ms;
      while (pending.size) {
        const [id, { at, fn }] = [...pending].sort((a, b) => a[1].at - b[1].at)[0];
        if (at > end) break;
        pending.delete(id);
        t = at;
        fn();
      }
      t = end;
    },
  };
}
const route = { provider: 'test', model: 'a', pool: 'one' };
const success = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 };
test('shared pool, rolling RPM window, separate groups', async () => {
  const { limiter: l, step } = clock();
  const r = { ...route, rpm: 1 };
  (await l.acquire(r, 10))(success);
  const order = [];
  const waiting = l.acquire({ ...r, model: 'b' }, 1).then((done) => {
    order.push('b');
    done(success);
  });
  (await l.acquire({ ...r, pool: 'other' }, 1))(success);
  step(59999);
  await Promise.resolve();
  assert.deepEqual(order, []);
  step(1);
  await waiting;
  assert.deepEqual(order, ['b']);
  l.close();
});
test('estimated TPM is corrected once; oversized admissions fail immediately', async () => {
  const { limiter: l, step } = clock();
  const r = { ...route, tpm: 10 };
  await assert.rejects(l.acquire(r, 11), /超过/);
  const release = await l.acquire(r, 9);
  const second = l.acquire(r, 8);
  release(success);
  release(success);
  (await second)({ ...success, total: 8 });
  const third = l.acquire(r, 1);
  step(60000);
  (await third)();
  l.close();
});
test('shared Google input TPM includes cache but excludes output, RPD resets at Pacific midnight', async () => {
  const { limiter: l, step } = clock(Date.parse('2026-07-02T06:58:00Z'));
  const r = { ...route, provider: 'google', rpd: 2, tpm: 8 };
  (await l.acquire(r, 7))({ input: 2, cacheRead: 2, cacheWrite: 1, output: 90, total: 95 });
  const order = [];
  const two = l.acquire({ ...r, model: 'b' }, 4).then((done) => {
    order.push(2);
    done(success);
  });
  step(59999);
  await Promise.resolve();
  assert.deepEqual(order, []);
  step(1);
  await two;
  step(59999);
  await assert.rejects(l.acquire(r, 1), /当天/);
  step(1);
  (await l.acquire(r, 1))();
  l.close();
});
test('Chief priority, aging, abort, bounded wait and shutdown', async () => {
  const { limiter: l, step, pending } = clock();
  const r = { ...route, concurrent: 1 };
  const order = [];
  const hold = await l.acquire(r, 2);
  const enqueue = (id, chief = false) =>
    l.acquire(r, 1, undefined, chief).then((release) => {
      order.push(id);
      return release;
    });
  const first = enqueue('worker'),
    second = enqueue('chief', true);
  hold();
  const next = await second;
  const third = enqueue('late-chief', true);
  step(8001);
  next();
  (await first)();
  (await third)();
  assert.deepEqual(order, ['chief', 'worker', 'late-chief']);
  const done = await l.acquire(r, 1);
  const ac = new AbortController(),
    p = l.acquire(r, 1, ac.signal);
  ac.abort();
  await assert.rejects(p, { name: 'AbortError' });
  await assert.rejects(l.acquire(r, 1, ac.signal), { name: 'AbortError' });
  const timeout = l.acquire(r, 2);
  step(120000);
  await assert.rejects(timeout, /超时/);
  const closing = l.acquire(r, 1);
  l.close();
  await assert.rejects(closing, /停用/);
  done();
  assert.equal(pending.size, 0);
});
test('Retry-After cools the pool without blocking another route or retaining aborted jobs', async () => {
  const { limiter: l, step } = clock();
  (await l.acquire(route, 1))(null, { status: 429, providerRetryAfterMs: 3000 });
  let sent = false;
  const ac = new AbortController();
  const canceled = l.acquire(route, 1, ac.signal);
  ac.abort();
  await assert.rejects(canceled);
  const other = l.acquire({ ...route, model: 'b' }, 1).then((done) => {
    sent = true;
    done();
  });
  (await l.acquire({ ...route, pool: 'another' }, 1))();
  step(2999);
  await Promise.resolve();
  assert.equal(sent, false);
  step(1);
  await other;
  l.close();
});
test('usage handles missing and cached frames without adding reasoning twice', () => {
  assert.equal(usageOf({}), null);
  assert.equal(usageOf({ inputTokens: -1, outputTokens: 3 }), null);
  assert.equal(
    usageOf({ inputTokens: 2, outputTokens: 4, cacheReadTokens: 3, cacheWriteTokens: 1, reasoningTokens: 2 })
      .total,
    10,
  );
  assert(estimate({ messages: ['sample'] }) > 0);
});
