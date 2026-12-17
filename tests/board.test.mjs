import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { handler } from '../src/host/http.mjs';
import { validate } from '../src/host/teams.mjs';
import {
  assign,
  bind,
  candidate,
  captureImages,
  currentWorker,
  decide,
  dispatchTask,
  failedStart,
  finishRound,
  handoff,
  imageSelection,
  pickRoles,
  plan,
  publicImages,
  reopen,
  reserve,
  resumeBoard,
  routeTask,
  settle,
  verdict,
} from '../src/host/board.mjs';
import { guarded } from '../src/host/board.mjs';
const route = (model) => ({ provider: 'test', model });
const role = { id: 'reviewer', name: '验收', desc: 'Check evidence', route: null };
const base = {
  id: 'group',
  name: '研发',
  chief: route('chief'),
  enabled: true,
  members: ['alpha', 'beta'].map((model) => ({
    ...route(model),
    tier: 'standard',
    cost: 'balanced',
    capability: 'Test',
  })),
};
const policy = { enabled: true, limit: 3, roles: [role] };
const team = validate([{ ...base, review: policy }])[0];
const task = {
  id: 'build',
  description: 'Build report',
  phase: 'A',
  stage: 'Design',
  ...route('alpha'),
};
const spec = { title: 'Project', tasks: [task] };
const fresh = () => {
  const s = { revision: 1, workers: [] };
  plan(s, team, spec, (x) => x);
  return s;
};
function start(s) {
  const b = s.board,
    t = b.tasks[0];
  const ticket = {
    planId: b.id,
    taskId: t.id,
    revision: s.revision,
    epoch: t.epoch,
    name: t.dispatchName,
    route: t,
  };
  reserve(s, ticket);
  const worker = {
    id: 'worker' + t.epoch,
    planId: b.id,
    taskId: t.id,
    revision: s.revision,
    epoch: t.epoch,
    name: t.dispatchName,
    ...route(t.model),
    status: 'working',
  };
  s.workers.push(worker);
  assert(bind(s, worker));
  return worker;
}
const complete = (s) => {
  const w = start(s);
  w.status = 'done';
  settle(s, w, true);
  return s.board;
};
function audit(b, pass = false) {
  const draft = candidate(b, { base: b.version, text: 'Candidate V' + (b.version + 1) });
  b.step = 'review';
  b.pending = draft;
  finishRound(b, draft, [{ id: role.id, pass, name: role.name, note: 'evidence' }]);
}
test('Alpha 1 loads without paid review; limits and reviewer-only routes survive normalization', () => {
  const [entry] = validate([base]);
  assert.deepEqual(entry.review, { enabled: false, limit: 3, roles: [] });
  assert.deepEqual(validate([team]), [team]);
  const dedicated = { ...role, route: { ...route('audit-only'), rpm: 21 } };
  const [n] = validate([{ ...base, review: { ...policy, roles: [dedicated] } }]);
  assert.equal(n.review.roles[0].route.rpm, 21);
  assert.equal(n.members.length, 2);
  for (const bad of [
    { limit: -1 },
    { limit: 100 },
    { limit: 1.1 },
    { roles: [] },
    { roles: [role, role] },
    { roles: [{ ...role, route: undefined }] },
    { roles: [{ ...role, images: true, route: { provider: 'google', model: 'gemini-x' } }] },
    { roles: [{ ...role, desc: 'sk-' + 'x'.repeat(17) }] },
  ])
    assert.throws(() => validate([{ ...base, review: { ...policy, ...bad } }]));
});
test('plan cannot be replaced, emptied, duplicated or dispatched before submission', () => {
  for (const tasks of [
    [],
    [task, task],
    [{ ...task, id: 'lead' }],
    [{ ...task, stage: '' }],
    [{ ...task, description: ' ' }],
    Array(129).fill(task),
  ]) {
    const s = { workers: [] };
    assert.throws(() => plan(s, team, { ...spec, tasks }, (x) => x));
    assert(!s.board);
  }
  assert.throws(() => dispatchTask({}, {}));
  const s = fresh();
  assert.throws(() => plan(s, team, spec, (x) => x));
  assert.throws(() => candidate(s.board, { base: 0, text: 'premature' }));
  assert.throws(() => dispatchTask(s, { name: 'build', ...route('beta') }));
});
test('queued ticket invalidation, simultaneous admission and advisory route change cannot beat a user lock', () => {
  const s = fresh(),
    b = s.board,
    t = b.tasks[0],
    ticket = {
      taskId: 'build',
      name: 'build',
      epoch: 0,
      route: route('alpha'),
      planId: b.id,
      revision: 1,
    };
  assign(s, 'build', route('alpha'));
  assert.throws(() => reserve(s, ticket));
  assert.throws(() => routeTask(s, 'build', route('beta')));
  assign(s, 'build', null);
  routeTask(s, 'build', route('beta'));
  assert.equal(t.model, 'beta');
  Object.assign(ticket, { epoch: t.epoch, route: route('beta') });
  const other = { ...ticket };
  reserve(s, ticket);
  assert.throws(() => reserve(s, other));
  failedStart(s, ticket);
  assert.equal(t.status, 'waiting');
});
test('late completion, stale epoch and a mismatched stop can never free another assignment', () => {
  const s = fresh(),
    w = start(s),
    t = s.board.tasks[0];
  const old = assign(s, t.id, route('beta'));
  assert.equal(old, w);
  assert(!currentWorker(s, w));
  settle(s, { ...w, id: 'other' }, true);
  assert.equal(t.status, 'stopping');
  assert.throws(() => assign(s, t.id, null));
  assert.throws(() => start(s));
  w.status = 'done';
  settle(s, w, true);
  assert.equal(t.status, 'waiting');
  assert.equal(t.dispatchName, 'build-2');
  const newRun = start(s);
  settle(s, w, true);
  assert(currentWorker(s, newRun));
  newRun.status = 'done';
  settle(s, newRun, true);
  reopen(s, ['build']);
  assert(t.locked);
  assert.throws(() => routeTask(s, t.id, route('alpha')));
  assert.equal(t.status, 'waiting');
});
test('interrupted worker and in-progress review recover conservatively after restart', () => {
  const s = fresh();
  assign(s, 'build', route('beta'));
  const w = start(s);
  resumeBoard(s, () => false);
  assert(w.retired);
  assert.equal(s.board.tasks[0].model, 'beta');
  assert(s.board.tasks[0].locked);
  assert.equal(s.board.tasks[0].status, 'waiting');
  const b = complete(s);
  b.pending = candidate(b, { base: 0, text: 'draft' });
  b.step = 'review';
  b.attempt = 'old';
  resumeBoard(s, () => false);
  assert.equal(b.step, 'blocked');
  assert.equal(b.pending.text, 'draft');
  assert.equal(b.revisions, 0);
  assert.throws(() => decide(b, 'continue'));
  decide(b, 'end');
  assert.equal(b.step, 'closed');
});
test('only automatic roles accept Chief choices; no arbitrary attachment paths or offloaded evidence', () => {
  assert.throws(() => pickRoles(policy, [], (x) => x));
  assert.throws(() => pickRoles(policy, [{ role: 'wrong' }], (x) => x));
  assert.throws(() =>
    pickRoles(
      { ...policy, roles: [{ ...role, route: route('beta') }] },
      [{ role: 'reviewer' }],
      (x) => x,
    ),
  );
  const s = fresh(),
    w = start(s),
    b = s.board;
  b.policy.roles[0].images = true;
  const image = {
    type: 'image',
    attachment: {
      attachmentId: 'sha256:' + '0'.repeat(64),
      bytes: 10,
      mediaType: 'image/png',
      width: 1,
      height: 1,
      path: 'sensitive',
    },
  };
  assert(
    !captureImages(b, w, [
      { ...image, offloaded: true },
      { ...image, attachment: { path: 'file.png' } },
    ]),
  );
  assert(captureImages(b, w, [image]));
  assert.equal(publicImages(b).length, 0);
  w.status = 'done';
  settle(s, w, true);
  assert.equal(publicImages(b).length, 1);
  assert.throws(() => imageSelection(b, ['file.png']));
  assert.throws(() => imageSelection(b, ['img-1', 'img-1']));
  assert(!JSON.stringify(imageSelection(b, ['img-1'])).includes('sensitive'));
  reopen(s, ['build']);
  assert.throws(() => imageSelection(b, ['img-1']));
});
test('versioning, mixed decisions, custom cap, one user extension, then retain unapproved draft', () => {
  const b = complete(fresh());
  b.policy.limit = 1;
  assert.throws(() => candidate(b, { base: 1, text: 'Bad' }));
  assert.throws(() => candidate(b, { base: 0, text: 'Bearer ' + 'x'.repeat(14) }));
  audit(b);
  assert.equal(b.revisions, 0);
  assert.throws(() => candidate(b, { base: 1, text: b.latest }));
  audit(b);
  assert.equal(b.step, 'paused');
  assert.match(handoff(b), /Candidate V2/);
  assert.match(handoff(b), /是否继续/);
  decide(b, 'continue');
  assert.throws(() => decide(b, 'continue'));
  audit(b);
  assert.equal(b.step, 'paused');
  assert.equal(b.version, 3);
  decide(b, 'end');
  assert.equal(b.step, 'closed');
  assert.match(handoff(b), /未通过/);
  assert.throws(() => decide(b, 'continue'));
});
test('strict reviewer protocol and no accidental pass on stale or incomplete feedback', () => {
  for (const text of [
    'OK',
    '{}',
    '{"pass":"true","note":"OK"}',
    '{"pass":true,"note":""}',
    '{"pass":true,"note":"OK","extra":1}',
  ])
    assert.throws(() => verdict([{ type: 'text', text }]));
  const b = complete(fresh());
  b.pending = candidate(b, { base: 0, text: 'Version 1' });
  b.step = 'review';
  assert.throws(() => finishRound(b, b.pending, []));
  assert.throws(() => finishRound(b, structuredClone(b.pending), [{ id: role.id, pass: true }]));
  assert.equal(b.version, 0);
});
test('only host-authenticated same-origin board controls carry a per-snapshot capability', async () => {
  let accepted = 0;
  const api = handler(async (b) => {
    accepted++;
    assert.equal(b.controlKey, 'a'.repeat(64));
    return {};
  });
  for (const [site, token, status] of [
    [undefined, undefined, 403],
    ['same-origin', null, 403],
    ['cross-site', 'a'.repeat(64), 403],
    ['same-origin', 'a'.repeat(64), 200],
  ]) {
    const req = Object.assign(
      Readable.from([JSON.stringify({ action: 'control', parent: 'test', controlKey: 'spoof' })]),
      {
        method: 'POST',
        url: '/chief-team/api',
        headers: {
          'x-chief-team': '1',
          'content-type': 'application/json',
          'sec-fetch-site': site,
          'x-chief-action': token,
        },
      },
    );
    await api(
      req,
      { writeHead: (n) => assert.equal(n, status), end() {} },
      {
        signal: new AbortController().signal,
      },
    );
  }
  assert.equal(accepted, 1);
});
test('final handoff avoids another paid model call; tool preambles never expose a draft', async () => {
  const s = fresh();
  async function* stream() {
    yield { type: 'block-start', blockType: 'text', index: 0 };
    yield { type: 'text-delta', index: 0, text: 'DRAFT' };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'DRAFT' } };
    yield { type: 'block-end', index: 1, block: { type: 'tool-call', name: 'team_status' } };
    yield { type: 'finish', reason: { kind: 'tool-calls' } };
  }
  const output = JSON.stringify(await Array.fromAsync(guarded(stream(), s)));
  assert(!output.includes('DRAFT'));
  assert(output.includes('team_status'));
  const b = complete(s);
  audit(b, true);
  const trap = async function* () {
    throw Error('charged again');
  };
  const frames = await Array.fromAsync(guarded(trap(), s));
  assert.equal(frames[1].text, b.latest);
});

test('unplanned Chief chat preserves ordinary reply frames, replay state, usage and token limits', async () => {
  const frames = [
    { type: 'block-start', blockType: 'text', index: 0 },
    { type: 'text-delta', index: 0, text: 'Hello!' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'Hello!' } },
  ];
  const usage = { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } };
  for (const kind of ['stop', 'max-tokens']) {
    const end = { type: 'finish', reason: { kind }, replayState: { test: true } };
    const result = await Array.fromAsync(guarded([...frames, usage, end], {}));
    assert.deepEqual(result, [usage, ...frames, end]);
  }
  for (const kind of ['aborted', 'error']) {
    const end = { type: 'finish', reason: { kind } };
    assert.deepEqual(await Array.fromAsync(guarded([...frames, end], {})), [end]);
  }
});

test('a tool attempt cannot escape the plan gate by following up with prose', async () => {
  const text = { type: 'text-delta', index: 0, text: 'UNVERIFIED' };
  const end = { type: 'finish', reason: { kind: 'stop' } };
  const step = {};
  const call = { type: 'block-end', index: 1, block: { type: 'tool-call', name: 'team_plan' } };
  await Array.fromAsync(guarded([call, end], {}, step));
  const after = await Array.fromAsync(guarded([text, end], {}, step));
  assert(!JSON.stringify(after).includes(text.text));
  assert.match(after[1].text, /尚未提交计划/);
  const partial = { type: 'tool-call-delta', index: 1, name: 'team_plan' };
  assert(
    !JSON.stringify(await Array.fromAsync(guarded([text, partial, end], {}))).includes(text.text),
  );
  assert(!JSON.stringify(await Array.fromAsync(guarded([text, end], fresh()))).includes(text.text));
});
