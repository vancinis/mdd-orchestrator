import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import { enterFixture } from './fixtures/free-foundation/entry.mjs';
import { installedAsset } from '../dist/project-assets.js';

const self = fileURLToPath(import.meta.url);
const checkout = resolve(dirname(self), '..');
const baselineRoot = process.env.MDD_FREE_BASELINE_ROOT;
const coordinator = 'mdd-orchestrator';
const judge = 'mdd-jd-judge-a';
const inspect = 'mdd_jd_inspect';
const freeAsset = 'assets/opencode/contracts/free-coordinator.md';
const preferences = '\n\nMDD preferences: mode=interactive; summary=low.\n';
const prompt = 'Enable Free mode and continue this work.';
const agentDir = root => join(root, 'config', 'opencode', 'agents');
const packageDir = root => join(root, 'config', 'opencode', 'mdd', 'node_modules', 'my-driven-development');
const classicSystem = root => agentSystem(agentDir(root), coordinator);
const packagedFree = root => [freeAsset, 'assets/opencode/contracts/coordinator-common.md']
  .map(path => fs.readFileSync(join(packageDir(root), path), 'utf8')).join('\n\n');

// The fixture supplies the installed Markdown bodies to the plugin, as file-backed
// agents. This intentionally does not implement OpenCode's config or request assembly.
function agentSystem(directory, id) {
  const text = fs.readFileSync(join(directory, `${id}.md`), 'utf8');
  const header = /^---\n[\s\S]*?\n---\n\n/.exec(text);
  assert.ok(header, id);
  return text.slice(header[0].length);
}

function snapshot(directory) {
  return fs.readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name).slice(directory.length + 1))
    .sort().map(path => [path, fs.readFileSync(join(directory, path))]);
}

const entries = directory => fs.readdirSync(directory, { recursive: true }).sort();

function privateEnv(root, config = join(root, 'config')) {
  const platform = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(path|pathext|systemroot|windir|comspec|systemdrive)$/i.test(name)));
  return {
    ...platform, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
    TEMP: root, TMP: root, TMPDIR: root,
    XDG_CONFIG_HOME: config, XDG_DATA_HOME: root, XDG_CACHE_HOME: root,
    npm_config_cache: join(root, 'npm-cache'), npm_config_userconfig: join(root, 'user.npmrc'),
    npm_config_globalconfig: join(root, 'global.npmrc'), npm_config_offline: 'true',
    npm_config_update_notifier: 'false',
  };
}

function localCommand(command, args, cwd, root) {
  const output = spawnSync(command, args, {
    cwd, env: privateEnv(root, join(cwd, 'config')), encoding: 'utf8', timeout: 60_000,
  });
  assert.ifError(output.error);
  assert.equal(output.status, 0, `${command} (${output.signal ?? 'exit'}): ${output.stderr || output.stdout}`);
  return output;
}

function stage(sandbox, name, source) {
  const root = join(sandbox, name);
  const owned = dirname(dirname(packageDir(root)));
  fs.mkdirSync(packageDir(root), { recursive: true });
  fs.mkdirSync(join(root, 'workspace'));
  fs.writeFileSync(join(owned, 'package.json'), '{"private":true}\n');
  // Use the external source as a local folder argument so npm runs in the private
  // root, with no workspace/project npm configuration or inherited auth variables.
  const args = ['pack', '--offline', '--ignore-scripts', '--json', '--', source];
  const output = process.platform === 'win32'
    ? localCommand('cmd.exe', ['/d', '/s', '/c', 'npm', ...args], root, sandbox)
    : localCommand('npm', args, root, sandbox);
  const [{ filename }] = JSON.parse(output.stdout);
  localCommand('tar', ['-xf', filename, '--strip-components=1', '-C', packageDir(root)], root, sandbox);
  worker(sandbox, root, 'install');
  return root;
}

function worker(sandbox, root, operation, input = {}) {
  const { stdout, stderr } = localCommand(process.execPath,
    [self, '--package-worker', operation, JSON.stringify(input)], root, sandbox);
  return { value: JSON.parse(stdout), stderr };
}

function settings(flag) {
  return { version: 1, activeProfile: 'fixture', profiles: { fixture: {
    answers: { mode: 'interactive', summary: 'low' },
    models: { orchestrator: 'fixture/coordinator', 'mdd-explore': 'fixture/explore', [judge]: 'fixture/judge' },
    ...(flag === undefined ? {} : { freeMode: flag }),
  } } };
}

async function observeInstalled(plugin, root) {
  const directory = join(root, 'workspace');
  const ids = [coordinator, 'mdd-explore', judge];
  const agents = {};
  function loadFileAgents() {
    for (const id of ids) agents[id] = {
      id, model: { providerID: 'host', id: 'default' },
      system: agentSystem(agentDir(root), id),
      permissions: [{ action: 'question', resource: '*', effect: 'allow' }],
    };
  }
  const snapshotAgents = () => structuredClone(agents);
  const hooks = {};
  let reapplied;
  const didReapply = new Promise(resolve => { reapplied = resolve; });
  let initial;
  loadFileAgents();
  const cleanup = await plugin.setup({
    location: { directory, project: { directory } },
    agent: { async transform(apply) {
      await apply({ list: () => Object.values(agents), update: (id, edit) => edit(agents[id]) });
      if (initial) reapplied();
      else initial = snapshotAgents();
      return { dispose() {} };
    } },
    tool: { hook() {}, transform() {} },
    rpc: { async register() { return { events: { async emit() {} } }; } },
    session: { hook(name, handler) { hooks[name] = handler; } },
    event: { async *subscribe() {
      loadFileAgents();
      yield { type: 'agent.updated' };
    } },
  });
  try {
    await didReapply;
    const toolsets = {};
    for (const id of ids) {
      const tools = { read: {}, bash: {}, [inspect]: {} };
      await hooks.context({ agent: id, tools });
      toolsets[id] = Object.keys(tools);
    }
    return { initial, updated: snapshotAgents(), toolsets };
  } finally {
    await cleanup();
  }
}

async function runWorker(operation, { flag, request, invalid = false, advance = false }) {
  const root = process.cwd();
  const configRoot = join(root, 'config', 'opencode');
  const directory = join(root, 'workspace');
  const packageRoot = packageDir(root);
  const moduleFromPackage = name => import(pathToFileURL(join(packageRoot, 'dist', `${name}.js`)).href);
  const setup = await moduleFromPackage('setup');
  if (operation === 'install') return setup.initProject(configRoot);

  const { saveGlobalSettings, loadGlobalSettings } = await moduleFromPackage('config/global-settings');
  if (invalid) {
    fs.writeFileSync(join(configRoot, 'mdd', 'mdd.config.json'), JSON.stringify(settings(flag)));
  } else {
    saveGlobalSettings(settings(flag));
    assert.deepEqual(loadGlobalSettings(), settings(flag));
  }

  if (operation === 'observe') {
    const { default: plugin } = await import(pathToFileURL(setup.installedPlugin(configRoot)).href);
    return observeInstalled(plugin, root);
  }
  assert.equal(operation, 'enter');
  const submissions = [];
  let confirmations = 0;
  let restores = 0;
  const result = await enterFixture({
    directory, packageRoot, coordinatorSystem: classicSystem(root), request,
    confirm: () => { confirmations++; return true; },
    restore: () => { restores++; },
    submit: turn => {
      submissions.push(turn);
      if (advance) fs.appendFileSync(turn.runPath, '- Coordinator advanced the same run.\n');
      return turn.agent;
    },
  });
  return { result, submissions, confirmations, restores };
}

if (process.argv[2] === '--package-worker') {
  console.log(JSON.stringify(await runWorker(process.argv[3], JSON.parse(process.argv[4]))));
} else {
  let sandbox;
  let candidate;
  before(() => {
    sandbox = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'mdd-free-package-'));
    // Reuse locally provisioned dependencies, but resolve them from the isolated tree.
    fs.cpSync(join(checkout, 'node_modules'), join(sandbox, 'node_modules'), { recursive: true });
    candidate = stage(sandbox, 'candidate', checkout);
  });
  after(() => { if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true }); });

  test('packaged Free selection follows saved configuration, never prompt text or broken policy', () => {
    const asset = join(packageDir(candidate), freeAsset);
    const assetBytes = fs.readFileSync(asset);
    const policy = packagedFree(candidate);
    assert.match(policy, /^# MDD Free coordinator\b/);
    assert.equal(policy.match(/^# Shared coordinator safeguards$/gm)?.length, 1);
    assert.doesNotMatch(policy, /# MDD workflow contract|mdd:include/);
    assert.ok(Buffer.byteLength(policy) <= 32 * 1024);
    assert.equal(fs.existsSync(join(candidate, 'config', 'opencode', 'experimental')), false);
    const installed = snapshot(agentDir(candidate));
    const classic = classicSystem(candidate) + preferences;
    const request = { kind: 'new', prompt };
    const enter = options => worker(sandbox, candidate, 'enter', { request, ...options });
    const observe = flag => worker(sandbox, candidate, 'observe', { flag }).value;
    function submitted({ value }, workflow, system) {
      assert.deepEqual(value.result, { state: 'submitted', result: coordinator });
      assert.equal(value.submissions.length, 1);
      assert.deepEqual(value.submissions[0], { agent: coordinator, workflow, system, kind: 'new', prompt });
    }
    submitted(enter({}), 'classic', classic);
    const off = observe(false);
    assert.deepEqual(observe(undefined), off);
    assert.equal(off.initial[coordinator].system, classic);
    assert.deepEqual(off.initial, off.updated);
    const on = observe(true);
    assert.deepEqual(on, {
      ...off,
      initial: { ...off.initial, [coordinator]: { ...off.initial[coordinator], system: policy + preferences } },
      updated: { ...off.updated, [coordinator]: { ...off.updated[coordinator], system: policy + preferences } },
    });
    assert.deepEqual(on.initial, on.updated);
    assert.equal(on.updated[coordinator].system.match(/^MDD preferences: /gm)?.length, 1);
    assert.deepEqual(on.updated[coordinator].model, { providerID: 'fixture', id: 'coordinator' });
    assert.deepEqual(on.updated['mdd-explore'].model, { providerID: 'fixture', id: 'explore' });
    assert.deepEqual(on.toolsets[judge], [inspect]);
    assert.deepEqual(on.toolsets[coordinator], ['read', 'bash', inspect]);
    submitted(enter({ flag: true }), 'free', policy + preferences);
    submitted(enter({ flag: false }), 'classic', classic);
    assert.deepEqual(observe(false), off);

    const invalid = enter({ flag: 'true', invalid: true });
    assert.match(invalid.stderr, /freeMode must be true or false/);
    assert.equal(invalid.value.result.state, 'submitted');
    assert.equal(invalid.value.submissions.length, 1);
    assert.equal(invalid.value.submissions[0].workflow, 'classic');
    assert.equal(invalid.value.submissions[0].system, classicSystem(candidate));

    fs.unlinkSync(asset);
    try {
      submitted(enter({ flag: false }), 'classic', classic);
      const broken = enter({ flag: true });
      assert.equal(broken.value.result.state, 'stopped');
      assert.match(broken.value.result.message, /Free.*free-coordinator\.md.*ENOENT/);
      assert.match(broken.stderr, /Free.*free-coordinator\.md/);
      assert.deepEqual(broken.value.submissions, []);
      assert.deepEqual(snapshot(agentDir(candidate)), installed);
      assert.deepEqual(fs.readdirSync(join(candidate, 'workspace')), []);
    } finally {
      fs.writeFileSync(asset, assetBytes);
    }
  });

  test('packaged resume stops both mismatches and reaches the same run on matching restart', () => {
    const directory = join(candidate, 'workspace');
    const runs = join(directory, '.mdd', 'runs');
    fs.writeFileSync(join(directory, 'project.txt'), 'unchanged fixture source\n');
    for (const [id, marker, selected] of [
      ['20261211-classic-fixture', 'level: high', false],
      ['20261211-free-fixture', 'workflow: free', true],
    ]) {
      const runPath = join(runs, `${id}.md`);
      fs.mkdirSync(join(runs, id), { recursive: true });
      fs.writeFileSync(join(runs, id, 'evidence.md'), 'Pending integration; prior check stale.\n');
      const original = `---\nid: ${id}\nstatus: active\nmode: automatic\n${marker}\n---\n\n## Log\n- Owner: worker-a; session: fixture-session; verification: stale.\n`;
      fs.writeFileSync(runPath, original);
      const before = snapshot(directory);
      const beforeEntries = entries(directory);
      const request = { kind: 'resume', id };
      const refused = worker(sandbox, candidate, 'enter', { flag: !selected, request }).value;
      assert.equal(refused.result.state, 'stopped');
      assert.ok(refused.result.message.includes(id), refused.result.message);
      assert.match(refused.result.message, selected ? /freeMode en true.*reinici/ : /freeMode.*false.*reinici/);
      assert.deepEqual(refused.submissions, []);
      assert.equal(refused.confirmations, 0);
      assert.equal(refused.restores, 0);
      assert.deepEqual(snapshot(directory), before);
      assert.deepEqual(entries(directory), beforeEntries);
      const matched = worker(sandbox, candidate, 'enter', { flag: selected, request, advance: true }).value;
      assert.deepEqual(matched.result, { state: 'submitted', result: coordinator });
      assert.equal(matched.confirmations, 1);
      assert.equal(matched.restores, 0);
      assert.equal(matched.submissions.length, 1);
      const { system, ...turn } = matched.submissions[0];
      assert.deepEqual(turn, { agent: coordinator, workflow: selected ? 'free' : 'classic', kind: 'resume', id, runPath });
      assert.equal(system, (selected ? packagedFree(candidate) : classicSystem(candidate)) + preferences);
      const advanced = Buffer.from(`${original}- Coordinator advanced the same run.\n`);
      assert.deepEqual(snapshot(directory), before.map(([path, bytes]) =>
        [path, join(directory, path) === runPath ? advanced : bytes]));
      assert.deepEqual(entries(directory), beforeEntries);
    }
  });

  test('classic preserves pre-Free inventory, unchanged agents, permissions and non-prompt policy', {
    skip: !baselineRoot && 'Set MDD_FREE_BASELINE_ROOT to the separately built pinned baseline',
  }, () => {
    const baseline = stage(sandbox, 'baseline', resolve(baselineRoot));
    assert.equal(fs.existsSync(join(packageDir(baseline), freeAsset)), false, 'expected the pre-Free package');
    const installed = snapshot(agentDir(baseline));
    assert.ok(installed.length > 0);
    const current = new Map(snapshot(agentDir(candidate)));
    assert.deepEqual([...current.keys()], installed.map(([path]) => path));
    const revised = /^mdd-(orchestrator|apply|explore|plan|propose|risk|security|spec|tasks|verify)\.md$/;
    const descriptionChanged = /^mdd-(plan|risk|tasks|verify)\.md$/;
    for (const [path, bytes] of installed) {
      if (!revised.test(path)) {
        assert.deepEqual(current.get(path), bytes, path);
        continue;
      }
      const actual = current.get(path).toString('utf8');
      assert.equal(actual, installedAsset(checkout, `assets/opencode/agents/${path}`).content);
      const header = text => {
        const front = /^---\n[\s\S]*?\n---\n\n/.exec(text)?.[0];
        assert.ok(front, path);
        return descriptionChanged.test(path) ? front.replace(/^description: .*$/m, 'description:') : front;
      };
      assert.equal(header(actual), header(bytes.toString('utf8')), path);
    }
    const expected = worker(sandbox, baseline, 'observe').value;
    assert.equal(expected.initial[coordinator].system, classicSystem(baseline) + preferences);
    assert.deepEqual(expected.initial, expected.updated);
    for (const state of [expected.initial, expected.updated]) {
      state[coordinator].system = classicSystem(candidate) + preferences;
      state['mdd-explore'].system = agentSystem(agentDir(candidate), 'mdd-explore');
    }
    for (const flag of [undefined, false]) {
      assert.deepEqual(worker(sandbox, candidate, 'observe', { flag }).value, expected);
    }
  });
}
