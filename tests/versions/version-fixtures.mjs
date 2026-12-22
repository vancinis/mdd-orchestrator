import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireLock } from '../../dist/versions/version-store.js';
import { sourcePaths } from '../../dist/versions/version-source.js';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export function tempDir(t, prefix = 'mdd-fixture-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function packageFiles(spec) {
  const pkg = {
    name: 'my-driven-development', version: spec.version, private: true, type: 'module',
    exports: { './opencode-plugin': './dist/opencode-plugin.js' },
    bin: { 'mdd-ai': 'dist/cli.js' },
    files: ['dist', 'assets'],
  };
  return {
    'package.json': `${JSON.stringify(pkg, null, 2)}\n`,
    'assets/opencode/agents/mdd-fixture.md': `# fixture agent ${spec.version}\n`,
    ...spec.files,
  };
}

export function writeFiles(dir, files) {
  for (const [path, text] of Object.entries(files)) {
    const target = join(dir, ...path.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
}

/** An empty owned root (`<tmp>/mdd`) with a held lock. `lock.release()` is called automatically at test end. */
export function ownedFixture(t) {
  const base = tempDir(t, 'mdd-owned-');
  const ownedRoot = join(base, 'mdd');
  mkdirSync(ownedRoot, { recursive: true });
  const paths = sourcePaths(ownedRoot);
  const lock = acquireLock(paths, 'test');
  t.after(() => { try { lock.release(); } catch { /* already released */ } });
  return { base, ownedRoot, paths, lock };
}

/** A state.json value for the owned clone; `releases` maps version → commit already recorded. */
export function stateFor(originUrl, releases = {}) {
  return {
    schema: 1, origin: originUrl, devCheckout: null, active: null, adoption: null,
    releases: Object.fromEntries(Object.entries(releases).map(([version, commit]) => [version, { commit, firstSeen: '2026-11-03T00:00:00.000Z' }])),
  };
}
