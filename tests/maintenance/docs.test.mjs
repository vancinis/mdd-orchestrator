import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = path => fs.readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

const GLOSSARY_TERMS = ['canal', 'stable', 'preview', 'dev', 'versión activa', 'gestor de versiones', 'caché de versiones', 'respaldo', 'perfil global', 'perfil de sesión'];
const ADRS = [
  'docs/adr/0001-git-tags-and-owned-clone.md',
  'docs/adr/0002-separate-version-manager.md',
  'docs/adr/0003-backup-and-replace-on-switch.md',
  'docs/adr/0004-automatic-releases.md',
];

test('the glossary defines the version management and profile terms', () => {
  const text = read('GLOSSARY.md');
  for (const term of GLOSSARY_TERMS) {
    assert.match(text, new RegExp(`^## ${term}\\r?$`, 'm'), `GLOSSARY.md: missing term "${term}"`);
  }
});

test('the OpenCode profile selector and managed loader are discoverable in the docs', () => {
  const installation = read('docs/installation.md');
  const tui = read('src/opencode-tui.ts');
  for (const label of ['/mdd-profile', 'Seleccionar perfil de MDD', 'Usar perfil global']) {
    assert.ok(tui.includes(label), `TUI lacks "${label}"`);
    assert.ok(installation.includes(label), `installation.md lacks "${label}"`);
  }
  assert.match(installation, /^### Perfil de sesión$/m);
  assert.match(read('README.md'), /docs\/installation\.md#perfil-de-sesión/);
  assert.match(read('docs/architecture.md'), /installation\.md#perfil-de-sesión/);
  assert.match(installation, /^\| `plugins\/mdd-profile\/tui\.ts` \|/m);
});

test('documented commands and flags exist in the CLI sources', () => {
  const versionCli = read('src/version-cli.ts');
  const cli = read('src/cli.ts');
  const release = read('scripts/release.mjs');
  assert.match(versionCli, /--checkout/);
  assert.match(versionCli, /--yes/);
  assert.match(cli + versionCli, /'versions'/);
  assert.match(cli + versionCli, /'use'/);
  for (const flag of ['--bootstrap', '--dry-run', '--yes']) assert.ok(release.includes(flag), `scripts/release.mjs lacks ${flag}`);
  assert.match(read('package.json'), /"release":\s*"node scripts\/release\.mjs"/);

  const docs = read('docs/installation.md') + read('README.md');
  for (const command of ['mdd-ai use', 'mdd-ai versions', '--checkout', '--yes', 'npm run release', '--bootstrap', '--dry-run']) {
    assert.ok(docs.includes(command), `docs do not mention ${command}`);
  }
  // Every `mdd-ai <command>` the docs show must be a command the router knows.
  const known = new Set(['use', 'versions', 'link', 'setup', 'update', 'doctor', 'config', 'profile']);
  for (const [, name] of docs.matchAll(/`mdd-ai ([a-z]+)/g)) assert.ok(known.has(name), `docs mention unknown command mdd-ai ${name}`);
});

test('the documented recovery command matches the manager entry path', () => {
  const paths = read('src/install/installation-paths.ts');
  assert.match(paths, /managerEntry: join\(managerRoot, 'entry\.mjs'\)/);
  assert.match(paths, /managerRoot = join\(ownedRoot, 'manager'\)/);
  const recovery = 'mdd/manager/entry.mjs" link';
  assert.ok(read('docs/installation.md').includes(recovery), 'installation.md lacks the recovery command');
  assert.ok(read('GLOSSARY.md').includes('mdd/manager/entry.mjs" link'), 'glossary lacks the recovery command');
});

test('user docs describe channels, retention and restart, and no longer say use is unavailable', () => {
  const installation = read('docs/installation.md');
  const readme = read('README.md');
  for (const text of ['stable', 'preview', 'dev', 'adopt', 'últimos 10', '3 previews', 'todas las estables', 'opencode service restart', 'Compatibilidad']) {
    assert.ok(installation.includes(text), `installation.md lacks "${text}"`);
  }
  for (const doc of [installation, readme]) assert.doesNotMatch(doc, /todavía no está disponible/);
  assert.match(read('docs/architecture.md'), /Gestor de versiones/);
  assert.match(readme, /GLOSSARY\.md/);
});

test('relative links in the new documents resolve', () => {
  for (const path of ['README.md', 'GLOSSARY.md', 'docs/installation.md', 'docs/architecture.md', ...ADRS]) {
    const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
    for (const [, target] of read(path).matchAll(/\]\((?!https?:|#)([^)#]+)(?:#[^)]*)?\)/g)) {
      assert.ok(fs.existsSync(new URL(`../../${dir}${target}`, import.meta.url)), `${path}: broken link ${target}`);
    }
  }
});

test('architecture and run-file example document the same ordered task handoff', () => {
  const architecture = read('docs/architecture.md');
  assert.match(architecture, /`task-graph\.md`.*?Plan.*?Tasks/);
  const runFile = read('assets/opencode/contracts/run-file.md');
  const example = runFile.split('## Plan\n')[1]?.split('## Log')[0] ?? '';
  assert.match(example, /Order \/ ID.*?Predecessors and reason.*?Batch.*?R\/S\/D coverage/);
  assert.match(example, /\| 1 \/ T1 \|.*?`src\/forms\/signup\.tsx`.*?`tests\/signup\.test\.ts`.*?B1.*?done/);
  assert.match(example, /\| 2 \/ T2 \|.*?`src\/lib\/validation\.ts`.*?`tests\/signup\.test\.ts`.*?T1:.*?B2.*?pending/);
});

test('G4 the docs describe what the code does: cli.json migration, error 1 exceptions, retention and the probe contract', () => {
  const installation = read('docs/installation.md');
  assert.doesNotMatch(installation, /hace la migración sola/, 'no automatic-migration claim');
  assert.match(installation, /`mdd-ai use` no la toca/, 'use does not touch cli.json');
  for (const text of ['bloqueada', 'confirmado con aviso', 'entradas compiladas completas', 'excepciones', '15 s']) assert.ok(installation.includes(text), `installation.md lacks "${text}"`);
  assert.doesNotMatch(installation, /\(siempre con "No se\s+cambió la instalación activa"\)/, 'error 1 is not always "unchanged"');

  // The permanent probe contract in ADR 0002 names real exports of the sources that implement it.
  const adr = read('docs/adr/0002-separate-version-manager.md');
  const exportsBySource = {
    'src/project-assets.ts': ['MDD_ASSETS', 'installedAsset', 'installedName', 'MDD_PACKAGED_ASSETS'],
    'src/setup.ts': ['LOADER_PATH', 'LOADER_TEXT', 'PRIVATE_IGNORE_PATH', 'PRIVATE_IGNORE_TEXT'],
    'src/settings.ts': ['loadSettings'],
    'src/version-manager.ts': ['MANAGER_REVISION'],
  };
  for (const [source, names] of Object.entries(exportsBySource)) {
    const code = read(source);
    for (const name of names) {
      assert.ok(adr.includes(name), `ADR 0002 lacks the probe export ${name}`);
      assert.match(code, new RegExp(`export (?:const|function|async function) ${name}\\b`), `${source} no longer exports ${name}`);
    }
  }
  for (const op of ['assets', 'packaged', 'config <dir>', 'manager']) assert.ok(adr.includes(`| \`${op}\``), `ADR 0002 lacks the probe operation ${op}`);
  assert.match(adr, /Contrato de sondeo del destino/);
  // The documented doctor bound is the one the code uses.
  assert.match(read('src/versions/version-source.ts'), /DOCTOR_TIMEOUT_MS = 15000/);
});

test('contracts describe optional tools with fallback and no setup, identity or status dependency', () => {
  const normalize = text => text.replace(/\s+/g, ' ');
  const actor = normalize(read('assets/opencode/contracts/actor.md'));
  const workflow = normalize(read('assets/opencode/contracts/workflow.md'));
  for (const [name, text] of [['actor.md', actor], ['workflow.md', workflow]]) {
    for (const tool of ['Context7', 'Engram', 'CodeGraph']) assert.ok(text.includes(tool), `${name} lacks ${tool}`);
    assert.match(text, /fall ?back|continue with the native/i, `${name} lacks the graceful fallback`);
    assert.match(text, /exact checkout/, `${name} lacks the exact-checkout index evidence`);
    assert.match(text, /never require a `codegraph_status`|Do not depend on a `codegraph_status`/, `${name} must not depend on codegraph_status`);
    assert.match(text, /invent/, `${name} lacks the no-invented-identity caveat`);
    assert.match(text, /permission/i, `${name} lacks the no-permission-expansion statement`);
  }
  assert.match(actor, /Never install, download, configure, initialize or bootstrap/);
  assert.match(workflow, /Never install, initialize or bootstrap/);
  // The guidance never tells an agent to run an installer or an init command.
  for (const text of [actor, workflow]) assert.doesNotMatch(text, /(?:run|execute|use) `?(?:codegraph|engram|npx|npm|opencode mcp)[^.]*\b(?:install|init|setup|add)\b/i);
});

test('judge agents keep their isolation: no actor contract and no optional-tool access', () => {
  for (const name of ['mdd-jd-judge-a', 'mdd-jd-judge-b']) {
    const text = read(`assets/opencode/agents/${name}.md`);
    assert.doesNotMatch(text, /mdd:include contracts\/actor\.md/, `${name} must not include the actor contract`);
    assert.doesNotMatch(text, /context7|engram|codegraph|mem_/i, `${name} must not mention optional tools`);
    assert.match(text, /mdd_jd_inspect: allow/, `${name} keeps the inspection tool`);
  }
});

test('Spanish docs describe optional integrations as the implementation behaves', () => {
  const installation = read('docs/installation.md');
  const section = installation.slice(installation.indexOf('## Integraciones opcionales'));
  assert.ok(section.length > 100, 'installation.md lacks the integrations section');
  const text = section.replace(/\s+/g, ' ');
  for (const phrase of [
    'cola', 'revisión', 'Guardar', 'remota', 'mcp --tools=agent', 'solo lo gestionado', 'Puerta de formato',
    'No hay reversión de datos', 'identidad de sesión', 'Lo externo se preserva', 'Inicialización explícita',
    'nunca se hace sola', 'opt-in', 'sin conexión', 'no se abre la base', 'codegraph_status', 'no toman el bloqueo',
    '`mdd-ai use` nunca instala', 'actualizar un binario', 'opencode service restart', 'Quitar o revertir', 'Judgment Day no cambia',
  ]) assert.ok(text.includes(phrase), `installation.md lacks "${phrase}"`);
  // A config-only change must not be documented as requiring a restart.
  assert.match(text, /Un cambio solo de configuración no obliga/);
  // The old absolute claim is qualified.
  assert.doesNotMatch(installation, /El instalador no modifica `opencode\.json\(c\)`/);
  assert.match(installation, /única excepción es la\s+opción opcional \*\*Integraciones\*\*/);
  assert.match(read('docs/architecture.md'), /integraciones\]\(installation\.md#integraciones-opcionales\)/);
  assert.match(read('README.md'), /docs\/installation\.md#integraciones-opcionales/);
  // The documented pins and Engram command are the ones the catalog uses.
  const catalog = read('src/integrations/integration-install.ts');
  for (const pin of ['3.7.2', '1.6.2']) assert.ok(catalog.includes(`version: '${pin}'`) && installation.includes(pin), `pin ${pin} is out of sync`);
  assert.ok(catalog.includes("mcpArgs: ['mcp', '--tools=agent']"));
  assert.ok(catalog.includes("mcpArgs: ['serve', '--mcp']"));
  assert.doesNotMatch(read('src/integrations/integrations.ts') + catalog + read('src/integrations/integration-config.ts'), /codegraph_status/);
});

const DAMAGED_TEXT = /\uFFFD|Ã[\u00a0-\u00bf]|â€|├[│íí]|ÔÇö/;
// These exact upstream teaching examples intentionally contain damaged-text signatures.
// Exempt only the complete passage in its own file, never a whole contract or section.
const ACTOR_DAMAGE_EXAMPLES = [
  '- Damaged-text signatures: `U+FFFD` (`\uFFFD`); UTF-8 read as ANSI, such as `Ã³`, `Ã©`, `Â¿`, `â€”`;',
  '  UTF-8 read as code page 850, such as `├│`, `├í`, `ÔÇö`. Compare with the file\'s base version',
  '  before attributing them to a change.',
].join('\n');
const WORKFLOW_DAMAGE_EXAMPLES = [
  'Before publishing a PR body or commit message, check its file for `\uFFFD`, `Ã³`, `â€”`, `├│` or `ÔÇö`,',
  'and pass it as a file (`gh pr create --body-file <file>`, `git commit -F <file>`), not a pipe.',
].join('\n');
const DOCUMENTED_DAMAGE_EXAMPLES = {
  'assets/opencode/contracts/actor.md': ACTOR_DAMAGE_EXAMPLES,
  'assets/opencode/contracts/workflow.md': WORKFLOW_DAMAGE_EXAMPLES,
};
const damageScanText = (path, text) => DOCUMENTED_DAMAGE_EXAMPLES[path]
  ? text.replace(DOCUMENTED_DAMAGE_EXAMPLES[path], '') : text;

test('changed contracts and docs are UTF-8, LF and BOM-free without damaged text', () => {
  for (const path of ['assets/opencode/contracts/actor.md', 'assets/opencode/contracts/workflow.md',
    'assets/opencode/contracts/coordinator-common.md', 'assets/opencode/contracts/free-coordinator.md',
    'docs/installation.md', 'docs/architecture.md', 'README.md', 'GLOSSARY.md']) {
    const bytes = fs.readFileSync(new URL(`../../${path}`, import.meta.url));
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    assert.notEqual(bytes.subarray(0, 3).toString('hex'), 'efbbbf', `${path}: BOM`);
    assert.equal(text.includes('\0'), false, `${path}: NUL`);
    assert.equal(text.includes('\r'), false, `${path}: CR`);
    assert.ok(text.endsWith('\n'), `${path}: final newline`);
    if (DOCUMENTED_DAMAGE_EXAMPLES[path]) assert.equal(text.split(DOCUMENTED_DAMAGE_EXAMPLES[path]).length, 2, `${path}: exactly one documented example passage`);
    assert.doesNotMatch(damageScanText(path, text), DAMAGED_TEXT, `${path}: damaged text`);
  }
});

test('merged actor contract preserves optional tools, UTF-8 rules and substantive reports without hiding damaged prose', () => {
  const path = 'assets/opencode/contracts/actor.md';
  const actor = read(path);
  for (const heading of ['## Optional tools', '## Files and text', '## Report']) assert.ok(actor.includes(heading), `actor contract lacks ${heading}`);
  assert.match(actor, /The orchestrator explains your result to the user/);
  assert.doesNotMatch(actor, /^(?:<<<<<<< |=======|>>>>>>> )/m);
  for (const damage of ['\uFFFD', 'Ã³', 'â€”', '├│', 'ÔÇö']) {
    assert.match(damageScanText(path, `${actor}\nUnexpected ${damage} prose.\n`), DAMAGED_TEXT, 'damage outside the exact teaching paragraph is rejected');
  }
  assert.match(damageScanText(path, actor.replace('before attributing', 'before \uFFFD attributing')), DAMAGED_TEXT, 'an altered teaching paragraph is not silently exempted');
  assert.match(damageScanText('README.md', ACTOR_DAMAGE_EXAMPLES), DAMAGED_TEXT, 'other files have no example exemption');
  const workflowPath = 'assets/opencode/contracts/workflow.md';
  const workflow = read(workflowPath);
  assert.doesNotMatch(damageScanText(workflowPath, workflow), DAMAGED_TEXT);
  assert.match(damageScanText(workflowPath, `${workflow}\nUnexpected \uFFFD prose.\n`), DAMAGED_TEXT, 'workflow prose is still scanned');
  assert.match(damageScanText(workflowPath, workflow.replace('not a pipe', 'not a \uFFFD pipe')), DAMAGED_TEXT, 'altered workflow examples are not exempted');
});

test('the docs describe run persistence: local or versioned markers and the Engram copy', () => {
  const contract = read('assets/opencode/contracts/coordinator-common.md').split('## Persistence\n')[1];
  const docs = read('README.md') + '\n' + read('docs/architecture.md');
  for (const marker of ['# mdd: local', '# mdd: versioned']) {
    assert.ok(contract.includes(marker), `shared Persistence lacks "${marker}"`);
    assert.ok(docs.includes(marker), `README or architecture lacks "${marker}"`);
  }
  for (const path of ['README.md', 'docs/architecture.md']) assert.doesNotMatch(read(path), /borrá ese archivo/, `${path} still says to delete the file`);
  assert.match(docs, /Engram/, 'README or architecture mentions Engram');
});

test('shared Persistence looks for Engram behind Code Mode before declaring it unavailable', () => {
  const contract = read('assets/opencode/contracts/coordinator-common.md').split('## Persistence\n')[1].replace(/\s+/g, ' ');
  assert.match(contract, /only through Code Mode: then call `execute` with `search\('engram mem_save'\)`/);
  assert.match(contract, /a missing name in your direct tool list does not mean Engram is unavailable/);
  assert.match(contract, /memory tools are unavailable \(not found by the lookup above\)/);
});

test('ADR 0002 and the architecture describe the setup/update dispatch of D27', () => {
  for (const path of ['docs/adr/0002-separate-version-manager.md', 'docs/architecture.md']) {
    const text = read(path).replace(/\s+/g, ' ');
    assert.match(text, /`setup` y `update` abren primero el asistente/, `${path}: setup/update open the wizard first`);
    assert.match(text, /solo delegan en la versión activa si se conserva la (versión )?actual/, `${path}: delegate only when keeping the version`);
  }
});

test('README and architecture document run state, context recovery and the read-only audit', () => {
  for (const path of ['README.md', 'docs/architecture.md']) {
    const text = read(path).replace(/\s+/g, ' ');
    for (const marker of ['`## Now`', '`## Record`', 'evidence/', 'history.md', 'node scripts/context-audit.mjs']) {
      assert.ok(text.includes(marker), `${path}: missing ${marker}`);
    }
    assert.match(text, /reescribe `## Now`/, `${path}: rewrite after compaction`);
    assert.doesNotMatch(text, /(?:resumen|marca)[^.]*\b(?:conserva|mantiene|restablece) la asociación/i);
  }
});

test('current docs describe unified planning and the legacy model alias', () => {
  const readme = read('README.md');
  const architecture = read('docs/architecture.md');
  const installation = read('docs/installation.md');
  assert.match(readme, /explore` → `propose` → `spec` → `plan` → `tasks` → `apply` → `verify/);
  assert.match(architecture, /explore → propose → spec → plan<br\/>→ tasks → apply → verify/);
  assert.match(installation, /Roles con modelo configurable \(13\)/);
  for (const doc of [readme, architecture, installation]) {
    assert.match(doc, /`models\.mdd-design`/);
    assert.match(doc, /`models\.mdd-plan`/);
    assert.doesNotMatch(doc, /`mdd-design`/);
  }
});

test('context settings and startup-only changes are documented', () => {
  const installation = fs.readFileSync(new URL('../../docs/installation.md', import.meta.url), 'utf8');
  for (const key of ['noticeThreshold', 'context.notice', 'context.checkpoint']) assert.ok(installation.includes(key), key);
  assert.match(installation, /reinici[áa]r OpenCode|Reiniciá OpenCode/i);
  for (const filename of ['README.md', 'docs/architecture.md']) {
    const text = fs.readFileSync(new URL(`../../${filename}`, import.meta.url), 'utf8');
    assert.match(text, /aviso de contexto[^.\n]*70%/i);
    assert.match(text, /`mdd-ai config`.*\*\*Contexto\*\*/);
  }
});

test('automatic release docs describe the real engine, the policy and the rollout state without claiming it is live', () => {
  const flat = path => read(path).replace(/\s+/g, ' ');
  const installation = flat('docs/installation.md');
  const adr = flat('docs/adr/0004-automatic-releases.md');
  const architecture = flat('docs/architecture.md');
  const auto = read('scripts/release-auto.mjs');

  // The documented CLI is the real one: plan and publish, no invented subcommand.
  assert.match(auto, /command !== 'plan' && command !== 'publish'/);
  for (const flag of ['--repo', '--run-id', '--attempt']) assert.ok(auto.includes(flag), `scripts/release-auto.mjs lacks ${flag}`);
  assert.ok(installation.includes('node scripts/release-auto.mjs plan'));
  assert.ok(installation.includes('node scripts/release-auto.mjs publish'));
  assert.doesNotMatch(read('docs/installation.md') + read('README.md') + read('docs/architecture.md') + read('docs/adr/0004-automatic-releases.md'), /release-auto\.mjs reconcile/);
  // The real-origin publish command appears once, in the operator section, and never in a fenced example.
  const publishMentions = read('docs/installation.md').match(/release-auto\.mjs publish/g) ?? [];
  assert.equal(publishMentions.length, 1, 'publish is shown exactly once');
  assert.doesNotMatch(read('docs/installation.md'), /```[^`]*release-auto\.mjs publish[^`]*```/);
  const commentMentions = read('docs/installation.md').match(/node scripts\/release-comment\.mjs/g) ?? [];
  assert.equal(commentMentions.length, 1, 'comment is shown exactly once');
  assert.doesNotMatch(read('docs/installation.md'), /```[^`]*node scripts\/release-comment\.mjs[^`]*```/);
  assert.match(installation, /workflow_dispatch/);
  assert.match(installation, /No lo uses para pruebas locales/);

  // Policy and behavior.
  for (const text of [
    'lista para revisión', 'mismo repositorio', 'reabrirla', 'base `main`', 'major', 'minor', 'patch', 'docs', 'chore',
    'merge commit o squash', 'rebase deshabilitada', 'anotada', 'inmutables', 'nunca se mueve ni se borra', 'orden de fuente',
    'cierran en falso', 'release-skip/<sha-completo>', 'Solo el propietario', 'git tag -n', 'git for-each-ref', 'mdd-ai use v0.5.0',
    'global', 'v0.4.0-preview.1', 'pull-requests: write', 'base común', 'estable estimada', 'solo lectura', 'no ejecuta nada del candidato', 'stable** y para **preview',
    'La primera PR que agrega la automatización no tiene preview', 'externa y posterior',
  ]) assert.ok(installation.includes(text), `installation.md lacks "${text}"`);
  for (const [name, text] of [['installation.md', installation], ['ADR 0004', adr], ['architecture.md', architecture]]) {
    assert.match(text, /`chore\(release\): v<versión>`/, `${name}: metadata sync commit`);
    assert.match(text, /actualiza ese mismo comentario/, `${name}: sticky PR comment`);
  }
  assert.match(installation, /con `GITHUB_TOKEN` no dispara otro workflow por `push`/);
  assert.match(installation, /conflictos al editar el comienzo de `CHANGELOG\.md`/);
  // The manual fallback keeps its documented no-push flags.
  for (const text of ['Nunca hace push', '--dry-run', '--yes', '--bootstrap', 'acumulativo']) assert.ok(installation.includes(text), `installation.md lacks "${text}"`);

  // Rollout rulesets: `v*` creatable by Actions and owner; `release-skip/*` owner-only, never Actions; both immutable.
  const bootstrap = installation.slice(installation.indexOf('### Activación y bootstrap'), installation.indexOf('## Configuración'));
  const rulesetItem = prefix => {
    const start = bootstrap.indexOf(prefix);
    assert.ok(start >= 0, `bootstrap lacks the ${prefix} ruleset item`);
    const next = bootstrap.indexOf(' - ', start + prefix.length);
    return bootstrap.slice(start, next < 0 ? undefined : next);
  };
  const versionRule = rulesetItem('Etiquetas de versión `v*`');
  const skipRule = rulesetItem('Marcadores `release-skip/*`');
  assert.match(versionRule, /el actor de Actions y el propietario/);
  assert.match(versionRule, /nadie las actualiza ni las borra/);
  assert.doesNotMatch(versionRule, /release-skip/);
  assert.match(skipRule, /únicamente el propietario/);
  assert.match(skipRule, /Actions nunca/);
  assert.match(skipRule, /inmutables/);
  assert.match(skipRule, /no en la identidad del autor de la etiqueta/);
  assert.doesNotMatch(skipRule, /actor de Actions y el propietario/);
  // The two rulesets are never granted together in one instruction.
  assert.doesNotMatch(bootstrap, /`v\*` y `release-skip\/\*`|`release-skip\/\*` y `v\*`/);
  // The manual changelog base comes from the off-main published tag, not from main.
  const manual = installation.slice(installation.indexOf('### Release manual tras releases automáticos'), installation.indexOf('## Releases automáticos'));
  assert.match(manual, /última etiqueta publicada, que aporta las entradas automáticas y está fuera de `main`/);
  assert.doesNotMatch(manual, /ya existente en `main`/);

  // Corrected contracts: remote-verified tags, run_number rotation, pinned workflow, exact-source recovery.
  for (const [name, text] of [['installation.md', installation], ['ADR 0004', adr]]) {
    assert.match(text, /verificad[ao]s en el remoto/, `${name}: remote-verified tags`);
    assert.match(text, /run_number/, `${name}: run_number rotation`);
    assert.match(text, /workflow_sha/, `${name}: pinned workflow revision`);
    assert.match(text, /actions: read/, `${name}: prepare actions: read`);
    assert.match(text, /\bno(\*\*)? hace pasar/, `${name}: later fix does not unblock the old source`);
    assert.match(text, /omit\w+ explícitamente|omitir explícitamente/, `${name}: explicit owner skip`);
    assert.doesNotMatch(text, /omite automáticamente (la|una) fuente|se desbloquea sola/, `${name}: no automatic skip`);
  }
  assert.match(installation, /\*\*no se mueve ni se borra\*\*/);
  assert.match(installation, /misma ejecución usa el mismo número y no se crea ninguna cola nueva/);
  assert.match(installation, /nunca autoriza una etiqueta/);
  assert.doesNotMatch(installation, /manual de abajo/);

  // Not-yet-live wording and no claim of live success anywhere in the user docs.
  assert.match(installation, /solo empieza a actuar cuando se fusiona en `main`/);
  assert.match(installation, /no hay publicación automática/);
  for (const path of ['docs/installation.md', 'README.md', 'docs/architecture.md', 'docs/adr/0004-automatic-releases.md']) {
    assert.doesNotMatch(read(path), /ya (está|esta) (activ|desplegad|funcionando)|se publicó automáticamente|verificado en vivo|ejecución real exitosa/i, `${path}: claims live success`);
  }
  assert.match(flat('README.md'), /se activa solo tras fusionarlo/);
  assert.match(flat('docs/architecture.md'), /Se activa únicamente tras fusionarlo/);

  // ADR 0004 and the pointer from ADR 0001.
  for (const text of ['**Contexto.**', '**Decisión.**', '**Por qué.**', 'Enmienda (2026-11-24)', 'etiquetas anotadas', 'refs/heads/main', 'solo lectura', 'release-skip/<sha>', 'no afirma que ya esté desplegado']) {
    assert.ok(adr.includes(text), `ADR 0004 lacks "${text}"`);
  }
  assert.ok(read('docs/adr/0001-git-tags-and-owned-clone.md').includes('(0004-automatic-releases.md)'), 'ADR 0001 lacks the pointer to ADR 0004');
  assert.ok(read('README.md').includes('docs/adr/0004-automatic-releases.md'));
  assert.ok(read('docs/architecture.md').includes('adr/0004-automatic-releases.md'));
});

test('user docs and AGENTS.md describe explicit mdd-explain usage and its artifact paths', () => {
  const inventory = ['README.md', 'docs/installation.md', 'docs/architecture.md', 'AGENTS.md'];
  for (const path of inventory) assert.ok(read(path).includes('mdd-explain'), `${path} lacks mdd-explain`);
  const readme = read('README.md').replace(/\s+/g, ' ');
  const architecture = read('docs/architecture.md').replace(/\s+/g, ' ');
  for (const [name, text] of [['README.md', readme], ['docs/architecture.md', architecture]]) {
    assert.ok(text.includes('.mdd/artifacts/<tema>/index.html'), `${name} lacks the standalone path`);
    assert.ok(text.includes('.mdd/runs/<id>/artifacts/<tema>/index.html'), `${name} lacks the run-associated path`);
  }
  assert.match(readme, /`general`/);
  assert.match(readme, /No abre una ejecución\. Una explicación común sigue en el chat/);
  assert.match(architecture, /no abre una ejecución/);
  assert.match(architecture, /no la fuente de verdad/);
  assert.match(read('AGENTS.md'), /ordinary explanations stay in chat/);
});

test('user docs and AGENTS.md distinguish the /ship command from the mdd-ship skill', () => {
  for (const path of ['README.md', 'docs/installation.md', 'docs/architecture.md', 'AGENTS.md']) {
    assert.ok(read(path).includes('`mdd-ship`'), `${path} lacks the skill`);
  }
  for (const path of ['README.md', 'docs/architecture.md']) {
    assert.ok(read(path).includes('`/ship`'), `${path} lacks the OpenCode command`);
  }
  assert.ok(read('docs/installation.md').includes('`commands/ship.md`'), 'installation lacks the installed path');
});
