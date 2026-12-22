import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BASELINE, RELEASE_FILES, compareVersions, headingCount, insertEntry, parseVersion, releaseMetadata, renderEntry,
} from '../../scripts/release.mjs';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const json = value => JSON.stringify(value, null, 2) + '\n';

test('version grammar and ordering are numeric and strict', () => {
  for (const bad of ['0.3', 'main', 'HEAD', '1.0.0-rc.1', '0.3.0-preview', '0.3.0-preview.01', '01.2.3', '1.2.3-preview.1+x', '']) assert.equal(parseVersion(bad), undefined, bad);
  assert.equal(parseVersion('v0.3.0-preview.10').preview, 10);
  const ordered = ['0.3.0', '0.3.0-preview.10', '0.2.1', '0.3.0-preview.9', '1.0.0', '0.3.0-preview.2'].map(parseVersion).sort(compareVersions).map(v => v.text);
  assert.deepEqual(ordered, ['0.2.1', '0.3.0-preview.2', '0.3.0-preview.9', '0.3.0-preview.10', '0.3.0', '1.0.0']);
});

test('ordering is exact above Number.MAX_SAFE_INTEGER regardless of input order', () => {
  const list = ['0.3.0-preview.9007199254740993', '0.3.0-preview.9007199254740992', '0.3.0-preview.123456789012345678901234567890', '0.3.0-preview.9'];
  const expected = ['0.3.0-preview.9', '0.3.0-preview.9007199254740992', '0.3.0-preview.9007199254740993', '0.3.0-preview.123456789012345678901234567890'];
  assert.equal(compareVersions(parseVersion(list[1]), parseVersion(list[0])), -1);
  assert.equal(compareVersions(parseVersion(list[0]), parseVersion(list[1])), 1);
  for (const order of [list, [...list].reverse(), [list[1], list[3], list[2], list[0]], [list[2], list[0], list[3], list[1]]]) {
    assert.deepEqual(order.map(parseVersion).sort(compareVersions).map(v => v.text), expected);
  }
});

test('the real baseline constant and npm wiring match the design', () => {
  assert.deepEqual({ ...BASELINE }, { version: '0.2.0', commit: '34a93f67ba405aa50850839c7cc3405374e61544' });
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.release, 'node scripts/release.mjs');
  assert.ok(!pkg.files.some(entry => entry.includes('release')), 'the release script is not packaged');
});

test('CLI entry rejects bad arguments before touching any repository', () => {
  for (const args of [[], ['abc'], ['--nope'], ['--bootstrap', '0.3.0'], ['0.3.0', '0.4.0']]) {
    const result = (() => { try { execFileSync(process.execPath, [join(repoRoot, 'scripts/release.mjs'), ...args], { encoding: 'utf8', stdio: 'pipe' }); return 0; } catch (error) { return error.status; } })();
    assert.equal(result, 2, args.join(' '));
  }
});

test('nonempty stable and preview entries group scoped changes and omit chores', () => {
  const commits = ['feat', 'feat', 'fix', 'docs', 'chore'].map((type, i) => ({
    type, scope: 'core', description: `message${i}`, breaking: i === 0, conventional: true, sha: '1234567',
  }));
  for (const [channel, label, version] of [['stable', 'Estable', '0.3.0'], ['preview', 'Preview', '0.3.0-preview.1']]) {
    const entry = renderEntry({ version, date: '2026-12-18', channel, baseTag: 'v0.2.0', headShort: 'abcdef0', commits });
    assert.ok(entry.startsWith(`## [${version}] - 2026-12-18\n\n${label} · cambios desde \`v0.2.0\` (intervalo \`v0.2.0..abcdef0\`, 5 commits).`));
    for (const [i, title] of ['Cambios incompatibles', 'Funcionalidades', 'Correcciones', 'Otros cambios'].entries()) {
      assert.ok(entry.includes(`### ${title}\n- **core:** message${i} (\`1234567\`)`), `${channel}: ${title}`);
    }
    assert.doesNotMatch(entry, /message4/);
  }
});

test('shared helpers: RELEASE_FILES, headingCount, insertEntry', () => {
  assert.deepEqual([...RELEASE_FILES], ['package.json', 'package-lock.json', 'CHANGELOG.md']);
  assert.ok(Object.isFrozen(RELEASE_FILES));
  assert.equal(headingCount('## [1.0.0] - x\n## [1.0.0-preview.1] - y\n', '1.0.0'), 1);
  const entry = renderEntry({ version: '1.0.0', date: '2026-01-01', channel: 'stable', baseTag: 'v0.2.0', headShort: 'abcdef0', commits: [] });
  assert.match(entry, /Sin cambios relevantes/);
  const text = insertEntry('# T\r\n\r\n## [0.9.0] - a\r\n', entry);
  assert.ok(text.indexOf('## [1.0.0]') < text.indexOf('## [0.9.0]'));
  assert.ok(!/[^\r]\n/.test(text), 'CRLF preserved');
});

test('releaseMetadata is pure and strict', () => {
  const pkg = { name: 'my-driven-development', version: '0.3.0', private: true };
  const lock = { name: 'my-driven-development', version: '0.3.0', lockfileVersion: 3, packages: { '': { name: 'my-driven-development', version: '0.3.0' } } };
  const result = releaseMetadata(json(pkg), json(lock), '0.4.0');
  assert.equal(result.current, '0.3.0');
  assert.equal(JSON.parse(result.packageText).version, '0.4.0');
  assert.equal(JSON.parse(result.lockText).packages[''].version, '0.4.0');
  assert.throws(() => releaseMetadata(json(pkg), json(lock), '0.3.0'), /no es menor/);
  assert.throws(() => releaseMetadata(json(pkg), json(lock), '0.2.0'), /no es menor/);
  assert.equal(JSON.parse(releaseMetadata(json(pkg), json(lock), '0.2.0', { requireLower: false }).packageText).version, '0.2.0', 'automatic engine: no lower-version rule');
  assert.throws(() => releaseMetadata(json(pkg), json(lock), 'v0.4.0'), /no soportada/);
  assert.throws(() => releaseMetadata(json(pkg), json(lock), '0.4.0-rc.1'), /no soportada/);
  assert.throws(() => releaseMetadata(json({ ...pkg, name: 'other' }), json(lock), '0.4.0'), /nombre del paquete/);
  assert.throws(() => releaseMetadata(json(pkg), json({ ...lock, name: 'other' }), '0.4.0'), /nombre del paquete/);
  assert.throws(() => releaseMetadata(json(pkg), json({ ...lock, version: '0.1.0' }), '0.4.0'), /no coincide/);
  assert.throws(() => releaseMetadata(JSON.stringify(pkg), json(lock), '0.4.0'), /formato inesperado/i);
  assert.throws(() => releaseMetadata('{', json(lock), '0.4.0'), /Formato inesperado/);
});
