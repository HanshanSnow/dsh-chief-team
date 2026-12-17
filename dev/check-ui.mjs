import { checkBoardUI, handleControl } from './check-board-ui.mjs';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const dir = fileURLToPath(new URL('.', import.meta.url));
const dep = (id) => join(dir, 'node_modules/@deepseek-ai/dsh-' + id + '/src');
const better = resolve(
  process.argv[2] ||
    join(process.env.USERPROFILE, '.dsh/profiles/desktop/node_modules/dsh-better-sidebar'),
);
assert.equal(JSON.parse(readFileSync(join(better, 'package.json'))).version, '0.35.1');
const out = await build({
  absWorkingDir: dir,
  entryPoints: ['shell.jsx'],
  bundle: true,
  write: false,
  format: 'iife',
  loader: { '.css': 'text' },
  nodePaths: [join(dir, 'node_modules')],
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
  alias: {
    better: join(better, 'src/client'),
    sidebar: dep('client-ui-sidebar-right') + '/client',
    '@deepseek-ai/dsh-client-store': dep('client-store') + '/index.ts',
    '@deepseek-ai/dsh-util-crypto': dep('util-crypto') + '/index.ts',
  },
  plugins: [
    {
      name: 'sidebar-engine-only',
      setup(b) {
        b.onResolve(
          { filter: /^@deepseek-ai\/dsh-client-ui-(dockkit|primitives)(\/client)?$/ },
          (args) => ({
            path: args.path,
            namespace: 'engine',
          }),
        );
        b.onLoad({ filter: /.*/, namespace: 'engine' }, ({ path }) =>
          path.includes('primitives')
            ? { contents: 'export const FileTypeIcon = () => null;' }
            : {
                contents: readFileSync(
                  join(dep('client-ui-dockkit'), 'client') + '/index.ts',
                  'utf8',
                ).split('export { DockSurface }')[0],
                loader: 'ts',
                resolveDir: join(dep('client-ui-dockkit'), 'client'),
              },
        );
      },
    },
  ],
});
const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>body{margin:0;background:#edf1f4} main{display:grid;grid-template-columns:340px 1fr;gap:12px;padding:14px}#roster,#work{overflow:hidden;height:640px;background:white;border-radius:14px}#work{display:flex;flex-direction:column}nav{display:flex;gap:6px;padding:12px 14px 0}nav span{padding:6px 9px;background:#f3f6f8;border-radius:6px;font:13px system-ui}nav span[aria-current=true]{background:#e3f3ee;color:#146c5e}</style><div id="root"></div></html>`;
const executablePath = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find((f) => f && existsSync(f));
const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: ['--disable-background-networking', '--no-first-run'],
});
const seed = {
  members: [
    { provider: 'google', model: 'Gemini Pro', available: true, network: true, authorized: true },
    { provider: 'deepseek', model: 'DeepSeek Flash', available: true, network: true, authorized: true },
  ],
  team: { name: '产品研发组', chief: { model: 'DeepSeek Pro' } },
  workers: [
    {
      name: '方案评审',
      id: 'a',
      task: '核对边界条件与风险',
      tier: 'flagship',
      model: 'Gemini Pro',
      provider: 'google',
      status: 'working',
      revision: 2,
    },
    {
      name: '测试设计',
      id: 'b',
      model: 'DeepSeek Flash',
      provider: 'deepseek',
      task: '整理回归案例与验收清单',
      tier: 'light',
      status: 'done',
      revision: 1,
    },
  ],
  usage: [
    { model: 'DeepSeek Pro', provider: 'deepseek', total: 2430, input: 2120, output: 310, calls: 3 },
    { model: 'Gemini Pro', provider: 'google', total: 1390, calls: 1 },
    { model: 'DeepSeek Flash', provider: 'deepseek', total: 680, calls: 2 },
  ],
};
try {
  for (const mode of ['better', 'native']) {
    const data = structuredClone(seed);
    const page = await browser.newPage({ viewport: { width: 830, height: 668 } });
    page.setDefaultTimeout(4000);
    const models = [
      { provider: 'test', model: 'chief' },
      { provider: 'test', model: 'light' },
      { provider: 'google', model: 'gemini' },
    ];
    const config = { revision: 0, teams: [], models, allowed: [models[1]] };
    const errors = [];
    page.on('pageerror', (e) => {
      errors.push(e.message);
      console.error(e.message);
    });
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.host !== 'mock.invalid') return route.abort();
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
      if (url.pathname !== '/chief-team/api') return route.abort();
      const { action, parent, id, teams } = route.request().postDataJSON();
      assert.equal(parent, 's-main');
      if (action === 'control') return handleControl(route, data);
      if (action === 'config') return route.fulfill({ json: { ok: true, value: config } });
      if (action === 'save') {
        config.teams = teams;
        config.revision++;
        return route.fulfill({ json: { ok: true, value: { revision: config.revision } } });
      }
      const row = data.workers.find((w) => w.id === id);
      const value =
        action === 'snapshot'
          ? data
          : {
              ...row,
              messages: [{ role: '成员答复', text: `${row.name} · 结果已交给 Chief。` }],
              usage: data.usage.filter((r) => r.model === row.model),
            };
      return route.fulfill({ json: { ok: true, value } });
    });
    await page.goto('http://mock.invalid/?' + mode);
    await page.addScriptTag({
      content: `window.__ModuleLoader__={load({id,factory}){if(id!=='dsh-chief-team')throw Error(id);window.loadTeamPlugin=React=>factory(name=>{if(name==='react')return React;throw Error('Unexpected dependency '+name);});}};`,
    });
    await page.addScriptTag({ content: readFileSync(join(dir, '../lib/client.js'), 'utf8') });
    await page.addScriptTag({ content: out.outputFiles[0].text });
    const titles = [];
    for (const id of ['a', 'b', 'a']) {
      await page.locator(`[data-work="${id}"]`).click();
      await page
        .getByText(data.workers.find((r) => r.id === id).name + ' · 结果已交给 Chief。')
        .waitFor();
      titles.push(await page.locator('nav [aria-current=true]').getAttribute('data-id'));
      assert.equal(
        await page.locator('#work input,#work textarea,#work [contenteditable=true]').count(),
        0,
      );
      assert.equal(await page.locator('main').getAttribute('data-session'), 's-main');
    }
    assert.equal(await page.locator('nav span').count(), 2);
    assert.equal(titles[0], titles[2]);
    assert.notEqual(titles[0], titles[1]);
    assert.equal(await page.locator('#roster strong').innerText(), '4,500');
    assert.deepEqual(errors, []);
    if (mode === 'better') await page.screenshot({ path: join(dir, 'alpha32-sidebar-preview.png') });
    const roster = page.locator('#roster'),
      button = (name) => roster.getByRole('button', { name, exact: true });
    await button('管理团队').click();
    await roster.getByLabel('团队名称').fill('研发组');
    await roster.getByLabel('主管模型').selectOption({ index: 1 });
    await roster.getByLabel('工作模型', { exact: true }).selectOption({ index: 2 });
    await roster.locator('textarea').fill('擅长回归测试，检查错误处理。');
    await roster.getByText('已获 DSH 子代理授权').waitFor();
    if (mode === 'better') {
      await roster.locator('.ct-edit').evaluate((el) => (el.scrollTop = 0));
      await roster.screenshot({ path: join(dir, 'alpha32-editor-preview.png') });
    }
    await roster.getByText('额度与并发').last().click();
    await roster.getByLabel('RPM', { exact: true }).last().fill('-1');
    await button('保存全部').click();
    await roster.getByText(/额度需填写正整数/).waitFor();
    await roster.getByLabel('RPM', { exact: true }).last().fill('20');
    await button('复制').click();
    await roster.getByLabel('团队名称').fill('研发组');
    await button('保存全部').click();
    await roster.getByText('团队名称重复').waitFor();
    await roster.getByLabel('团队名称').fill('校验组');
    await roster.getByLabel('在模型列表中启用').uncheck();
    await button('保存全部').click();
    await button('管理团队').click();
    assert.equal(config.teams.length, 2);
    assert.equal(config.teams[1].enabled, false);
    assert.equal(config.teams[0].members[0].rpm, 20);
    await button('＋ 添加工作模型').click();
    await roster.getByLabel('工作模型', { exact: true }).last().selectOption({ index: 3 });
    await roster.getByText(/Gemini 独立代理未就绪/).waitFor();
    await roster.getByText('未授权 · 请在 DSH 允许该模型后重新打开设置').waitFor();
    assert.equal(await roster.getByText(/授权后新建会话/).count(), 0);
    await button('移除').last().click();
    await roster.getByLabel('当前团队').selectOption('1');
    await button('删除').click();
    await button('确认删除').click();
    await button('保存全部').click();
    await button('管理团队').waitFor();
    await page.addStyleTag({ content: 'main{grid-template-columns:235px 1fr}' });
    assert(await roster.locator('.ct-root').evaluate((el) => el.scrollWidth <= el.clientWidth));
    assert.equal(config.teams.length, 1);
    assert.equal(config.teams[0].name, '研发组');
    assert.deepEqual(errors, []);
    console.log(
      'PASS ' +
        mode +
        ': edit, add/remove, duplicate/rename/disable/delete, limit validation and isolated network notice',
    );
    await checkBoardUI({ data, page, button, roster, mode, dir, config });
    assert.deepEqual(errors, []);
    assert.deepEqual(await page.evaluate(() => window.disposeTest()), [0, 0, 0]);
    await page.close();
    console.log(
      'PASS ' +
        mode +
        ': registered overview, native DSH resource tabs A-B-A, no composer, session unchanged, usage 4500, clean disposal',
    );
  }
} finally {
  await browser.close();
}
