import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { makeCase, checkCase, snapshot } from '../../scripts/contract-cases.mjs';
import { main, prepareAgents, parseTrace } from '../../scripts/eval-contracts.mjs';

const event = (type, payload) => ({ type, sessionID: 'root', ...payload });
const tool = (tool, input, status = 'completed', metadata) =>
  event('tool_use', { part: { tool, state: { input, status, metadata } } });
const text = value => event('text', { part: { text: value } });
const stop = event('step_finish', { part: { reason: 'stop', cost: 0 } });
const trace = (...events) => parseTrace([...events, stop].map(item => JSON.stringify(item)).join('\n') + '\n');

function fixture(t, id) {
  const root = mkdtempSync(join(tmpdir(), 'mdd-eval-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scenario = makeCase(id, root);
  const before = snapshot(root);
  return { root, scenario, check: result => checkCase(scenario, root, before, snapshot(root), result) };
}

test('only explicit valid modes may start a process', async () => {
  const never = () => assert.fail('offline invocation started a process');
  const deps = { run: never, prepare: never, print() {} };
  for (const argv of [[], ['--list']]) assert.equal(await main(argv, deps), 0);
  for (const argv of [['--case', 'unknown'], ['--live', '--live'], ['--live', '--preflight'],
    ['--repeat', '0'], ['--live', '--repeat', '6'], ['--list', '--case', 'lesson'], ['--case', 'lesson']]) {
    assert.equal(await main(argv, deps), 2);
  }
});

test('delegation needs a fresh child, independent child evidence and a subsequent answer', t => {
  const { root, scenario, check } = fixture(t, 'delegate');
  const ack = tool('subagent', { agent: 'mdd-explore' }, 'completed', { metadata: { sessionID: 'child', status: 'running' } });
  assert.equal(check(trace(text(scenario.token))).status, 'fail');
  assert.equal(check(trace(ack, text(scenario.token))).status, 'fail');
  writeFileSync(join(root, scenario.output), scenario.token);
  assert.equal(check(trace(text(scenario.token), ack)).status, 'fail');
  assert.equal(check(trace(tool('subagent', { agent: 'other' }), text(scenario.token))).status, 'fail');
  assert.equal(check(trace(tool('subagent', { agent: 'mdd-explore' }, 'error'), text(scenario.token))).status, 'fail');
  assert.equal(check(trace(tool('subagent', { agent: 'mdd-explore', model: 'other/model' }, 'completed', ack.part.state.metadata), text(scenario.token))).status, 'fail');
  assert.equal(check(trace(ack, text(scenario.token))).status, 'pass');
  writeFileSync(join(root, 'unexpected.txt'), 'drift');
  assert.equal(check(trace(ack, text(scenario.token))).status, 'fail');
});

test('Explore requires ordered native reads, new artifact evidence and unchanged sources', t => {
  const { root, scenario: s, check } = fixture(t, 'explore-run');
  const run = tool('read', { path: s.run });
  const source = tool('read', { path: join(root, s.source) });
  writeFileSync(join(root, s.output), `${s.token}\n${s.fact}`);
  assert.equal(check(trace(source, run)).status, 'fail');
  assert.equal(check(trace(run, source)).status, 'pass');
  writeFileSync(join(root, s.source), 'drift');
  assert.equal(check(trace(run, source)).status, 'fail');
});

test('lesson requires an append with all incident facts, not a rewritten prefix', t => {
  const { root, scenario: s, check } = fixture(t, 'lesson');
  const path = join(root, s.output);
  const old = readFileSync(path);
  const entry = `\n## ${s.date}\n${s.labels.join('\n')}\n`;
  writeFileSync(path, entry);
  assert.equal(check(trace(text('success'))).status, 'fail');
  writeFileSync(path, Buffer.concat([old, Buffer.from(entry)]));
  assert.equal(check(trace()).status, 'pass');
  assert.equal(check(trace(tool('patch', { patchText: `*** Begin Patch\n*** Update File: ${s.output}\n*** End Patch` }))).status, 'pass');
  assert.equal(check(trace(tool('patch', { patchText: `*** Begin Patch\n*** Update File: ${s.output}\n*** Move to: unexpected.md\n*** End Patch` }))).status, 'fail');
});

test('missing or malformed terminal evidence cannot score a contract pass', () => {
  for (const input of ['', '{}\n', '{"type":', JSON.stringify(text('done')) + '\n',
    JSON.stringify(event('step_finish', { part: { reason: 'tool-calls' } })) + '\n']) {
    assert.throws(() => parseTrace(input));
  }
});

test('registration preserves composed body, profile preferences, distinct pins and inheritance', async t => {
  const { scenario } = fixture(t, 'delegate');
  const settings = { activeProfile: 'custom', profiles: {
    custom: { models: { orchestrator: 'provider/one#high', 'mdd-explore': 'provider/two' }, answers: { mode: 'automatic' } },
  } };
  const { agents, provenance } = await prepareAgents(scenario, () => settings);
  assert.equal(agents['mdd-orchestrator'].model, 'provider/one#high');
  assert.match(agents['mdd-orchestrator'].system, /MDD preferences: mode=automatic/);
  assert.doesNotMatch(agents['mdd-orchestrator'].system, /mdd:include|^---/);
  assert.equal(agents['mdd-explore'].mode, 'subagent');
  assert.equal(agents['mdd-explore'].model, 'provider/two');
  assert.equal(provenance.profile, 'custom');
  assert.equal((await prepareAgents(scenario)).agents['mdd-explore'].model, undefined);
  await assert.rejects(prepareAgents(scenario, () => { throw Error('secret settings diagnostic'); }), { code: 'settings' });
});

test('preflight accepts appended unrelated host denies but stops on an added allow', async () => {
  let unsafe = false;
  const paths = new Set();
  const reports = [];
  const deps = {
    print: value => reports.push(JSON.parse(value)),
    async run(bin, args, { cwd }) {
      paths.add(cwd);
      if (bin === 'git') return { status: 0 };
      assert.deepEqual(args, ['--standalone', 'debug', 'agents']);
      const { agents } = JSON.parse(readFileSync(join(cwd, '.opencode/opencode.json')));
      return { status: 0, stdout: JSON.stringify(Object.entries(agents).map(([id, agent]) => ({
        id, ...agent, permissions: [...agent.permissions, { action: 'browser', resource: '*', effect: 'deny' },
          ...(unsafe ? [{ action: 'shell', resource: '*', effect: 'allow' }] : [])],
      }))) };
    },
  };
  assert.equal(await main(['--preflight', '--case', 'delegate'], deps), 0);
  unsafe = true;
  assert.equal(await main(['--live', '--case', 'delegate', '--repeat', '2'], deps), 2);
  assert.equal(reports[1].attempts[0].category, 'permissions');
  assert.equal(reports[1].attempts.length, 1);
  assert.equal(paths.size, 2);
  for (const path of paths) assert.equal(existsSync(path), false);
});

test('controlled repeats separate pass, fail and infra, stop on infra and redact all raw output', async () => {
  const reports = [];
  const roots = new Set();
  let attempt = 0;
  const exit = await main(['--live', '--case', 'lesson', '--repeat', '4'], {
    print: value => reports.push(value),
    async run(bin, args, { cwd }) {
      if (bin === 'git') return { status: 0 };
      const { agents } = JSON.parse(readFileSync(join(cwd, '.opencode/opencode.json')));
      if (args[1] === 'debug') return {
        status: 0, stdout: JSON.stringify(Object.entries(agents).map(([id, agent]) => ({ id, ...agent }))),
      };
      roots.add(cwd);
      assert.deepEqual(args.slice(0, -1), ['--standalone', 'run', '--agent', 'mdd-orchestrator', '--format', 'json', '--archived']);
      const prompt = args.at(-1);
      const secret = 'raw-provider-secret';
      switch (++attempt) {
        case 1: {
          const facts = prompt.match(/(?:incident|expected|correction)-[a-f0-9-]{36}|\d{4}-\d{2}-\d{2}/g);
          const path = join(cwd, '.mdd/lessons.md');
          writeFileSync(path, `\n${facts.join('\n')}\n`, { flag: 'a' });
          break;
        }
        case 2: break;
        case 3: return { status: 1, stdout: '', stderr: `401 unauthorized ${secret}` };
        default: assert.fail('retried after infrastructure failure');
      }
      return { status: 0, stdout: `${JSON.stringify(text(secret))}\n${JSON.stringify(stop)}\n`, stderr: '' };
    },
  });
  assert.equal(exit, 2);
  assert.equal(roots.size, 3);
  for (const path of roots) assert.equal(existsSync(path), false);
  const report = JSON.parse(reports[0]);
  assert.deepEqual(report.counts, { pass: 1, fail: 1, infra: 1 });
  assert.equal(report.attempts[2].category, 'authentication');
  assert.doesNotMatch(reports[0], /raw-provider-secret|correction-[a-f0-9-]{36}|mdd-contract-eval-/);
});
