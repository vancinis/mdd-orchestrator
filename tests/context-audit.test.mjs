import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { audit, classifyRunPath, openAuditDb, parseArgs } from '../scripts/context-audit.mjs';

const dir = mkdtempSync(join(tmpdir(), 'context-audit-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const path = join(dir, 'fixture.db');
const cutoff = 1792800000000;
const root = '.mdd/runs/20261123-example';
const output = 'ñ—😀';
const privateText = 'private fixture body';
const tool = (name, input = {}, text = '') => ({
  type: 'tool', name, state: { input, content: [{ text }] },
});
const read = (path, text = output) => tool('read', { path }, text);
const messages = [
  ['assistant', { content: [tool('subagent'), read(`${root}/01-explore.md`)] }],
  ['assistant', { content: [tool('subagent')] }],
  ['user', { text: output }],
  ['assistant', { content: [
    read(`${root}/01-explore.md`), tool('subagent'), tool('shell'),
    read(`${root}/01-explore.md`), read(`${root}.md`),
    read(`${root}/i2-next/100-apply.md`), read(`${root}/history.md`),
    read(`${root}/evidence/probe.log`, privateText),
  ] }],
  ['compaction', { status: 'completed', summary: output }],
];

{
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE session_v2(id, parent_id, agent, time_created);
           CREATE TABLE session_message(session_id, type, seq, data);`);
  const session = db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?)');
  const message = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?)');
  db.exec('BEGIN');
  function seed(id, count, rows = [], { parent = null, agent = 'mdd-orchestrator', time = cutoff + 1 } = {}) {
    session.run(id, parent, agent, time);
    for (let i = 0; i < count; i++) {
      const [type, data] = rows[i] ?? ['user', {}];
      message.run(id, type, i, typeof data === 'string' ? data : JSON.stringify(data));
    }
  }
  seed('s39', 39);
  seed('s40', 40, messages);
  seed('s119', 119);
  seed('s120', 120, [
    ...messages,
    ['synthetic', { text: output, metadata: { source: 'subagent' } }],
    ['system', { text: output }],
    ['assistant', { content: [
      tool('execute', { code: 'mem_save' }, output),
      tool('execute', { code: 'mem_search' }, output),
      tool('write', { path: `${root}.md` }, output),
      tool('write', { path: `${root}/01-explore.md` }, output),
      tool('read', { path: 'src/main.ts' }, output),
      tool('unknown', {}, output),
    ] }],
  ]);
  seed('child', 120, [], { parent: 's120' });
  seed('other', 120, [], { agent: 'mdd-apply' });
  seed('legacy', 120, [['assistant', { content: [tool('mdd_status')] }]]);
  seed('legacy-adapt', 120, [['assistant', { content: [tool('mdd_adapt')] }]]);
  seed('boundary', 120, [], { time: cutoff });
  seed('later', 40, [], { time: cutoff + 2 });
  seed('broken', 2, [['user', '{broken'], ['user', { text: output }]]);
  seed('live-fixture', 2);
  seed('missing-tools', 2, [
    ['assistant', { finish: 'tool-calls', content: [] }],
    ['assistant', { finish: 'stop', content: [] }],
  ]);
  const artifactPath = `${root}/01-explore.md`;
  const mixedRead = read(artifactPath);
  mixedRead.state.content = [{ text: 'ñ' }, { type: 'image' }, { text: '—😀' }];
  seed('broken-tool-output', 6, [
    ['assistant', { content: [mixedRead] }],
    ...[{}, ['fake'], 12, false, null].map(text => ['assistant', {
      content: [read(artifactPath, text), read(artifactPath, 'also skipped')],
    }]),
  ]);
  const malformed = [
    ...[false, 0, '', null].flatMap(content => [
      ['assistant', { content }],
      ['assistant', { content: [{ ...read(artifactPath), state: { input: { path: artifactPath }, content } }] }],
    ]),
    ['synthetic', { text: 0 }],
    ['user', { text: {} }],
    ['system', { text: false }],
    ['compaction', { status: 'completed', summary: [] }],
    ['assistant', { content: [{ type: 'text', text: 42 }] }],
    ['assistant', { content: [tool('read', { path: [artifactPath] }, output)] }],
  ];
  seed('broken-shapes', malformed.length + 2, [
    ...malformed,
    ['assistant', { content: [read(artifactPath), { type: 'tool', name: 'read', state: { input: { path: `${root}.md` } } }] }],
    ['synthetic', { text: '' }],
  ]);
  db.exec('COMMIT');
  db.close();
}

function measure(...args) {
  const options = parseArgs(['--db', path, ...args]);
  const db = openAuditDb(options.db);
  try {
    return audit(db, options);
  } finally {
    db.close();
  }
}

test('historical cohorts preserve thresholds, time boundary, root, agent and legacy differences', () => {
  const { views } = measure('--until', String(cutoff + 1));
  assert.deepEqual(views.agg.cohort.ids, ['s119', 's120', 's40']);
  assert.deepEqual(views.ctx2.cohort.ids, ['legacy', 'legacy-adapt', 's120']);
  assert.equal(views.agg.cohort.baseline, true);
  assert.equal(measure('--min-messages', '39').views.agg.cohort.baseline, false);
  assert.ok(measure('--min-messages', '39').views.agg.cohort.ids.includes('s39'));
});

test('historical metrics use UTF-16 units and the prior tool with user reset', () => {
  const result = measure('--until', String(cutoff + 1));
  const { agg, ctx2, layout } = result.views;
  assert.equal(result.units, 'utf16-code-units');
  assert.deepEqual(agg.artifactReads, {
    count: 6, afterSubagent: 8, other: 16, afterSubagentShare: 1 / 3, byKind: { explore: 24 },
  });
  assert.deepEqual(agg.runFileReads, { count: 2, volume: 8 });
  assert.deepEqual(agg.runsPerSession, { 0: 1, 1: 2, 2: 0, 3: 0, '4+': 0 });
  assert.deepEqual(agg.completedCompactions, [
    { id: 's120', count: 1, runs: 1, messages: 120 },
    { id: 's40', count: 1, runs: 1, messages: 40 },
  ]);
  for (const [bucket, kind, input] of [
    ['mdd-bookkeeping', 'engram-save', { code: 'mem_save' }],
    ['mdd-bookkeeping', 'engram-read', { code: 'mem_search' }],
    ['mdd-bookkeeping', 'write-run-file', { path: `${root}.md` }],
    ['mdd-bookkeeping', 'write-artifact', { path: `${root}/01-explore.md` }],
    ['direct-work', 'read-source', { path: 'src/main.ts' }],
  ]) {
    assert.deepEqual(ctx2.subBuckets[`${bucket}/${kind}`], { count: 1, volume: JSON.stringify(input).length + 4 });
  }
  assert.deepEqual(ctx2.subBuckets['conversation/compaction-summary'], { count: 1, volume: 4 });
  assert.deepEqual(ctx2.subBuckets['actor-report/subagent-notice'], { count: 1, volume: 4 });
  assert.deepEqual(ctx2.subBuckets['host-overhead/system-notice'], { count: 1, volume: 4 });
  assert.deepEqual(ctx2.subBuckets['other/tool:mdd_status'], { count: 1, volume: 2 });
  assert.equal(ctx2.total, Object.values(ctx2.subBuckets).reduce((n, v) => n + v.volume, 0));
  assert.equal(ctx2.buckets['mdd-bookkeeping'].share, ctx2.buckets['mdd-bookkeeping'].volume / ctx2.total);
  assert.deepEqual(layout.artifactByIteration.I2, { count: 2, volume: 8 });
  assert.equal(layout.reads.history.count, 2);
  assert.equal(layout.reads.evidence.count, 2);
  assert.match(layout.label, /not a historical baseline/);
  assert.ok(!JSON.stringify(result).includes(privateText));
});

test('current layout separates run files, legacy and iteration artifacts, history and evidence', () => {
  for (const [relative, kind, iteration, actor] of [
    [`${root}.md`, 'run-file'],
    [`${root}/01-explore.md`, 'artifact', 'I1', 'explore'],
    [`${root}/i2-next/100-apply-T2.md`, 'artifact', 'I2', 'apply'],
    [`${root}/08a-apply.md`, 'artifact', 'I1', 'apply'],
    [`${root}/history.md`, 'history'],
    [`${root}/evidence/01-probe.md`, 'evidence'],
    [`${root}/notes.md`, 'other-mdd'],
  ]) {
    for (const file of [relative, `C:\\repo\\${relative.replaceAll('/', '\\')}`]) {
      const actual = classifyRunPath(file);
      assert.equal(actual.kind, kind, file);
      if (iteration) assert.equal(actual.iteration, iteration, file);
      if (actor) assert.equal(actual.actor, actor, file);
    }
  }
  assert.equal(classifyRunPath('src/runs/example.md'), null);
  assert.equal(classifyRunPath('not.mdd/runs/example.md'), null);
});

test('empty cohorts report zeros, null shares and DB-only limits', () => {
  const { views, limits } = measure('--since', String(cutoff + 100));
  assert.equal(views.agg.artifactReads.count, 0);
  assert.equal(views.agg.artifactReads.afterSubagentShare, null);
  assert.equal(views.ctx2.total, 0);
  assert.equal(views.ctx2.buckets['mdd-bookkeeping'].share, null);
  assert.match(JSON.stringify(limits), /filesystem metrics.*unavailable/i);
});

test('non-string tool output skips the entire malformed message in every view', () => {
  const manifest = join(dir, 'broken-tool-output.txt');
  writeFileSync(manifest, 'broken-tool-output\n');
  const { provenance, views } = measure('--sessions-file', manifest, '--min-messages', '0');
  assert.equal(provenance.complete, false);
  assert.equal(provenance.skipped, 5);
  assert.equal(views.agg.artifactReads.count, 1);
  assert.deepEqual(views.agg.artifactReads.byKind, { explore: 4 });
  assert.deepEqual(views.layout.reads.artifact, { count: 1, volume: 4 });
  assert.deepEqual(views.ctx2.subBuckets['mdd-bookkeeping/read-artifact'], {
    count: 1, volume: JSON.stringify({ path: `${root}/01-explore.md` }).length + 4,
  });
});

test('malformed containers and measured text fields do not contribute counts or volume', () => {
  const manifest = join(dir, 'broken-shapes.txt');
  writeFileSync(manifest, 'broken-shapes\n');
  const { provenance, views } = measure('--sessions-file', manifest, '--min-messages', '0');
  assert.equal(provenance.complete, false);
  assert.deepEqual(views.layout.reads.artifact, { count: 1, volume: 4 });
  assert.deepEqual(views.layout.reads['run-file'], { count: 1, volume: 0 });
  assert.equal(views.agg.artifactReads.count, 1);
  assert.deepEqual(views.agg.completedCompactions, []);
  assert.deepEqual(views.ctx2.subBuckets, {
    'mdd-bookkeeping/read-artifact': { count: 1, volume: JSON.stringify({ path: `${root}/01-explore.md` }).length + 4 },
    'mdd-bookkeeping/read-run-file': { count: 1, volume: JSON.stringify({ path: `${root}.md` }).length },
    'other/synthetic': { count: 1, volume: 0 },
  });
  assert.equal(provenance.skipped, 14);
});

const script = fileURLToPath(new URL('../scripts/context-audit.mjs', import.meta.url));
function cli(db, ...args) {
  const result = spawnSync(process.execPath, [script, '--db', db, ...args], { encoding: 'utf8' });
  assert.ifError(result.error);
  return result;
}

test('DB tool coverage is incomplete independently of malformed rows and only for selected cohorts', () => {
  const manifest = join(dir, 'missing-tools.txt');
  writeFileSync(manifest, 'missing-tools\n');
  const result = cli(path, '--sessions-file', manifest, '--min-messages', '0');
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /missing tool parts/i);
  const { provenance } = JSON.parse(result.stdout);
  assert.equal(provenance.complete, false);
  assert.equal(provenance.skipped, 0);
  assert.equal(provenance.missingToolSteps, 1);
  assert.equal(cli(path, '--sessions-file', manifest).status, 0);
});

const cursor = 'next+/=?&#';
const usage = { input: 10, output: 4, cache: { read: 80, write: 6 }, reasoning: 500 };
const step = (id, { content = [], ...overrides } = {}) => ({
  id, type: 'assistant', finish: 'tool-calls', tokens: usage,
  content: content.map((part, index) => part.type === 'tool'
    ? { ...part, id: part.id ?? `${id}-${index}`, state: { status: 'completed', ...part.state } }
    : part),
  ...overrides,
});
const page = (data, next = null) => ({ data, cursor: { next, previous: null } });
const first = step('a', { content: [read(`${root}.md`), read(`${root}/01-explore.md`, privateText)] });
const second = step('b', {
  tokens: { ...usage, input: 1 },
  content: [tool('shell', { command: privateText }, '😀'), tool(privateText)],
});
const bin = join(dir, 'bin');
mkdirSync(bin);
writeFileSync(join(bin, 'opencode'), `#!/bin/sh
exec "$FIXTURE_NODE" -e '
const scenario = JSON.parse(process.env.FIXTURE_PAGES);
const [command, verb, url, ...rest] = process.argv.slice(1);
if (command !== "api" || verb !== "get" || rest.length || !Object.hasOwn(scenario, url)) {
  console.error(process.env.FIXTURE_SECRET);
  process.exit(7);
}
const response = scenario[url];
if (response === null) {
  console.log(process.env.FIXTURE_SECRET);
  console.error(process.env.FIXTURE_SECRET);
  process.exit(5);
}
console.log(typeof response === "string" ? response : JSON.stringify(response));
' -- "$@"
`, { mode: 0o755 });

function liveCli(pages, { selection = 'live-fixture\n', args = [] } = {}) {
  const manifest = join(dir, 'live.txt');
  writeFileSync(manifest, selection ?? '');
  const base = '/api/session/live-fixture/message?';
  const result = spawnSync(process.execPath, [script, '--db', path, '--view', 'live',
    ...(selection === null ? [] : ['--sessions-file', manifest]), ...args], {
    encoding: 'utf8',
    env: { ...process.env, PATH: pages ? `${bin}:/bin` : '/no-context-audit-cli',
      FIXTURE_NODE: process.execPath, FIXTURE_SECRET: privateText,
      FIXTURE_PAGES: JSON.stringify({ [base + 'order=asc&limit=100']: pages?.[0],
        [base + 'cursor=' + encodeURIComponent(cursor)]: pages?.[1] }) },
  });
  assert.ifError(result.error);
  assert.ok(!result.stdout.includes(privateText));
  assert.ok(!result.stderr.includes(privateText));
  return result;
}

test('live CLI follows opaque cursors without double counting and separates token peaks from payloads', () => {
  const snapshot = readFileSync(path);
  const result = liveCli([page([first], cursor), page([first, second])], { selection: '["live-fixture","live-fixture"]' });
  assert.equal(result.status, 0, result.stderr);
  const { views, provenance, units } = JSON.parse(result.stdout);
  assert.equal(units, 'utf16-code-units');
  assert.equal(provenance.complete, true);
  assert.deepEqual(Object.keys(views), ['live']);
  assert.equal(views.live.sessions.length, 1);
  const [observed] = views.live.sessions;
  assert.equal(observed.pages, 2);
  assert.equal(observed.messages, 2);
  assert.equal(observed.tools, 4);
  assert.equal(observed.peakStepTokens, 100);
  assert.equal(observed.validTokenSteps, 2);
  assert.deepEqual(observed.categories['read-run-file'], { count: 1, input: root.length + 14, result: 4 });
  assert.deepEqual(observed.categories['read-artifact'], { count: 1, input: root.length + 25, result: 20 });
  assert.deepEqual(observed.categories.shell, { count: 1, input: 34, result: 2 });
  assert.deepEqual(observed.categories.other, { count: 1, input: 2, result: 0 });
  assert.deepEqual(readFileSync(path), snapshot);
});

test('live selection failures are fatal before acquisition', () => {
  for (const options of [
    { selection: null }, { selection: '[]' }, { selection: '' }, { selection: 'unknown' },
    { selection: 'child' }, { selection: 'other' }, { selection: 'boundary' },
    { selection: 's40\nchild' }, { args: ['--until', String(cutoff)] }, { args: ['--min-messages', '41'] },
  ]) {
    const result = liveCli(null, options);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /--sessions-file|ineligible/i);
  }
});

test('live rejects an unsupported message type on a continuation even at the DB message count', () => {
  const result = liveCli([
    page([{ id: 'user', type: 'user', text: privateText }], cursor),
    page([{ ...first, type: 'Assistant' }]),
  ]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /partial live results; malformed-message/);
  const { provenance, views } = JSON.parse(result.stdout);
  assert.equal(provenance.complete, false);
  const [session] = views.live.sessions;
  assert.equal(session.complete, false);
  assert.ok(session.reasons.includes('malformed-message'));
  assert.equal(session.messages, 1);
  assert.equal(session.tools, 0);
  assert.equal(session.peakStepTokens, null);
});

test('live counts documented non-assistant records without losing assistant measurements', () => {
  const types = [
    'agent-switched', 'model-switched', 'location-switched', 'user', 'synthetic',
    'system', 'skill', 'shell', 'compaction', 'idle',
  ];
  const records = types.map(type => ({ id: type, type }));
  const result = liveCli([page([first], cursor), page(records)]);
  assert.equal(result.status, 0, result.stderr);
  const { provenance, views } = JSON.parse(result.stdout);
  assert.equal(provenance.complete, true);
  const [session] = views.live.sessions;
  assert.equal(session.messages, records.length + 1);
  assert.equal(session.tools, 2);
  assert.equal(session.peakStepTokens, 100);
});

const reducedUsage = { input: 1, output: 2, cache: { read: 3, write: 4 } };
const reducedTool = {
  type: 'tool', id: 't', name: 'read',
  state: { status: 'completed', input: { path: `${root}.md` }, content: [{ text: privateText }] },
};
const reducedAssistant = overrides => ({
  id: 'reduced', type: 'assistant', finish: 'tool-calls',
  tokens: reducedUsage, content: [reducedTool], ...overrides,
});
const reducedPage = overrides => page([{ id: 'u', type: 'user' }, reducedAssistant(overrides)]);

for (const [label, overrides, reasons, tools, peak, missing] of [
  ['boolean error', { finish: 'stop', tokens: undefined, error: false, content: [] },
    ['malformed-message', 'missing-token-usage'], 0, null, 1],
  ['unknown part', { content: [reducedTool, { ...reducedTool, type: 'Tool', id: 't2' }] },
    ['malformed-message'], 1, 10, 0],
  ['missing content', { finish: 'stop', content: undefined }, ['malformed-message'], 0, 10, 0],
  ['missing reasoning text', { content: [reducedTool, { type: 'reasoning' }] },
    ['malformed-message'], 1, 10, 0],
  ['invalid finish', { finish: 'stopped' }, ['malformed-message'], 1, null, 0],
  ['invalid error object', { error: {}, content: [reducedTool] },
    ['malformed-message'], 1, 10, 0],
  ['invalid tool status', { content: [reducedTool, { ...reducedTool, id: 't2',
    state: { ...reducedTool.state, status: 'done' } }] }, ['malformed-tool-part'], 1, 10, 0],
  ['missing result text', { content: [reducedTool, { ...reducedTool, id: 't2',
    state: { ...reducedTool.state, content: [{ type: 'text' }] } }] }, ['malformed-tool-part'], 1, 10, 0],
]) {
  test(`live rejects ${label} while retaining independently usable observations`, () => {
    const result = liveCli([reducedPage(overrides)]);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /partial/i);
    const { provenance, views } = JSON.parse(result.stdout);
    const [session] = views.live.sessions;
    assert.equal(provenance.complete, false);
    assert.equal(session.complete, false);
    assert.deepEqual(session.reasons, reasons);
    assert.equal(session.tools, tools);
    assert.equal(session.peakStepTokens, peak);
    assert.equal(session.missingTokenSteps, missing);
    assert.equal(session.errorSteps, 0);
  });
}

test('live accepts the reduced control and valid text/reasoning parts', () => {
  const result = liveCli([reducedPage({
    content: [reducedTool, { type: 'text', text: '' }, { type: 'reasoning', text: privateText }],
  })]);
  assert.equal(result.status, 0, result.stderr);
  const { provenance, views } = JSON.parse(result.stdout);
  assert.equal(provenance.complete, true);
  const [session] = views.live.sessions;
  assert.equal(session.tools, 1);
  assert.equal(session.peakStepTokens, 10);
});

test('live acquisition failures preserve only observed partial data and never substitute DB totals', () => {
  for (const [pages, reason, peak, tools] of [
    [null, 'cli-unavailable', null, 0],
    [[page([], null)], 'empty-session', null, 0],
    [[page([first])], 'fewer-messages-than-db', 100, 2],
    [[page([first], cursor), null], 'api-failed', 100, 2],
    [[page([first], cursor), privateText], 'malformed-page', 100, 2],
    [[page([first], cursor), { data: [second] }], 'malformed-page', 100, 4],
    [[page([first], cursor), page([second], cursor)], 'repeated-cursor', 100, 4],
    [[page([first], cursor), page([first])], 'no-page-progress', 100, 2],
    [[page([step('empty', { tokens: undefined })])], 'missing-tool-parts', null, 0],
    [[page([step('bad', { tokens: { ...usage, output: -1 }, content: [read(`${root}.md`)] })])],
      'missing-token-usage', null, 1],
    [[page([first, step('zero', { tokens: { input: 0, output: 0, cache: { read: 0, write: 0 } },
      content: [read(`${root}.md`)] })])], 'missing-token-usage', 100, 3],
    [[page([step('broken', { content: [{ type: 'tool', name: privateText }] })])],
      'malformed-tool-part', 100, 0],
    [[page([first, step('pending', { content: [{
      ...read(`${root}.md`), state: { status: 'running', input: { path: `${root}.md` } },
    }] })])], 'unfinished-tool-part', 100, 3],
    [[page([first, step('streaming', { finish: undefined, content: [{
      type: 'tool', name: 'read', state: { status: 'streaming', input: '{"path":' },
    }] })])], 'unfinished-tool-part', 100, 3],
  ]) {
    const result = liveCli(pages);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /partial/i);
    const { provenance, views } = JSON.parse(result.stdout);
    assert.equal(provenance.complete, false);
    const [session] = views.live.sessions;
    assert.ok(session.reasons.includes(reason), JSON.stringify(session.reasons));
    assert.equal(session.peakStepTokens, peak);
    assert.equal(session.tools, tools);
  }
});

test('live reports unfinished/error steps separately and accepts an empty terminal continuation', () => {
  const result = liveCli([page([
    first,
    step('error', { finish: undefined, tokens: undefined, error: { type: 'unknown', message: privateText } }),
    step('finish-error', { finish: 'error', tokens: undefined, content: [{
      type: 'tool', name: 'read', state: { status: 'error', input: { path: `${root}.md` },
        error: { type: 'unknown', message: privateText } },
    }] }),
    step('unfinished', { finish: undefined, tokens: undefined }),
  ], cursor), page([])]);
  assert.equal(result.status, 0, result.stderr);
  const [session] = JSON.parse(result.stdout).views.live.sessions;
  assert.equal(session.errorSteps, 2);
  assert.equal(session.unfinishedSteps, 1);
  assert.equal(session.validTokenSteps, 1);
  assert.equal(session.missingTokenSteps, 0);
  assert.equal(session.pages, 2);
  assert.equal(session.tools, 3);
});
test('real CLI failures, partial results and frozen repeats leave databases untouched', () => {
  function assertFatal(result, diagnostic) {
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, diagnostic);
  }
  function snapshot(file) {
    return { bytes: readFileSync(file), mtime: statSync(file).mtimeMs };
  }
  const original = snapshot(path);
  const missing = join(dir, 'missing.db');
  assertFatal(cli(missing), /database/i);
  assert.throws(() => statSync(missing), { code: 'ENOENT' });
  const unsupported = join(dir, 'unsupported.db');
  const db = new DatabaseSync(unsupported);
  db.exec('CREATE TABLE session_v2(id, parent_id, agent);');
  db.close();
  const bad = snapshot(unsupported);
  assertFatal(cli(unsupported), /unsupported schema.*time_created/i);
  assert.deepEqual(snapshot(unsupported), bad);
  assertFatal(cli(path, '--view', 'invalid'), /--view/);
  assertFatal(cli(path, '--min-messages', '1.5'), /--min-messages/);

  const manifest = join(dir, 'sessions.txt');
  writeFileSync(manifest, 'unknown\n');
  assertFatal(cli(path, '--sessions-file', manifest), /unknown session/i);
  writeFileSync(manifest, 'broken\n');
  const partial = cli(path, '--sessions-file', manifest, '--min-messages', '0');
  assert.equal(partial.status, 1, partial.stderr);
  assert.match(partial.stderr, /skipped 1/i);
  const report = JSON.parse(partial.stdout);
  assert.equal(report.provenance.complete, false);
  assert.equal(report.provenance.skipped, 1);
  assert.equal(report.views.ctx2.total, 4);

  writeFileSync(manifest, JSON.stringify(['s120', 's40']));
  function frozen() {
    const result = cli(path, '--sessions-file', manifest, '--until', String(cutoff + 1));
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes(privateText));
    const report = JSON.parse(result.stdout);
    delete report.provenance.generatedAt;
    return report;
  }
  const first = frozen();
  assert.deepEqual(first.views.agg.cohort.ids, ['s120', 's40']);
  assert.deepEqual(first.views.ctx2.cohort.ids, ['s120']);
  assert.deepEqual(frozen(), first);
  assert.deepEqual(snapshot(path), original);
});
