// Manual prompt capture and single-child smoke control. Not for the ordinary test runner.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { childPrompt, startProvider } from './free-provider.mjs';

const pin = '860f7170dc786f96d56538b6983da4fd1c5b52bece8e2ecc302a5fd94760d3c6';
const hash = async path => createHash('sha256').update(await readFile(path)).digest('hex');
const url = path => pathToFileURL(path).href;
const model = 'fixture/fixture';
const coordinator = 'mdd-orchestrator';
const abort = new AbortController();
const fail = error => abort.abort(error);
let seq = 0;
const record = (event, data = {}) => console.log(JSON.stringify({ seq: ++seq, event, ...data }));

async function pathsArePrivate(root) {
  for (let dir = root; ; dir = dirname(dir)) {
    for (const name of ['.git', '.opencode', 'opencode.json', 'opencode.jsonc', 'AGENTS.md']) {
      const found = await lstat(join(dir, name)).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      assert(!found, `Unexpected workspace ancestor configuration: ${name}`);
    }
    if (dir === dirname(dir)) break;
  }
}

function childCall(tools) {
  const tool = tools?.find(t => t.type === 'function' && t.function?.name === 'subagent');
  const properties = tool?.function.parameters?.properties;
  assert(properties?.agent && properties.prompt && properties.description, 'Missing expected native tool schema');
  record('native-tool-schema', { schema: tool.function.parameters });
  return {
    index: 0, id: 'call_mdd_child', type: 'function',
    function: {
      name: 'subagent',
      arguments: JSON.stringify({ agent: 'general', prompt: childPrompt, description: childPrompt }),
    },
  };
}

async function main() {
  assert.deepEqual(process.argv.slice(2), ['--control'], 'Only --control is implemented');
  assert(process.platform === 'win32', 'The pinned native target is Windows');
  assert(process.env.MDD_FREE_NATIVE_SUPERVISOR === 'stdio-v1' && !process.stdin.isTTY,
    'Offline isolation unavailable: a verified disposable Windows supervisor (stdio-v1) is required');
  assert(Object.values(networkInterfaces()).flat().every(a => a.internal),
    'Offline isolation refused: non-loopback interfaces are present');

  // The trusted guest supervisor must independently verify its isolation, keep stdin open
  // and kill/wait the whole tree on controller death. The handshake alone is not containment.
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let root, provider, host, exited;
  const signal = name => fail(new Error(`Interrupted: ${name}`));
  const sigint = () => signal('SIGINT');
  const sigterm = () => signal('SIGTERM');
  process.once('SIGINT', sigint);
  process.once('SIGTERM', sigterm);
  const deadline = setTimeout(() => fail(new Error('Control deadline expired; native behavior inconclusive')), 90_000);
  const changes = new EventTarget();
  const wake = () => changes.dispatchEvent(new Event('change'));
  abort.signal.addEventListener('abort', wake, { once: true });
  function until(test) {
    return new Promise((resolve, reject) => {
      function check() {
        try {
          abort.signal.throwIfAborted();
          const value = test();
          if (!value) return;
          changes.removeEventListener('change', check);
          resolve(value);
        } catch (error) {
          changes.removeEventListener('change', check);
          reject(error);
        }
      }
      changes.addEventListener('change', check);
      check();
    });
  }
  try {
    let lease;
    input.on('close', () => fail(new Error('Offline supervisor disconnected')));
    input.on('line', line => {
      try {
        assert(!lease && line.length < 8192, 'Unexpected supervisor message or isolation violation');
        lease = JSON.parse(line);
        wake();
      } catch (error) { fail(error); }
    });
    const { evidence, scratch, exe, packageRoot, variant, port } = await until(() => lease);
    assert(evidence && ['loopbackOnlyRoutes', 'noSharesOrUserState', 'monitoredEgress',
      'killAndWaitTreeOnExit', 'stagedTrustedInputs', 'reservedLoopbackPort']
      .every(key => evidence[key] === true), 'Supervisor isolation evidence is incomplete');
    assert(typeof evidence.reference === 'string' && /^[\w.-]{1,100}$/.test(evidence.reference),
      'Supervisor must supply a reference to independently retained evidence');
    for (const path of [scratch, exe, packageRoot]) {
      assert(typeof path === 'string' && isAbsolute(path) && !path.startsWith('\\\\') &&
        (await realpath(path)).toLowerCase() === path.toLowerCase(), 'Expected canonical local staging paths');
    }
    assert(['baseline', 'absent', 'false', 'true'].includes(variant), 'Invalid fixture variant');
    assert(Number.isInteger(port) && port > 1023 && port <= 65535, 'Expected a private host port');
    assert.equal(await hash(exe), pin, 'Pinned executable hash mismatch');
    await pathsArePrivate(scratch);
    const packageInfo = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
    const sdk = JSON.parse(await readFile(join(packageRoot, 'node_modules', '@opencode', 'plugin', 'package.json'), 'utf8'));
    assert.equal(packageInfo.name, 'my-driven-development');
    assert.equal(sdk.version, '2.0.22');
    const pluginPath = join(packageRoot, 'dist', 'opencode-plugin.js');
    const pluginHash = await hash(pluginPath);
    const { installedAsset } = await import(url(join(packageRoot, 'dist', 'project-assets.js')));
    record('preflight', { evidence: evidence.reference, variant, exe, sha256: pin, pluginHash,
      packageVersion: packageInfo.version, sdkVersion: sdk.version, platform: process.platform });

    const env = {};
    assert(process.env.SystemRoot && isAbsolute(process.env.SystemRoot), 'Missing guest SystemRoot');
    env.SystemRoot = process.env.SystemRoot;
    root = await mkdtemp(join(scratch, 'mdd-native-'));
    const cwd = join(root, 'workspace');
    await mkdir(cwd);
    for (const [dir, names] of Object.entries({
      home: ['HOME', 'USERPROFILE'], config: ['XDG_CONFIG_HOME'], data: ['XDG_DATA_HOME'],
      state: ['XDG_STATE_HOME'], cache: ['XDG_CACHE_HOME'], runtime: ['XDG_RUNTIME_DIR'],
      temp: ['TEMP', 'TMP', 'TMPDIR'], app: ['APPDATA'], local: ['LOCALAPPDATA'],
    })) {
      const path = join(root, dir);
      await mkdir(path);
      for (const name of names) env[name] = path;
    }
    env.OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS = 'true';
    env.OPENCODE_DISABLE_AUTOUPDATE = 'true';
    const configRoot = join(env.XDG_CONFIG_HOME, 'opencode');
    await mkdir(join(configRoot, 'mdd'), { recursive: true });
    await mkdir(join(configRoot, 'agents'));
    const asset = installedAsset(packageRoot, `assets/opencode/agents/${coordinator}.md`);
    await writeFile(join(configRoot, 'agents', `${coordinator}.md`), asset.content, { flag: 'wx' });
    const profile = { models: {}, answers: { mode: 'automatic', summary: 'detailed' } };
    if (variant === 'true' || variant === 'false') profile.freeMode = variant === 'true';
    await writeFile(join(configRoot, 'mdd', 'mdd.config.json'),
      JSON.stringify({ version: 1, activeProfile: 'fixture', profiles: { fixture: profile } }), { flag: 'wx' });

    const nonce = randomUUID();
    let parent, stage = 0, ready = false, complete = false;
    let before, after;
    function observe({ type, ...data }) {
      record(type, data);
      if (type === 'observer-ready') {
        assert(!ready && data.plugin === 'mdd' && data.version === packageInfo.version,
          'Unexpected MDD plugin registration');
        ready = true;
      }
      if (type === 'execute.before' || type === 'execute.after') {
        assert(data.prompt === childPrompt && data.parent === parent && data.agent === coordinator, 'Unexpected native dispatch');
        if (type === 'execute.before') {
          assert(!before, 'Duplicate native dispatch start');
          before = data;
        } else {
          assert(!after && data.status === 'completed', 'Duplicate or failed native dispatch result');
          after = data;
        }
      }
      wake();
    }
    let loadSession;
    async function correlateChild() {
      const id = await until(() => before && after && provider.heldChild);
      assert.equal(before.id, after.id, 'Native call ID did not correlate');
      if (after.child !== undefined) assert.equal(after.child, id, 'Native return named another child');
      assert.notEqual(id, parent, 'Parent and child sessions are not distinct');
      assert.equal((await loadSession(id)).parentID, parent, 'Native child parentage differs');
      assert.equal(provider.heldChild, id, 'Child no longer held');
      record('correlated-held', { parent, child: id });
    }
    provider = await startProvider({
      nonce, fail, observe,
      record(type, data) { record(type, data); wake(); },
      async next(sessionID, tools) {
        assert.equal(sessionID, parent, 'Unexpected primary session');
        switch (stage++) {
          case 0: return [childCall(tools)];
          case 1:
            await correlateChild();
            complete = true;
            wake();
            return [];
          default: throw new Error('Unexpected parent continuation');
        }
      },
    });
    assert.equal(await (await fetch(`${provider.url}/check`, {
      redirect: 'error', signal: abort.signal,
    })).text(), nonce, 'Private loopback self-test failed');
    record('loopback-self-test', { address: provider.url });
    const observerURL = new URL('./free-observer.mjs', import.meta.url).href;
    const loader = join(configRoot, 'fixture-observer.mjs');
    await writeFile(loader, `import plugin from ${JSON.stringify(url(pluginPath))};
import { observer } from ${JSON.stringify(observerURL)};
export default observer({ ...${JSON.stringify({ url: provider.url, nonce, version: packageInfo.version })}, plugin });
`, { flag: 'wx' });
    const config = {
      plugins: [url(loader)], model, small_model: model, default_agent: coordinator,
      providers: { fixture: {
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: `${provider.url}/v1` },
        models: { fixture: { capabilities: { tools: true } } },
      } },
      agents: { general: { model } },
      permissions: [
        { action: '*', resource: '*', effect: 'deny' },
        { action: 'subagent', resource: 'general', effect: 'allow' },
      ],
      mcp: {}, formatter: false, lsp: false,
    };
    await writeFile(join(cwd, 'opencode.json'), JSON.stringify(config), { flag: 'wx' });
    const argv = ['serve', '--hostname', '127.0.0.1', '--port', String(port)];
    record('host-command', { exe, argv, cwd, config, profile,
      backgroundSubagents: env.OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS });
    abort.signal.throwIfAborted();
    host = spawn(exe, argv, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    exited = new Promise(resolve => {
      host.once('error', error => { fail(error); resolve(); });
      host.once('close', (code, signal) => {
        record('host-exit', { code, signal });
        fail(new Error('Private host exited'));
        resolve();
      });
    });
    // Never query a pre-existing service: require this subprocess to announce the expected address.
    const address = `http://127.0.0.1:${port}`;
    const lines = createInterface({ input: host.stdout });
    let announced = false;
    lines.on('line', line => {
      if (line.endsWith(address)) { announced = true; wake(); }
    });
    host.stderr.resume(); // Do not export arbitrary host output.
    await until(() => announced);
    async function request(path, body) {
      const response = await fetch(address + path, {
        redirect: 'error', signal: AbortSignal.any([abort.signal, AbortSignal.timeout(12_000)]),
        ...(body === undefined ? {} : {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        }),
      });
      assert(response.ok, `${path} returned HTTP ${response.status}`);
      return response.json();
    }
    const schema = await request('/openapi.json');
    const routes = [
      ['/api/info', 'get'], ['/api/config', 'get'], ['/api/agent', 'get'], ['/api/plugin', 'get'],
      ['/api/session', 'post'], ['/api/session/{sessionID}', 'get'], ['/api/session/{sessionID}/prompt', 'post'],
    ];
    assert(routes.every(([path, method]) => schema.paths?.[path]?.[method]), 'Pinned host did not advertise expected API');
    record('host-schema', { version: schema.info?.version,
      routes: routes.map(([path, method]) => ({ path, method, operation: schema.paths[path][method] })) });
    const info = await request('/api/info');
    const effective = await request('/api/config');
    assert.deepEqual(Object.keys(effective.providers ?? {}), ['fixture'], 'Unexpected effective provider configuration');
    assert.equal(effective.providers.fixture.settings?.baseURL, `${provider.url}/v1`);
    assert.deepEqual(effective.plugins, config.plugins, 'Unexpected effective plugin configuration');
    assert.deepEqual(Object.keys(effective.mcp ?? {}), [], 'Unexpected MCP configuration');
    assert.equal(effective.model, model);
    assert.equal(effective.small_model, model);
    const agents = await request('/api/agent');
    const plugins = await request('/api/plugin');
    record('host-capabilities', { info, agents: Array.isArray(agents) ? agents.map(a => a.id ?? a.name) : null,
      plugins: Array.isArray(plugins) ? plugins.map(p => p.id) : null });
    assert(Array.isArray(agents) && agents.some(a => (a.id ?? a.name) === coordinator), 'Coordinator missing');
    await until(() => ready);
    loadSession = id => request(`/api/session/${encodeURIComponent(id)}`);
    parent = (await request('/api/session', { title: 'Free prompt fixture', agent: coordinator })).id;
    assert(typeof parent === 'string' && parent.length, 'Missing native parent ID');
    record('parent-submitted', { parent, variant });
    await request(`/api/session/${encodeURIComponent(parent)}/prompt`, { text: 'MDD Free prompt and native child control' });
    // Correlation completes after the native dispatch returns.
    await until(() => complete);
    abort.signal.throwIfAborted();
    assert(provider.heldChild, 'Control lost the child before the final observation');
    record('native-control', { parent, child: provider.heldChild });
  } finally {
    fail(new Error('Fixture closing'));
    try {
      const closed = provider?.close();
      if (host?.pid && host.exitCode === null && host.signalCode === null) host.kill();
      await Promise.all([closed, exited]);
      if (root) await rm(root, { recursive: true, force: true });
      record('controller-cleanup', { providerClosed: !!provider, hostWaited: !!exited, rootRemoved: !!root,
        treeAndListenerRecheck: 'required from external supervisor' });
    } finally {
      clearTimeout(deadline);
      input.close();
      process.stdin.pause();
      process.removeListener('SIGINT', sigint);
      process.removeListener('SIGTERM', sigterm);
    }
  }
}

try {
  await main();
} catch (error) {
  console.error(`Native control refused or inconclusive: ${error.message}`);
  process.exitCode = 1;
}
