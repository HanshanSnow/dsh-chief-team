// Offline compatibility probe, not a plugin installer. No personal settings or live providers.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop = process.argv[2] ?? process.env.DSH_DESKTOP_EXE;
assert(desktop, 'Pass the path to DeepSeek Harness.exe or set DSH_DESKTOP_EXE.');
const executable = resolve(desktop);
const here = dirname(fileURLToPath(import.meta.url));
const project = realpathSync(join(here, '..'));
assert(existsSync(executable), 'Pass the path to DeepSeek Harness.exe as the first argument.');
assert(existsSync(join(dirname(executable), 'resources', 'app.asar')), 'Missing DSH app archive.');
function test(scenario, script = 'native-team') {
  const work = mkdtempSync(join(project, '.dsh-probe-'));
  try {
    const result = spawnSync(executable, [join(here, script + '.mjs'), scenario], {
      cwd: work,
      windowsHide: true,
      timeout: 25_000,
      encoding: 'utf8',
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        DSH_HOME: work,
        TEMP: work,
        TMP: work,
        USERPROFILE: work,
        HOME: work,
        APPDATA: work,
        LOCALAPPDATA: work,
        SystemRoot: process.env.SystemRoot,
        Path: process.env.Path,
      },
    });
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.error) throw result.error;
    assert.equal(result.status, 0, 'DSH offline probe failed.');
    assert(result.stdout.includes('PASS ' + script), 'Probe did not finish.');
  } finally {
    const resolved = realpathSync(work);
    assert.equal(dirname(resolved), project);
    assert.equal(resolved, work);
    assert.match(basename(resolved), /^\.dsh-probe-[a-zA-Z0-9]{6}$/);
    rmSync(resolved, { recursive: true, force: false, maxRetries: 3 });
  }
}
const extras = [
  'desktop-http',
  'board-chat',
  'board-nudge',
  'board-guard',
  'board-direct',
  'board-assign',
  'board-review',
  'board-error',
  'board-image',
  'board-dedicated',
  'board-steer',
  'permissions',
  'queued-revocation',
  'recovery',
  'composite',
  'plugin',
  'plugin-steering',
  'plugin-retry',
];
if (process.env.BOARD_TESTS) {
  for (const name of process.env.BOARD_TESTS.split(',')) test(name);
  process.exit(0);
}
if (process.env.ONLY_PLUGIN) {
  for (const name of extras) test(name);
  process.exit(0);
}
for (const scenario of ['direct', 'alias', 'steering', 'retry', ...extras]) test(scenario);
test('gemini-route', 'gemini-route');
test('gemini-only', 'gemini-only');
test('gemini-worker', 'gemini-worker');
