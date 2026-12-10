import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/run-select.mjs', import.meta.url));
const id = '20261209-selector';
const header = `---\nid: ${id}\nstatus: active\n---\n`;
const now = '## Now\n\n- Next: continue.\n\n';
const standard = `${header}\n# Run\n\n${now}## Verification\nreceipt\n`;

function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'mdd-run-select-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runs = join(root, '.mdd', 'runs');
  fs.mkdirSync(runs, { recursive: true });
  const file = join(runs, `${id}.md`);
  return {
    root, runs, file,
    write: text => fs.writeFileSync(file, text),
    run: (...args) => spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8' }),
  };
}

function succeeds(result, output) {
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, output);
}

function rejects(result, reason) {
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, reason);
  assert.ok(result.stderr.length < 300);
}

test('emits complete CRLF/BOM and Unicode slices; locator returns only inclusive bounds', t => {
  const { file, write, run } = fixture(t);
  const crlf = text => text.replaceAll('\n', '\r\n');
  const metadata = `\uFEFF${crlf(header.replace('active', 'completed # closed'))}`;
  const checkpoint = crlf('## Now \t\n\n### Café 🧭\n\n````md\n```\n## Now\n## Verification\n## \n````\n\n');
  const before = `${metadata}\r\n# Run\r\n\r\n${checkpoint}`;
  const verification = crlf('## Verification  \n### Nested\nreceipt\n\n');
  const text = `${before}${verification}## Log\r\n${'history\r\n'.repeat(25_000)}`;
  write(text);
  const start = before.split('\n').length;
  succeeds(run(id), metadata + checkpoint);
  succeeds(run(id, '--locate', 'Verification'), `${start} ${start + 3}\n`);
  assert.deepEqual(fs.readFileSync(file), Buffer.from(text));
});

test('stops default output at an untitled level-two peer', t => {
  const { file, write, run } = fixture(t);
  const text = `${header}${now}## \n\nUnrelated notes.\n\n## Verification\nreceipt\n`;
  write(text);
  succeeds(run(id), header + now);
  assert.deepEqual(fs.readFileSync(file), Buffer.from(text));
});

test('stops locator bounds at an untitled level-two peer', t => {
  const { write, run } = fixture(t);
  const text = `${standard}## \t\n\nUnrelated notes.\n\n## Log\nhistory\n`;
  write(text);
  succeeds(run(id, '--locate', 'Verification'), '12 13\n');
  write(`${text}## Verification\nsecond receipt\n`);
  rejects(run(id, '--locate', 'Verification'), /ambiguous.*heading/i);
});

test('handles EOF with no synthetic line and permits locating a large section', t => {
  const { write, run } = fixture(t);
  write(`${header}${now.trimEnd()}`);
  succeeds(run(id), header + now.trimEnd());
  succeeds(run(id, '--locate', 'Now'), '5 7\n');
  write(`${header}${now}## Verification\n${'x'.repeat(500_000)}\n`);
  succeeds(run(id, '--locate', 'Verification'), '9 10\n');
});

test('rejects bad invocation, missing files and invalid UTF-8', t => {
  const { write, run } = fixture(t);
  rejects(run(), /usage/i);
  rejects(run(`${id}\n`), /invalid run id/i);
  rejects(run('../run'), /invalid run id/i);
  rejects(run(id, '--locate', 'Verification', 'extra'), /usage/i);
  rejects(run(id, '--locate', ''), /usage/i);
  rejects(run(id), /missing/i);
  write(Buffer.concat([Buffer.from(standard), Buffer.from([0xff])]));
  rejects(run(id), /UTF-8/i);
});

test('rejects malformed, mismatched, absent and duplicate selection anchors', t => {
  const { write, run } = fixture(t);
  for (const [text, reason] of [
    [now, /front matter/i],
    [standard.replace('\n---\n', '\n'), /front matter/i],
    [standard.replace(id, '20261209-other'), /id.*match/i],
    [standard.replace(`id: ${id}`, `id: ${id}\nid: ${id}`), /duplicate.*id/i],
    [standard.replace('status: active', 'status: active\nstatus: completed'), /duplicate.*status/i],
    [standard.replace('status: active', 'status: paused'), /status/i],
    [standard.replace('## Now', '### Now'), /missing.*Now/i],
    [`${standard}## Now\n`, /ambiguous.*Now/i],
  ]) {
    write(text);
    rejects(run(id), reason);
  }
  write(standard);
  rejects(run(id, '--locate', 'verification'), /missing.*heading/i);
  write(`${standard}## Verification\n`);
  rejects(run(id, '--locate', 'Verification'), /ambiguous.*heading/i);
  succeeds(run(id), header + now);
});

test('input and combined checkpoint limits include the exact boundary', t => {
  const { write, run } = fixture(t);
  const lead = `${header}## Now\n`;
  const room = 32_000 - lead.length;
  const checkpoint = lead + '🧭'.repeat(Math.floor(room / 2)) + 'x'.repeat(room % 2);
  assert.equal(checkpoint.length, 32_000);
  write(checkpoint);
  succeeds(run(id), checkpoint);
  write(checkpoint + 'x');
  rejects(run(id), /checkpoint.*32,000/i);
  succeeds(run(id, '--locate', 'Now'), '5 6\n');
  const input = standard + 'x'.repeat(4 * 1024 * 1024 - Buffer.byteLength(standard));
  write(input);
  succeeds(run(id), header + now);
  write(input + 'x');
  rejects(run(id, '--locate', 'Verification'), /4 MiB/i);
});

test('rejects nonregular files and linked files or run directories', t => {
  const { root, file, runs, run } = fixture(t);
  const other = join(root, 'other.md');
  fs.writeFileSync(other, standard);
  fs.mkdirSync(file);
  rejects(run(id), /unsafe/i);
  fs.rmdirSync(file);
  fs.linkSync(other, file);
  rejects(run(id), /unsafe/i);
  fs.unlinkSync(file);
  if (process.platform !== 'win32') {
    fs.symlinkSync(other, file);
    rejects(run(id), /unsafe/i);
    fs.unlinkSync(file);
  }
  const moved = join(root, 'moved');
  fs.renameSync(runs, moved);
  fs.writeFileSync(join(moved, `${id}.md`), standard);
  fs.symlinkSync(moved, runs, process.platform === 'win32' ? 'junction' : 'dir');
  rejects(run(id), /unsafe/i);
});
