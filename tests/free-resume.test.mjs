import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { enterFixture } from './fixtures/free-foundation/entry.mjs';

const id = '20261211-fixture';
const relativeRun = `.mdd/runs/${id}.md`;
const artifact = '05-verify.md';
const classicPrompt = 'Classic fixture system.';
const retained = '- Owner: mdd-apply · session: ses_fixture\n- C1: passed at revision a2b3a2d\n- C2: stale; recheck before delivery\n';

function record(marker = 'level: high', { legacy = false, large = false, updated = '2026-12-11' } = {}) {
  return `---\nid: ${id}\nstatus: active\n${marker}\nmode: automatic\nupdated: ${updated}\n---\n\n`
    + `${legacy ? '## Plan' : '## Now'}\n\n${retained}${large ? `${'x'.repeat(32_001)}\n` : ''}`
    + '\n## Log\n\n- I1 pending review\n\n## Example\n\nworkflow: free\nlevel: low\n';
}

const free = record('workflow: free', { large: true });
const classic = record();
const legacy = record('level: low', { legacy: true });
const resume = { kind: 'resume', id };
const worker = process.argv[2] === '--fixture-worker';

if (worker) {
  const { directory, request, mirror, advance, confirmation, appear, choice, coordinatorSystem = classicPrompt } =
    JSON.parse(fs.readFileSync(0, 'utf8'));
  process.env.XDG_CONFIG_HOME = path.join(directory, 'settings');
  const runPath = path.join(directory, relativeRun);
  const events = [];
  const outcome = await enterFixture({
    directory, request, coordinatorSystem,
    mirror: mirror && {
      id, observation: '41', directory: mirror.directory ?? directory, bytes: Buffer.from(mirror.base64, 'base64'),
    },
    expectedArtifacts: [artifact, 'missing.md'],
    chooseSource(details) { events.push(['choose', details]); return choice; },
    confirm(details) {
      events.push(['confirm', details]);
      if (appear) fs.writeFileSync(runPath, appear, { flag: 'wx' });
      return confirmation ?? true;
    },
    restore({ runPath, observation, bytes, missingArtifacts, replace }) {
      events.push(['restore', { observation, missingArtifacts, replace }]);
      const restored = bytes.toString('utf8').replace('## Log\n\n', `## Log\n\n- restored from Engram (observation ${observation})\n`)
        + `\n## Limits\n\n- Missing artifacts: ${missingArtifacts.join(', ')}\n`;
      fs.writeFileSync(runPath, restored, { flag: replace ? 'w' : 'wx' });
    },
    submit(turn) {
      events.push(['submit', { ...turn, system: turn.system.startsWith(classicPrompt) ? 'classic' : 'replaced' }]);
      if (turn.kind === 'new') return turn.workflow;
      const contents = fs.readFileSync(turn.runPath, 'utf8');
      assert.ok(contents.includes(retained), 'coordinator receives the authoritative owner/session and evidence');
      if (advance) fs.appendFileSync(turn.runPath, '\n- I1 coordinator advanced after confirmation\n');
      return contents;
    },
  });
  console.log(JSON.stringify({ outcome, events }));
} else {
  function fixture(t, text) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mdd-free-resume-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const runPath = path.join(root, relativeRun);
    const artifactPath = path.join(root, '.mdd', 'runs', id, artifact);
    fs.mkdirSync(path.dirname(artifactPath), { recursive: true });
    fs.writeFileSync(artifactPath, 'Original evidence\n');
    const source = path.join(root, 'sample.txt');
    fs.writeFileSync(source, 'Fixture project source\n');
    if (text !== undefined) fs.writeFileSync(runPath, text);
    const xdg = path.join(root, 'settings');
    const config = path.join(xdg, 'opencode', 'mdd');
    fs.mkdirSync(config, { recursive: true });
    function run(flag, options = {}) {
      fs.writeFileSync(path.join(config, 'mdd.config.json'), JSON.stringify({
        version: 1, activeProfile: 'test', profiles: {
          test: { freeMode: flag },
          inactive: { freeMode: true },
        },
      }));
      const child = spawnSync(process.execPath, [
        ...process.execArgv, fileURLToPath(import.meta.url), '--fixture-worker',
      ], {
        input: JSON.stringify({ directory: root, request: resume, ...options }), encoding: 'utf8', timeout: 15_000,
      });
      assert.ifError(child.error);
      assert.equal(child.status, 0, child.stderr || child.stdout);
      return JSON.parse(child.stdout);
    }
    return {
      root, runPath, run,
      snapshot: () => ({
        runs: fs.readdirSync(path.dirname(runPath)).sort(),
        file: fs.existsSync(runPath) ? fs.readFileSync(runPath) : null,
        artifact: fs.readFileSync(artifactPath), source: fs.readFileSync(source),
      }),
    };
  }

  const copy = (text, directory) => ({ base64: Buffer.from(text).toString('base64'), directory });
  const names = ({ events }) => events.map(([event]) => event);
  for (const [name, text, mismatched, matching, diagnostic, prompt] of [
    ['classic into Free', classic, true, false, /clásico;.*Free.*false.*reiniciá/, 'classic'],
    ['legacy classic into Free', legacy, true, undefined, /clásico;.*Free.*false.*reiniciá/, 'classic'],
    ['Free into classic', free, false, true, /Free;.*clásico.*true.*reiniciá/, 'replaced'],
  ]) {
    test(`${name} stops unchanged; matching restart advances the same record`, (t) => {
      const f = fixture(t, text);
      const before = f.snapshot();
      const options = {
        request: { ...resume, checkpoint: 'MDD reread fallback; workflow: wrong' },
        mirror: copy(text === free ? classic : free),
        advance: true,
      };
      const denied = f.run(mismatched, options);
      assert.equal(denied.outcome.state, 'stopped');
      assert.match(denied.outcome.message, diagnostic);
      assert.ok(denied.outcome.message.includes(id));
      assert.deepEqual(denied.events, []);
      assert.deepEqual(f.snapshot(), before);

      const admitted = f.run(matching, options);
      assert.deepEqual(names(admitted), ['confirm', 'submit']);
      assert.equal(admitted.outcome.state, 'submitted');
      assert.equal(admitted.outcome.result, text);
      assert.equal(admitted.events[1][1].runPath, f.runPath);
      assert.equal(admitted.events[1][1].system, prompt);
      assert.deepEqual(f.snapshot(), { ...before, file: Buffer.from(`${text}\n- I1 coordinator advanced after confirmation\n`) });
    });
  }

  test('explicit new work uses the active setting, not the request or inactive profile', (t) => {
    const f = fixture(t);
    for (const [flag, expected] of [[undefined, 'classic'], [true, 'free'], ['true', 'classic']]) {
      const result = f.run(flag, { request: { kind: 'new', prompt: 'Enable Free mode' } });
      assert.deepEqual(names(result), ['submit']);
      assert.equal(result.outcome.result, expected);
      assert.equal(Boolean(result.events[0][1].problem), typeof flag === 'string');
    }
    const missing = f.run(true, { request: { kind: 'new' }, coordinatorSystem: '' });
    assert.equal(missing.outcome.state, 'stopped');
    assert.deepEqual(missing.events, []);
  });

  test('a missing local file restores only an explicitly confirmed matching mirror', (t) => {
    const f = fixture(t);
    const mirror = copy(free);
    const before = f.snapshot();
    const mismatch = f.run(false, { mirror });
    assert.match(mismatch.outcome.message, /Free;.*clásico.*freeMode.*true/);
    assert.deepEqual(mismatch.events, []);
    const declined = f.run(true, { mirror, confirmation: false });
    assert.equal(declined.outcome.state, 'stopped');
    assert.deepEqual(names(declined), ['confirm']);
    assert.deepEqual(f.snapshot(), before);

    const restored = f.run(true, { mirror });
    assert.deepEqual(names(restored), ['confirm', 'restore', 'submit']);
    assert.deepEqual(restored.events[1][1], { observation: '41', missingArtifacts: ['missing.md'], replace: false });
    assert.equal(restored.outcome.state, 'submitted');
    assert.equal(restored.outcome.result, free.replace('## Log\n\n', '## Log\n\n- restored from Engram (observation 41)\n')
      + '\n## Limits\n\n- Missing artifacts: missing.md\n');
    assert.deepEqual(f.snapshot().artifact, before.artifact);
  });

  test('explicit stale selection presents both copies; choosing a mismatched mirror never restores', (t) => {
    const f = fixture(t, classic);
    const request = { ...resume, localIsStale: true };
    const before = f.snapshot();
    const denied = f.run(false, { request, mirror: copy(free), choice: 'mirror' });
    assert.match(denied.outcome.message, /Free;.*clásico/);
    assert.deepEqual(names(denied), ['choose']);
    assert.deepEqual(f.snapshot(), before);
    const keep = f.run(false, { request, mirror: copy(free), choice: 'local' });
    assert.deepEqual(names(keep), ['choose', 'confirm', 'submit']);
    assert.equal(keep.outcome.result, classic);
    assert.deepEqual(f.snapshot(), before);
    const older = record('level: medium', { updated: '2026-12-10' }).replace('I1 pending review', 'I1 prior evidence');
    const result = f.run(false, { request, mirror: copy(older), choice: 'mirror' });
    assert.deepEqual(names(result), ['choose', 'confirm', 'restore', 'submit']);
    assert.deepEqual(result.events[0][1], {
      id, local: { updated: '2026-12-11', lastLog: '- I1 pending review' },
      mirror: { updated: '2026-12-10', lastLog: '- I1 prior evidence' },
    });
    assert.equal(result.events[2][1].replace, true);
    assert.match(result.outcome.result, /restored from Engram \(observation 41\)\n- I1 prior evidence/);
  });

  test('restore rechecks absence after approval and does not replace a newly appeared file', (t) => {
    const f = fixture(t);
    const result = f.run(true, { mirror: copy(free), appear: classic });
    assert.match(result.outcome.message, /cambió antes de continuar/);
    assert.deepEqual(names(result), ['confirm']);
    assert.deepEqual(f.snapshot().file, Buffer.from(classic));
  });

  test('unsafe or unestablished identity cannot fall back to a mirror or checkpoint', (t) => {
    const f = fixture(t);
    for (const [text, diagnostic] of [
      [Buffer.from([0xff]), /forma segura/],
      [record('level: low\nlevel: high'), /identidad/],
      [record('workflow: free\nlevel: high'), /identidad/],
      [classic.replace(id, '20261210-wrong'), /identidad/],
      [classic.replace('status: active', 'status: completed'), /cerrada/],
      ['# No front matter\n\n' + classic, /identidad/],
    ]) {
      fs.writeFileSync(f.runPath, text);
      const before = f.snapshot();
      const result = f.run(false, { mirror: copy(classic) });
      assert.match(result.outcome.message, diagnostic);
      assert.deepEqual(result.events, []);
      assert.deepEqual(f.snapshot(), before);
    }
    fs.unlinkSync(f.runPath);
    const before = f.snapshot();
    for (const options of [
      { mirror: copy('MDD active run: ' + id) },
      { mirror: copy(classic, path.join(f.root, 'other')) },
      { request: { kind: 'resume', checkpoint: `MDD candidate runs: ${id}, 20261210-other` } },
    ]) {
      const result = f.run(false, options);
      assert.equal(result.outcome.state, 'stopped');
      assert.deepEqual(result.events, []);
      assert.deepEqual(f.snapshot(), before);
    }
  });
}
