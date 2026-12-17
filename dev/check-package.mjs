import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { validate } from '../src/host/teams.mjs';
const root = new URL('../', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
const name = `${manifest.name}-${manifest.version}.tgz`,
  archive = fileURLToPath(new URL('dist/' + name, root));
const list = execFileSync('tar', ['-tf', archive], { encoding: 'utf8', windowsHide: true })
  .trim()
  .split(/\r?\n/)
  .sort();
const files = [
  'LICENSE',
  'README.md',
  'ALPHA3.md',
  'board-v1/assets/Saira-OFL.txt',
  'cordis.patch.yml',
  'examples/teams.json',
  'lib/client.js',
  'lib/gemini-worker.js',
  'lib/index.js',
  'package.json',
];
assert.deepEqual(list, files.map((f) => 'package/' + f).sort());
for (const file of files) {
  const data = execFileSync('tar', ['-xOf', archive, 'package/' + file], {
    windowsHide: true,
    maxBuffer: 5 * 1024 * 1024,
  });
  assert.deepEqual(data, readFileSync(new URL(file, root)), file);
  assert.doesNotMatch(
    data.toString(),
    /C:\\Users\\|[A-Za-z]:\\Deepseek Harness|sk-[A-Za-z0-9_]{18,}|AIza[A-Za-z0-9_-]{28,}/,
  );
}
const patch = parse(readFileSync(new URL('cordis.patch.yml', root), 'utf8'));
assert.equal(patch[0].insert[0].name, manifest.name);
assert.equal(manifest.dsh.manifestVersion, 1);
assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
assert.equal(manifest.exports['./client'], './lib/client.js');
const examples = validate(JSON.parse(readFileSync(new URL('examples/teams.json', root), 'utf8')));
assert(examples.every((t) => !t.enabled));
assert.equal(manifest.version, '0.1.0-alpha.3.2');
assert.equal(manifest.license, 'MIT');
assert(
  !['prepare', 'preinstall', 'install', 'postinstall', 'prepack'].some(
    (key) => key in manifest.scripts,
  ),
);
assert.equal(manifest.peerDependencies.react, '^19.3.1');
assert.equal(manifest.peerDependencies['@deepseek-ai/cordis'], '~4.2.1');
const peers = Object.entries(manifest.peerDependencies).filter(([name]) =>
  name.startsWith('@deepseek-ai/dsh-'),
);
assert.equal(peers.length, 16);
assert(peers.every(([, version]) => version === '0.3.0-rc.3'));
for (const doc of ['README.md', 'ALPHA3.md']) {
  const body = readFileSync(new URL(doc, root), 'utf8');
  for (const [, link] of body.matchAll(/\]\(([^)]+)\)/g))
    assert(
      files.includes(link) || link === 'https://github.com/HanshanSnow/dsh-chief-team/releases',
      link,
    );
  assert(body.includes(manifest.version));
  assert.doesNotMatch(body, /授权写入新会话|授权后新建会话/);
}
assert(examples.every((t) => !t.review.enabled));
// Historical private builds are optional in a fresh checkout; never overwrite an older package.
for (const [version, expected] of Object.entries({
  1: '7f2fbc27e87acf652c17e0c2a1a3efbec54273c3becb89c510eeb02f1e6079a0',
  2: '5f7889ae6eca5eeb4e7a53f89a8c6054b550a9235b467aecb81dbf1d984b05c4',
  3: '1fdb2d6a321c187a733c37609bff19e19276061ee45b1adea31ca47199f5754d',
  3.1: '9c0a1e4fb39786842a28fbaca04b0aab3305e25fb178b3f1e21c0cc1a3d44cc6',
})) {
  const old = new URL('dist/dsh-chief-team-0.1.0-alpha.' + version + '.tgz', root);
  if (existsSync(old))
    assert.equal(createHash('sha256').update(readFileSync(old)).digest('hex'), expected);
}
const host = readFileSync(new URL('lib/index.js', root), 'utf8');
assert(!host.includes('requestRejection'));
assert(!host.includes('subagent/model-selection-policy'));
assert(host.includes('allowedRoutes') && host.includes('tools.include'));
const web = readFileSync(new URL('lib/client.js', root), 'utf8');
assert(!['离线演练', '模拟完成并送审', '/assets/Saira.ttf'].some((text) => web.includes(text)));
assert(web.includes('任务看板') && web.includes('x-chief-action'));
const sha = createHash('sha256').update(readFileSync(archive)).digest('hex');
writeFileSync(archive + '.sha256', `${sha}  ${name}\n`, 'utf8');
console.log(
  'PASS package:',
  files.length,
  'files, metadata, patch, disabled example validated. SHA-256:',
  sha,
);
