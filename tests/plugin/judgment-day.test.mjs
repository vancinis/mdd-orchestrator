import assert from 'node:assert/strict';
import fs from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';

const inspect = async (...args) => (await import('../../dist/judgment-day.js')).inspectJudgmentTarget(...args);

test('R06: immutable failures retain only sanitized classification and elapsed time', async t => {
  const f = fixture(t);
  const cases = [
    ['cancelled', { code: 'ABORT_ERR', name: 'AbortError' }],
    ['timeout', { killed: true, signal: 'SIGTERM', code: null }],
    ['output-overflow', { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true }],
    ['process-failure', { code: 128, signal: null }],
    ['invalid-decode', null],
  ];
  for (const [classification, fault] of cases) {
    const replacement = Object.assign(() => {}, { [promisify.custom]: async (_file, _args, options) => {
      assert.equal(options.timeout, 5000); assert.equal(options.maxBuffer, 128 * 1024);
      assert.equal(options.shell, false); assert.equal(options.encoding, 'buffer');
      if (!fault) return { stdout: Buffer.from([0xff]) };
      throw Object.assign(new Error('PRIVATE raw args environment source /secret/path'), fault,
        { stdout: 'PRIVATE stdout', stderr: 'PRIVATE stderr', path: '/secret/path' });
    } });
    const original = childProcess.execFile;
    childProcess.execFile = replacement;
    syncBuiltinESMExports();
    try {
      const { inspectJudgmentTarget } = await import(`../../dist/judgment-day.js?r06=${classification}`);
      await assert.rejects(inspectJudgmentTarget(f.root, { operation: 'tree', commit: f.commit }), error => {
        assert.match(error.message, /^Immutable Git inspection failed,/);
        assert.equal(error.cause.classification, classification);
        assert.deepEqual(Object.keys(error.cause).sort(), ['classification', 'elapsedMs']);
        assert.ok(Number.isFinite(error.cause.elapsedMs) && error.cause.elapsedMs >= 0);
        assert.doesNotMatch(JSON.stringify(error.cause) + error.message, /PRIVATE|secret|stdout|stderr/);
        return true;
      });
    } finally { childProcess.execFile = original; syncBuiltinESMExports(); }
  }
  const controller = new AbortController(); controller.abort(new Error('PRIVATE cancellation reason'));
  await assert.rejects(inspect(f.root, { operation: 'tree', commit: f.commit }, controller.signal), error => {
    assert.equal(error.cause.classification, 'cancelled');
    assert.doesNotMatch(error.message + JSON.stringify(error.cause), /PRIVATE/);
    return true;
  });
});
function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'mdd-jd-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = fs.mkdtempSync(join(tmpdir(), 'mdd-trusted-'));
  const previous = process.env.PATH;
  t.after(() => {
    if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous;
    fs.rmSync(bin, { recursive: true, force: true });
  });
  const name = process.platform === 'win32' ? 'git.exe' : 'git';
  for (const dir of [root, bin]) fs.writeFileSync(join(dir, name), '', { mode: 0o755 });
  process.env.PATH = `${root}${delimiter}${bin}`;
  return { root, trusted: fs.realpathSync(join(bin, name)), commit: 'a'.repeat(40) };
}

test('immutable inspection ignores executables supplied by the target', async t => {
  const f = fixture(t);
  const { gitExecutable } = await import('../../dist/judgment-day.js');
  assert.equal(gitExecutable(f.root), f.trusted);
});

test('immutable inspection rejects refs, flags, revision expressions, unsafe paths and unknown arguments', async t => {
  const f = fixture(t);
  for (const commit of ['HEAD', f.commit.slice(0, 12), `${f.commit}:source.txt`, `${f.commit}^`, '--help', 'a'.repeat(39), 'a'.repeat(41)]) {
    await assert.rejects(inspect(f.root, { operation: 'tree', commit }), /full lowercase Git commit/);
  }
  for (const path of ['../outside', '/absolute', 'C:/outside', 'source.txt:other', '.git/config', 'a\\b', ':(top)*', '--output=outside', 'x\nfile', 'a/../b']) {
    await assert.rejects(inspect(f.root, { operation: 'blob', commit: f.commit, path }), /safe repository-relative path/);
  }
  for (const change of [{ operation: 'shell' }, { command: 'git status' }, { env: { GIT_EXTERNAL_DIFF: 'evil' } }, { base: 'HEAD' }]) {
    await assert.rejects(inspect(f.root, { operation: 'blob', commit: f.commit, path: 'source.txt', ...change }), /Unknown immutable inspection operation|is unknown|full lowercase Git commit/);
  }
});
