import { join } from 'node:path';
import assert from 'node:assert/strict';
export function fixture(data) {
  const at = Date.now();
  const roles = [
    {
      id: 'art',
      name: '美术审核',
      desc: '核对视觉层级与侧栏间距。',
      route: { provider: 'google', model: 'Gemini Pro' },
    },
    { id: 'tech', name: '技术审核', desc: '核对任务状态。', route: null },
  ];
  const tasks = [
    '确定侧栏交互范围',
    '补充验收条件',
    '设计任务状态与图标',
    '适配窄屏任务树',
    '验证强制改派',
    '核对交付记录',
  ].map((description, i) => ({
    description,
    phase: i < 2 ? '需求规划' : i < 5 ? '设计与开发' : '验收交付',
    stage: i < 2 ? '需求定义' : i === 2 ? '界面设计' : i < 5 ? '交互实现' : '交付',
    id: 'job' + i,
    no: i + 1,
    status: i < 3 ? 'done' : i < 5 ? 'running' : 'waiting',
    ...data.members[i % 2],
    epoch: 1,
    locked: false,
    child: i === 3 ? 'b' : undefined,
    spent: i < 3 ? 60000 * (i + 1) : 0,
    since: i === 3 ? at - 171000 : i === 4 ? at - 65000 : null,
  }));
  data.team.id = 'dev';
  Object.assign(data.members[0], { tier: 'flagship', capability: '界面设计与布局复核' });
  Object.assign(data.members[1], { tier: 'light', capability: '快速检查交互状态' });
  data.members.push({
    provider: 'test',
    tier: 'standard',
    capability: '文档整理',
    model: 'Standard',
    network: true,
    available: true,
    authorized: false,
  });
  data.board = {
    id: 'active',
    seq: 15,
    controlKey: 'd'.repeat(64),
    title: '侧栏改版 · 隔离验收',
    now: at,
    started: at - 631000,
    online: true,
    step: 'work',
    tasks,
    rounds: [],
    revisions: 0,
    extra: 0,
    log: [{ at: at - 631000, text: 'Chief 已提交计划' }],
    policy: { enabled: true, limit: 3, roles },
  };
}
export async function handleControl(route, data) {
  const body = route.request().postDataJSON();
  const { seq, op, task, provider, model } = body;
  const b = data.board;
  assert.equal(route.request().headers()['x-chief-action'], b.controlKey);
  assert(!body.controlKey);
  assert.equal(seq, b.seq);
  assert.equal(body.plan, b.id);
  assert.equal(body.team, 'dev');
  if (op === 'assign') {
    Object.assign(
      b.tasks.find((t) => t.id === task),
      { provider, model, locked: true },
    );
  } else if (op === 'unlock') {
    b.tasks.find((t) => t.id === task).locked = false;
  } else if (op === 'continue') {
    b.extra++;
    b.step = 'revise';
  } else if (op === 'end') {
    b.step = 'closed';
  } else if (op === 'retry') {
    b.step = 'retry';
  } else throw Error('unknown ' + op);
  b.seq++;
  return route.fulfill({ json: { ok: true, value: { seq: b.seq, notified: true } } });
}
export async function checkBoardUI({ data, page, button, roster, mode, dir, config }) {
  const pane = roster.locator('.ct-board');
  const layout = async (w) => {
    await page.setViewportSize({ width: Math.max(890, w + 380), height: 1010 });
    await page.addStyleTag({
      content: `main[data-session]{grid-template-columns:${w}px minmax(0,1fr)}#roster{height:980px;border-radius:0}`,
    });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    assert.equal(await pane.evaluate((el) => el.offsetWidth), w);
    const invalid = await pane.evaluate((el) =>
      [
        el,
        ...el.querySelectorAll(
          '.panel,.top-inner,.task,.byline,.review-line,.hero,.filters,.assign-actions,.actions',
        ),
      ]
        .filter((x) => x.clientWidth && x.scrollWidth > x.clientWidth + 2)
        .map((x) => [x.className, x.scrollWidth, x.clientWidth]),
    );
    assert.deepEqual(invalid, [], `${mode} ${w} ${JSON.stringify(invalid)}`);
  };
  await roster.getByRole('button', { name: /任务看板/ }).click();
  await roster.getByText('当前没有团队任务', { exact: true }).waitFor();
  await button('管理团队').click();
  await roster.getByLabel('开启自动迭代').check();
  await roster.getByRole('combobox', { name: '审核模型', exact: true }).selectOption({ index: 2 });
  const images = roster.getByRole('checkbox', { name: '要求图片证据并允许发送给该审核模型' });
  assert.equal(await images.isChecked(), false);
  await images.check();
  await roster.getByLabel('自动修改上限').fill('0');
  await button('保存全部').click();
  await roster.getByText(/自动修改上限须为/).waitFor();
  await roster.getByLabel('自动修改上限').fill('2');
  await button('＋ 添加审核角色').click();
  await roster.getByLabel('审核职责').last().selectOption('自定义');
  await roster.getByLabel('自定义职责').fill('排版审核');
  await roster.getByLabel('审核说明').last().fill('检查间距和字号');
  await page.addStyleTag({
    content: 'main[data-session]{grid-template-columns:390px 1fr}#roster{height:920px}',
  });
  await page.setViewportSize({ width: 900, height: 970 });
  if (mode === 'better') {
    await roster.getByText('审核与迭代', { exact: true }).scrollIntoViewIfNeeded();
    await roster
      .locator('.ct-edit')
      .evaluate((e) => (e.scrollTop = e.querySelector('.ct-review').offsetTop - 12));
    await roster.screenshot({ path: join(dir, 'alpha32-editor.png') });
  }
  fixture(data);
  await button('保存全部').click();
  await roster.getByText('侧栏改版 · 隔离验收', { exact: true }).waitFor();
  assert.equal(config.teams[0].review.limit, 2);
  assert.equal(config.teams[0].review.roles[0].images, true);
  assert.equal(config.teams[0].review.roles[1].images, false);
  assert.equal(config.teams[0].review.roles[1].name, '排版审核');
  assert.equal(config.teams[0].review.roles[1].route, null);
  for (const width of [235, 320, 360, 390, 430, 768, 960, 1280, 390]) await layout(width);
  assert(
    await pane.evaluate((el) => getComputedStyle(el).getPropertyValue('--ef-signal').trim().length > 0),
  );
  if (mode === 'better') await roster.screenshot({ path: join(dir, 'alpha32-board.png') });
  await button('切换深色').click();
  await layout(360);
  if (mode === 'better') await roster.screenshot({ path: join(dir, 'alpha32-dark.png') });
  await button('切换浅色').click();
  await pane.locator('button.task').filter({ hasText: '适配窄屏任务树' }).click();
  await button('查看工作会话').click();
  assert.equal(await page.locator('#work nav span').count(), 2);
  await button('强制指派').click();
  assert(await pane.locator('input[type=radio]').last().isDisabled());
  await pane.locator('input[type=radio]').first().check();
  await pane.getByText(/此前写入不会撤销/).waitFor();
  await layout(390);
  if (mode === 'better') await roster.screenshot({ path: join(dir, 'alpha32-assign.png') });
  await button('确认改派并锁定').click();
  await pane.getByText('用户锁定', { exact: true }).waitFor();
  await button('解除锁定').click();
  await pane.getByText('Chief 调度', { exact: true }).waitFor();
  await button('返回任务计划').click();
  await button('操作记录').click();
  await pane.getByText('Chief 已提交计划').waitFor();
  const b = data.board;
  Object.assign(b, {
    step: 'paused',
    version: 4,
    revisions: 3,
    latest: '待核对的版本',
    rounds: [
      {
        version: 4,
        reports: [
          {
            id: 'art',
            name: '美术审核',
            model: 'Gemini Pro',
            child: 'a',
            pass: false,
            note: '请补充窄屏验收证据。',
          },
        ],
      },
    ],
  });
  b.seq++;
  b.tasks.forEach((t) => {
    t.status = 'done';
    t.spent += t.since ? atTime(t.since) : 65000;
    t.since = null;
  });
  function atTime(start) {
    return Date.now() - start;
  }
  b.ended = Date.now();
  b.rounds = Array.from({ length: 4 }, (_, i) => ({
    version: i + 1,
    reports: [
      ...b.rounds[0].reports,
      {
        id: 'tech',
        name: '技术审核',
        model: 'DeepSeek Flash',
        child: 'b',
        pass: true,
        note: '任务状态与记录一致。',
      },
    ],
  }));
  await button('审核迭代').click();
  await pane.getByText('达到修改上限，是否继续迭代？').waitFor();
  await layout(390);
  if (mode === 'better') await roster.screenshot({ path: join(dir, 'alpha32-pause.png') });
  await button('再迭代 1 次').click();
  await pane.getByText('已授权追加一轮').waitFor();
  assert.equal(b.extra, 1);
  await button('查看审核会话 ↗').first().click();
  await button('成员与用量').click();
  await roster.locator('[data-work="a"]').waitFor();
  assert.equal(await page.locator('#work nav span').count(), 2);
  console.log(
    'PASS ' +
      mode +
      ' board: empty, roles, layout 235–1280, themes, handoff, unlock, review, continuation and tab reuse',
  );
}
