import assert from 'node:assert/strict';
import test from 'node:test';
import { publicMessages } from '../src/host/records.mjs';

const route = { provider: 'test', model: 'light' };
const worker = { id: 'child', name: 'work', task: 'Inspect', ...route };
const catalog = [{ id: worker.id, name: worker.name, mode: 'continuable', label: worker.task }];
const session = { id: worker.id, origin: 'subagent', parentSession: 'lead' };
const descriptor = (extra = {}) => ({
  type: 'subagent/descriptor',
  data: { version: 3, mode: 'continuable', provider: 'spawn', label: worker.task, ...extra },
});
const legacy = descriptor({ agentProvider: route.provider, agentModel: route.model });
const selection = (r = route) => ({ type: 'model/selection', data: r });
const header = (config = route) => ({ type: 'request/header', data: { header: { config } } });
const answer = (text) => ({
  type: 'assistant/message',
  data: { message: { content: [{ type: 'text', text }] } },
});
const other = { ...route, model: 'different' };
const fresh = [descriptor(), selection(), header(), answer('report')];
const read = (events, overrides = {}, c = catalog) =>
  publicMessages({ session, events, ...overrides }, worker, 'lead', c);

test('both v3 layouts: embedded legacy route or standalone selection; identical reselections are safe', () => {
  for (const events of [
    [legacy, answer('report')],
    [legacy, selection(), header(), answer('report')],
    fresh,
    [...fresh, selection({ ...route, reasoningEffort: 'high' }), header()],
  ]) {
    const before = structuredClone(events);
    assert.deepEqual(read(events), [{ role: '成员答复', text: 'report' }]);
    assert.deepEqual(events, before);
  }
});

test('only own events can prove identity or contribute text; invalid inherited offsets fail closed', () => {
  const prefix = [legacy, selection(other), answer('inherited')];
  assert.deepEqual(read([...prefix, ...fresh], { inheritedEventCount: prefix.length }), read(fresh));
  for (const events of [
    [...prefix, descriptor(), answer('missing')],
    [...prefix, selection(), answer('missing')],
  ])
    assert.throws(() => read(events, { inheritedEventCount: prefix.length }));
  for (const n of [-1, 0.5, null, '0', NaN, fresh.length, fresh.length + 1])
    assert.throws(() => read(fresh, { inheritedEventCount: n }));
});

test('reject missing, partial, late, conflicting or switched model evidence, even after switching back', () => {
  for (const items of [
    [],
    [descriptor()],
    [descriptor(), header()],
    [selection(), descriptor()],
    [descriptor({ agentProvider: route.provider }), selection()],
    [descriptor({ agentModel: route.model }), selection()],
    [descriptor(), selection({ provider: 'different', model: route.model })],
    [descriptor(), selection({ model: route.model })],
    [descriptor(), answer('too early'), selection()],
    [legacy, selection(other)],
    [descriptor(), selection(other), selection()],
    [...fresh, selection(other), selection()],
    [...fresh, header(other)],
    [legacy, header(other)],
    [legacy, descriptor()],
    [descriptor({ version: 4 }), selection()],
    [descriptor({ provider: 'fork' }), selection()],
    [descriptor({ mode: 'one-shot' }), selection()],
    [descriptor({ label: 'another task' }), selection()],
  ])
    assert.throws(() => read([...items, answer('no')]), /成员身份无法核对/);
});

test('reject wrong session, parent, origin, task, member name and duplicate catalog rows', () => {
  for (const change of [
    { parentSession: 'other' },
    { id: 'other' },
    { origin: 'fork' },
    { origin: undefined },
  ])
    assert.throws(() => read(fresh, { session: { ...session, ...change } }));
  for (const change of [{ id: 'other' }, { name: 'other' }, { mode: 'external' }, { label: 'other' }])
    assert.throws(() => read(fresh, {}, [{ ...catalog[0], ...change }]));
  for (const rows of [[], [...catalog, ...catalog]]) assert.throws(() => read(fresh, {}, rows));
});
