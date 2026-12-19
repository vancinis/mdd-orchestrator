import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { selectTests } from '../../scripts/test-selection.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

const fastFiles = ['config/tui', 'maintenance/docs', 'maintenance/explain-skill', 'maintenance/ship-skill', 'maintenance/workflows', 'plugin/context-notice']
  .map(name => `tests/${name}.test.mjs`);

test('fast and integration partition the full checkout inventory', () => {
  const inventory = readdirSync(join(root, 'tests'), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && /^[^.].*\.test\.mjs$/.test(entry.name))
    .map(entry => relative(root, join(entry.parentPath, entry.name)).replaceAll('\\', '/')).sort();
  const fast = selectTests('fast', root);
  const integration = selectTests('integration', root);
  assert.deepEqual(fast, fastFiles);
  assert.deepEqual([...fast, ...integration].sort(), inventory);
  for (const name of ['release/release-smoke', 'release/release-auto', 'install/pack', 'install/setup-ui', 'versions/version-source', 'versions/version-store', 'maintenance/test-selection']) {
    assert.ok(integration.includes(`tests/${name}.test.mjs`), name);
  }
});

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'mdd-selector-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'tests'));
  mkdirSync(join(cwd, 'scripts'));
  for (const file of ['scripts/test-selection.mjs', 'tests/isolate-home.mjs']) {
    copyFileSync(join(root, file), join(cwd, file));
  }
  for (const file of fastFiles) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), '');
  }
  return cwd;
}

test('nested and root suites are discovered once without helpers', t => {
  const cwd = fixture(t);
  mkdirSync(join(cwd, 'tests/new'));
  for (const file of ['root.test.mjs', 'new/helper.mjs', 'new/example.test.mjs']) writeFileSync(join(cwd, 'tests', file), '');
  assert.deepEqual(selectTests('integration', cwd), ['tests/new/example.test.mjs', 'tests/root.test.mjs']);
});

function launch(cwd, ...args) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  // Use a marker distinct from the parent test runner's already isolated home.
  env.HOME = env.USERPROFILE = cwd;
  const { status, stdout, stderr, error, signal } = spawnSync(
    process.execPath, ['scripts/test-selection.mjs', ...args], { cwd, env, encoding: 'utf8' },
  );
  assert.ifError(error);
  assert.equal(signal, null);
  return { status, output: stdout + stderr };
}

test('invalid modes and arguments fail before test execution', () => {
  for (const args of [[], ['all'], ['fast', 'tests/install/pack.test.mjs']]) {
    const { status, output } = launch(root, ...args);
    assert.equal(status, 1, output);
    assert.match(output, /Usage:.*fast\|integration/);
    assert.doesNotMatch(output, /TAP version| tests \d+/);
  }
});

test('empty groups and stale or duplicate fast entries fail closed', t => {
  const cwd = fixture(t);
  assert.throws(() => selectTests('fast', cwd, []), /No fast tests/);
  assert.throws(() => selectTests('fast', cwd, [...fastFiles, fastFiles[0]]), /Duplicate fast test/);
  const empty = launch(cwd, 'integration');
  assert.equal(empty.status, 1, empty.output);
  assert.match(empty.output, /No integration tests/);
  assert.doesNotMatch(empty.output, /TAP version| tests \d+/);
  rmSync(join(cwd, fastFiles[0]));
  const stale = launch(cwd, 'fast');
  assert.equal(stale.status, 1, stale.output);
  assert.match(stale.output, /Fast test not found: tests\/config\/tui\.test\.mjs/);
  assert.doesNotMatch(stale.output, /TAP version| tests \d+/);
});

const probe = `
  import assert from 'node:assert/strict';
  import { spawnSync } from 'node:child_process';
  import { basename } from 'node:path';
  import { test } from 'node:test';
  assert.notEqual(process.env.HOME, process.cwd());
  assert.equal(process.env.HOME, process.env.USERPROFILE);
  assert.match(basename(process.env.HOME), /^mdd-test-home-/);
  const spawnNode = () => spawnSync(process.execPath, ['--version'], { encoding: 'utf8' });
`;

test('real child routes preserve home isolation and deny subprocesses only in fast', t => {
  const cwd = fixture(t);
  writeFileSync(join(cwd, fastFiles[0]), `${probe}
    test('fast subprocess denied', () => assert.throws(spawnNode, { code: 'ERR_ACCESS_DENIED' }));
  `);
  writeFileSync(join(cwd, 'tests/new.test.mjs'), `${probe}
    test('integration subprocess ran', () => {
      const child = spawnNode();
      assert.equal(child.status, 0, child.stderr);
      assert.equal(child.stdout.trim(), process.version);
    });
  `);
  writeFileSync(join(cwd, 'tests/helper.mjs'), '');
  assert.deepEqual(selectTests('integration', cwd), ['tests/new.test.mjs']);
  for (const [mode, title, excluded] of [
    ['fast', 'fast subprocess denied', 'integration subprocess ran'],
    ['integration', 'integration subprocess ran', 'fast subprocess denied'],
  ]) {
    const { status, output } = launch(cwd, mode);
    assert.equal(status, 0, output);
    assert.match(output, new RegExp(`(?:ok \\d+ - |✔ )${title}`));
    assert.ok(!output.includes(excluded), output);
  }
});

test('a missing built import fails the fast child without rebuilding', t => {
  const cwd = fixture(t);
  writeFileSync(join(cwd, fastFiles[0]), "import '../../dist/required.js';\n");
  const { status, output } = launch(cwd, 'fast');
  assert.equal(status, 1, output);
  assert.match(output, /ERR_MODULE_NOT_FOUND/);
  assert.match(output, /Cannot find module.*dist[\\/]required\.js/);
});
