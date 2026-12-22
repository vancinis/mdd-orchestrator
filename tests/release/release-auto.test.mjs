import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import {
  ApiError, bumpLevel, bumpVersion, createGitHubClient,
  highestStable, main, nextPreview, nextStable, parseTagMessage, previewIneligibility,
  previewWork, renderTagMessage, runPlan, runPublish,
  validationVerdict,
} from '../../scripts/release-auto.mjs';

test('bump level: breaking > feat > patch fallback, exact numeric arithmetic', () => {
  const c = (type, breaking = false) => ({ type, breaking });
  assert.equal(bumpLevel([c('fix'), c('feat'), c('refactor', true)]), 'major');
  assert.equal(bumpLevel([c('fix'), c('feat'), c('docs')]), 'minor');
  for (const only of [[c('fix')], [c('docs'), c('chore'), c('test'), c('ci'), c('revert')], [c(undefined)], []]) assert.equal(bumpLevel(only), 'patch');
  assert.equal(bumpVersion('0.3.2', 'major'), '1.0.0');
  assert.equal(bumpVersion('0.3.2', 'minor'), '0.4.0');
  assert.equal(bumpVersion('0.3.2', 'patch'), '0.3.3');
  assert.equal(bumpVersion('9007199254740993.0.9007199254740993', 'patch'), '9007199254740993.0.9007199254740994');
  assert.equal(bumpVersion('1.99999999999999999999.3', 'major'), '2.0.0');
  assert.equal(bumpVersion('1.99999999999999999999.3', 'minor'), '1.100000000000000000000.0');
  assert.throws(() => bumpVersion('0.4.0-preview.1', 'patch'), /inválida/);
  assert.throws(() => bumpVersion('0.3.2', 'huge'), /desconocido/);
});

test('allocation: stable and global-highest-preview previews', () => {
  const tags = ['v0.3.2', 'v0.4.0-preview.1'];
  assert.equal(highestStable(tags), '0.3.2');
  assert.equal(nextPreview(tags, 'patch'), '0.4.0-preview.2');
  assert.equal(nextPreview(tags, 'minor'), '0.4.0-preview.2');
  assert.equal(nextPreview(tags, 'major'), '1.0.0-preview.1');
  assert.equal(nextStable(tags, 'patch'), '0.3.3');
  const released = [...tags, 'v0.4.0'];
  assert.equal(nextPreview(released, 'patch'), '0.4.1-preview.1');
  assert.equal(nextPreview(released, 'major'), '1.0.0-preview.1');
  assert.equal(nextStable(released, 'minor'), '0.5.0');
  // The global highest preview wins over a lower predicted base, even across several previews and numeric order.
  const many = ['v0.3.2', 'v0.5.0-preview.9', 'v0.5.0-preview.10', 'v0.4.0-preview.30'];
  assert.equal(nextPreview(many, 'patch'), '0.5.0-preview.11');
  assert.equal(nextPreview(['v0.3.2', 'v0.3.3-preview.1'], 'patch'), '0.3.3-preview.2');
  assert.equal(nextPreview(['v0.3.2', 'v0.5.0-preview.9007199254740993'], 'patch'), '0.5.0-preview.9007199254740994');
  // Invalid names and previews at or below the highest stable never affect the result.
  assert.equal(nextPreview(['v0.3.2', 'v0.3.0-preview.7', 'vx', 'v1.0.0-rc.1', 'v01.0.0'], 'patch'), '0.3.3-preview.1');
  assert.throws(() => nextStable(['v1.0.0-preview.1'], 'patch'), /estable previa/);
});

test('tag provenance renders and parses strictly', () => {
  const sha = 'a'.repeat(40);
  const full = { version: '0.4.0-preview.1', channel: 'preview', source: sha, pullRequest: '12', mainCommit: 'b'.repeat(40), previousStable: 'v0.3.2', workflowRun: '99' };
  const message = renderTagMessage(full);
  assert.equal(message, `MDD 0.4.0-preview.1\n\nChannel: preview\nSource-Commit: ${sha}\nPull-Request: 12\nMain-Commit: ${'b'.repeat(40)}\nPrevious-Stable: v0.3.2\nWorkflow-Run: 99\n`);
  assert.deepEqual(parseTagMessage(message, '0.4.0-preview.1'), { version: '0.4.0-preview.1', channel: 'preview', source: sha, pullRequest: '12', mainCommit: 'b'.repeat(40), previousStable: 'v0.3.2', workflowRun: '99' });
  assert.equal(parseTagMessage(renderTagMessage({ version: '0.3.3', channel: 'stable', source: sha }), '0.3.3').pullRequest, undefined);
  const base = `MDD 0.3.3\n\nChannel: stable\nSource-Commit: ${sha}`;
  const bad = {
    'header version': base.replace('MDD 0.3.3', 'MDD v0.3.3'), 'no blank': base.replace('\n\n', '\n'), 'unknown key': `${base}\nExtra: 1`,
    duplicate: `${base}\nSource-Commit: ${sha}`, 'short sha': base.replace(sha, 'abc123'), 'upper sha': base.replace(sha, 'A'.repeat(40)),
    'wrong channel': base.replace('stable', 'preview'), 'bad channel': base.replace('stable', 'beta'), 'blank in trailers': `${base}\n\nWorkflow-Run: 1`,
    'bad run': `${base}\nWorkflow-Run: 0`, 'preview previous stable': `${base}\nPrevious-Stable: v0.4.0-preview.1`, 'extra space': `${base}\nWorkflow-Run:  5`,
    missing: 'MDD 0.3.3\n\nChannel: stable', 'wrong expected': base,
  };
  for (const [name, text] of Object.entries(bad)) assert.throws(() => parseTagMessage(text, name === 'wrong expected' ? '0.3.4' : '0.3.3'), Error, name);
  assert.throws(() => renderTagMessage({ ...full, pullRequest: '1\nChannel: stable' }), /duplicado|inválido|reconocida/);
});

const REPO = 'owner/repo';
const RUN = 4242;
const settings = { repo: REPO, author: 'vancinis' };
const publishSettings = (extra = {}) => ({ ...settings, runId: RUN, attempt: 1, ...extra });

const job = (sha, conclusion = 'success', options = {}) => ({
  name: `validate ${sha}`, status: options.status ?? 'completed', conclusion, run_id: options.runId ?? RUN, run_attempt: options.attempt ?? 1,
});

const pr = (number, sha, extra = {}) => ({
  number, state: 'open', draft: false, user: { login: 'vancinis', type: 'User' }, base: { ref: 'main', repo: { full_name: REPO } },
  head: { sha, repo: { full_name: REPO } }, ...extra,
});

/** In-memory GitHub: `state.pulls`, `state.jobs` and `state.run` are plain data the tests mutate between runs. */
function fakeApi({ pulls = [], jobs = [], run = { id: RUN, run_attempt: 1 }, onGetPull } = {}) {
  const state = { pulls, jobs, run, calls: { getPull: [], listJobs: 0, listOpenPulls: 0, getRun: 0 } };
  return Object.assign(state, {
    listOpenPulls: async () => { state.calls.listOpenPulls += 1; return structuredClone(state.pulls); },
    getPull: async number => {
      state.calls.getPull.push(number);
      const found = structuredClone(state.pulls.find(item => item.number === number));
      return onGetPull ? onGetPull(number, state.calls.getPull.length, found) : found;
    },
    // `run_number` defaults to 1; a test passes `run_number: undefined` (or another value) explicitly to override it.
    getRun: async () => { state.calls.getRun += 1; return structuredClone({ run_number: 1, ...state.run }); },
    listJobs: async () => { state.calls.listJobs += 1; return structuredClone(state.jobs); },
  });
}
test('GitHub client: pagination, auth, fail-closed responses and no token leak to foreign links', async t => {
  const requests = [];
  const link = url => ({ get: name => (name.toLowerCase() === 'link' ? `<${url}>; rel="next", <https://api.github.com/x>; rel="last"` : null) });
  const reply = (data, { status = 200, next } = {}) => ({ ok: status < 400, status, headers: next ? link(next) : { get: () => null }, json: async () => data });
  const routes = new Map();
  const fetch = async (url, init) => { requests.push({ url, init }); const route = routes.get(url); if (!route) throw new Error(`unexpected ${url}`); return route(); };
  const client = createGitHubClient({ repo: REPO, token: 'secret', fetch });
  const base = 'https://api.github.com/repos/owner/repo';

  routes.set(`${base}/pulls?state=open&per_page=100`, () => reply([{ number: 1 }], { next: `${base}/pulls?state=open&per_page=100&page=2` }));
  routes.set(`${base}/pulls?state=open&per_page=100&page=2`, () => reply([{ number: 2 }]));
  assert.deepEqual((await client.listOpenPulls()).map(item => item.number), [1, 2]);
  assert.equal(requests[0].init.headers.Authorization, 'Bearer secret');
  assert.equal(requests[0].init.headers['X-GitHub-Api-Version'], '2022-11-28');

  const jobsUrl = `${base}/actions/runs/7/attempts/2/jobs?per_page=100`;
  routes.set(jobsUrl, () => reply({ total_count: 3, jobs: [{ name: 'a' }, { name: 'b' }] }, { next: `${jobsUrl}&page=2` }));
  routes.set(`${jobsUrl}&page=2`, () => reply({ total_count: 3, jobs: [{ name: 'c' }] }));
  assert.deepEqual((await client.listJobs(7, 2)).map(item => item.name), ['a', 'b', 'c']);

  routes.set(jobsUrl, () => reply({ total_count: 3, jobs: [{ name: 'a' }, { name: 'b' }] })); // a page is missing: incomplete
  await assert.rejects(client.listJobs(7, 2), /incompleta/);

  const before = requests.length;
  routes.set(jobsUrl, () => reply({ total_count: 1, jobs: [{ name: 'a' }] }, { next: 'https://evil.example/steal' }));
  await assert.rejects(client.listJobs(7, 2), error => error instanceof ApiError && /fuera de la API/.test(error.message));
  assert.equal(requests.slice(before).every(request => request.url.startsWith('https://api.github.com/')), true);

  routes.set(`${base}/pulls/9`, () => reply({ message: 'Not Found' }, { status: 404 }));
  await assert.rejects(client.getPull(9), error => error instanceof ApiError && error.status === 404);
  routes.set(`${base}/actions/runs/7`, () => reply({ id: 7, run_attempt: 2 }));
  assert.deepEqual(await client.getRun(7), { id: 7, run_attempt: 2 });
  routes.set(`${base}/pulls?state=open&per_page=100`, () => reply({ not: 'an array' }));
  await assert.rejects(client.listOpenPulls(), /inesperada/);
  const loop = createGitHubClient({ repo: REPO, token: 'x', maxPages: 2, fetch: async () => reply([{ number: 1 }], { next: `${base}/pulls?state=open&per_page=100` }) });
  await assert.rejects(loop.listOpenPulls(), /Demasiadas/);
  assert.throws(() => createGitHubClient({ repo: 'bad', token: 'x' }), /inválido/);
  assert.throws(() => createGitHubClient({ repo: REPO, token: '' }), /token/);
});

test('GitHub issue comments: paged GET and single JSON POST/PATCH', async () => {
  const apiUrl = 'https://git.example/api/v3';
  const commentsUrl = `${apiUrl}/repos/${REPO}/issues/7/comments`;
  const page = `${commentsUrl}?per_page=100`;
  const foreign = 'https://git.example.other/api/v3/comments';
  const marker = '<!-- mdd-release-preview -->';
  const requests = [];
  let nextPage = `${page}&page=2`;
  const client = createGitHubClient({ repo: REPO, token: 'secret', apiUrl, fetch: async (url, init) => {
    requests.push({ url, ...init });
    const data = url === page ? [{ id: 1 }] : url === `${page}&page=2` ? [{ id: 2, body: marker }] : { id: 3 };
    const next = url === page ? nextPage : init.method === 'GET' ? undefined : foreign;
    return { ok: true, headers: new Headers(next ? { link: `<${next}>; rel="next"` } : {}), json: async () => data };
  } });

  assert.deepEqual(await client.listIssueComments(7), [{ id: 1 }, { id: 2, body: marker }]);
  assert.deepEqual(await client.createIssueComment(7, marker), { id: 3 });
  assert.deepEqual(await client.updateIssueComment(3, 'Actualización'), { id: 3 });
  assert.deepEqual(requests.map(({ url, method, body, headers }) => [
    url, method, body === undefined ? undefined : JSON.parse(body), headers['Content-Type'], headers.Authorization,
  ]), [
    [page, 'GET', undefined, undefined, 'Bearer secret'],
    [`${page}&page=2`, 'GET', undefined, undefined, 'Bearer secret'],
    [commentsUrl, 'POST', { body: marker }, 'application/json', 'Bearer secret'],
    [`${apiUrl}/repos/${REPO}/issues/comments/3`, 'PATCH', { body: 'Actualización' }, 'application/json', 'Bearer secret'],
  ]);

  nextPage = foreign;
  await assert.rejects(client.listIssueComments(7), error => error instanceof ApiError && /fuera de la API/.test(error.message));
  assert.deepEqual(requests.slice(4).map(({ url }) => url), [page]);
});

test('GitHub issue comment POST and PATCH never follow a redirect to a foreign API origin', { timeout: 15_000 }, async t => {
  const listen = handler => new Promise((resolve, reject) => {
    const server = createServer(handler);
    server.once('error', reject);
    t.after(() => new Promise(done => {
      server.close(done);
      server.closeAllConnections();
    }));
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
  const leaked = [];
  const foreign = await listen((request, response) => {
    leaked.push(request.method);
    response.end('{}');
  });
  const writes = [];
  const apiUrl = await listen((request, response) => {
    writes.push(request.method);
    request.resume();
    response.writeHead(307, { connection: 'close', location: `${foreign}/comments` }).end();
  });
  const client = createGitHubClient({ repo: REPO, token: 'secret', apiUrl });
  for (const write of [() => client.createIssueComment(7, 'secret body'), () => client.updateIssueComment(3, 'secret body')]) {
    await assert.rejects(write, error => error instanceof ApiError && error.status === 0);
  }
  assert.deepEqual(writes, ['POST', 'PATCH']);
  assert.deepEqual(leaked, []);
});

test('validation verdict trusts only one completed job with the exact name in this run and attempt', () => {
  const sha = 'a'.repeat(40);
  const other = 'b'.repeat(40);
  const ctx = { runId: RUN, attempt: 2 };
  const verdict = jobs => validationVerdict(jobs, sha, ctx);
  assert.equal(verdict([job(sha, 'success', { attempt: 2 })]), 'success');
  assert.equal(verdict([job(sha, 'failure', { attempt: 2 })]), 'failed');
  assert.equal(verdict([job(sha, 'timed_out', { attempt: 2 })]), 'failed');
  for (const conclusion of ['cancelled', 'skipped', null, 'neutral', 'action_required']) assert.equal(verdict([job(sha, conclusion, { attempt: 2 })]), 'pending', String(conclusion));
  assert.equal(verdict([job(sha, null, { attempt: 2, status: 'in_progress' })]), 'pending');
  assert.equal(verdict([job(sha, 'success', { attempt: 2, status: 'queued' })]), 'pending');
  assert.equal(verdict([]), 'pending');
  assert.equal(verdict([job(other, 'success', { attempt: 2 })]), 'pending'); // another SHA
  assert.equal(verdict([job(sha, 'success', { attempt: 1 })]), 'pending'); // previous attempt
  assert.equal(verdict([job(sha, 'success', { attempt: 2, runId: 1 })]), 'pending'); // another run
  assert.equal(verdict([{ name: `validate ${sha}`, status: 'completed', conclusion: 'success' }]), 'pending'); // no run or attempt recorded
  assert.equal(verdict([{ ...job(sha, 'success', { attempt: 2 }), name: `Validate ${sha}` }]), 'pending');
  assert.equal(verdict([{ ...job(sha, 'success', { attempt: 2 }), name: `validate ${sha.slice(0, 12)}` }]), 'pending');
  assert.equal(verdict([job(sha, 'success', { attempt: 2 }), job(sha, 'failure', { attempt: 2 })]), 'pending'); // ambiguous
  assert.equal(verdict([job(sha, 'failure', { attempt: 1 }), job(sha, 'success', { attempt: 2 })]), 'success'); // an old failure is not current
});

test('preview eligibility: ready, owner User, same repository, base main, open', () => {
  const sha = 'c'.repeat(40);
  const ok = pr(1, sha);
  assert.equal(previewIneligibility(ok, settings), undefined);
  assert.equal(previewIneligibility({ ...ok, user: { login: 'VanCinis', type: 'User' } }, settings), undefined);
  const cases = {
    draft: { draft: true }, 'draft missing': { draft: undefined }, closed: { state: 'closed' }, 'other author': { user: { login: 'mallory', type: 'User' } },
    'bot with the same login': { user: { login: 'vancinis', type: 'Bot' } }, 'other base': { base: { ref: 'dev', repo: { full_name: REPO } } },
    fork: { head: { sha, repo: { full_name: 'fork/repo' } } }, 'deleted fork': { head: { sha, repo: null } }, 'short sha': { head: { sha: 'abc', repo: { full_name: REPO } } },
    'base repo elsewhere': { base: { ref: 'main', repo: { full_name: 'fork/repo' } } },
  };
  for (const [name, patch] of Object.entries(cases)) assert.ok(previewIneligibility({ ...ok, ...patch }, settings), name);
  assert.ok(previewIneligibility(null, settings));
});

test('CLI: usage errors exit 2, and importing the module has no side effects', async () => {
  const logs = { out: '', err: '' };
  const io = { stdout: text => { logs.out += text; }, stderr: text => { logs.err += text; } };
  const withToken = { GITHUB_TOKEN: 't' };
  const cases = [
    [[], {}], [['bogus'], { ...withToken, GITHUB_REPOSITORY: REPO }], [['plan'], withToken], [['plan'], { GITHUB_REPOSITORY: REPO }],
    [['plan', '--repo', 'no-slash'], withToken], [['plan', '--repo'], withToken], [['plan', '--wat', 'x'], { ...withToken, GITHUB_REPOSITORY: REPO }],
    [['publish'], { ...withToken, GITHUB_REPOSITORY: REPO }], [['publish'], { ...withToken, GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: '1' }],
    [['publish'], { ...withToken, GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: '0', GITHUB_RUN_ATTEMPT: '1' }],
    [['publish', '--run-id', 'x', '--attempt', '1'], { ...withToken, GITHUB_REPOSITORY: REPO }],
  ];
  for (const [argv, env] of cases) {
    logs.err = '';
    assert.equal(await main(argv, { env, git: () => { throw new Error('must not touch git on a usage error'); }, ...io }), 2, argv.join(' '));
    assert.match(logs.err, /Uso:/);
  }
  assert.equal(await main(['--help'], { env: {}, ...io }), 0);
  assert.equal(await main(['plan', '--help'], { env: {}, ...io }), 0);
  assert.match(logs.out, /Códigos de salida/);

  const script = fileURLToPath(new URL('../../scripts/release-auto.mjs', import.meta.url));
  const bare = spawnSync(process.execPath, [script], { encoding: 'utf8', env: { ...process.env, GITHUB_REPOSITORY: '', GITHUB_TOKEN: '' } });
  assert.equal(bare.status, 2);
  assert.match(bare.stderr, /Uso:/);
  const imported = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(new URL('../../scripts/release-auto.mjs', import.meta.url).href)});`], { encoding: 'utf8' });
  assert.equal(imported.status, 0);
  assert.equal(imported.stdout + imported.stderr, '');
});

const planSettings = (attempt = 1) => ({ ...settings, runId: RUN, attempt });

test('F2 windows rotate: policy', async () => {
  const pulls = Array.from({ length: 8 }, (_, index) => pr(index + 1, String(index + 1).repeat(40)));
  const api = fakeApi({ pulls });
  const headsByRef = new Map(pulls.map(pull => [`refs/pull/${pull.number}/head`, pull.head.sha]));
  let fetched;
  const git = args => {
    if (fetched === undefined && args.length === 5 && args.slice(0, 4).join(' ') === 'fetch --no-tags --no-recurse-submodules origin' && headsByRef.has(args[4])) {
      fetched = headsByRef.get(args[4]);
      return '';
    }
    if (fetched !== undefined && args.length === 3 && args.join(' ') === 'rev-parse --verify FETCH_HEAD^{commit}') {
      const sha = fetched;
      fetched = undefined;
      return sha;
    }
    throw new Error(`Unexpected Git command: ${args.join(' ')}`);
  };
  const rows = [
    [1, 0, [1, 2, 3, 4, 5]],
    [2, 5, [6, 7, 8, 1, 2]],
    [3, 2, [3, 4, 5, 6, 7]],
    [4, 7, [8, 1, 2, 3, 4]],
    [5, 4, [5, 6, 7, 8, 1]],
  ];
  const windows = [];
  for (const [number, start, order] of rows) {
    const work = await previewWork(git, api, { ...settings, tags: [], runNumber: number });
    const actual = work.candidates.map(item => item.number);
    assert.deepEqual(actual, order, `candidate order for run ${number}`);
    assert.deepEqual(work.candidates.map(item => item.source), order.map(prNumber => pulls[prNumber - 1].head.sha));
    assert.equal(work.remaining, 3);
    assert.deepEqual(work.ignored, []);
    assert.deepEqual(work.window, { runNumber: number, start, size: 8 });
    windows.push(actual);
  }
  // Fairness: any ceil(8/5)=2 consecutive runs include every pull request.
  for (let index = 0; index + 1 < windows.length; index += 1) assert.deepEqual([...new Set([...windows[index], ...windows[index + 1]])].sort(), [1, 2, 3, 4, 5, 6, 7, 8]);
});

test('F2 the run counter must come from GitHub for exactly this run: identity, attempt and number are validated and fail closed before any Git work', async () => {
  const untouched = () => { throw new Error('must not touch git before the run is trusted'); };
  const planWith = run => runPlan(untouched, fakeApi({ run }), planSettings());
  await assert.rejects(planWith({ id: 999, run_attempt: 1, run_number: 5 }), /no está en el intento 1/);
  await assert.rejects(runPlan(untouched, fakeApi({ run: { id: 999, run_attempt: 1, run_number: 5 } }), { ...settings, runId: RUN }), /no coincide con la respuesta de GitHub/); // attempt not given
  await assert.rejects(planWith({ id: RUN, run_attempt: 2, run_number: 5 }), /no está en el intento 1/);
  for (const bad of [undefined, 0, -1, 1.5, '5', null, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(planWith({ id: RUN, run_attempt: 1, run_number: bad }), /run_number válido/, String(bad));
    await assert.rejects(runPublish(untouched, fakeApi({ run: { id: RUN, run_attempt: 1, run_number: bad } }), publishSettings()), /run_number válido/, String(bad));
  }
  await assert.rejects(runPublish(untouched, fakeApi({ run: { id: 999, run_attempt: 1, run_number: 5 } }), publishSettings()), /no está en el intento 1/);

  const logs = { err: '' };
  const io = { stdout: () => {}, stderr: text => { logs.err += text; } };
  const guard = { git: untouched, client: fakeApi(), ...io };
  assert.equal(await main(['plan'], { env: { GITHUB_REPOSITORY: REPO, GITHUB_ACTIONS: 'true' }, ...guard }), 2);
  assert.match(logs.err, /requiere GITHUB_RUN_ID/);
  for (const env of [{ GITHUB_RUN_ID: 'x' }, { GITHUB_RUN_ID: '0' }, { GITHUB_RUN_ID: '5', GITHUB_RUN_ATTEMPT: 'x' }]) {
    assert.equal(await main(['plan'], { env: { GITHUB_REPOSITORY: REPO, ...env }, ...guard }), 2, JSON.stringify(env));
  }
});
