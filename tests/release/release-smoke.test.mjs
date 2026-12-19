import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { USAGE, main, parseArgs, runSmoke, validateOwnedRoot, validateTag } from '../../scripts/release-smoke.mjs';
import { REPO_ROOT, tempDir } from '../versions/version-fixtures.mjs';

const SCRIPT = fileURLToPath(new URL('../../scripts/release-smoke.mjs', import.meta.url));
const TIMEOUT = 600000;

/** Runs the real CLI in a child process; the child inherits the isolated test HOME (it must not write there). */
function smoke(args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: TIMEOUT, windowsHide: true });
  return { code: result.status, out: result.stdout, err: result.stderr };
}
const args = (origin, tag, root) => ['--origin', origin, '--tag', tag, '--owned-root', root];

describe('argument and root validation (no I/O beyond the checks)', () => {
  test('the module is import-safe and exposes the maintained contract', () => {
    assert.equal(typeof main, 'function');
    assert.equal(typeof runSmoke, 'function');
    assert.match(USAGE, /--origin .* --tag .* --owned-root/);
  });

  test('parseArgs requires each argument exactly once and rejects anything else', () => {
    assert.deepEqual(parseArgs(['--origin', '/o', '--tag', 'v1.0.0', '--owned-root', '/r']), { origin: '/o', tag: 'v1.0.0', ownedRoot: '/r' });
    assert.deepEqual(parseArgs(['--origin=/o', '--tag=v1.0.0', '--owned-root=/r']), { origin: '/o', tag: 'v1.0.0', ownedRoot: '/r' });
    for (const bad of [
      [], ['--origin', '/o', '--tag', 'v1.0.0'], ['--origin', '/o', '--owned-root', '/r'], ['--tag', 'v1.0.0', '--owned-root', '/r'],
      ['--origin', '--tag', 'v1.0.0', '--owned-root', '/r'], ['--origin', '/o', '--tag', 'v1.0.0', '--owned-root'], ['--origin', '', '--tag', 'v1.0.0', '--owned-root', '/r'],
      ['--origin', '/o', '--origin', '/p', '--tag', 'v1.0.0', '--owned-root', '/r'], ['--origin', '/o', '--tag', 'v1.0.0', '--owned-root', '/r', '--force'], ['v1.0.0'],
    ]) assert.throws(() => parseArgs(bad), error => error.code === 2 && /Falta|no reconocido|repetido/.test(error.message), JSON.stringify(bad));
  });

  test('validateTag accepts only vX.Y.Z and vX.Y.Z-preview.N', () => {
    for (const good of ['v0.4.0', 'v10.20.30', 'v0.4.0-preview.1', 'v1.0.0-preview.0']) assert.equal(validateTag(good), good);
    for (const bad of ['0.4.0', 'v01.0.0', 'v1.0', 'v1.0.0-rc.1', 'v1.0.0-preview', 'v1.0.0-preview.01', 'v1.0.0+build', 'v1.0.0-preview.1-x', ' v1.0.0', 'v1.0.0\n', 'V1.0.0', '']) {
      assert.throws(() => validateTag(bad), error => error.code === 2, JSON.stringify(bad));
    }
  });

  test('validateOwnedRoot accepts new or empty roots inside the temp directory and RUNNER_TEMP', t => {
    const base = tempDir(t, 'mdd-smoke-root-');
    assert.equal(validateOwnedRoot(join(base, 'new', 'deeper')), join(base, 'new', 'deeper'));
    mkdirSync(join(base, 'empty'));
    assert.equal(validateOwnedRoot(join(base, 'empty')), join(base, 'empty'));
    const runner = tempDir(t, 'mdd-smoke-runner-');
    const elsewhere = join(REPO_ROOT, '.mdd-smoke-never');
    assert.equal(validateOwnedRoot(join(runner, 'x'), { RUNNER_TEMP: runner }), join(runner, 'x'));
    assert.throws(() => validateOwnedRoot(elsewhere, { RUNNER_TEMP: runner }), error => error.code === 2);
    assert.equal(existsSync(elsewhere), false);
  });

  test('validateOwnedRoot refuses unsafe roots and writes nothing', t => {
    const base = tempDir(t, 'mdd-smoke-root-');
    const outside = join(REPO_ROOT, '.mdd-smoke-never');
    const refused = (value, pattern, env) => assert.throws(() => validateOwnedRoot(value, env), error => error.code === 2 && pattern.test(error.message), String(value));
    refused(outside, /fuera del directorio temporal/);
    refused(tmpdir(), /fuera del directorio temporal/);
    refused(join(tmpdir(), '..'), /fuera del directorio temporal/);
    refused(join(base, '..', '..', 'escape'), /fuera del directorio temporal/);
    refused('relative/root', /absoluta/);
    refused('', /no es válida/);
    refused(`${join(base, 'x')}\u0000y`, /no es válida/);
    refused(undefined, /no es válida/);
    assert.equal(existsSync(outside), false);
    // A symlink (junction on Windows) anywhere below the approved root is refused, even when it leads inside temp.
    const real = join(base, 'real');
    mkdirSync(real);
    symlinkSync(real, join(base, 'link'), 'junction');
    refused(join(base, 'link'), /enlace simbólico/);
    refused(join(base, 'link', 'child'), /enlace simbólico/);
    assert.deepEqual(readdirSync(real), []);
    // A foreign file or a reused root is refused.
    writeFileSync(join(base, 'file'), 'x');
    refused(join(base, 'file'), /no es un directorio|ya tiene contenido/);
    refused(join(base, 'file', 'child'), /no es un directorio/);
    mkdirSync(join(base, 'used', 'versions'), { recursive: true });
    refused(join(base, 'used'), /ya tiene contenido/);
  });

  test('main reports usage (2) without touching the file system', async () => {
    const lines = { out: [], err: [] };
    const io = { out: line => lines.out.push(line), err: line => lines.err.push(line) };
    assert.equal(await main([], io), 2);
    assert.equal(await main(['--origin', '/o', '--tag', 'v1.0', '--owned-root', join(tmpdir(), 'mdd-smoke-never-created')], io), 2);
    assert.equal(await main(['--origin', '/o', '--tag', 'v1.0.0', '--owned-root', join(REPO_ROOT, '.mdd-smoke-never')], io), 2);
    assert.equal(existsSync(join(tmpdir(), 'mdd-smoke-never-created')), false);
    assert.equal(existsSync(join(REPO_ROOT, '.mdd-smoke-never')), false);
    assert.equal(lines.out.length, 0);
    assert.ok(lines.err.every(line => /^Error: /.test(line) && line.includes(USAGE)));
  });

  test('the CLI loads the manager and rejects invalid origins and malformed tags', t => {
    const root = tempDir(t);
    const invalid = smoke(args('relative/path', 'v0.4.0', root));
    assert.equal(invalid.code, 2, invalid.err);
    assert.match(invalid.err, /origen/i);
    assert.equal(smoke(args('relative/path', 'v1.0', root)).code, 2);
    assert.deepEqual(readdirSync(root), []);
  });

  test('an unusable root is refused by the CLI before any write', t => {
    const outside = join(REPO_ROOT, '.mdd-smoke-never');
    const result = smoke(args('/o', 'v0.4.0', outside));
    assert.equal(result.code, 2);
    assert.match(result.err, /fuera del directorio temporal/);
    assert.equal(existsSync(outside), false);
    const base = tempDir(t, 'mdd-smoke-link-');
    mkdirSync(join(base, 'real'));
    symlinkSync(join(base, 'real'), join(base, 'link'), 'junction');
    const linked = smoke(args('/o', 'v0.4.0', join(base, 'link', 'owned')));
    assert.equal(linked.code, 2);
    assert.deepEqual(readdirSync(join(base, 'real')), []);
  });
});
