// Exercise the packaged HTTP boundary with the bundled Desktop services. Only the
// temporary loopback listener gets this per-run credential; no real account is used.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { loadTeamPlugin } from './plugin.mjs';

export async function checkDesktopHttp({ ctx, mount, load, root, ScriptedModel, route, actual }) {
  const host = '127.0.0.1';
  const secret = randomBytes(32).toString('base64url');
  await mount('host-webserver', { host, port: 0 });
  await mount('client-connection');
  await mount('host-authentication-desktop', { readSecret: () => secret });
  const { port } = ctx.webServer;
  assert.equal(ctx.webServer.host, host);
  assert(port > 0);
  const plugin = await loadTeamPlugin({ mount, load });
  const instance = await ctx.plugin(plugin);
  ctx.llm.registerAdapter(['test'], new ScriptedModel());
  const handle = await ctx.agents.create({
    sessionId: root,
    meta: { cwd: process.cwd() },
    agentOptions: route('chief'),
  });
  function post(action, { auth = true, headers, path = '/chief-team/api', body } = {}) {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host,
          port,
          path,
          method: 'POST',
          agent: false,
          timeout: 4000,
          headers: {
            origin: `http://${host}:${port}`,
            'content-type': 'application/json',
            'x-chief-team': '1',
            'sec-fetch-site': 'same-origin',
            ...(auth ? { cookie: `dsh-desktop-session=${secret}` } : {}),
            ...headers,
          },
        },
        (res) => {
          let data = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            data += chunk;
          });
          res.on('error', reject);
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, data }));
        },
      );
      req.on('timeout', () => req.destroy(Error('Desktop HTTP timeout')));
      req.on('error', reject);
      req.end(JSON.stringify({ action, parent: root, ...body }));
    });
  }
  async function ok(action, body) {
    const result = await post(action, { body });
    assert.equal(result.status, 200, `${action}: HTTP ${result.status}`);
    assert.equal(result.headers['cache-control'], 'no-store');
    const json = JSON.parse(result.data);
    assert.equal(json.ok, true);
    return json.value;
  }
  try {
    assert.equal((await post('config', { auth: false })).status, 401);
    assert.equal(
      (await post('snapshot', { headers: { origin: 'https://example.invalid' } })).status,
      403,
    );
    assert.deepEqual(await ok('snapshot'), { count: 0 });
    const initial = await ok('config');
    assert.equal(initial.models.length, 5);
    assert.equal(initial.teams.length, 0);
    assert.equal(
      (await post('config', { headers: { 'sec-fetch-site': 'cross-site' } })).status,
      403,
    );
    assert.equal((await post('control')).status, 403);
    assert.equal((await post('config', { path: '/chief-team/api/other' })).status, 404);
    const team = {
      id: 'desktop-test',
      name: '隔离测试组',
      enabled: true,
      chief: route('chief'),
      members: [{ ...route('light'), tier: 'standard', cost: 'balanced', capability: 'Check' }],
    };
    const body = { revision: initial.revision, teams: [team] };
    assert.equal((await post('save', { auth: false, body })).status, 401);
    assert.equal((await ok('config')).revision, initial.revision);
    assert.equal((await ok('save', body)).revision, initial.revision + 1);
    assert.equal((await ok('config')).teams[0].id, team.id);
    handle.agent.model.select({ provider: 'chief-team', model: team.id });
    const snapshot = await ok('snapshot');
    assert.equal(snapshot.team.id, team.id);
    assert.equal(snapshot.members[0].authorized, true);
    assert.equal(snapshot.team.review.enabled, false);
    assert.equal(snapshot.board, null);
    assert.equal(actual.length, 0);
    console.log(
      'PASS Desktop HTTP: real host authentication, snapshot, config, isolated save, team selection, rejection paths, zero model requests',
    );
  } finally {
    await handle.dispose();
    await instance.dispose();
  }
}
