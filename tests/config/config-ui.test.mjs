import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { changeProfile, runConfigUI } from '../../dist/config/config-ui.js';
import { createIntegrationsSession } from '../../dist/integrations/integrations-ui.js';
import { defaultSettings, loadSettings, saveSettings, MODEL_ROLES } from '../../dist/settings.js';

const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'mdd-ui-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  process.env.HOME = process.env.USERPROFILE = process.env.XDG_CONFIG_HOME = root;
  const owned = join(root, 'opencode/mdd'); mkdirSync(owned, { recursive: true });
  return owned;
}
function scripted(lines, isTTY = true) {
  const prompts = [];
  const output = [];
  return { prompts, output, io: { isTTY, write: text => output.push(text), read: async prompt => { prompts.push(prompt); return lines.shift(); } } };
}
// Existing shortcuts stay stable; Persona is appended as 9.
const SAVE = '4';
const CANCEL = '5';
// The models menu reads the user's installed catalog; tests inject it for determinism.
const noVariants = () => ({ status: 'unavailable', reason: 'variantes no disponibles en el test' });
const noCatalog = { models: () => ({ status: 'unavailable', reason: 'catálogo no disponible en el test' }), variants: noVariants };
const catalog = (models, variants = {}) => ({ models: () => ({ status: 'ok', models }), variants: () => ({ status: 'ok', variants }) });
const sample = ['openai/gpt-a', 'openai/gpt-b', 'zai/glm-1'];

test('the editor shows the migrated Plan model and saves without a Design role', async t => {
  const root = fixture(t);
  const target = join(root, 'mdd.config.json');
  const input = defaultSettings();
  input.profiles.default.models = { 'mdd-design': 'provider/legacy#high' };
  writeFileSync(target, JSON.stringify(input));
  const script = scripted(['2', ...MODEL_ROLES.map(() => ''), SAVE]);
  assert.equal(await runConfigUI(root, script.io, noCatalog), 'saved');
  assert.match(script.output.join(''), /mdd-plan[^\r\n]*provider\/legacy#high/);
  assert.doesNotMatch(script.output.join(''), /mdd-design/);
  assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')).profiles.default.models, { 'mdd-plan': 'provider/legacy#high' });
});

function assertSpawn(result, started) {
  const token = value => typeof value === 'string' && /^[A-Z_0-9]{1,40}$/.test(value) ? value : null;
  const diagnostic = `config UI elapsedMs=${Math.round(performance.now() - started)} code=${token(result.error?.code)} status=${Number.isInteger(result.status) ? result.status : null} signal=${token(result.signal)}`;
  assert.ok(!result.error && result.signal === null, diagnostic);
}

test('R06: config UI failures report bounded subprocess metadata', () => {
  const result = { status: null, signal: 'SIGTERM', error: Object.assign(new Error('PRIVATE'), { code: 'ETIMEDOUT' }) };
  assert.throws(() => assertSpawn(result, performance.now()), error => {
    assert.match(error.message, /elapsedMs=\d+ code=ETIMEDOUT status=null signal=SIGTERM/);
    assert.doesNotMatch(error.message, /PRIVATE/);
    return true;
  });
});

function invoke(root, ...args) {
  const started = performance.now();
  // Allow child startup under full-suite contention while retaining a finite timeout.
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', timeout: 30000 });
  assertSpawn(result, started);
  return result;
}

test('the main menu preserves 1-8, appends 9 for Persona and inspects integrations only when opened', async t => {
  const root = fixture(t);
  const trap = new Proxy({}, { get: (_, name) => () => assert.fail(`integration engine ${String(name)} must not run on the main menu`) });
  const script = scripted([CANCEL]);
  assert.equal(await runConfigUI(root, script.io, { ...noCatalog, integrations: { engine: trap } }), 'cancelled');
  const text = script.output.join('');
  for (const [index, label] of ['Perfiles', 'Modelos', 'Preferencias', 'Guardar y salir', 'Cancelar', 'Subagentes nativos', 'Contexto', 'Integraciones', 'Persona'].entries()) {
    assert.match(text, new RegExp(`^.\\s${index + 1}\\s{2}${label}`, 'm'), label);
  }
  // Deliberately narrowed: the menu hint for entry 8 now names Engram; telemetry/workers/memory stay retired.
  assert.doesNotMatch(text, /Telemetr|Workers|memoria|certeza/i);
  assert.deepEqual(readdirSync(root), []);
});

test('context edits are sparse, validated and isolated to the selected profile', async t => {
  const root = fixture(t);
  const settings = changeProfile(defaultSettings(), 'create', 'other');
  settings.activeProfile = 'default';
  saveSettings(root, settings);
  const run = async (lines, outcome = 'saved') => {
    const script = scripted(lines);
    assert.equal(await runConfigUI(root, script.io, noCatalog), outcome);
    return script.output.join('');
  };
  const read = () => loadSettings(root).profiles.default.context;
  const off = await run(['7', '2', '1', SAVE]);
  assert.doesNotMatch(off, /Umbral del aviso \(%\)/);
  assert.match(off, /Contexto.*aviso desactivado; punto de control activado/);
  assert.deepEqual(read(), { notice: false });
  const retry = await run(['7', '1', '5', '7', '1', '"70"', '7', '1', '80', '2', SAVE]);
  assert.equal([...retry.matchAll(/! context\.noticeThreshold must be an integer from 10 to 95\./g)].length, 2);
  assert.deepEqual(read(), { noticeThreshold: 80, checkpoint: false });
  const file = join(root, 'mdd.config.json');
  const before = readFileSync(file);
  const cancelled = await run(['7', '1', '85', '1', CANCEL], 'cancelled');
  assert.match(cancelled, /OpenCode compacta cerca del 85%/);
  assert.deepEqual(readFileSync(file), before);
  await run(['7', '1', '-', '1', SAVE]);
  assert.equal(read(), undefined);
  assert.deepEqual(loadSettings(root).profiles.other, settings.profiles.other);
});

test('scripted terminal creates profile, edits every model and both preferences, and saves', async t => {
  const root = fixture(t);
  const script = scripted(['1', '1', 'work', '2', ...MODEL_ROLES.map(() => 'provider/team/model'),
    '3', '2', '1', SAVE]);
  assert.equal(await runConfigUI(root, script.io, noCatalog), 'saved');
  const settings = loadSettings(root);
  assert.equal(settings.activeProfile, 'work');
  assert.deepEqual(settings.profiles.work.models, Object.fromEntries(MODEL_ROLES.map(role => [role, 'provider/team/model'])));
  assert.deepEqual(settings.profiles.work.answers, { mode: 'interactive', summary: 'low' });
  assert.deepEqual(settings.profiles.default, { models: {}, answers: {} });
  assert.deepEqual(Object.keys(settings).sort(), ['activeProfile', 'profiles', 'version']);
  assert.match(script.output.join(''), /Modo de avance {2}\(1\/2\)/);
  assert.match(script.output.join(''), /Nivel de detalle de los reportes {2}\(2\/2\)/);
  assert.match(script.output.join(''), /Reiniciá OpenCode/);
  assert.deepEqual(readdirSync(root), ['mdd.config.json']);
});

test('native model editor creates, selects, preserves and clears scoped profile defaults', async t => {
  const root = fixture(t);
  const settings = defaultSettings();
  settings.profiles.default.models.orchestrator = 'p/coordinator';
  settings.profiles.default.answers = { mode: 'interactive' };
  saveSettings(root, settings);
  const edit = scripted(['Subagentes nativos', 'openai/gpt-a#high', 'p/general', SAVE]);
  assert.equal(await runConfigUI(root, edit.io, noCatalog), 'saved');
  const configured = loadSettings(root);
  assert.deepEqual(configured.profiles.default, { ...settings.profiles.default,
    subagentModels: { explore: 'openai/gpt-a#high', general: 'p/general' } });
  assert.match(edit.output.join(''), /solo.*mdd-orchestrator/i);
  const created = changeProfile(configured, 'create', 'work');
  assert.equal(created.profiles.work.subagentModels, undefined);
  assert.deepEqual(changeProfile(created, 'use', 'default'), {
    ...configured, profiles: { ...configured.profiles, work: { models: {}, answers: {} } },
  });
  saveSettings(root, created);
  const pick = scripted(['Subagentes nativos', '2', '1', '2', '', SAVE]);
  assert.equal(await runConfigUI(root, pick.io, catalog(sample, { 'openai/gpt-a': ['high'] })), 'saved');
  assert.deepEqual(loadSettings(root).profiles.work.subagentModels, { explore: 'openai/gpt-a#high' });
  assert.deepEqual(loadSettings(root).profiles.default, configured.profiles.default);
  const keep = scripted(['Subagentes nativos', '', '', SAVE]);
  await runConfigUI(root, keep.io, noCatalog);
  assert.match(keep.output.join(''), /explore\s+openai\/gpt-a#high/);
  const before = readFileSync(join(root, 'mdd.config.json'), 'utf8');
  await runConfigUI(root, scripted(['Subagentes nativos', '-', '', CANCEL]).io, noCatalog);
  assert.equal(readFileSync(join(root, 'mdd.config.json'), 'utf8'), before);
  await runConfigUI(root, scripted(['Subagentes nativos', '-', '', SAVE]).io, noCatalog);
  assert.deepEqual(loadSettings(root).profiles.work.subagentModels, {});
});

test('terminal edits existing profile, clears a model and a preference, and switches active profile', async t => {
  const root = fixture(t);
  await runConfigUI(root, scripted(['1', '1', 'work', '2', ...MODEL_ROLES.map(() => 'p/m'), '3', '2', '1', SAVE]).io, noCatalog);
  // Models: clear orchestrator, keep the rest. Preferences: clear mode, keep summary with Enter.
  await runConfigUI(root, scripted(['2', '-', ...MODEL_ROLES.slice(1).map(() => ''), '3', '3', '', '1', '2', 'default', SAVE]).io, noCatalog);
  const settings = loadSettings(root);
  assert.equal(settings.activeProfile, 'default');
  assert.equal(settings.profiles.work.models.orchestrator, undefined);
  assert.equal(settings.profiles.work.models['mdd-verify'], 'p/m');
  assert.deepEqual(settings.profiles.work.answers, { summary: 'low' });
});

test('preferences set mode and summary, Enter keeps the current values, and Sin fijar clears them', async t => {
  const root = fixture(t);
  const set = scripted(['3', '1', '3', SAVE]);
  assert.equal(await runConfigUI(root, set.io, noCatalog), 'saved');
  assert.deepEqual(loadSettings(root).profiles.default.answers, { mode: 'automatic', summary: 'detailed' });
  assert.match(set.output.join(''), /Sin fijar/);

  const keep = scripted(['3', '', '', SAVE]);
  assert.equal(await runConfigUI(root, keep.io, noCatalog), 'saved');
  assert.deepEqual(loadSettings(root).profiles.default.answers, { mode: 'automatic', summary: 'detailed' });
  const shown = keep.output.join('');
  assert.match(shown, /Modo\s+Automático/);
  assert.match(shown, /Detalle\s+Detallado/);
  assert.match(shown, /❯ 1 {2}Automático/);
  assert.match(shown, /❯ 3 {2}Detallado/);

  const clear = scripted(['3', 'Sin fijar', '4', SAVE]);
  assert.equal(await runConfigUI(root, clear.io, noCatalog), 'saved');
  assert.deepEqual(loadSettings(root).profiles.default.answers, {});
  assert.match(clear.output.join(''), /Sin fijar\s+Deja el detalle a criterio del orquestador/);
  const reopened = scripted([CANCEL]);
  await runConfigUI(root, reopened.io, noCatalog);
  assert.match(reopened.output.join(''), /Modo\s+Sin fijar/);
  assert.match(reopened.output.join(''), /Detalle\s+Sin fijar/);
});

test('preference edits are drafts: cancel and EOF leave the saved bytes untouched', async t => {
  const root = fixture(t);
  await runConfigUI(root, scripted(['3', '2', '2', SAVE]).io, noCatalog);
  const before = readFileSync(join(root, 'mdd.config.json'), 'utf8');
  for (const exit of [[CANCEL], []]) {
    assert.equal(await runConfigUI(root, scripted(['3', '1', '3', ...exit]).io, noCatalog), 'cancelled');
    assert.equal(readFileSync(join(root, 'mdd.config.json'), 'utf8'), before);
  }
});

test('report detail can be left to the orchestrator without changing the advance mode', async t => {
  const root = fixture(t);
  await runConfigUI(root, scripted(['3', '2', '3', SAVE]).io, noCatalog);

  const select = scripted(['3', '', 'A criterio del orquestador', SAVE]);
  assert.equal(await runConfigUI(root, select.io, noCatalog), 'saved');
  assert.deepEqual(loadSettings(root).profiles.default.answers, { mode: 'interactive', summary: 'adaptive' });

  const keep = scripted(['3', '', '', SAVE]);
  assert.equal(await runConfigUI(root, keep.io, noCatalog), 'saved');
  assert.match(keep.output.join(''), /Detalle\s+A criterio del orquestador/);
  assert.equal(loadSettings(root).profiles.default.answers.summary, 'adaptive');
});

test('retired settings keys are accepted on load and dropped on the next save', async t => {
  const root = fixture(t);
  writeFileSync(join(root, 'mdd.config.json'), JSON.stringify({
    version: 1, activeProfile: 'default',
    profiles: { default: { models: {}, answers: { artifactStore: 'both', certainty: 'very-sure', complexity: 'high', mode: 'automatic' } } },
    engram: { endpoint: 'http://127.0.0.1:7437' }, telemetry: { enabled: false }, workers: { enabled: true },
  }));
  const script = scripted([SAVE]);
  assert.equal(await runConfigUI(root, script.io, noCatalog), 'saved');
  const saved = JSON.parse(readFileSync(join(root, 'mdd.config.json'), 'utf8'));
  assert.deepEqual(saved, { version: 1, activeProfile: 'default', profiles: { default: { models: {}, answers: { mode: 'automatic' } } } });
  assert.match(script.output.join(''), /Modo\s+Automático/);
});

test('cancel and EOF discard all draft edits, both absent and existing settings', async t => {
  const root = fixture(t);
  assert.equal(await runConfigUI(root, scripted(['1', '1', 'discard', ':cancel']).io), 'cancelled');
  assert.deepEqual(readdirSync(root), []);
  assert.equal(await runConfigUI(root, scripted(['1', '1', 'discard']).io), 'cancelled');
  assert.deepEqual(readdirSync(root), []);
  await runConfigUI(root, scripted([SAVE]).io);
  const before = readFileSync(join(root, 'mdd.config.json'), 'utf8');
  assert.equal(await runConfigUI(root, scripted(['1', '1', 'discard', CANCEL]).io), 'cancelled');
  assert.equal(readFileSync(join(root, 'mdd.config.json'), 'utf8'), before);
});

test('invalid edits are actionable; unset preferences stay unset on Enter', async t => {
  const root = fixture(t);
  const script = scripted(['1', '1', '../bad', '3', '', '', SAVE]);
  assert.equal(await runConfigUI(root, script.io, noCatalog), 'saved');
  assert.match(script.output.join(''), /safe/);
  assert.deepEqual(loadSettings(root).profiles.default.answers, {});
  assert.deepEqual(Object.keys(loadSettings(root).profiles), ['default']);
});

test('creating a duplicate profile is reported and the draft continues', async t => {
  const root = fixture(t);
  const script = scripted(['1', '1', 'default', SAVE]);
  assert.equal(await runConfigUI(root, script.io, noCatalog), 'saved');
  assert.match(script.output.join(''), /Ese perfil ya existe/);
  assert.deepEqual(Object.keys(loadSettings(root).profiles), ['default']);
});

// Regression: a well-formed but nonexistent model such as global/shared passes the format
// check and then makes OpenCode discard the whole agent at startup.
test('models are picked from the installed catalog by provider, never typed blind', async t => {
  const root = fixture(t);
  const script = scripted(['2', '2', '1', ...MODEL_ROLES.slice(1).map(() => ''), SAVE]);
  assert.equal(await runConfigUI(root, script.io, catalog(sample)), 'saved');
  assert.deepEqual(loadSettings(root).profiles.default.models, { orchestrator: 'openai/gpt-a' });
  const text = script.output.join('');
  assert.match(text, /3 modelos disponibles en 2 proveedores/);
  assert.match(text, /^ {2}2 {2}openai/m);
  assert.match(text, /^❯ 1 {2}Mantener lo actual/m);
  assert.doesNotMatch(text, /formato proveedor\/modelo/);
});

test('an existing override can be kept or inherited, and an unknown one is flagged', async t => {
  const root = fixture(t);
  await runConfigUI(root, scripted(['2', '2', '2', ...MODEL_ROLES.slice(1).map(() => ''), SAVE]).io, catalog(sample));
  assert.equal(loadSettings(root).profiles.default.models.orchestrator, 'openai/gpt-b');
  const keep = scripted(['2', ...MODEL_ROLES.map(() => ''), SAVE]);
  await runConfigUI(root, keep.io, catalog(sample));
  assert.equal(loadSettings(root).profiles.default.models.orchestrator, 'openai/gpt-b');
  assert.match(keep.output.join(''), /❯ 1 {2}Mantener lo actual\s+openai\/gpt-b/);
  const stale = scripted(['2', ...MODEL_ROLES.map(() => ''), SAVE]);
  await runConfigUI(root, stale.io, catalog(['zai/glm-1']));
  assert.match(stale.output.join(''), /Atención: orchestrator=openai\/gpt-b no está entre los modelos instalados/);
  const inherit = scripted(['2', '2', ...MODEL_ROLES.slice(1).map(() => ''), SAVE]);
  await runConfigUI(root, inherit.io, catalog(sample));
  assert.deepEqual(loadSettings(root).profiles.default.models, {});
});

test('effort is optional: a model with variants offers a default plus each variant, appended as #variant', async t => {
  const root = fixture(t);
  const withEffort = catalog(sample, { 'openai/gpt-a': ['high', 'low'] });
  // modelos -> orchestrator: openai -> gpt-a -> effort 'high' (2nd variant option, after the default entry).
  const script = scripted(['2', '2', '1', '2', ...MODEL_ROLES.slice(1).map(() => ''), SAVE]);
  assert.equal(await runConfigUI(root, script.io, withEffort), 'saved');
  assert.equal(loadSettings(root).profiles.default.models.orchestrator, 'openai/gpt-a#high');
  assert.match(script.output.join(''), /Esfuerzo \(opcional\) para openai\/gpt-a/);
  assert.match(script.output.join(''), /Por defecto del modelo/);
});

test('effort can be left at the model default, and a model without variants skips the step', async t => {
  const withEffort = catalog(sample, { 'openai/gpt-a': ['high', 'low'] });
  const rootDefault = fixture(t);
  const skipEffort = scripted(['2', '2', '1', '1', ...MODEL_ROLES.slice(1).map(() => ''), SAVE]);
  assert.equal(await runConfigUI(rootDefault, skipEffort.io, withEffort), 'saved');
  assert.equal(loadSettings(rootDefault).profiles.default.models.orchestrator, 'openai/gpt-a');
  const rootNoVariant = fixture(t);
  const noEffortModel = scripted(['2', '2', '2', ...MODEL_ROLES.slice(1).map(() => ''), SAVE]);
  assert.equal(await runConfigUI(rootNoVariant, noEffortModel.io, withEffort), 'saved');
  assert.equal(loadSettings(rootNoVariant).profiles.default.models.orchestrator, 'openai/gpt-b');
  assert.doesNotMatch(noEffortModel.output.join(''), /Esfuerzo/);
});

test('an existing #variant override is preread as current model and effort, and stays marked actual', async t => {
  const root = fixture(t);
  const withEffort = catalog(sample, { 'openai/gpt-a': ['high', 'low'] });
  await runConfigUI(root, scripted(['2', '2', '1', '2', ...MODEL_ROLES.slice(1).map(() => ''), SAVE]).io, withEffort);
  assert.equal(loadSettings(root).profiles.default.models.orchestrator, 'openai/gpt-a#high');
  const reopen = scripted(['2', ...MODEL_ROLES.map(() => ''), SAVE]);
  await runConfigUI(root, reopen.io, withEffort);
  assert.equal(loadSettings(root).profiles.default.models.orchestrator, 'openai/gpt-a#high');
  assert.match(reopen.output.join(''), /❯ 1 {2}Mantener lo actual\s+openai\/gpt-a#high/);
});

test('a provider whose variant catalog is unavailable still saves the bare model, with a warning', async t => {
  const root = fixture(t);
  const brokenVariants = { models: () => ({ status: 'ok', models: sample }), variants: () => ({ status: 'unavailable', reason: 'sin red en el test' }) };
  const script = scripted(['2', '2', '1', ...MODEL_ROLES.slice(1).map(() => ''), SAVE]);
  assert.equal(await runConfigUI(root, script.io, brokenVariants), 'saved');
  assert.equal(loadSettings(root).profiles.default.models.orchestrator, 'openai/gpt-a');
  assert.match(script.output.join(''), /No se pudieron consultar los niveles de esfuerzo de openai: sin red en el test/);
});

test('an unavailable catalog falls back to free text and says the value is unverified', async t => {
  const root = fixture(t);
  const script = scripted(['2', 'openai/gpt-a', ...MODEL_ROLES.slice(1).map(() => ''), SAVE]);
  assert.equal(await runConfigUI(root, script.io, noCatalog), 'saved');
  assert.equal(loadSettings(root).profiles.default.models.orchestrator, 'openai/gpt-a');
  assert.match(script.output.join(''), /no se pueden verificar/);
  assert.match(script.output.join(''), /descarte el agente al arrancar/);
  assert.match(script.output.join(''), /formato proveedor\/modelo\[#esfuerzo\]/);
});

test('the free-text fallback accepts a typed #variant suffix directly', async t => {
  const root = fixture(t);
  const script = scripted(['2', 'openai/gpt-a#high', ...MODEL_ROLES.slice(1).map(() => ''), SAVE]);
  assert.equal(await runConfigUI(root, script.io, noCatalog), 'saved');
  assert.equal(loadSettings(root).profiles.default.models.orchestrator, 'openai/gpt-a#high');
});

test('Judgment Day model editor selects variants, preserves and clears each independent role', async t => {
  const root = fixture(t);
  const roles = ['mdd-jd-judge-a', 'mdd-jd-judge-b', 'mdd-jd-fix'];
  for (const role of roles) assert.ok(MODEL_ROLES.includes(role), role);
  const choices = MODEL_ROLES.flatMap(role => roles.includes(role) ? ['2', '1', '2'] : ['']);
  const withEffort = catalog(sample, { 'openai/gpt-a': ['high'] });
  const choose = scripted(['2', ...choices, SAVE]);
  assert.equal(await runConfigUI(root, choose.io, withEffort), 'saved');
  const expected = Object.fromEntries(roles.map(role => [role, 'openai/gpt-a#high']));
  assert.deepEqual(loadSettings(root).profiles.default.models, expected);
  for (const role of roles) assert.ok(choose.output.join('').includes(role), role);
  assert.equal(await runConfigUI(root, scripted(['2', ...MODEL_ROLES.map(() => ''), SAVE]).io, withEffort), 'saved');
  assert.deepEqual(loadSettings(root).profiles.default.models, expected);
  const clear = MODEL_ROLES.map(role => roles.includes(role) ? '2' : '');
  assert.equal(await runConfigUI(root, scripted(['2', ...clear, SAVE]).io, withEffort), 'saved');
  assert.deepEqual(loadSettings(root).profiles.default.models, {});
});

test('nonTTY terminal and CLI reject immediately without reading input or writing settings', async t => {
  const root = fixture(t);
  const script = scripted([SAVE], false);
  await assert.rejects(runConfigUI(root, script.io), /terminal interactiva/);
  assert.deepEqual(script.prompts, []);
  const result = invoke(root, 'config');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /terminal interactiva/);
  assert.deepEqual(readdirSync(root), []);
});

test('isolated CLI smoke: profile create/use/list', t => {
  const root = fixture(t);
  assert.equal(invoke(root, 'profile', 'list').stdout, '* default\n');
  assert.deepEqual(readdirSync(root), []);
  assert.equal(invoke(root, 'profile', 'create', 'work').status, 0);
  assert.equal(invoke(root, 'profile', 'list').stdout, '  default\n* work\n');
  assert.equal(invoke(root, 'profile', 'use', 'default').status, 0);
  assert.equal(loadSettings(root).activeProfile, 'default');
  assert.deepEqual(loadSettings(root).profiles.work, { models: {}, answers: {} });
  assert.deepEqual(readdirSync(root), ['mdd.config.json']);
});

test('command validation and help are deterministic and preserve exit semantics', t => {
  const root = fixture(t);
  for (const args of [['profile'], ['profile', 'use', 'missing'], ['profile', 'create', '../bad'], ['profile', 'list', 'extra'],
    ['config', 'extra'], ['profile', '--help'],
    // Retired commands are now unknown.
    ['telemetry', 'status'], ['workers'], ['guards'], ['lessons'], ['retro'], ['init']]) {
    const result = invoke(root, ...args);
    assert.equal(result.status, 2, `${args.join(' ')}: ${result.stderr}`);
    assert.equal(result.stdout, '');
  }
  const first = invoke(root, '--help');
  assert.equal(first.status, 0);
  assert.equal(first.stdout, invoke(root, '--help').stdout);
  assert.match(first.stdout, /mdd-ai config/);
  assert.match(first.stdout, /profile list/);
  assert.match(first.stdout, /Códigos de salida: 0/);
  assert.doesNotMatch(first.stdout, /telemetry|workers|init|lessons|retro/);
  assert.deepEqual(readdirSync(root), []);
});

// ---- Optional integrations (menu 8): in-memory queue, effects only after Save + review + Apply ----
const INTEGRATIONS = '8';
const dim = (value, detail) => ({ value, detail });
const toolStatus = (id, label, state, offers = [], extra = {}) => ({
  id, label, state, reason: `${id} ${state}`, offers, notices: [],
  installed: dim('no', 'x'), configured: dim('no', 'x'), connected: dim('not-tested', 'x'), usable: dim('unknown', 'x'), ...extra,
});
const installEngram = { kind: 'install', tool: 'engram', release: { version: '1.2.3' }, digests: {} };
const configureContext7 = { kind: 'configure', tool: 'context7', digests: {} };

/** Fake engine that records every call and every observable effect ordering. */
function fakeEngine(root, { managed = false, applyImpl } = {}) {
  const calls = { inspect: 0, lookup: [], probe: 0, review: [], apply: [], check: [], queued: [] };
  const engine = {
    inspect: () => {
      calls.inspect++;
      return { tools: [
        toolStatus('context7', 'Context7', 'absent', [configureContext7]),
        toolStatus('engram', 'Engram', managed ? 'managed' : 'absent', managed ? [] : [installEngram], managed ? { version: '1.0.0' } : {}),
        toolStatus('codegraph', 'CodeGraph', 'absent'),
      ], platform: 'win32-x64', blockers: [], notes: [], limits: 'Límites del test.', digests: {} };
    },
    lookupOffer: async (tool, deps) => { calls.lookup.push([tool, deps.cwd]); return { offer: {
      kind: 'update', tool, release: { version: '2.0.0' }, digests: {}, target: { file: join(root, 'opencode.json'), name: tool }, fromVersion: '1.0.0',
    } }; },
    reviewOf: action => { calls.review.push(action.kind); return { tool: action.tool, kind: action.kind, version: action.release?.version, destination: action.target?.root, notes: ['nota de revisión'] }; },
    apply: async actions => {
      calls.apply.push({ actions, settingsExistedAtApply: existsSync(join(root, 'mdd.config.json')) });
      if (applyImpl) return applyImpl(actions);
      return { results: actions.map(a => ({ tool: a.tool, kind: a.kind, outcome: 'completed', reason: '', effects: [], residual: [], restart: true })), restartNote: 'NOTA-REINICIO' };
    },
    probe: async () => { calls.probe++; return { disclosure: 'x', opencode: { ran: true, detail: 'opencode respondió' },
      tools: Object.fromEntries(['context7', 'engram', 'codegraph'].map(id => [id, { version: dim('unknown', 'v'), connected: dim('yes', 'c'), usable: dim('unknown', 'u') }])) }; },
    checkInitTarget: (path, _deps, queued) => { calls.check.push(path); calls.queued.push(queued); return path.endsWith('sub') ? { refused: 'RECHAZO-SUBDIRECTORIO' } : { ok: { root: path, top: path, dotGit: 'dir', entries: [], hooks: [] } }; },
  };
  return { engine, calls };
}
const settingsWritten = root => readdirSync(root).includes('mdd.config.json');

test('browsing, queueing and cancelling integrations has no effects, even at EOF', async t => {
  for (const script of [[INTEGRATIONS, 'o1', 'volver', CANCEL], [INTEGRATIONS, 'o1', 'volver'], [INTEGRATIONS, 'o1']]) {
    const root = fixture(t);
    const { engine, calls } = fakeEngine(root);
    const run = scripted([...script]);
    assert.equal(await runConfigUI(root, run.io, { ...noCatalog, integrations: { engine, deps: { cwd: root } } }), 'cancelled');
    assert.equal(calls.inspect, 1, 'inspected lazily, once, only after opening menu 8');
    assert.deepEqual([calls.apply, calls.lookup, calls.check, calls.probe, calls.review], [[], [], [], 0, []]);
    assert.match(run.output.join(''), /En cola: Instalar Engram 1\.2\.3/);
    assert.match(run.output.join(''), /Nada se escribió|No se escribió/);
    assert.deepEqual(readdirSync(root), []);
  }
});

test('Save with a queue requires review: Back writes nothing and applies nothing; EOF at review also cancels', async t => {
  const root = fixture(t);
  const { engine, calls } = fakeEngine(root);
  const deps = { ...noCatalog, integrations: { engine, deps: { cwd: root } } };
  const back = scripted([INTEGRATIONS, 'o0', 'o1', 'volver', SAVE, '1', CANCEL]);
  assert.equal(await runConfigUI(root, back.io, deps), 'cancelled');
  assert.deepEqual([calls.apply, settingsWritten(root)], [[], false]);
  assert.deepEqual(calls.review, ['configure', 'install']);
  assert.match(back.output.join(''), /Revisión final de integraciones/);
  assert.match(back.output.join(''), /nota de revisión/);
  const eof = scripted([INTEGRATIONS, 'o1', 'volver', SAVE]);
  assert.equal(await runConfigUI(root, eof.io, deps), 'cancelled');
  assert.deepEqual([calls.apply, settingsWritten(root)], [[], false]);
});

test('Apply saves the profile first, then runs the queue once; both outcomes are reported separately', async t => {
  const root = fixture(t);
  const { engine, calls } = fakeEngine(root);
  const script = scripted(['3', '1', '2', INTEGRATIONS, 'o1', 'volver', SAVE, '2']);
  assert.equal(await runConfigUI(root, script.io, { ...noCatalog, integrations: { engine, deps: { cwd: root } } }), 'saved');
  assert.equal(calls.apply.length, 1);
  assert.deepEqual(calls.apply[0].actions, [installEngram]);
  assert.equal(calls.apply[0].settingsExistedAtApply, true, 'profile persisted before integrations run');
  assert.deepEqual(loadSettings(root).profiles.default.answers, { mode: 'automatic', summary: 'medium' });
  const text = script.output.join('');
  assert.ok(text.indexOf('configuración global guardada') < text.indexOf('Resultado de las integraciones'));
  assert.match(text, /Engram · Instalar: completado/);
  assert.match(text, /NOTA-REINICIO/);
});

test('partial and failed integration results are shown honestly and never undo the saved profile', async t => {
  const root = fixture(t);
  const failing = fakeEngine(root, { applyImpl: actions => ({ results: actions.map(a => ({ tool: a.tool, kind: a.kind, outcome: 'failed',
    reason: 'REGISTRO-FALLÓ', effects: ['binario instalado'], residual: ['instalada y sin usar'], restart: false })) }) });
  const script = scripted([INTEGRATIONS, 'o1', 'volver', SAVE, '2']);
  assert.equal(await runConfigUI(root, script.io, { ...noCatalog, integrations: { engine: failing.engine, deps: { cwd: root } } }), 'saved');
  const text = script.output.join('');
  assert.match(text, /Engram · Instalar: falló — REGISTRO-FALLÓ/);
  assert.match(text, /efecto: binario instalado/);
  assert.match(text, /residuo: instalada y sin usar/);
  assert.equal(settingsWritten(root), true);

  const root2 = fixture(t);
  const throwing = fakeEngine(root2, { applyImpl: () => { throw new Error('BOOM'); } });
  const again = scripted([INTEGRATIONS, 'o1', 'volver', SAVE, '2']);
  assert.equal(await runConfigUI(root2, again.io, { ...noCatalog, integrations: { engine: throwing.engine, deps: { cwd: root2 } } }), 'saved');
  assert.match(again.output.join(''), /error inesperado: BOOM/);
  assert.equal(settingsWritten(root2), true);
});

test('a profile-only Save with an empty queue keeps its old behavior: no review, no apply', async t => {
  const root = fixture(t);
  const { engine, calls } = fakeEngine(root);
  const script = scripted([INTEGRATIONS, 'o1', 'o1', 'volver', '3', '1', '2', SAVE]);
  assert.equal(await runConfigUI(root, script.io, { ...noCatalog, integrations: { engine, deps: { cwd: root } } }), 'saved');
  assert.deepEqual([calls.apply, calls.review], [[], []], 'toggling twice leaves an empty queue');
  assert.doesNotMatch(script.output.join(''), /Resultado de las integraciones|Revisión final/);
  assert.equal(loadSettings(root).profiles.default.answers.mode, 'automatic');
});

test('metadata lookup and connection probe are explicit, disclosed and declined by default', async t => {
  const root = fixture(t);
  const { engine, calls } = fakeEngine(root, { managed: true });
  const deps = { ...noCatalog, integrations: { engine, deps: { cwd: root } } };
  const declined = scripted([INTEGRATIONS, 'buscar', '1', '1', 'probar', '1', 'volver', CANCEL]);
  await runConfigUI(root, declined.io, deps);
  assert.deepEqual([calls.lookup, calls.probe], [[], 0]);
  assert.match(declined.output.join(''), /solicitud HTTPS de solo lectura a los metadatos de versiones de GitHub/);
  assert.match(declined.output.join(''), /puede iniciar el servicio de OpenCode/);
  const confirmed = scripted([INTEGRATIONS, 'buscar', '1', '2', 'probar', '2', 'volver', CANCEL]);
  assert.equal(await runConfigUI(root, confirmed.io, deps), 'cancelled');
  assert.deepEqual([calls.lookup, calls.probe], [[['engram', root]], 1]);
  assert.match(confirmed.output.join(''), /Disponible: Actualizar Engram 2\.0\.0 \(aún no está en la cola\)/);
  assert.match(confirmed.output.join(''), /opencode respondió/);
  assert.deepEqual(calls.apply, []);
  assert.deepEqual(readdirSync(root), []);
});

test('CodeGraph init is a separate exact-root selection, refused targets are not queued, and it is reviewed with install', async t => {
  const root = fixture(t);
  const { engine, calls } = fakeEngine(root);
  const script = scripted([INTEGRATIONS, 'o1', 'init', 'sub', 'init', '', 'volver', SAVE, '2']);
  assert.equal(await runConfigUI(root, script.io, { ...noCatalog, integrations: { engine, deps: { cwd: root } } }), 'saved');
  assert.deepEqual(calls.check, [join(root, 'sub'), root], 'targets are resolved against the working directory');
  assert.match(script.output.join(''), /Rechazado: RECHAZO-SUBDIRECTORIO/);
  assert.deepEqual(calls.apply[0].actions.map(a => a.kind), ['install', 'init']);
  assert.equal(calls.apply[0].actions[1].target.root, root);
  assert.deepEqual(calls.review, ['install', 'init']);
});

test('fresh integration offers preserve single-action selection, replacement and removal', async t => {
  const root = fixture(t);
  const { engine, calls } = fakeEngine(root);
  const external = { kind: 'register-external', tool: 'engram', executable: join(root, 'engram'), digests: {} };
  let alternative = external;
  const inspect = engine.inspect;
  engine.inspect = () => { const snapshot = inspect(); snapshot.tools[1].offers = structuredClone([installEngram, alternative]); return snapshot; };
  const reviewed = [];
  const review = engine.reviewOf;
  engine.reviewOf = action => { reviewed.push(action); return review(action); };
  const session = createIntegrationsSession({ engine, deps: { cwd: root } });
  const browse = async (...lines) => {
    const run = scripted(lines);
    await session.browse(run.io);
    return run.output.join('');
  };
  const first = await browse('o1', 'volver');
  assert.match(first, /\[ \] Instalar Engram 1\.2\.3/);
  assert.match(first, /\[ \] Registrar ejecutable externo Engram/);
  const revisit = await browse('o1', 'volver');
  assert.match(revisit, /\[x\] Instalar Engram 1\.2\.3/);
  assert.equal(session.pending(), false);
  await browse('o1', 'volver');
  const replaced = await browse('o2', 'volver');
  assert.match(replaced, /\[x\] Registrar ejecutable externo Engram/);
  alternative = { ...external, executable: join(root, 'other-engram') };
  const changedPath = await browse('volver');
  assert.match(changedPath, /\[ \] Registrar ejecutable externo Engram/);
  assert.match(changedPath, /\[x\] Registrar ejecutable externo Engram\s+Quitar selección anterior/);
  assert.equal(await session.review(scripted(['2']).io), 'apply');
  await session.apply(scripted([]).io);
  assert.deepEqual(reviewed, [external]);
  assert.deepEqual(calls.apply[0].actions, [external]);
});

test('queued lookup remains removable and does not approve fresh update evidence', async t => {
  const root = fixture(t);
  const { engine, calls } = fakeEngine(root, { managed: true });
  const lookup = engine.lookupOffer;
  let original;
  engine.lookupOffer = async (...args) => {
    const result = await lookup(...args);
    original = result.offer;
    return result;
  };
  const inspect = engine.inspect;
  let fresh;
  engine.inspect = () => {
    const snapshot = inspect();
    if (fresh) snapshot.tools[1].offers = [fresh];
    return snapshot;
  };
  let reviewed;
  const review = engine.reviewOf;
  engine.reviewOf = action => { reviewed = action; return review(action); };
  const session = createIntegrationsSession({ engine, deps: { cwd: root } });
  await session.browse(scripted(['buscar', '1', '2', 'o1', 'volver']).io);
  const noOffer = scripted(['volver']);
  await session.browse(noOffer.io);
  assert.match(noOffer.output.join(''), /\[x\] Actualizar Engram 2\.0\.0/);
  fresh = structuredClone(original);
  const identical = scripted(['volver']);
  await session.browse(identical.io);
  assert.equal((identical.output.join('').match(/\[x\] Actualizar Engram 2\.0\.0/g) ?? []).length, 1);
  assert.doesNotMatch(identical.output.join(''), /\[ \] Actualizar Engram|Quitar selección anterior/);
  for (const change of [
    { target: { file: original.target.file, name: 'alias' } },
    { target: { ...original.target, file: join(root, 'other.json') } },
    { fromVersion: '1.1.0' },
    { digests: { global: 'changed' } },
    { release: { ...original.release, sha256: 'different' } },
  ]) {
    fresh = { ...structuredClone(original), ...change };
    const revisit = scripted(['volver']);
    await session.browse(revisit.io);
    assert.match(revisit.output.join(''), /\[ \] Actualizar Engram 2\.0\.0/);
    assert.match(revisit.output.join(''), /\[x\] Actualizar Engram 2\.0\.0/);
  }
  assert.equal(await session.review(scripted(['1']).io), 'back');
  assert.equal(reviewed, original);
  assert.deepEqual(calls.apply, []);
  fresh = undefined;
  await session.browse(scripted(['o1', 'volver']).io);
  assert.equal(session.pending(), false);
  assert.equal(calls.lookup.length, 1);
});

test('init survives other tools but not fresh CodeGraph removal or replacement', async t => {
  const root = fixture(t);
  const { engine, calls } = fakeEngine(root);
  const installCodegraph = { kind: 'install', tool: 'codegraph', release: { version: '9.9.9' }, digests: {} };
  const inspect = engine.inspect;
  const external = { kind: 'register-external', tool: 'codegraph', executable: join(root, 'codegraph'), digests: {} };
  engine.inspect = () => { const snapshot = inspect(); snapshot.tools[2].offers = structuredClone([installCodegraph, external]); return snapshot; };
  const script = scripted([INTEGRATIONS, 'o2', 'init', '', 'o0', 'volver', SAVE, '1',
    INTEGRATIONS, 'o2', 'o2', 'init', '', 'o3', 'volver', SAVE, '2']);
  assert.equal(await runConfigUI(root, script.io, { ...noCatalog, integrations: { engine, deps: { cwd: root } } }), 'saved');
  assert.deepEqual(calls.queued, [installCodegraph, installCodegraph]);
  assert.equal((script.output.join('').match(/Se quit. la inicializaci.n en cola/g) ?? []).length, 2);
  assert.deepEqual(calls.review, ['install', 'init', 'configure', 'configure', 'register-external']);
  assert.deepEqual(calls.apply[0].actions, [configureContext7, external]);
});

test('queueing an install alone never adds an init action', async t => {
  const root = fixture(t);
  const { engine, calls } = fakeEngine(root);
  await runConfigUI(root, scripted([INTEGRATIONS, 'o1', 'volver', SAVE, '2']).io, { ...noCatalog, integrations: { engine, deps: { cwd: root } } });
  assert.deepEqual(calls.apply[0].actions.map(a => a.kind), ['install']);
  assert.deepEqual(calls.check, []);
});

const PERSONA = '9';
const SIDE = 'persona-selections.json';
function personaFiles(root) {
  const dir = join(root, 'personas');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'Zeta.md'), 'Usa ejemplos.');
  writeFileSync(join(dir, 'Ágil.md'), 'Resume primero.');
  writeFileSync(join(dir, 'blank.md'), '   ');
  return dir;
}
async function runPersona(root, lines, outcome = 'saved', deps = noCatalog) {
  const script = scripted(lines);
  assert.equal(await runConfigUI(root, script.io, deps), outcome);
  return script.output.join('');
}
const selectionsAt = root => JSON.parse(readFileSync(join(root, SIDE), 'utf8'));

test('Persona defaults to none with missing, empty and populated global catalog; Enter never selects a file', async t => {
  const root = fixture(t);
  const dir = join(root, 'personas');
  const missing = await runPersona(root, [PERSONA, '', SAVE]);
  assert.ok(missing.includes(dir));
  assert.match(missing, /❯ 1 {2}Sin persona/);
  assert.deepEqual(readdirSync(root), ['mdd.config.json']);
  mkdirSync(dir);
  assert.match(await runPersona(root, [PERSONA, '', SAVE]), /❯ 1 {2}Sin persona/);
  assert.deepEqual(readdirSync(dir), []);
  personaFiles(root);
  const populated = await runPersona(root, [PERSONA, '', SAVE]);
  assert.match(populated, /❯ 1 {2}Sin persona/);
  assert.match(populated, /^ {2}2 {2}Zeta\.md *\n {2}3 {2}Ágil\.md/m);
  assert.doesNotMatch(populated, /blank\.md/);
  assert.equal(existsSync(join(root, SIDE)), false);
});

test('Persona drafts are independent by profile and stale selections can be kept, replaced or cleared', async t => {
  const root = fixture(t);
  const dir = personaFiles(root);
  await runPersona(root, [PERSONA, 'Zeta.md', '1', '1', 'work', PERSONA, 'Ágil.md', SAVE]);
  assert.deepEqual(selectionsAt(root), { default: 'Zeta.md', work: 'Ágil.md' });
  assert.deepEqual(loadSettings(root), changeProfile(defaultSettings(), 'create', 'work'));
  assert.match(await runPersona(root, [PERSONA, '', SAVE]), /❯ 3 {2}Ágil\.md/);
  rmSync(join(dir, 'Zeta.md'));
  const sideBefore = readFileSync(join(root, SIDE));
  writeFileSync(join(root, `${SIDE}.lock`), '');
  const stale = await runPersona(root, ['1', '2', 'default', PERSONA, '', SAVE]);
  assert.match(stale, /Persona\s+Zeta\.md/);
  assert.match(stale, /❯ 2 {2}Mantener.*Zeta\.md/);
  assert.doesNotMatch(stale, /guardado parcial/i);
  assert.deepEqual(readFileSync(join(root, SIDE)), sideBefore);
  rmSync(join(root, `${SIDE}.lock`));
  await runPersona(root, [PERSONA, 'Ágil.md', SAVE]);
  assert.deepEqual(selectionsAt(root), { default: 'Ágil.md', work: 'Ágil.md' });
  rmSync(dir, { recursive: true });
  await runPersona(root, [PERSONA, 'Sin persona', SAVE]);
  assert.deepEqual(selectionsAt(root), { work: 'Ágil.md' });
  assert.equal(loadSettings(root).activeProfile, 'default');
});

test('Persona and profile changes leave both stores untouched on Cancel, EOF and integration review Back', async t => {
  const root = fixture(t);
  personaFiles(root);
  await runPersona(root, [PERSONA, 'Zeta.md', SAVE]);
  const paths = ['mdd.config.json', SIDE].map(name => join(root, name));
  const before = paths.map(path => readFileSync(path));
  const { engine, calls } = fakeEngine(root);
  for (const exit of [[CANCEL], [], [INTEGRATIONS, 'o1', 'volver', SAVE],
    [INTEGRATIONS, 'o1', 'volver', SAVE, '1', CANCEL]]) {
    await runPersona(root, ['1', '1', 'work', PERSONA, 'Ágil.md', ...exit], 'cancelled',
      { ...noCatalog, integrations: { engine, deps: { cwd: root } } });
    assert.deepEqual(paths.map(path => readFileSync(path)), before);
  }
  assert.equal(calls.apply.length, 0);
});

test('malformed Persona selections are reported and preserved without disabling profile saves', async t => {
  const root = fixture(t);
  personaFiles(root);
  const file = join(root, SIDE);
  writeFileSync(file, '{"default":');
  const before = readFileSync(file);
  const text = await runPersona(root, [PERSONA, '3', '1', '2', SAVE]);
  assert.match(text, /persona-selections\.json.*repáralo/);
  assert.deepEqual(readFileSync(file), before);
  assert.equal(loadSettings(root).profiles.default.answers.mode, 'automatic');
});

test('Persona save follows settings and precedes integrations, with an explicit partial result and retry', async t => {
  const root = fixture(t);
  personaFiles(root);
  await runPersona(root, [PERSONA, 'Zeta.md', SAVE]);
  const settingsPath = join(root, 'mdd.config.json');
  const selectionPath = join(root, SIDE);
  const before = [settingsPath, selectionPath].map(path => readFileSync(path));
  const atApply = [];
  const { engine, calls } = fakeEngine(root);
  const apply = engine.apply;
  engine.apply = actions => {
    atApply.push([loadSettings(root).profiles.default.answers.mode, selectionsAt(root)]);
    return apply(actions);
  };
  const deps = { ...noCatalog, integrations: { engine, deps: { cwd: root } } };
  const edits = ['3', '2', '', PERSONA, 'Ágil.md', INTEGRATIONS, 'o1', 'volver', SAVE, '2'];
  writeFileSync(`${settingsPath}.lock`, '');
  await assert.rejects(runConfigUI(root, scripted(edits.slice()).io, deps), /Local storage unavailable or unsafe/);
  assert.deepEqual([settingsPath, selectionPath].map(path => readFileSync(path)), before);
  assert.equal(calls.apply.length, 0);
  rmSync(`${settingsPath}.lock`);

  writeFileSync(`${selectionPath}.lock`, '');
  const partial = await runPersona(root, edits.slice(), 'saved', deps);
  assert.match(partial, /guardado parcial/i);
  assert.match(partial, /volvé a abrir.*reintent/i);
  assert.doesNotMatch(partial, /Listo:|Cancelado/);
  assert.deepEqual(readFileSync(selectionPath), before[1]);
  assert.equal(loadSettings(root).profiles.default.answers.mode, 'interactive');
  assert.deepEqual(atApply, [['interactive', { default: 'Zeta.md' }]]);
  rmSync(`${selectionPath}.lock`);
  await runPersona(root, [PERSONA, 'Ágil.md', INTEGRATIONS, 'o1', 'volver', SAVE, '2'], 'saved', deps);
  assert.deepEqual(atApply, [['interactive', { default: 'Zeta.md' }], ['interactive', { default: 'Ágil.md' }]]);
  assert.deepEqual(selectionsAt(root), { default: 'Ágil.md' });
});
