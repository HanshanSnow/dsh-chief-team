import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { boot } from './plugin.mjs';
import { roster } from './scope.mjs';
import { planned } from './plan-calls.mjs';
export async function checkBoard(env) {
  const { ctx, root, ScriptedModel, user, route, toolChunks, textChunks, usage, done, scenario } =
    env;
  const { call, team, plugin, mounted } = await boot(env);
  let instance = mounted.instance;
  const chat = scenario === 'board-chat';
  const greeting = '你好，能介绍一下这支团队吗？';
  const intro = '我是看板组的 Chief，负责协调两名成员。';
  const nudge = scenario === 'board-nudge';
  let skipped = false;
  const images = scenario === 'board-image',
    steer = scenario === 'board-steer',
    dedicated = scenario === 'board-dedicated';
  let imageSent = false,
    paused = false,
    cancelled = 0;
  const handoff = scenario === 'board-assign',
    bad = scenario === 'board-error',
    guard = scenario === 'board-guard',
    direct = scenario === 'board-direct' || nudge;
  const review = {
    enabled: !handoff && !guard && !direct,
    limit: 3,
    roles: [
      {
        id: 'art',
        name: '美术审核',
        desc: 'Verify visuals',
        images,
        route: route(dedicated ? 'other-team' : 'flagship'),
      },
      { id: 'tech', name: '技术审核', desc: 'Verify technology', route: null },
    ],
  };
  const members = ['light', 'flagship'].map((m) => ({
    ...route(m),
    tier: 'standard',
    cost: 'balanced',
    capability: 'Verify work',
  }));
  const teams = [
    { id: team.model, name: '看板组', chief: route('chief'), members, enabled: true, review },
  ];
  const errors = [],
    calls = [],
    started = [],
    ended = [],
    approvals = [];
  let writing = 0;
  const { defineTool } = await import(
    (await import('node:url')).pathToFileURL(env.load.resolve('@deepseek-ai/dsh-tools')).href
  );
  ctx.tools.register(
    defineTool({
      name: 'unsafe_change',
      description: 'test-only counter',
      parameters: {},
      output: { schema: { type: 'string' }, render: () => [] },
      execute: async () => {
        writing++;
        return 'not allowed';
      },
    }),
  );
  const image = {
    type: 'image',
    attachment: {
      attachmentId: 'sha256:' + '1'.repeat(64),
      mediaType: 'image/png',
      width: 40,
      height: 20,
      bytes: 123,
    },
  };
  if (images)
    ctx.tools.register(
      defineTool({
        name: 'test_render',
        description: 'Test reference',
        parameters: {},
        output: { schema: { type: 'string' }, render: () => [image] },
        execute: async () => 'rendered',
      }),
    );
  ctx.on('tools/result', (exec, result) => {
    if (result.isError) errors.push([exec.name, JSON.stringify(result.content).slice(0, 280)]);
  });
  ctx.on('subagent/start', (e) => started.push(e));
  ctx.on('subagent/end', (e) => ended.push(e));
  let stage = 0,
    base = 0,
    ready = false,
    approved = false,
    fault = bad,
    waiting = false;
  const waitFor = async (fn) => {
    for (let i = 0; i < 400; i++) {
      if (await fn()) return;
      await sleep(12);
    }
    throw Error(
      'Timeout ' +
        JSON.stringify({ stage, base, errors, calls, board: (await call('snapshot')).board }).slice(
          0,
          2100,
        ),
    );
  };
  const worker = (name, model) => ({
    name,
    ...route(model),
    description: 'Implement',
    prompt: 'Return public evidence only.',
  });
  const submit = () => [
    'team_submit',
    {
      base,
      text: 'Verified work V' + (base + 1),
      ...(images ? { imageIds: ['img-1'] } : {}),
      choices: review.enabled ? [{ role: 'tech', ...route('light') }] : [],
    },
  ];
  class Model extends ScriptedModel {
    async resolveModel(provider, id) {
      return { ...(await super.resolveModel(provider, id)), inputModalities: ['text', 'image'] };
    }
    async *stream(options) {
      const { model, sessionId, signal } = options;
      const all = JSON.stringify(options.messages);
      calls.push(model);
      if (calls.length > 55) throw Error('runaway');
      let tools = [],
        text = 'UNREVIEWED_DRAFT';
      if (sessionId === root) {
        if (chat) {
          if (stage === 0) {
            assert(all.includes(greeting));
            const instructions = roster(options).at(-1)?.text;
            assert.match(instructions, /团队介绍/);
            assert.match(instructions, /看板组/);
            assert.doesNotMatch(instructions, /尚未提交计划，请先调用/);
            text = intro;
          } else if (stage === 1) tools = [['team_status', {}]];
          else if (stage === 2) text = '目前没有在执行的计划。';
          else throw Error('Unexpected extra Chief call for chat');
          stage++;
        } else if ((direct || guard) && all.includes('CHAT_AFTER_WORK')) {
          text = '还需要了解什么？';
        } else if ((images || dedicated) && stage === 3) throw Error('extra call');
        else if (steer && stage === 3 && all.includes('UPDATED_SCOPE')) {
          stage = 5;
          tools = [
            [
              'team_submit',
              {
                base: 0,
                text: 'Updated candidate',
                choices: [{ role: 'tech', ...route('light') }],
              },
            ],
          ];
        } else if (guard) {
          if (stage === 0)
            tools = [
              ['subagent', worker('job', 'light')],
              ['unsafe_change', {}],
              ['team_submit', { base: 0, text: 'Unplanned' }],
              ['team_plan', planned(['evil', 'other-team'])],
            ];
          stage++;
        } else if (stage === 0) {
          stage = 1;
          tools = [
            ['team_plan', planned(['job', 'light'])],
            ['subagent', worker('job', 'light')],
          ];
        } else if (handoff && stage === 1) {
          if (all.includes('job-2')) {
            stage = 2;
            tools = [
              ['subagent', worker('job-2', 'light')],
              ['subagent', worker('job-2', 'flagship')],
            ];
          } else if (!waiting) {
            waiting = true;
            tools = [['wait_agent', { timeout_ms: 10000 }]];
          }
        } else if (nudge && !skipped && all.includes('WORK_FINISHED')) {
          skipped = true;
        } else if (stage < 3 && all.includes('WORK_FINISHED')) {
          stage = 3;
          tools = [submit()];
        } else if (stage < 3) tools = [['wait_agent', { timeout_ms: 10000 }]];
        else if (stage === 3 && review.enabled) {
          if (bad) {
            if (approved) {
              approved = false;
              stage = 5;
              tools = [['team_retry', {}]];
            }
          } else if (base < 3 || approved) {
            base++;
            tools = [submit()];
            if (base === 4) stage = 5;
            else if (base === 3) {
              tools.push(
                ['team_submit', { base: 4, text: 'Unauthorized extra' }],
                ['team_plan', planned('light')],
              );
            }
          } else throw Error('Unexpected extra Chief call after the cap');
        }
      } else if (all.includes('independent reviewer')) {
        if (steer && !all.includes('Updated candidate')) {
          paused = true;
          if (!signal.aborted)
            await new Promise((r) => signal.addEventListener('abort', r, { once: true }));
          cancelled++;
          yield done('aborted');
          return;
        }
        if (images)
          assert.equal(
            options.messages.flatMap((m) => m.content).filter((x) => x.type === 'image').length,
            model === 'flagship' ? 1 : 0,
          );
        const version = Number(all.match(/Verified work V(\d+)/)?.[1]);
        assert(!options.tools?.length, 'reviewer received tool schemas');
        assert(!all.includes('PRIVATE_ROOT_TEST'), 'reviewer inherited parent messages');
        approvals.push([model, version]);
        if (fault && model === 'flagship' && !all.includes('审核子会话只读'))
          tools = [['unsafe_change', {}]];
        else if (fault && model === 'flagship') text = 'INVALID';
        else
          text = JSON.stringify({
            pass: bad || images || steer || dedicated || model === 'light' || version > 4,
            note: model === 'light' ? 'OK' : 'visual evidence',
          });
      } else {
        if (handoff && model === 'light') {
          ready = true;
          if (!signal.aborted)
            await new Promise((r) => signal.addEventListener('abort', r, { once: true }));
          yield done('aborted');
          return;
        }
        if (images && !imageSent) {
          imageSent = true;
          tools = [['test_render', {}]];
        } else text = 'WORK_FINISHED';
      }
      if (tools.length) {
        for (const [i, [name, args]] of tools.entries()) yield* toolChunks(name, args, i);
      } else yield* textChunks(text);
      yield usage;
      yield done(tools.length ? 'tool-calls' : 'stop');
    }
  }
  ctx.llm.registerAdapter(['test'], new Model());
  const h = await ctx.agents.create({
    sessionId: root,
    meta: { cwd: process.cwd() },
    agentOptions: route('chief'),
  });
  const lead = h.agent;
  const snapshot = () => call('snapshot');
  const run = async () => {
    do {
      await lead.whenIdle();
    } while (await ctx.subagents.waitForTreeWork(lead));
    await lead.whenIdle();
  };
  const ctrl = (b, op, fields = {}, status = 200) =>
    call(
      'control',
      { team: team.model, plan: b.id, seq: b.seq, controlKey: b.controlKey, op, ...fields },
      status,
    );
  const answers = async () =>
    (await ctx.sessionQuery.readSession(root)).events
      .filter((e) => e.type === 'assistant/message')
      .flatMap((e) => e.data.message.content.filter((c) => c.type === 'text').map((c) => c.text));
  try {
    await call('save', { revision: 0, teams });
    lead.model.select(team);
    if (chat) {
      lead.followup(user(greeting));
      await run();
      assert.deepEqual(await answers(), [intro]);
      lead.followup(user('有任务在执行吗？'));
      await run();
      assert.equal((await answers()).at(-1), '目前没有在执行的计划。');
      const view = await snapshot();
      assert(!view.board);
      assert.deepEqual(view.workers, []);
      assert.equal(
        view.usage.reduce((n, r) => n + r.total, 0),
        39,
      );
      assert.deepEqual(calls, ['chief', 'chief', 'chief']);
      assert.equal(errors.length + started.length + approvals.length + writing, 0);
      console.log(
        'PASS',
        scenario,
        'DSH: multi-turn Chief conversation, read-only status, no work or reviews',
      );
      return;
    }
    lead.followup(user('PRIVATE_ROOT_TEST'));
    if (handoff) {
      await waitFor(() => ready && waiting);
      const b = (await snapshot()).board;
      assert.equal(b.tasks[0].status, 'running');
      await ctrl(b, 'assign', { task: 'job', ...route('forbidden') }, 400);
      await ctrl(
        b,
        'assign',
        { task: 'job', ...route('flagship'), controlKey: 'a'.repeat(64) },
        400,
      );
      await ctrl(b, 'assign', { task: 'job', ...route('flagship') });
      await ctrl(b, 'unlock', { task: 'job' }, 400);
    }
    if (steer) {
      await waitFor(() => paused);
      lead.steer(user('UPDATED_SCOPE'));
    }
    await run();
    const s = await snapshot();
    let b = s.board;
    const diag = () =>
      JSON.stringify({
        errors,
        calls,
        stage,
        base,
        approvals,
        board: b,
        answers: started.length,
      }).slice(0, 3100);
    if (process.env.DEBUG_BOARD) console.log(diag());
    assert.equal(writing, 0, diag());
    assert(!(await answers()).some((x) => x.includes('UNREVIEWED_DRAFT')), diag());
    if (guard) {
      assert(!b);
      assert.equal(errors.length, 4, diag());
      assert.equal(started.length, 0);
      assert((await answers()).at(-1).includes('尚未提交计划'));
    } else if (handoff || direct) {
      if (nudge) assert(skipped);
      assert.equal(b.step, 'delivered', diag());
      assert.deepEqual(await answers().then((x) => x.slice(-1)), ['Verified work V1']);
      if (handoff) {
        assert.equal(b.tasks[0].model, 'flagship');
        assert.equal(b.tasks[0].locked, true);
        assert.equal(started.length, 2);
        assert.equal(ended.length, 2);
        assert.equal(errors.length, 1, diag());
        assert.match(errors[0][1], /用户已锁定/);
        assert.notEqual(ended[0].stopReason, 'completed');
      }
    } else if (images || steer || dedicated) {
      assert.equal(b.step, 'passed', diag());
      assert.equal(b.rounds.length, 1);
      assert.equal(b.version, 1);
      assert.equal(approvals.length, 2);
      if (images) {
        assert(imageSent);
        assert(!JSON.stringify(b).includes('sha256:'));
        assert.deepEqual(b.latestImages, ['img-1']);
      }
      if (steer) {
        assert(cancelled);
        assert.equal(b.latest, 'Updated candidate');
      }
      if (dedicated) {
        assert(calls.includes('other-team'));
        assert(!s.members.some((m) => m.model === 'other-team'));
        await call('detail', { id: b.rounds[0].reports[0].child });
      }
    } else if (bad) {
      assert.equal(b.step, 'blocked', diag());
      assert.equal(b.revisions, 0);
      assert.equal(b.rounds.length, 0);
      assert(
        errors.some(([name]) => name === 'unsafe_change'),
        diag(),
      );
      fault = false;
      approved = true;
      await ctrl(b, 'retry');
      await run();
      b = (await snapshot()).board;
      assert.equal(b.step, 'passed', diag());
      assert.equal(b.revisions, 0);
    } else {
      assert.equal(b.step, 'paused', diag());
      assert.equal(b.version, 4);
      assert.equal(b.revisions, 3);
      assert.equal(b.rounds.length, 4);
      assert.equal(approvals.length, 8);
      assert.equal(errors.length, 2, diag());
      assert.equal(s.workers.filter((x) => x.roleId).length, 8);
      assert((await answers()).at(-1).includes('是否继续迭代'));
      assert((await answers()).at(-1).includes('Verified work V4'));
      assert.equal(
        s.usage.reduce((n, r) => n + r.total, 0),
        calls.length * 13,
      );
      const reviewDetail = await call('detail', { id: b.rounds[0].reports[0].child });
      assert(reviewDetail.messages.some((m) => m.text.includes('visual evidence')));
      await instance.dispose();
      instance = await ctx.plugin(plugin);
      const reloaded = (await snapshot()).board;
      assert.equal(reloaded.step, 'paused');
      assert.equal(reloaded.version, 4);
      await ctrl(b, 'continue', {}, 400);
      approved = true;
      await ctrl(reloaded, 'continue');
      await run();
      b = (await snapshot()).board;
      assert.equal(b.step, 'passed', diag());
      assert.equal(b.version, 5);
      assert.equal(approvals.length, 10);
      assert.equal((await answers()).at(-1), 'Verified work V5');
      await ctrl(b, 'continue', {}, 400);
    }
    if (direct || guard) {
      lead.followup(user('CHAT_AFTER_WORK'));
      await run();
      assert.equal((await answers()).at(-1), '还需要了解什么？');
      assert(!(await snapshot()).board);
    }
    console.log(
      'PASS',
      scenario,
      'DSH:',
      started.length,
      'native sessions,',
      calls.length,
      'measured calls,',
      errors.length,
      'policy denials; outcome',
      b?.step ?? 'planning',
    );
  } finally {
    await h.dispose();
    await instance.dispose();
  }
}
