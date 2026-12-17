import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { setTimeout as pause } from 'node:timers/promises';
import { selectNode, coreConfig, publicIP, fetchSubscription } from '../src/host/proxy.mjs';
import { OnDemand } from '../src/host/on-demand.mjs';
const dev = createRequire(new URL('../dev/package.json', import.meta.url));
const { parse } = dev('yaml'),
  ipaddr = dev('ipaddr.js');
const example = `proxies:
  - name: 'Test A'
    type: ss
    server: edge.invalid
    port: 443
    cipher: aes-256-gcm
    password: synthetic
    extra: do-not-copy
  - name: 'Test B'
    type: trojan
    server: edge.invalid
    port: 443
    password: fake
dns: {enable: true}
tun: {enable: true}
external-controller: 0.0.0.0:9090
script: do-not-copy
proxy-providers: {sample: {url: 'https://third.invalid'}}
rules: [MATCH,DIRECT]`;
test('only the chosen node survives; private authenticated endpoint and reject-all fallback', () => {
  const node = selectNode(parse, example, 'Test A');
  assert.equal(node.name, 'gemini-only');
  assert.equal(node.type, 'ss');
  const safe = coreConfig(node, 18111, 'synthetic-auth');
  assert(!safe['allow-lan']);
  assert.equal(safe['bind-address'], '127.0.0.1');
  assert(!safe.tun.enable && !safe.dns.enable);
  assert.deepEqual(safe.authentication, ['team:synthetic-auth']);
  assert.equal(safe.rules.at(-1), 'MATCH,REJECT');
  assert.match(safe.rules[0], /generativelanguage\.googleapis\.com/);
  assert.doesNotMatch(
    JSON.stringify(safe),
    /do-not-copy|9090|third\.invalid|DIRECT|external-controller|Test B/,
  );
  const tls = selectNode(parse, example, 'Test B');
  assert.equal(tls.sni, 'edge.invalid');
  assert.equal(tls['skip-cert-verify'], false);
});
test('malformed formats, aliases, ambiguous nodes, plugin transports and insecure TLS fail closed', () => {
  for (const payload of [
    'ss://secret',
    'proxies: []',
    '[',
    'proxies: [ &a {name: a}, *a ]',
    example.replace('Test B', 'Test A'),
    example.replace('type: ss', 'type: vless'),
    example.replace('extra:', 'plugin:'),
    example.replace('extra: do-not-copy', 'skip-cert-verify: true'),
    example.replace('port: 443', 'port: 999999'),
    example.replace('extra: do-not-copy', 'network: ws'),
  ]) {
    assert.throws(
      () => selectNode(parse, payload, 'Test A'),
      (e) => !e.message.includes('secret') && !e.message.includes('synthetic'),
    );
  }
});
test('reject unsafe addresses before any connection', async () => {
  for (const address of ['127.0.0.1', '10.0.0.1', '192.168.0.2', '169.254.1.1', '0.0.0.0', '100.64.0.1'])
    await assert.rejects(
      publicIP(ipaddr, 'fake', async () => ({ address })),
      /拒绝/,
    );
  for (const url of [
    'file:///secret',
    'http://private.invalid',
    'https://localhost/',
    'https://user:secret@service.invalid',
    'https://127.0.0.1',
    'https://service.invalid:8080',
  ])
    await assert.rejects(fetchSubscription(url, ipaddr, new AbortController().signal), /HTTPS/);
});
test('cold-start fan-in; caller cancellation, reuse and owned idle shutdown', async () => {
  let started = 0,
    stopped = 0;
  const gate = Promise.withResolvers();
  const pool = new OnDemand(
    async () => {
      started++;
      await gate.promise;
      return {
        alive: () => true,
        stop: async () => {
          stopped++;
        },
      };
    },
    { idle: 10 },
  );
  const abort = new AbortController(),
    keep = new AbortController();
  const canceled = pool.acquire(abort.signal),
    waiting = pool.acquire(keep.signal);
  abort.abort();
  await assert.rejects(canceled);
  assert.equal(started, 1);
  gate.resolve();
  const first = await waiting,
    second = await pool.acquire(keep.signal);
  first.release();
  first.release();
  await pause(18);
  assert.equal(stopped, 0);
  second.release();
  await pause(20);
  assert.equal(stopped, 1);
  assert.equal(started, 1);
  await pool.close();
  assert.equal(stopped, 1);
});
test('failed launch can retry, hung launch times out and late process is stopped', async () => {
  let starts = 0,
    stops = 0;
  const slow = Promise.withResolvers();
  const pool = new OnDemand(
    async () => {
      if (!starts++) throw Error('failed launch');
      await slow.promise;
      return { alive: () => true, stop: async () => stops++ };
    },
    { timeout: 10 },
  );
  const signal = new AbortController().signal;
  await assert.rejects(pool.acquire(signal), /failed launch/);
  await assert.rejects(pool.acquire(signal), /超时/);
  slow.resolve();
  await pause(0);
  assert.equal(stops, 1);
  await pool.close();
  await assert.rejects(pool.acquire(signal), /已关闭/);
});
