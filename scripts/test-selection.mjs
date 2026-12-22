import { spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

const fastTests = [
  'tests/plugin/context-notice.test.mjs',
  'tests/maintenance/docs.test.mjs',
  'tests/maintenance/explain-skill.test.mjs',
  'tests/maintenance/ship-skill.test.mjs',
  'tests/config/tui.test.mjs',
  'tests/maintenance/workflows.test.mjs',
];

const usage = 'Usage: node scripts/test-selection.mjs <fast|integration>';

export function selectTests(mode, cwd, allowlist = fastTests) {
  if (mode !== 'fast' && mode !== 'integration') throw new Error(usage);
  const inventory = globSync('**/*.test.mjs', { cwd: join(cwd, 'tests'), withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name))
    .map(path => relative(cwd, path).replaceAll('\\', '/')).sort();
  const fast = new Set();
  for (const file of allowlist) {
    if (fast.has(file)) throw new Error(`Duplicate fast test: ${file}`);
    if (!inventory.includes(file)) throw new Error(`Fast test not found: ${file}`);
    fast.add(file);
  }
  if (!fast.size) throw new Error('No fast tests selected');
  const selected = inventory.filter(file => fast.has(file) === (mode === 'fast'));
  if (!selected.length) throw new Error(`No ${mode} tests selected`);
  return selected;
}

function main(args) {
  if (args.length !== 1) throw new Error(usage);
  const [mode] = args;
  const files = selectTests(mode, process.cwd());
  // Keep test workers off in fast mode so subprocess permission stays denied.
  const flags = mode === 'fast'
    ? ['--permission', '--allow-fs-read=*', '--allow-fs-write=*', '--test-isolation=none']
    : [];
  const { error, signal, status } = spawnSync(process.execPath, [
    ...flags, '--import', './tests/isolate-home.mjs', '--test', ...files,
  ], { stdio: 'inherit' });
  if (error) throw error;
  if (status === null) throw new Error(`Test runner did not exit normally${signal ? ` (${signal})` : ''}`);
  return status;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
