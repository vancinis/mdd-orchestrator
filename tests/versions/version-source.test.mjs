import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { recordReleases, readState } from '../../dist/versions/version-store.js';
import {
  DOCTOR_TIMEOUT_MS, FETCH_TIMEOUT_MS, SourceError, firstSeen, listCache, npmCli, prepareDev,
  prepareRelease, pruneCache, readCache, resolveAlias, resolveExact, validateOrigin,
} from '../../dist/versions/version-source.js';
import { ownedFixture, stateFor, tempDir } from './version-fixtures.mjs';

const sha = data => createHash('sha256').update(data).digest('hex');
const throwsSource = (work, code) => assert.throws(work, error => error instanceof SourceError && error.code === code, `expected SourceError ${code}`);
const eligible = (version, commit = 'ab'.repeat(20)) => ({ tag: `v${version}`, version, commit, status: 'eligible' });

test('npmCli without npm_execpath returns an existing fallback or undefined', t => {
  const saved = process.env.npm_execpath;
  t.after(() => { if (saved === undefined) delete process.env.npm_execpath; else process.env.npm_execpath = saved; });
  delete process.env.npm_execpath;
  const resolved = npmCli();
  assert.ok(resolved === undefined || existsSync(resolved));
});

/** Writes a complete cache entry by hand (fast retention fixtures). */
function putCache(paths, version, { commit = 'cd'.repeat(20), mtime, bytes = Buffer.from(`tgz ${version}`) } = {}) {
  const dir = join(paths.cacheRoot, version);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `my-driven-development-${version}.tgz`), bytes);
  writeFileSync(join(dir, 'entry.json'), JSON.stringify({ schema: 1, version, commit, sha256: sha(bytes), size: bytes.length, builtAt: '2026-11-03T00:00:00.000Z', node: '26.0.0' }));
  if (mtime) for (const name of readdirSync(dir)) utimesSync(join(dir, name), mtime, mtime);
  if (mtime) utimesSync(dir, mtime, mtime);
}

test('validateOrigin accepts the supported forms and rejects options and control characters', () => {
  for (const good of ['https://github.com/o/r.git', 'ssh://git@host/o/r.git', 'git@github.com:o/r.git', 'file:///tmp/r.git', process.platform === 'win32' ? 'C:\\repos\\r.git' : '/repos/r.git']) {
    assert.equal(validateOrigin(good), good);
  }
  for (const bad of ['', '--upload-pack=evil', '-c', 'http://insecure/r.git', 'relative/path', 'https://h/r\n.git', 'ftp://h/r', null, 7]) {
    throwsSource(() => validateOrigin(bad), 'origin');
  }
});

test('stale aliases refuse; exact versions require recorded identities', () => {
  const state = stateFor(null, { '0.3.0': eligible('0.3.0').commit });
  const stale = { stale: true, tags: [eligible('0.3.0'), eligible('0.4.0-preview.1')] };
  for (const channel of ['stable', 'preview']) {
    const refused = resolveAlias(stale, channel);
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'stale');
    assert.doesNotMatch(refused.message, /no hay versiones nuevas/i);
  }
  const exact = resolveExact(stale, state, '0.3.0');
  assert.ok(exact.ok);
  assert.equal(exact.stale, true);
  const unrecorded = resolveExact(stale, state, '0.4.0-preview.1');
  assert.equal(unrecorded.ok, false);
  assert.equal(unrecorded.code, 'unrecorded');
});

test('a conflicting top candidate is refused without fallback', t => {
  const { lock } = ownedFixture(t);
  const state = stateFor(null, { '0.3.0': 'ac'.repeat(20) });
  const tag = { ...eligible('0.3.0'), status: 'conflict' };
  const found = { stale: false, tags: [eligible('0.2.5'), tag] };
  const exact = resolveExact(found, state, '0.3.0');
  assert.equal(exact.ok, false);
  assert.equal(exact.code, 'refused');
  const alias = resolveAlias(found, 'stable');
  assert.equal(alias.ok, false, 'the next stable (0.2.5) is not substituted');
  assert.equal(alias.code, 'refused');
  throwsSource(() => prepareRelease(lock, tag), 'conflict');
});

test('missing remote tags do not resolve or shadow stable releases', () => {
  const state = stateFor(null, { '0.4.0': 'ac'.repeat(20) });
  const found = { stale: false, tags: [eligible('0.3.0'), { ...eligible('0.4.0'), status: 'missing-remote' }] };
  assert.equal(resolveExact(found, state, '0.4.0').ok, false);
  const alias = resolveAlias(found, 'stable');
  assert.ok(alias.ok);
  assert.equal(alias.tag.version, '0.3.0');
});

test('channel ordering and invalid identities', () => {
  const state = stateFor(null);
  const found = { stale: false, tags: [eligible('0.2.0'), { ...eligible('0.5.0'), status: 'invalid-identity' },
    ...[2, 9, 10].map(n => eligible('0.7.0-preview.' + n))] };
  assert.equal(resolveExact(found, state, '0.1.0').code, 'unsupported');
  assert.equal(resolveExact(found, state, 'main').code, 'unsupported');

  // Preview ordering is numeric (.10 above .9 above .2); the stable alias only sees stable tags.
  const preview = resolveAlias(found, 'preview');
  assert.ok(preview.ok);
  assert.equal(preview.tag.version, '0.7.0-preview.10');
  const stable = resolveAlias(found, 'stable');
  assert.equal(stable.ok, false, 'the newest stable 0.5.0 has a foreign package: refused, 0.2.0 is not substituted');
  assert.equal(stable.code, 'refused');
  assert.equal(resolveExact(found, state, 'v0.7.0-preview.2').ok, true, 'v prefix is accepted');
});

test('empty channels are refused without falling back to the other channel', () => {
  const found = { stale: false, tags: [eligible('0.3.0')] };
  const refused = resolveAlias(found, 'preview');
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'empty');
  assert.match(refused.message, /No hay versiones preview publicadas en el origen/);
  assert.equal(resolveExact(found, stateFor(null), '9.9.9').code, 'missing');
});

test('first-seen tags are recorded only through the store, and a recorded commit is never rewritten', t => {
  const { lock } = ownedFixture(t);
  const state = stateFor(null, { '0.2.0': 'ab'.repeat(20) });
  const found = { stale: false, tags: [eligible('0.2.0'), eligible('0.3.0')] };
  const fresh = firstSeen(found, state);
  assert.deepEqual(fresh, [{ version: '0.3.0', commit: 'ab'.repeat(20) }]);
  assert.ok(recordReleases(lock, fresh, new Date('2026-11-03T00:00:00Z')));
  const stored = readState(lock.paths);
  assert.equal(stored.releases['0.3.0'].commit, 'ab'.repeat(20));
  assert.deepEqual(firstSeen(found, { ...state, releases: { ...state.releases, ...stored.releases } }), []);
});

test('S25 cache retention: all stable, the three highest previews by SemVer and the active one; mtimes are ignored', t => {
  const { paths, lock } = ownedFixture(t);
  const old = new Date('2020-01-01T00:00:00Z');
  const recent = new Date('2026-11-01T00:00:00Z');
  // Misleading mtimes: the lowest previews are the newest on disk.
  putCache(paths, '0.2.0', { mtime: recent });
  putCache(paths, '0.3.0', { mtime: old });
  putCache(paths, '0.4.0-preview.1', { mtime: recent });
  putCache(paths, '0.4.0-preview.2', { mtime: recent });
  putCache(paths, '0.4.0-preview.3', { mtime: old });
  putCache(paths, '0.4.0-preview.9', { mtime: old });
  putCache(paths, '0.4.0-preview.10', { mtime: old });
  const active = { kind: 'release', version: '0.4.0-preview.1', commit: 'cd'.repeat(20) };

  const first = pruneCache(lock, { active });
  assert.deepEqual(first.removed, ['0.4.0-preview.2']);
  assert.deepEqual(listCache(paths).map(entry => entry.version), ['0.4.0-preview.10', '0.4.0-preview.9', '0.4.0-preview.3', '0.4.0-preview.1', '0.3.0', '0.2.0']);
  assert.ok(listCache(paths).every(entry => entry.state.status === 'valid'));

  // After switching away, the older preview is evicted; stable entries stay.
  const second = pruneCache(lock, { active: { kind: 'release', version: '0.3.0', commit: 'cd'.repeat(20) } });
  assert.deepEqual(second.removed, ['0.4.0-preview.1']);
  assert.deepEqual(listCache(paths).map(entry => entry.version), ['0.4.0-preview.10', '0.4.0-preview.9', '0.4.0-preview.3', '0.3.0', '0.2.0']);
});

test('cache retention: incomplete and corrupt entries go unless a journal protects them; dev and unknown names are left alone', t => {
  const { paths, lock } = ownedFixture(t);
  putCache(paths, '0.3.0');
  putCache(paths, '0.3.1');
  writeFileSync(join(paths.cacheRoot, '0.3.1', 'my-driven-development-0.3.1.tgz'), 'tampered');
  mkdirSync(join(paths.cacheRoot, '0.4.0-preview.1'), { recursive: true });
  writeFileSync(join(paths.cacheRoot, '0.4.0-preview.1', 'my-driven-development-0.4.0-preview.1.tgz'), 'partial');
  putCache(paths, '0.4.0-preview.2');
  mkdirSync(join(paths.cacheRoot, 'not-a-version'));
  assert.equal(readCache(paths, '0.3.1').status, 'corrupt');

  const result = pruneCache(lock, { protect: ['0.3.1'], active: { kind: 'dev', version: '0.3.9', commit: 'ab'.repeat(20) } });
  assert.deepEqual(result.removed, ['0.4.0-preview.1']);
  assert.ok(existsSync(join(paths.cacheRoot, '0.3.1')), 'a corrupt entry referenced by a journal survives');
  assert.ok(existsSync(join(paths.cacheRoot, 'not-a-version')));
  assert.deepEqual(pruneCache(lock).removed, ['0.3.1']);
});

test('verified cache is reusable only for the recorded identity', t => {
  const { paths, lock } = ownedFixture(t);
  const tag = eligible('0.3.0');
  putCache(paths, tag.version, { commit: tag.commit });
  const prepared = prepareRelease(lock, tag);
  assert.equal(prepared.cached, true);
  assert.deepEqual(prepared.identity, { kind: 'release', version: tag.version, commit: tag.commit });
  assert.equal(prepared.sha256, sha(Buffer.from('tgz 0.3.0')));
  throwsSource(() => prepareRelease(lock, { ...tag, status: 'invalid-identity' }), 'identity');
  throwsSource(() => prepareRelease(lock, eligible(tag.version, 'cd'.repeat(20))), 'conflict');
  writeFileSync(prepared.tarball, 'corrupted');
  const damaged = readCache(paths, tag.version);
  assert.equal(damaged.status, 'corrupt');
  assert.match(damaged.reason, /sha256/);
});

test('prepare operations require the held lock', t => {
  const { lock } = ownedFixture(t);
  const tag = eligible('0.3.0');
  lock.release();
  assert.throws(() => prepareRelease(lock, tag), error => error.code === 'lock-lost');
  assert.throws(() => pruneCache(lock), error => error.code === 'lock-lost');
});

test('S30 dev checkout validation is actionable and never falls back', t => {
  const plain = tempDir(t);
  const { ownedRoot, lock } = ownedFixture(t);
  const outDir = join(ownedRoot, 'versions', 'tx', 'x', 'dev');
  const dev = checkout => () => prepareDev(lock, { checkout, outDir });
  const failsWith = (work, code, pattern) => assert.throws(work, error => error instanceof SourceError && error.code === code && pattern.test(error.message), String(pattern));

  failsWith(dev('relative/path'), 'dev-checkout', /absoluta/);
  failsWith(dev(join(plain, 'missing')), 'dev-checkout', /No existe/);
  failsWith(dev(ownedRoot), 'dev-checkout', /dentro de la instalación/);
  assert.equal(readdirSync(join(ownedRoot, 'versions')).includes('cache') && readdirSync(join(ownedRoot, 'versions', 'cache')).length, 0);
});

test('normal fetch and doctor timeout budgets', () => {
  assert.equal(FETCH_TIMEOUT_MS, 60000);
  assert.equal(DOCTOR_TIMEOUT_MS, 15000);
});
