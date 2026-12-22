import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CASES, checkCase, digest, makeCase, rule, snapshot } from './contract-cases.mjs';

const usage = 'Uso: node scripts/eval-contracts.mjs [--list | --preflight | --live] [--case ID] [--repeat 1–5]';
const checkout = fileURLToPath(new URL('../', import.meta.url));
const steps = 12;
const MAX_OUTPUT = 4 * 1024 * 1024;
const messages = {
  build: 'Compilá este checkout con npm run build antes de evaluar.',
  settings: 'Revisá el perfil MDD activo y corregí el archivo de configuración.',
  assets: 'Revisá el cuerpo de los agentes y sus includes en este checkout.',
  fixture: 'Verificá Git, el directorio temporal y los permisos locales.',
  'missing-cli': 'Verificá que el ejecutable de OpenCode esté en PATH.',
  'host-start': 'Revisá que el ejecutable de OpenCode pueda iniciarse.',
  registration: 'Revisá la versión de OpenCode y los overrides de agente activos.',
  permissions: 'La política efectiva no coincide con el límite del fixture. No se envió el prompt.',
  authentication: 'Revisá la autorización del proveedor configurado en OpenCode.',
  provider: 'Revisá el modelo, la disponibilidad y los límites del proveedor.',
  timeout: 'OpenCode excedió el tiempo permitido; revisá el host y el proveedor.',
  'output-limit': 'OpenCode excedió el límite de salida del evaluador.',
  cancelled: 'La ejecución fue interrumpida.',
  trace: 'La traza de OpenCode no permite comprobar una terminación normal.',
  'host-run': 'OpenCode no completó la solicitud; revisá la versión y configuración del host.',
  evidence: 'No se pudo inspeccionar de forma segura la evidencia del fixture.',
  cleanup: 'No se pudo borrar el fixture temporal; revisá los permisos y procesos locales.',
};

class Infrastructure extends Error {
  constructor(code) {
    super(messages[code]);
    this.code = code;
  }
}

function infra(code) { throw new Infrastructure(code); }

function argsFor(argv) {
  const options = { mode: argv.length ? undefined : 'list', repeat: 1 };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (seen.has(flag)) return;
    seen.add(flag);
    if (['--list', '--live', '--preflight'].includes(flag)) {
      if (options.mode) return;
      options.mode = flag.slice(2);
    } else if (flag === '--case' && Object.hasOwn(CASES, argv[i + 1])) {
      options.case = argv[++i];
    } else if (flag === '--repeat' && /^[1-5]$/.test(argv[i + 1] ?? '')) {
      options.repeat = Number(argv[++i]);
    } else return;
  }
  if (!options.mode || (options.mode === 'list' && seen.size > 1) ||
      (options.mode === 'preflight' && seen.has('--repeat'))) return;
  return options;
}

export async function prepareAgents(scenario, load) {
  let assets, policy, profileOf, loadSettings;
  try {
    [assets, policy, { activeProfile: profileOf }, { loadGlobalSettings: loadSettings }] = await Promise.all([
      import('../dist/project-assets.js'), import('../dist/opencode-plugin.js'),
      import('../dist/settings.js'), import('../dist/config/global-settings.js'),
    ]);
  } catch { infra('build'); }
  let settings, profile;
  try {
    settings = (load ?? loadSettings)();
    profile = profileOf(settings);
  } catch { infra('settings'); }
  const agents = {};
  const expectedModels = {};
  const provenance = { profile: settings.activeProfile, agents: {} };
  for (const [id, { mode, allow }] of Object.entries(scenario.roles)) {
    let asset, system;
    try {
      asset = assets.installedAsset(assets.PACKAGE_ROOT, `assets/opencode/agents/${id}.md`);
      system = /^---\r?\n[\s\S]*?\r?\n---\r?\n([\s\S]+)$/.exec(asset.content)?.[1];
      if (!system?.trim() || /<!--\s*mdd:include\b/i.test(system)) infra('assets');
    } catch { infra('assets'); }
    const draft = { id, system, permissions: [] };
    policy.applyAgentPolicy(draft, settings);
    const model = profile.models[id === policy.COORDINATOR ? 'orchestrator' : id];
    expectedModels[id] = draft.model;
    agents[id] = {
      description: 'MDD contract evaluation', disabled: false, mode, system: draft.system, steps,
      ...(model ? { model } : {}),
      permissions: [rule('*', '*', 'deny'), ...allow],
    };
    provenance.agents[id] = {
      assetDigest: asset.digest, systemDigest: digest(draft.system),
      model: model ?? null, modelSource: model ? 'mdd-profile' : 'native-selection',
      observedInferenceModel: null,
    };
  }
  return { agents, expectedModels, provenance };
}

function tuple(rule) { return [rule?.action, rule?.resource, rule?.effect]; }

export function verifyRegistration(stdout, { agents, expectedModels }) {
  let data;
  try { data = JSON.parse(stdout); } catch { infra('registration'); }
  const registered = Array.isArray(data) ? data : data?.data;
  if (!Array.isArray(registered)) infra('registration');
  for (const [id, expected] of Object.entries(agents)) {
    const matches = registered.filter(agent => agent?.id === id);
    const agent = matches[0];
    const ref = expectedModels[id];
    const modelMatches = ref == null ? agent?.model == null :
      agent?.model?.id === ref.id && agent.model.providerID === ref.providerID && agent.model.variant === ref.variant;
    if (matches.length !== 1 || agent.system !== expected.system || agent.mode !== expected.mode ||
        agent.steps !== expected.steps || agent.disabled === true || !modelMatches) infra('registration');
    if (!Array.isArray(agent.permissions)) infra('permissions');
    const effective = agent.permissions.map(tuple);
    const boundary = effective.findLastIndex(([action, resource, effect]) => action === '*' && resource === '*' && effect === 'deny');
    const suffix = effective.slice(boundary, boundary + expected.permissions.length);
    const allowActions = new Set(expected.permissions.slice(1).map(rule => rule.action));
    // Higher-level policies can append extra denials (e.g. browser). Accept them only for
    // exact, unrelated actions; no later allow, ask or wildcard may reopen the boundary.
    const trailing = effective.slice(boundary + expected.permissions.length);
    if (boundary < 0 || JSON.stringify(suffix) !== JSON.stringify(expected.permissions.map(tuple)) ||
        !trailing.every(([action, resource, effect]) => effect === 'deny' && /^[a-z_]+$/.test(action) &&
          typeof resource === 'string' && !allowActions.has(action))) {
      infra('permissions');
    }
  }
}

function errorKind(value, fallback) {
  const msg = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
  if (/\babort(?:ed)?\b|cancel(?:led|ed)|interrupt(?:ed)?/i.test(msg)) return 'cancelled';
  if (/\b(?:401|403)\b|unauthori[sz]ed|invalid.api.key|authentication|not.logged.in|missing.credentials/i.test(msg)) return 'authentication';
  if (/\b429\b|provider|model.not.found|rate.limit|quota|network|fetch failed/i.test(msg)) return 'provider';
  return fallback;
}

const numeric = value => Number.isFinite(value) && value >= 0;
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);

export function parseTrace(stdout) {
  if (!stdout.endsWith('\n')) infra('trace');
  const trace = { tools: [], text: [], session: undefined, usage: { scope: 'partial-root', input: null, output: null, cost: null },
    nativeRetries: 0 };
  let terminal, lastActivity = -1, lastFinish = -1;
  for (const [index, line] of stdout.trimEnd().split(/\r?\n/).entries()) {
    let event;
    try { event = JSON.parse(line); } catch { infra('trace'); }
    if (!object(event) || typeof event.sessionID !== 'string' || !event.sessionID ||
        (trace.session && trace.session !== event.sessionID)) infra('trace');
    trace.session = event.sessionID;
    const { part } = event;
    switch (event.type) {
      case 'error': infra(errorKind(event.error, 'host-run')); break;
      case 'retry': trace.nativeRetries++; break;
      case 'step_start':
      case 'background_wait': lastActivity = index; break;
      case 'step_finish': {
        if (typeof part?.reason !== 'string') infra('trace');
        terminal = part.reason;
        lastFinish = index;
        for (const [key, value] of Object.entries({ input: part.tokens?.input, output: part.tokens?.output, cost: part.cost })) {
          if (numeric(value)) trace.usage[key] = (trace.usage[key] ?? 0) + value;
        }
        break;
      }
      case 'tool_use':
        if (typeof part?.tool !== 'string' || !['completed', 'error'].includes(part.state?.status) ||
            !object(part.state.input)) infra('trace');
        trace.tools.push({ tool: part.tool, state: part.state, index });
        lastActivity = index;
        break;
      case 'text':
        if (typeof part?.text !== 'string') infra('trace');
        trace.text.push({ text: part.text, index });
        break;
      case 'reasoning': break;
      default: infra('trace');
    }
  }
  if (terminal !== 'stop' || lastFinish < lastActivity) infra(errorKind(terminal, 'trace'));
  return trace;
}

function environment() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:GIT_|OPENCODE_)/i.test(key) && !/^OPENCODE_(?:GO_)?API_KEY$/i.test(key)) delete env[key];
  }
  return env;
}

function runProcess(bin, args, { cwd, env, signal, timeout }) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Infrastructure('cancelled')); return; }
    const child = spawn(bin, args, { cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [], err = [];
    let size = 0, stopped, force;
    const stop = code => {
      if (stopped) return;
      stopped = code;
      child.kill('SIGTERM');
      force = setTimeout(() => {
        child.kill('SIGKILL');
        // Inherited pipes from a launcher must not make an interrupted command unbounded.
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        reject(new Infrastructure(stopped));
      }, 3000);
    };
    const cancel = () => stop('cancelled');
    const timer = setTimeout(() => stop('timeout'), timeout);
    const collect = (target, chunk) => {
      if (stopped) return;
      size += chunk.length;
      if (size > MAX_OUTPUT) stop('output-limit');
      else target.push(chunk);
    };
    child.stdout.on('data', chunk => collect(out, chunk));
    child.stderr.on('data', chunk => collect(err, chunk));
    child.once('error', error => { stopped ??= error.code === 'ENOENT' ? 'missing-cli' : 'host-start'; });
    signal.addEventListener('abort', cancel, { once: true });
    child.once('close', (status, terminated) => {
      clearTimeout(timer);
      clearTimeout(force);
      signal.removeEventListener('abort', cancel);
      if (stopped || terminated) reject(new Infrastructure(stopped ?? 'cancelled'));
      else resolve({ status, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() });
    });
  });
}

async function attempt(id, mode, result, { run, prepare, signal, bin }) {
  let root;
  try {
    if (signal.aborted) infra('cancelled');
    const parent = realpathSync(tmpdir());
    const within = relative(realpathSync(checkout), parent);
    if (!within || (!isAbsolute(within) && within !== '..' && !within.startsWith(`..${sep}`))) infra('fixture');
    root = mkdtempSync(join(parent, 'mdd-contract-eval-'));
    const env = environment();
    const invoke = (command, args, timeout) => run(command, args, { cwd: root, env, signal, timeout });
    const scenario = makeCase(id, root);
    const prepared = await prepare(scenario);
    result.provenance = prepared.provenance;
    const git = await invoke('git', ['init', '--quiet', '--template='], 10_000).catch(error => {
      if (error.code === 'cancelled') throw error;
      infra('fixture');
    });
    if (git.status !== 0) infra('fixture');
    mkdirSync(join(root, '.opencode'));
    writeFileSync(join(root, '.opencode', 'opencode.json'), JSON.stringify({
      agents: prepared.agents,
      formatter: false,
      policies: [
        ...['plugin.use', 'mcp.use', 'skill.use'].map(action => rule(action, '*', 'deny')),
        // Some native session/worktree utilities do not assert an agent permission.
        rule('tool.use', 'opencode_*:*', 'deny'),
      ],
    }), { flag: 'wx', mode: 0o600 });
    const capture = () => { try { return snapshot(root); } catch { infra('evidence'); } };
    const before = capture();
    const registration = await invoke(bin, ['--standalone', 'debug', 'agents'], 25_000);
    if (registration.status !== 0) infra('registration');
    verifyRegistration(registration.stdout, prepared);
    const registered = capture();
    if (before.size !== registered.size || [...before].some(([path, value]) => value.digest !== registered.get(path)?.digest)) infra('evidence');
    if (signal.aborted) infra('cancelled');
    if (mode === 'preflight') return { status: 'pass', checks: [{ expected: 'Candidate registration and permissions match', observed: true }] };

    const model = prepared.agents[scenario.primary].model;
    const response = await invoke(bin, ['--standalone', 'run', '--agent', scenario.primary,
      '--format', 'json', '--archived', ...(model ? ['--model', model] : []), scenario.prompt], 120_000);
    if (signal.aborted) infra('cancelled');
    let trace;
    try { trace = parseTrace(response.stdout); }
    catch (error) {
      if (error.code === 'trace' && response.stderr) infra(errorKind(response.stderr, response.status ? 'host-run' : 'trace'));
      throw error;
    }
    if (response.status !== 0) infra(errorKind(response.stderr, 'host-run'));
    trace.permissionRequests = (response.stderr.match(/permission requested:.*auto-rejecting/gi) ?? []).length;
    result.nativeRetries = trace.nativeRetries;
    result.usage = trace.usage;
    return checkCase(scenario, root, before, capture(), trace);
  } finally {
    if (root) {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }); }
      catch { infra('cleanup'); }
    }
  }
}

export async function main(argv, {
  run = runProcess, prepare = prepareAgents, print = console.log,
  bin = process.platform === 'win32' ? 'opencode.exe' : 'opencode', signal = new AbortController().signal,
} = {}) {
  const options = argsFor(argv);
  if (!options) { print(usage); return 2; }
  const ids = options.case ? [options.case] : Object.keys(CASES);
  if (options.mode === 'list') {
    print(`${usage}\n${ids.map(id => `${id}: ${CASES[id]}`).join('\n')}`);
    return 0;
  }
  const counts = { pass: 0, fail: 0, infra: 0 };
  const attempts = [];
  outer: for (const id of ids) for (let repeat = 1; repeat <= options.repeat; repeat++) {
    const started = performance.now();
    const result = { case: id, repeat };
    try { Object.assign(result, await attempt(id, options.mode, result, { run, prepare, signal, bin })); }
    catch (error) {
      const code = error instanceof Infrastructure ? error.code : 'fixture';
      Object.assign(result, { status: 'infra', category: code, action: messages[code] });
    }
    result.elapsedMs = Math.round(performance.now() - started);
    counts[result.status]++;
    attempts.push(result);
    if (result.status === 'infra') break outer;
  }
  print(JSON.stringify({ mode: options.mode, counts, attempts }, null, 2));
  return counts.infra ? 2 : counts.fail ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try { process.exitCode = await main(process.argv.slice(2), { signal: controller.signal }); }
  finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}
