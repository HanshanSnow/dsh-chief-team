import { createHash, randomBytes } from 'node:crypto';
import { request } from 'node:https';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, realpath, stat } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import { createServer, createConnection, isIP } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname, join, isAbsolute } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { Invalid, check } from './teams.mjs';

const google = 'generativelanguage.googleapis.com';
const maximum = 2 * 1024 * 1024;
const scalar = (s) => typeof s === 'string' && s.length > 0 && s.length < 1024 && !/[\x00-\x1f]/.test(s);
const dnsName = (s) =>
  scalar(s) && s.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(s);
// Never pass a provider's routing rules, listeners, scripts or nested downloads to the core.
export function selectNode(parse, source, selection) {
  check(scalar(selection), '请指定唯一的节点名称');
  check(typeof source === 'string' && Buffer.byteLength(source) <= maximum, '订阅为空或过大');
  let parsed;
  try {
    parsed = parse(source, {
      schema: 'core',
      merge: false,
      maxAliasCount: 0,
      uniqueKeys: true,
      logLevel: 'silent',
      strict: true,
    });
  } catch {
    throw new Invalid('不支持此订阅格式，仅接受无别名的 Clash YAML');
  }
  check(Array.isArray(parsed?.proxies) && parsed.proxies.length <= 4096, '需要包含 proxies 的 Clash 订阅');
  const matches = parsed.proxies.filter((m) => m?.name === selection);
  check(matches.length === 1, '未找到唯一的指定节点');
  const [m] = matches;
  check(
    (dnsName(m.server) || isIP(m.server)) &&
      Number.isInteger(m.port) &&
      m.port > 0 &&
      m.port < 65536 &&
      scalar(m.password),
    '节点信息错误',
  );
  check(
    !m.plugin &&
      !m['dialer-proxy'] &&
      !m['skip-cert-verify'] &&
      !m['ws-opts'] &&
      !m['grpc-opts'] &&
      (!m.network || m.network === 'tcp'),
    '节点包含不支持的传输设置',
  );
  const node = {
    type: m.type,
    name: 'gemini-only',
    server: m.server,
    port: m.port,
    password: m.password,
    udp: false,
  };
  if (m.type === 'ss') {
    check(
      ['aes-128-gcm', 'aes-256-gcm', 'chacha20-ietf-poly1305'].includes(m.cipher),
      '不支持这个 SS 加密方式',
    );
    return { ...node, cipher: m.cipher };
  }
  if (m.type === 'trojan') {
    const sni = m.sni ?? m.server;
    check(dnsName(sni), 'Trojan 需要可验证的 TLS 域名');
    return { ...node, sni, 'skip-cert-verify': false };
  }
  throw new Invalid('当前只支持普通 TCP 的 SS 或 Trojan 节点');
}
export function coreConfig(node, port, password) {
  return {
    port,
    'bind-address': '127.0.0.1',
    'allow-lan': false,
    authentication: ['team:' + password],
    mode: 'rule',
    'log-level': 'silent',
    ipv6: false,
    profile: { 'store-selected': false, 'store-fake-ip': false },
    dns: { enable: false },
    tun: { enable: false },
    proxies: [node],
    rules: [`AND,((DOMAIN,${google}),(DST-PORT,443)),gemini-only`, 'MATCH,REJECT'],
  };
}
export async function publicIP(ipaddr, host, resolve = lookup) {
  const { address } = await resolve(host, { family: 4 });
  check(ipaddr.parse(address).range() === 'unicast', '拒绝本机、局域网或保留地址');
  return address;
}
export async function fetchSubscription(secret, ipaddr, signal) {
  let url;
  try {
    url = new URL(secret);
  } catch {
    throw new Invalid('请提供 HTTPS 订阅地址');
  }
  check(
    url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.port &&
      dnsName(url.hostname) &&
      !url.hash,
    '仅接受 HTTPS 默认端口的订阅地址',
  );
  const address = await publicIP(ipaddr, url.hostname);
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Invalid('订阅读取失败，未跟随重定向'));
    // Pin the validated address while retaining TLS verification against the original hostname.
    const req = request(
      {
        hostname: address,
        servername: url.hostname,
        path: url.pathname + url.search,
        method: 'GET',
        agent: false,
        signal,
        headers: { host: url.hostname, 'user-agent': 'clash.meta', 'accept-encoding': 'identity' },
      },
      (res) => {
        res.on('error', fail);
        if (res.statusCode !== 200) {
          res.destroy();
          fail();
          return;
        }
        const buffers = [];
        let size = 0;
        res.on('data', (data) => {
          size += data.length;
          if (size > maximum) {
            res.destroy();
            fail();
            return;
          }
          buffers.push(data);
        });
        res.on('end', () => resolve(Buffer.concat(buffers).toString('utf8')));
      },
    );
    req.on('error', fail);
    req.end();
  });
}
async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function verifyFile(file, expected) {
  check(
    isAbsolute(file) && /^[a-f0-9]{64}$/i.test(expected) && !file.startsWith('\\\\'),
    '须由本机启动环境指定代理核心绝对路径和 SHA-256',
  );
  const path = await realpath(file);
  check(
    (await stat(path)).isFile() && (process.platform !== 'win32' || path.toLowerCase().endsWith('.exe')),
    '核心文件不合法',
  );
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  check(hash.digest('hex') === expected.toLowerCase(), '代理核心校验失败，已拒绝启动');
  return path;
}
async function ready(child, port, signal) {
  for (let attempt = 0; attempt < 48; attempt++) {
    signal.throwIfAborted();
    check(child.exitCode === null && child.signalCode === null && !child.killed, '专用代理启动失败');
    const socket = createConnection({ host: '127.0.0.1', port, signal });
    try {
      await once(socket, 'connect', { signal });
      return;
    } catch {
      await pause(100, undefined, { signal });
    } finally {
      socket.destroy();
    }
  }
  throw new Invalid('专用代理未就绪');
}
export async function launchCore({ file, digest, selection, readSecret, parse, ipaddr }, signal) {
  const executable = await verifyFile(file, digest);
  signal.throwIfAborted();
  const source = await fetchSubscription(await readSecret(), ipaddr, signal);
  const node = selectNode(parse, source, selection);
  node.server = await publicIP(ipaddr, node.server);
  const port = await freePort(),
    password = randomBytes(24).toString('hex');
  const root = await realpath(tmpdir()),
    dir = await mkdtemp(join(root, 'dsh-chief-proxy-'));
  let child,
    dead = false,
    stopping;
  const stop = () =>
    (stopping ??= (async () => {
      if (child && !dead && child.pid && child.exitCode === null) {
        const ended = once(child, 'exit').catch(() => {});
        child.kill();
        await Promise.race([ended, pause(2000, undefined, { ref: false })]);
      }
      if (dirname(dir) === root && (await realpath(dir)) === dir)
        await rm(dir, { recursive: true, force: false, maxRetries: 3 });
    })());
  try {
    signal.throwIfAborted();
    // No shell, downloaded config file, command line secrets or inherited environment.
    child = spawn(executable, ['-d', dir, '-f', '-'], {
      cwd: dir,
      windowsHide: true,
      shell: false,
      env: { SystemRoot: process.env.SystemRoot, TEMP: dir, TMP: dir },
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    child.on('error', () => {
      dead = true;
    });
    child.once('exit', () => {
      dead = true;
    });
    child.stdin.on('error', () => {});
    await once(child, 'spawn');
    child.stdin.end(JSON.stringify(coreConfig(node, port, password)));
    await ready(child, port, signal);
    check(!dead, '核心未运行');
    return { port, password, alive: () => !dead && !child.killed, stop };
  } catch (e) {
    await stop();
    throw e;
  }
}
