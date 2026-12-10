import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mirror } from '../scripts/run-mirror.mjs';

const script = fileURLToPath(new URL('../scripts/run-mirror.mjs', import.meta.url));
const id = '20261209-fixture';
const project = 'mirror-fixture';
const title = `MDD run ${id}`;
const topic = `mdd/run/${id}`;
const exact = Buffer.from(`\uFEFF---\r\nid: ${id}\r\nstatus: active\r\nlevel: medium\r\nmode: automatic\r\ncreated: 2026-12-09\r\nupdated: 2026-12-09\r\n---\r\n\r\n# Synthetic: acción\r\n \t\r\n`);
const plain = Buffer.from(exact.toString().replace(/^\uFEFF/, '').trim());
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const maximum = Buffer.concat([exact, Buffer.alloc(16_384 - exact.length, 'x')]);

function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'mdd-mirror-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dbDir = join(root, 'store');
  const runs = join(root, '.mdd', 'runs');
  fs.mkdirSync(dbDir, { mode: 0o700 });
  fs.mkdirSync(runs, { recursive: true });
  const path = join(runs, `${id}.md`);
  const args = (verb, ...flags) => [verb, id, '--data-dir', dbDir, '--project', project, ...flags];
  return { root, dbDir, runs, path, args };
}

function mock(t) {
  const f = fixture(t);
  let row;
  const calls = [];
  const dependencies = {
    root: f.root,
    invoke: (_destination, args) => {
      calls.push(args[0]);
      if (args[0] === '--version') return { status: 0, stdout: 'engram 3.7.2\n' };
      row = { observationId: 23, content: Buffer.from(args.at(-1)) };
      return { status: 0 };
    },
    readObservation: () => row,
  };
  // The injected reader owns the SQL boundary, not the destination checks.
  fs.writeFileSync(join(f.dbDir, 'engram.db'), '', { mode: 0o600 });
  fs.writeFileSync(join(f.dbDir, '.instance-id'), `${'a'.repeat(32)}\n`, { mode: 0o600 });
  return { ...f, dependencies, calls, run: (verb, ...flags) => mirror(f.args(verb, ...flags), dependencies),
    row: content => { row = { observationId: 23, content }; } };
}

test('exact framed save, identical repeat, changed upsert and confirmable no-clobber recovery', t => {
  const f = mock(t);
  fs.writeFileSync(f.path, exact);
  const saved = f.run('save');
  assert.deepEqual(saved, { status: 'saved', id, project, observationId: 23, format: 'v1',
    bytes: exact.length, sha256: sha(exact), runStatus: 'active', updated: '2026-12-09' });
  assert.equal(f.run('save').status, 'unchanged');
  assert.equal(f.run('inspect').status, 'local-exists');
  fs.writeFileSync(f.path, maximum);
  assert.equal(f.run('inspect', '--compare').local.sha256, sha(maximum));
  assert.equal(f.run('save').observationId, 23);
  assert.equal(f.calls.filter(c => c === 'save').length, 2);
  assert.throws(() => f.run('recover', '--confirm', '23', sha(maximum)), /local/);
  fs.unlinkSync(f.path);
  assert.throws(() => f.run('recover', '--confirm', '23', sha(exact)), /confirmation/);
  assert.equal(fs.existsSync(f.path), false);
  assert.equal(f.run('recover', '--confirm', '23', sha(maximum)).status, 'recovered');
  assert.deepEqual(fs.readFileSync(f.path), maximum);
});

test('unsafe inputs are rejected before invoking Engram or reading observations', t => {
  const f = mock(t);
  f.dependencies.readObservation = () => assert.fail('read before input validation');
  for (const [bytes, error] of [
    [Buffer.concat([maximum, Buffer.from('!')]), /size/],
    [Buffer.concat([exact, Buffer.from([255])]), /UTF-8/],
    [Buffer.concat([exact, Buffer.from('\0')]), /NUL/],
    [Buffer.concat([exact, Buffer.from('</ PrIvAtE >')]), /private/],
    [Buffer.from(exact.toString().replace('mode: automatic', 'mode: other')), /front matter/],
    [Buffer.from(exact.toString().replace('mode: automatic', 'mode: automatic\nmode: automatic')), /front matter/],
  ]) {
    fs.writeFileSync(f.path, bytes);
    assert.throws(() => f.run('save'), error);
  }
  fs.unlinkSync(f.path);
  fs.symlinkSync(join(f.dbDir, 'engram.db'), f.path);
  assert.throws(() => f.run('save'), /unsafe run file/);
  assert.deepEqual(f.calls, []);
});

test('legacy plain is exact as stored; invalid rows block both recovery and writes', t => {
  const f = mock(t);
  f.row(plain);
  assert.equal(f.run('inspect').format, 'plain');
  assert.equal(f.run('recover', '--confirm', '23', sha(plain)).status, 'recovered');
  assert.deepEqual(fs.readFileSync(f.path), plain);
  for (const bad of [
    Buffer.from('MDD-RUN-MIRROR v2\n'),
    Buffer.from(`MDD-RUN-MIRROR v1 ${plain.length} ${'0'.repeat(64)}\n${plain}\nMDD-RUN-MIRROR END`),
    Buffer.from(plain.toString().replace(id, '20261209-other')),
    Buffer.alloc(16_385, 'x'),
  ]) {
    f.row(bad);
    assert.throws(() => f.run('save'), /not saved/);
    assert.throws(() => f.run('inspect', '--compare'), /not inspected/);
    assert.deepEqual(fs.readFileSync(f.path), plain);
  }
  assert.ok(!f.calls.includes('save'));
});

test('missing destinations, unsafe stores, unpinned and unconfirmed recovery fail closed', t => {
  const f = mock(t);
  fs.writeFileSync(f.path, exact);
  assert.throws(() => f.run('inspect', '--unexpected'), /invalid options/);
  fs.unlinkSync(f.path);
  assert.throws(() => f.run('recover'), /requires --confirm/);
  assert.throws(() => f.run('inspect'), /no canonical observation/);
  f.row(plain);
  assert.throws(() => f.run('recover', '--confirm', '24', sha(plain)), /confirmation/);
  assert.throws(() => f.run('inspect', '--compare'), /missing/);
  assert.deepEqual(fs.readdirSync(f.runs), []);
  const read = f.dependencies.readObservation;
  f.dependencies.readObservation = () => {
    fs.writeFileSync(f.path, exact);
    return read();
  };
  assert.throws(() => f.run('recover', '--confirm', '23', sha(plain)), /local file exists/);
  assert.deepEqual(fs.readFileSync(f.path), exact);
  assert.deepEqual(fs.readdirSync(f.runs), [`${id}.md`]);
  fs.unlinkSync(f.path);
  f.dependencies.readObservation = read;
  fs.unlinkSync(join(f.dbDir, '.instance-id'));
  assert.throws(() => f.run('inspect'), /missing initialized Engram store/);
  fs.writeFileSync(join(f.dbDir, '.instance-id'), 'invalid\n', { mode: 0o600 });
  assert.throws(() => f.run('inspect'), /invalid Engram instance identity/);
  fs.symlinkSync(f.dbDir, join(f.root, 'linked-store'));
  const args = ['inspect', id, '--data-dir', join(f.root, 'linked-store'), '--project', project];
  assert.throws(() => mirror(args, f.dependencies), /private and owned/);
  assert.throws(() => mirror([...args.slice(0, 3), `${args[3]}/`, ...args.slice(4)], f.dependencies),
    /invalid arguments/);
});

test('unsupported version/schema and uncertain CLI/readback do not leak diagnostics', t => {
  const f = mock(t);
  fs.writeFileSync(f.path, exact);
  const cli = f.dependencies.invoke;
  f.dependencies.invoke = () => ({ status: 0, stdout: 'engram 3.7.3\nsuper-secret' });
  assert.throws(() => f.run('save'), /^Error: not saved: requires Engram 3\.7\.2$/);
  f.dependencies.invoke = cli;
  assert.throws(() => mirror(f.args('save'), { root: f.root, invoke: cli }), /unsupported Engram schema/);
  for (const failure of [{ status: 1, stderr: 'super-secret' }, { status: null, error: { code: 'ETIMEDOUT' } }]) {
    f.dependencies.invoke = (destination, args) => args[0] === 'save'
      ? failure : cli(destination, args);
    assert.throws(() => f.run('save'), /^Error: not verified; store may have changed: Engram (save failed|save timed out)$/);
  }
  f.dependencies.invoke = (destination, args) => {
    if (args[0] !== 'save') return cli(destination, args);
    f.row(Buffer.from(args.at(-1)).subarray(0, -5));
    return { status: 0 };
  };
  assert.throws(() => f.run('save'), /^Error: not verified; store may have changed: Engram readback mismatch$/);
});

test('real Engram: isolated CLI, export oracle, upsert identity and exact recovery', {
  skip: process.env.MDD_REAL_ENGRAM !== '1',
}, t => {
  const f = fixture(t);
  const env = { PATH: process.env.PATH, HOME: f.root, ENGRAM_DATA_DIR: f.dbDir };
  const cli = (...args) => {
    const result = spawnSync('engram', args, { cwd: f.root, env, encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 0, 'isolated Engram command failed');
    return result.stdout;
  };
  const helper = (verb, ...flags) => spawnSync(process.execPath, [script, ...f.args(verb, ...flags)],
    { cwd: f.root, env: { ...env, ENGRAM_DATA_DIR: join(f.root, 'wrong-store') }, encoding: 'utf8', timeout: 10000 });
  const call = (verb, ...flags) => {
    const result = helper(verb, ...flags);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.ok(result.stdout.length < 600 && !result.stdout.includes('Synthetic'));
    return JSON.parse(result.stdout);
  };
  const save = (key, heading, content, owner = project) =>
    cli('save', '--project', owner, '--topic', key, '--type', 'decision', '--scope', 'project', '--', heading, content);
  assert.equal(cli('--version').trim(), 'engram 3.7.2');
  save('unrelated', 'Unrelated', 'decoy');
  save(topic, title, 'other project decoy', 'other-fixture');
  const exportPath = join(f.root, 'export.json');
  const snapshot = () => {
    cli('export', exportPath, '--project', project);
    const exported = JSON.parse(fs.readFileSync(exportPath));
    assert.equal((exported.prompts ?? []).length, 0);
    assert.equal(exported.observations.find(row => row.topic_key === 'unrelated').content, 'decoy');
    // Export includes soft-deletion tombstones; count only live canonical rows.
    const rows = exported.observations.filter(row => row.topic_key === topic && row.deleted_at == null);
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.deepEqual([row.title, row.topic_key, row.project, row.type, row.scope],
      [title, topic, project, 'decision', 'project']);
    return row;
  };
  // The independent export oracle checks both frame boundaries and exact body bytes.
  const assertFrame = (bytes, receipt) => {
    const row = snapshot();
    assert.equal(row.id, receipt.observationId);
    assert.equal(receipt.sha256, sha(bytes));
    assert.deepEqual(Buffer.from(row.content), Buffer.concat([
      Buffer.from(`MDD-RUN-MIRROR v1 ${bytes.length} ${sha(bytes)}\n`),
      bytes, Buffer.from('\nMDD-RUN-MIRROR END'),
    ]));
  };
  fs.writeFileSync(f.path, exact);
  const first = call('save');
  assert.equal(first.status, 'saved');
  assertFrame(exact, first);
  assert.equal(call('save').status, 'unchanged');
  assertFrame(exact, first);
  fs.writeFileSync(f.path, maximum);
  const last = call('save');
  assert.equal(last.observationId, first.observationId);
  assertFrame(maximum, last);
  fs.unlinkSync(f.path);
  assert.equal(call('inspect').sha256, last.sha256);
  call('recover', '--confirm', String(last.observationId), last.sha256);
  assert.deepEqual(fs.readFileSync(f.path), maximum);
  assert.equal(fs.existsSync(join(f.root, 'wrong-store')), false);

  // State we cannot legitimately create through the canonical save path.
  const db = new DatabaseSync(join(f.dbDir, 'engram.db'));
  try {
    const refuse = reason => {
      const result = helper('save');
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.equal(result.stderr, `not saved: ${reason}\n`);
    };
    const select = db.prepare('SELECT title, content, revision_count FROM observations WHERE id = ?');
    const update = db.prepare('UPDATE observations SET title = ?, content = ? WHERE id = ?');
    const previous = select.get(last.observationId);
    update.run('collision', previous.content, last.observationId);
    refuse('canonical observation metadata mismatch');
    assert.equal(select.get(last.observationId).title, 'collision');
    update.run(title, 'MDD-RUN-MIRROR v2\n', last.observationId);
    refuse('unsupported or invalid frame');
    assert.equal(select.get(last.observationId).content, 'MDD-RUN-MIRROR v2\n');
    update.run(title, previous.content, last.observationId);
    const changeTopic = db.prepare('UPDATE observations SET topic_key = ? WHERE project = ? AND topic_key = ? AND id <> ?');
    changeTopic.run(topic, project, 'unrelated', last.observationId);
    refuse('ambiguous live observation');
    changeTopic.run('unrelated', project, topic, last.observationId);
    db.prepare("INSERT INTO project_aliases VALUES ('key', ?, 'other-fixture')").run(project);
    refuse('project must not be an alias');
    db.prepare('DELETE FROM project_aliases WHERE alias_key = ?').run(project);
    db.exec('PRAGMA user_version = 2');
    refuse('unsupported Engram schema');
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
    db.exec('PRAGMA user_version = 1');
    assert.deepEqual(select.get(last.observationId), previous);
    const missing = spawnSync(process.execPath, [script, 'save', id, '--data-dir', join(f.root, 'missing'),
      '--project', project], { cwd: f.root, env, encoding: 'utf8' });
    assert.equal(missing.status, 1);
    assert.equal(fs.existsSync(join(f.root, 'missing')), false);
    assert.equal(db.prepare('SELECT count(*) count FROM user_prompts').get().count, 0);
  } finally {
    db.close();
  }
  fs.unlinkSync(f.path);
  cli('delete', String(last.observationId));
  save(topic, title, plain.toString());
  const legacy = call('inspect');
  assert.equal(legacy.format, 'plain');
  assert.notEqual(legacy.observationId, last.observationId);
  const storedPlain = Buffer.from(snapshot().content);
  call('recover', '--confirm', String(legacy.observationId), legacy.sha256);
  assert.deepEqual(fs.readFileSync(f.path), storedPlain);
  const upgraded = call('save');
  assert.equal(upgraded.observationId, legacy.observationId);
  assertFrame(storedPlain, upgraded);
});
