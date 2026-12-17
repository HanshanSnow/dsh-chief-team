import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { validate, prompt } from '../src/host/teams.mjs';
import { handler } from '../src/host/http.mjs';
import {
  combine,
  publicMessages,
  recordUsage,
  revise,
  relay,
  statusOf,
  changesOf,
} from '../src/host/records.mjs';
const chief = { provider: 'test', model: 'boss' },
  member = {
    provider: 'test',
    model: 'first',
    tier: 'light',
    cost: 'economy',
    capability: 'Review UI',
  };
const team = { id: 'dev', name: '开发', enabled: true, chief, members: [member] };
test('reject duplicate, cyclic, invalid and ambiguous routes', () => {
  for (const change of [
    { name: ' ' },
    { members: [] },
    { chief: null },
    { chief: { ...chief, provider: 'chief-team' } },
    { members: [member, member] },
    ...[
      { rpm: 0 },
      { tpm: 1.1 },
      { concurrent: -1 },
      { rpd: 4 },
      { tier: 'x' },
      { capability: 'https://private.invalid/secret' },
      { capability: '' },
      { cost: 'bad' },
      { network: 'isolated' },
    ].map((o) => ({ members: [{ ...member, ...o }] })),
  ]) {
    assert.throws(() => validate([{ ...team, ...change }]));
  }
  assert.throws(() => validate([team, { ...team, id: 'dev2' }]), /重复/);
  assert.throws(
    () => validate([team, { ...team, id: 'dev2', name: 'B', chief: { ...chief, pool: 'x' } }]),
    /额度组/,
  );
  assert.throws(
    () =>
      validate([
        {
          ...team,
          chief: { ...chief, pool: 'x', rpm: 4 },
          members: [{ ...member, pool: 'x', rpm: 1 }],
        },
      ]),
    /一致/,
  );
});
test('Google defaults to isolated and the roster excludes unknown properties', () => {
  const [entry] = validate([
    {
      ...team,
      members: [{ ...member, provider: 'google', model: 'gemini-test', password: 'never' }],
    },
  ]);
  assert.equal(entry.members[0].network, 'isolated');
  assert(!JSON.stringify(entry).includes('never'));
  const text = prompt(entry, 4);
  assert.match(text, /v4/);
  assert.match(text, /Review UI/);
  assert.match(text, /economy/);
});
test('aggregate physical models only, preserve missing usage and attempts', () => {
  const a = [],
    b = [],
    u = { input: 4, output: 3, cacheRead: 2, cacheWrite: 1, total: 10 };
  recordUsage(a, member, u);
  recordUsage(b, member, null);
  recordUsage(a, chief, null);
  recordUsage(b, member, u, true);
  const [full, missing] = combine([a, b]);
  assert.equal(full.total, 20);
  assert.equal(full.calls, 3);
  assert.equal(full.retries, 1);
  assert(full.partial);
  assert.equal(missing.total, undefined);
  assert(missing.partial);
  assert.equal(a[0].total, 10);
});
test('v2 and v3: late ACK, duplicate ACK, wrong sender, timeout and old result', () => {
  const worker = { id: 'one', status: 'working', revision: 1 },
    state = { revision: 1, workers: [worker, { status: 'done', id: 'two' }], changes: [] };
  revise(state);
  assert.equal(statusOf(worker), 'outdated');
  assert(!relay(worker, '[v2 ACK]', false));
  assert(relay(worker, '[v2 UPDATE] New scope', true, 0));
  assert.equal(statusOf(worker, 5000), 'waiting');
  assert.equal(statusOf(worker, 61000), 'timeout');
  revise(state);
  assert(!relay(worker, '[v2 ACK]', false));
  worker.status = 'done';
  assert.equal(statusOf(worker), 'outdated');
  assert(relay(worker, '[v3 KEEP]', true));
  assert(!relay(worker, '[v3 ACK]', true));
  assert(relay(worker, '[v3 ACK]', false));
  assert(!relay(worker, '[v3 ACK]', false));
  assert.equal(worker.revision, 3);
  assert.equal(statusOf(worker), 'done');
  assert.match(changesOf(state).at(-1).status, /已确认 1/);
});
test('public transcript validates descriptor, hides arguments, reasoning, credentials and inherited history', () => {
  const entry = {
    type: 'assistant/message',
    data: {
      message: {
        content: [
          { type: 'thinking', text: 'SECRET' },
          { type: 'tool-call', name: 'read', arguments: 'SECRET' },
          { type: 'text', text: 'ready api_key=SECRET https://private.invalid/a?token=SECRET' },
        ],
      },
    },
  };
  const child = { ...member, id: 'child', name: 'worker', task: 'Review UI' };
  const catalog = [{ id: child.id, name: child.name, label: child.task, mode: 'continuable' }];
  const log = {
    session: { id: child.id, parentSession: 'root', origin: 'subagent' },
    inheritedEventCount: 1,
    events: [
      entry,
      {
        type: 'subagent/descriptor',
        data: {
          version: 3,
          label: child.task,
          provider: 'spawn',
          mode: 'continuable',
          agentProvider: 'test',
          agentModel: 'first',
        },
      },
      entry,
      {
        type: 'user/message',
        data: {
          source: { kind: 'agent-message' },
          content: [{ type: 'file', attachment: { name: 'data.csv', path: 'SECRET' } }],
        },
      },
    ],
  };
  const list = publicMessages(log, child, 'root', catalog);
  assert.equal(list.length, 3);
  assert(!JSON.stringify(list).includes('SECRET'));
  assert.equal(list.at(-1).text, 'data.csv');
  assert.throws(() => publicMessages(log, { ...child, ...chief }, 'root', catalog));
});
test('HTTP fence, size, typed requests, errors do not expose internals', async () => {
  const base = { 'content-type': 'application/json', 'x-chief-team': '1' },
    body = JSON.stringify({ action: 'snapshot', parent: 'root' });
  let dispatches = 0;
  const peer = { signal: new AbortController().signal };
  const endpoint = handler(async () => {
    dispatches++;
    throw Error('SECRET');
  });
  async function request(patch = {}, input = body) {
    const req = Object.assign(
      Readable.from([input]),
      { headers: base, method: 'POST', url: '/chief-team/api' },
      patch,
    );
    let status;
    await endpoint(
      req,
      { writeHead: (n) => (status = n), end: (v) => assert(!v.includes('SECRET')) },
      peer,
    );
    return status;
  }
  assert.equal(await request({ url: '/chief-team/api/other' }), 404);
  assert.equal(await request({ headers: { ...base, 'sec-fetch-site': 'cross-site' } }), 403);
  assert.equal(await request({ method: 'GET' }), 405);
  assert.equal(await request({ headers: {} }), 403);
  assert.equal(await request({ headers: { ...base, 'content-type': 'text/plain' } }), 415);
  assert.equal(await request({}, '☃'.repeat(200000)), 413);
  assert.equal(await request({}, '{'), 400);
  assert.equal(
    await request({}, JSON.stringify({ action: 'detail', parent: 'root', id: '../file' })),
    400,
  );
  assert.equal(await request(), 500);
  assert.equal(dispatches, 1);
});

test('HTTP requires a live host peer throughout body receipt and response delivery', async () => {
  const body = JSON.stringify({ action: 'save', parent: 'test' });
  let calls = 0;
  async function attempt(peer, { beforeDispatch, duringDispatch } = {}) {
    const endpoint = handler(async () => {
      calls++;
      duringDispatch?.();
      return { value: 'PRIVATE' };
    });
    async function* chunks() {
      yield body.slice(0, 3);
      beforeDispatch?.();
      yield body.slice(3);
    }
    const req = Object.assign(Readable.from(chunks()), {
      headers: { 'content-type': 'application/json', 'x-chief-team': '1' },
      method: 'POST',
      url: '/chief-team/api',
    });
    let status;
    await endpoint(
      req,
      {
        writeHead(n) {
          status = n;
        },
        end(data) {
          assert(!data.includes('PRIVATE'));
        },
      },
      peer,
    );
    assert.equal(status, 403);
  }
  for (const invalid of [undefined, null, {}, { signal: {} }, { signal: AbortSignal.abort() }])
    await attempt(invalid);
  const reading = new AbortController();
  await attempt({ signal: reading.signal }, { beforeDispatch: () => reading.abort() });
  assert.equal(calls, 0);
  const responding = new AbortController();
  await attempt({ signal: responding.signal }, { duringDispatch: () => responding.abort() });
  assert.equal(calls, 1);
});
