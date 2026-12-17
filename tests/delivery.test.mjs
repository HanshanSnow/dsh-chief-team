import test from 'node:test';
import assert from 'node:assert/strict';
import { fingerprint, reconcile, recover } from '../src/host/delivery.mjs';
import { statusOf } from '../src/host/records.mjs';
import { canWrite, writeSet, WriteGuard } from '../src/host/write-guard.mjs';
const blocks = [
  { type: 'thinking', text: 'private' },
  { type: 'text', text: 'Result: see output.csv. Validation pending.' },
];
const log = { events: [{ type: 'assistant/message', data: { message: { content: blocks } } }] };
const work = {
  id: 'a',
  runId: 'r1',
  name: 'reporter',
  revision: 1,
  status: 'done',
  digest: fingerprint(blocks),
  recoverable: true,
};
const make = (x) => x,
  notice = { source: { kind: 'subagent-settled', senderSessionId: 'a' } },
  empty = { nextTurn: [], nextStep: [] };
test('recover an undelivered report, never replay private thinking or an unrelated run', async () => {
  const decision = { kind: 'enter', messages: [] };
  const state = { workers: [work] };
  const result = await reconcile(state, decision, empty, make, async () => log);
  assert.equal(result.messages.length, 1);
  assert.match(result.messages[0].content[0].text, /output.csv/);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.equal(recover({ ...work, received: 'r1' }, log, make), undefined);
  assert.equal(recover({ ...work, digest: 'changed' }, log, make), undefined);
  assert.match(recover({ ...work, status: 'failed' }, log, make).content[0].text, /failed/);
  const pending = await reconcile(state, decision, { ...empty, nextTurn: [notice] }, make, async () => log);
  assert.equal(pending.messages.length, 0);
  const denied = await reconcile(state, decision, empty, make, async () => undefined);
  assert.equal(denied.messages.length, 0);
});
test('duplicate and outdated results are not delivered as new conclusions', async () => {
  const state = { workers: [{ ...work, pending: { revision: 2, state: 'review' } }] };
  const next = await reconcile(
    state,
    { kind: 'enter', messages: [notice, notice] },
    empty,
    make,
    async () => log,
  );
  assert.equal(next.messages.length, 1);
  assert.match(next.messages[0].content[0].text, /stale/);
  assert.doesNotMatch(JSON.stringify(next), /output.csv/);
});
test('normalize file targets, acquire patches atomically, forbid unacknowledged and stopped writes', () => {
  const guard = new WriteGuard(),
    cwd = process.cwd();
  const patch = writeSet('apply_patch', {
    input: '*** Begin Patch\n*** Update File: src/a.txt\n*** Move to: src/b.txt\n*** End Patch',
  });
  const release = guard.acquire(cwd, patch);
  assert.throws(() => guard.acquire(cwd, writeSet('edit', { file_path: 'src/../src/A.txt' })), /正在写入/);
  assert.throws(() => guard.acquire(cwd, ['x.txt', 'src/b.txt']), /正在写入/);
  guard.acquire(cwd, ['x.txt'])();
  release();
  const finish = guard.acquire(cwd, ['src/b.txt']);
  release();
  assert.throws(() => guard.acquire(cwd, ['src/b.txt']));
  finish();
  assert.equal(statusOf({ status: 'working', pending: { state: 'ack', action: 'STOP' } }), 'stopping');
  assert.equal(statusOf({ status: 'done', pending: { state: 'ack', action: 'STOP' } }), 'stopped');
  assert.equal(writeSet('read', {}), null);
  assert(!canWrite({ pending: { state: 'sent' } }));
  assert(!canWrite({ pending: { state: 'ack', action: 'STOP' } }));
  assert(canWrite({ pending: { state: 'ack', action: 'UPDATE' } }));
});
