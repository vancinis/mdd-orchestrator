import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import { findPackageJSON } from 'node:module';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { initProject, LOADER_PATH, LOADER_TEXT, planProject, PRIVATE_IGNORE_PATH, RETIRED_TUI_PLUGIN_SPEC, TUI_CONFIG_PATH, unregisterTuiPlugin } from '../../dist/setup.js';
import { doctor, isSupportedNodeVersion } from '../../dist/install/doctor.js';
import { defaultSettings, saveSettings as writeSettings } from '../../dist/settings.js';
const saveSettings = (root, value) => writeSettings(join(root, 'mdd'), value);
import { MDD_ASSETS, MDD_CONTRACTS, PACKAGE_ROOT, assetText, installedAsset, installedName } from '../../dist/project-assets.js';
import { runConfigUI } from '../../dist/config/config-ui.js';
import { pathToFileURL } from 'node:url';
import { Host } from '@opencode/plugin/host';

const PROFILE_LOADER = 'plugins/mdd-profile/tui.ts';

const link = (target, path) => fs.symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');
function fixture(t, installed = true) {
  const home = fs.mkdtempSync(join(tmpdir(), 'mdd-setup-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  process.env.HOME = process.env.USERPROFILE = process.env.XDG_CONFIG_HOME = home;
  const root = join(home, 'opencode'); fs.mkdirSync(root);
  fs.writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'target-fixture', private: true, type: 'module' }));
  if (installed) {
    fs.mkdirSync(join(root, 'mdd')); fs.writeFileSync(join(root, 'mdd/package.json'), '{"private":true}');
    const pkg = join(root, 'mdd/node_modules/my-driven-development'); fs.mkdirSync(pkg, { recursive: true });
    fs.cpSync('dist', join(pkg, 'dist'), { recursive: true }); fs.copyFileSync('package.json', join(pkg, 'package.json'));
    fs.cpSync('assets', join(pkg, 'assets'), { recursive: true });
    // The installed package resolves only its declared dependencies: @opencode/plugin and zod.
    const scope = join(root, 'mdd/node_modules/@opencode'); fs.mkdirSync(scope, { recursive: true });
    link(resolve('node_modules/@opencode/plugin'), join(scope, 'plugin'));
    link(resolve('node_modules/zod'), join(root, 'mdd/node_modules/zod'));
    // The optional integrations engine declares jsonc-parser; the installed package resolves it too.
    link(resolve('node_modules/jsonc-parser'), join(root, 'mdd/node_modules/jsonc-parser'));
  }
  return root;
}
function snapshot(root) {
  const result = {};
  const visit = dir => { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) visit(path); else result[path.slice(root.length)] = fs.readFileSync(path, 'utf8');
  } };
  visit(root); return result;
}
const composed = name => installedAsset(PACKAGE_ROOT, name).content;
const AGENTS = MDD_ASSETS.filter(name => name.startsWith('assets/opencode/agents/'));

test('init installs only owned assets, preserves user files and is byte-idempotent', async t => {
  const root = fixture(t);
  fs.mkdirSync(join(root, 'agents'), { recursive: true }); fs.writeFileSync(join(root, 'agents/custom.md'), 'user actor');
  fs.mkdirSync(join(root, 'skills/custom'), { recursive: true }); fs.writeFileSync(join(root, 'skills/custom/SKILL.md'), 'user skill');
  fs.writeFileSync(join(root, 'AGENTS.md'), 'user instructions'); fs.writeFileSync(join(root, 'opencode.json'), '{"default_agent":"build"}');
  saveSettings(root, defaultSettings()); const before = snapshot(root);
  const first = initProject(root); assert.equal(first.created, MDD_ASSETS.length + 2);
  assert.equal(first.restartRequired, true);
  for (const [path, text] of Object.entries(before)) assert.equal(fs.readFileSync(join(root, path), 'utf8'), text);
  assert.equal(fs.readFileSync(join(root, LOADER_PATH), 'utf8'), LOADER_TEXT);
  assert.ok(fs.existsSync(join(root, PROFILE_LOADER)), 'setup installs the profile loader');
  const parts = Host.resolve({ directory: join(root, 'plugins/mdd-profile') });
  assert.equal(parts.server, undefined);
  assert.ok(parts.tui);
  assert.equal((await Host.load(parts.tui)).default.id, 'mdd-profile');
  assert.equal(fs.readFileSync(join(root, PRIVATE_IGNORE_PATH), 'utf8'), '*\n!.gitignore\n');
  assert.equal(fs.existsSync(join(root, TUI_CONFIG_PATH)), false, 'a fresh install never creates cli.json');
  assert.equal(fs.existsSync(join(root, 'contracts')), false, 'contracts are composed, never installed on their own');
  const manifest = JSON.parse(fs.readFileSync(join(root, 'mdd/setup-assets.json'), 'utf8'));
  assert.deepEqual(Object.keys(manifest).sort(), [...MDD_ASSETS.map(installedName), LOADER_PATH, PRIVATE_IGNORE_PATH].sort());
  const installed = snapshot(root); const second = initProject(root);
  assert.equal(second.created, 0); assert.equal(second.unchanged, first.created); assert.deepEqual(snapshot(root), installed);
});

test('setup refuses a foreign profile loader without writing anything', t => {
  const root = fixture(t);
  fs.mkdirSync(join(root, 'plugins/mdd-profile'), { recursive: true });
  fs.writeFileSync(join(root, PROFILE_LOADER), '// user-owned plugin\n');
  const before = snapshot(root);
  assert.throws(() => initProject(root), /refuses to overwrite.*mdd-profile/);
  assert.deepEqual(snapshot(root), before);
});

test('doctor detects missing profile build modules and loader offline without writing', async t => {
  const root = fixture(t);
  initProject(root);
  const trap = { fetch: () => assert.fail('no network'), run: () => assert.fail('no subprocess') };
  const verify = async (path, check) => {
    const bytes = fs.readFileSync(path);
    fs.unlinkSync(path);
    try {
      const before = snapshot(root);
      const report = await doctor(root, trap);
      assert.equal(report.ready, false);
      assert.equal(report.checks.find(item => item.check === check).status, 'action');
      assert.equal(fs.existsSync(path), false);
      assert.deepEqual(snapshot(root), before);
    } finally { fs.writeFileSync(path, bytes); }
  };
  for (const module of ['opencode-tui', 'session-profile', 'session-profile-rpc']) {
    await verify(join(root, 'mdd/node_modules/my-driven-development/dist', `${module}.js`), 'build');
  }
  await verify(join(root, PROFILE_LOADER), 'agents-and-skills');
  assert.equal((await doctor(root, trap)).ready, true);
});

test('setup and update keep independent same-name skills and run refresh from the private package', t => {
  const root = fixture(t);
  const prefix = join(root, 'mdd/node_modules/my-driven-development/assets/opencode/skills');
  const ids = ['work-unit-commits', 'skill-creator', 'skill-registry'];
  const foreign = new Map();
  for (const id of ids) {
    const dir = join(root, 'skills', id);
    fs.mkdirSync(dir, { recursive: true });
    const skill = join(dir, 'SKILL.md');
    const sibling = join(dir, 'user-notes.txt');
    foreign.set(skill, id === 'skill-registry'
      ? fs.readFileSync(join(prefix, id, 'SKILL.md'))
      : Buffer.from(`Independent ${id}\r\n`));
    foreign.set(sibling, Buffer.from(`User notes for ${id}\r\n`));
  }
  for (const [path, bytes] of foreign) fs.writeFileSync(path, bytes);
  const checkout = join(root, 'fixture-checkout');
  fs.mkdirSync(checkout);
  const registry = join(checkout, '.atl/skill-registry.md');
  const ledger = join(root, 'mdd/setup-assets.json');
  let prior;
  for (const update of [false, true]) {
    const plan = planProject(root, update).map(file => file.name);
    for (const id of ids) assert.ok(!plan.some(name => name.startsWith(`skills/${id}/`)), id);
    initProject(root, update);
    const recorded = fs.readFileSync(ledger);
    for (const id of ids) assert.ok(!Object.keys(JSON.parse(recorded)).some(name => name.startsWith(`skills/${id}/`)), id);
    if (prior) assert.deepEqual(recorded, prior);
    prior = recorded;
    for (const [path, bytes] of foreign) assert.deepEqual(fs.readFileSync(path), bytes, path);
    assert.ok(!fs.existsSync(join(root, '.atl/skill-registry.md')));
    assert.ok(!fs.existsSync(registry));
  }
  const orchestrator = fs.readFileSync(join(root, 'agents/mdd-orchestrator.md'), 'utf8');
  assert.match(orchestrator, /mdd\/node_modules\/my-driven-development\/assets\/opencode\/skills/);
  const result = spawnSync(process.execPath, [join(prefix, 'skill-registry/assets/refresh.mjs'), '--cwd', checkout], {
    cwd: checkout, encoding: 'utf8', timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const index = fs.readFileSync(registry, 'utf8');
  for (const id of ids.slice(0, 2)) {
    const row = index.split('\n').find(line => line.startsWith(`| ${id} |`));
    assert.ok(row, `missing package row for ${id}`);
    const [, , scope, path] = row.slice(2, -2).split(' | ');
    assert.equal(scope, 'package');
    assert.equal(path.replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code))),
      join(prefix, id, 'SKILL.md'));
  }
  assert.doesNotMatch(index, /\| skill-registry \|/);
  assert.match(fs.readFileSync(join(prefix, 'skill-creator/SKILL.md'), 'utf8'), /references\/skill-style-guide\.md/);
  assert.ok(fs.readFileSync(join(prefix, 'skill-creator/references/skill-style-guide.md'), 'utf8').trim());
});

test('installed agents are composed with their contracts expanded and skills are copied verbatim', t => {
  const root = fixture(t);
  initProject(root);
  for (const name of MDD_ASSETS) {
    const installed = fs.readFileSync(join(root, installedName(name)), 'utf8');
    assert.equal(installed, composed(name), name);
    assert.equal(assetText(root, installedName(name)).digest, installedAsset(PACKAGE_ROOT, name).digest, name);
    if (!name.startsWith('assets/opencode/agents/')) assert.equal(installed, assetText(PACKAGE_ROOT, name).content, name);
  }
  for (const name of AGENTS) assert.doesNotMatch(fs.readFileSync(join(root, installedName(name)), 'utf8'), /mdd:include/, name);
  const contract = name => assetText(PACKAGE_ROOT, `assets/opencode/contracts/${name}.md`).content.trimEnd();
  const orchestrator = fs.readFileSync(join(root, 'agents/mdd-orchestrator.md'), 'utf8');
  assert.ok(orchestrator.includes(contract('workflow')), 'orchestrator embeds the workflow contract');
  assert.equal(orchestrator.split(contract('coordinator-common')).length, 2);
  assert.doesNotMatch(orchestrator, /# MDD Free coordinator/);
  assert.ok(orchestrator.includes(contract('run-file')), 'orchestrator embeds the run-file contract');
  assert.match(orchestrator, /# MDD workflow contract/);
  assert.notEqual(orchestrator, assetText(PACKAGE_ROOT, 'assets/opencode/agents/mdd-orchestrator.md').content);
  const plan = fs.readFileSync(join(root, 'agents/mdd-plan.md'), 'utf8');
  assert.ok(plan.includes(contract('actor')), 'actors embed the actor contract');
  assert.doesNotMatch(plan, /# MDD workflow contract/);
  // Every contract is used by at least one agent.
  for (const path of MDD_CONTRACTS) {
    const text = assetText(PACKAGE_ROOT, path).content.trimEnd();
    assert.ok(AGENTS.some(name => composed(name).includes(text)), path);
  }
});

test('regression: installed coordinator keeps Spanish user prose and English artifact boundary', t => {
  const root = fixture(t);
  initProject(root);
  const installed = fs.readFileSync(join(root, 'agents/mdd-orchestrator.md'), 'utf8');
  assert.match(installed, /Always write to the user in Spanish, including questions, option labels and descriptions/);
  assert.match(installed, /Artifacts, prompts to actors and the run file stay in\s+English/);
});

// These checks protect installed guidance, not an LLM's compliance with that guidance.
test('installed run guidance carries checkpoints, iteration layout and record-ready reports', t => {
  const root = fixture(t);
  initProject(root);
  const readAgent = name => fs.readFileSync(join(root, `agents/${name}.md`), 'utf8');
  const orchestrator = readAgent('mdd-orchestrator');
  for (const anchor of [
    '## Now', 'history.md', 'i<n>-<slug>/', 'evidence/', 'MDD context notice',
    'same actor session', 'at milestones', 'without Now use sections and log without migration',
    'last run file you write', 'After valid compaction recovery refresh nonlegacy Now on disk',
  ]) assert.ok(orchestrator.includes(anchor), anchor);
  for (const name of ['explore', 'risk', 'propose', 'plan', 'spec', 'tasks', 'apply', 'verify']) {
    const actor = readAgent(`mdd-${name}`);
    assert.match(actor, /^## Record$/m, name);
    assert.match(actor, /`workflow: free` without `level`/);
    assert.match(actor, /Do not infer a phase sequence or level/);
    assert.match(actor, /omit unrelated fields rather\s+than inventing an iteration/);
  }
  assert.match(readAgent('mdd-risk'), /without choosing a route\.\s+On classic, recommend one level/);
  assert.match(readAgent('mdd-plan'), /resolve the assigned choice against approved acceptance/);
  assert.match(readAgent('mdd-apply'), /On Free, use the bounded assignment.*\s+No Plan, Spec, Tasks or graph is required/);
  assert.match(readAgent('mdd-verify'), /including direct coordinator edits/);
  assert.match(readAgent('mdd-verify'), /runs\/<id>\/evidence\//);
  assert.doesNotMatch(readAgent('mdd-verify'), /runs\/<id>\/probes\//);
});

test('installed Now guidance anchors priority changes to observable acceptance', t => {
  const root = fixture(t);
  initProject(root);
  const coordinator = fs.readFileSync(join(root, 'agents/mdd-orchestrator.md'), 'utf8')
    .replace(/\s+/g, ' ');
  assert.match(coordinator, /On medium or high, when priorities change or a blocker changes the next action, put one `Evidence target` line next to `Next`/);
  assert.match(coordinator, /unmet approved scenario or requirement and the observable check the next action would enable/);
  assert.match(coordinator, /Use that check to choose the next action, not to justify a queued task/);
  assert.match(coordinator, /Keep preparatory work only if it is a concrete prerequisite for the check/);
  assert.match(coordinator, /If no authorized action advances acceptance, record the blocker, owner and missing evidence/);
  assert.match(coordinator, /Do not add a line for routine handoffs/);
});

test('installed Apply preserves bounded integration and evidence guidance', t => {
  const root = fixture(t);
  initProject(root);
  const apply = fs.readFileSync(join(root, 'agents/mdd-apply.md'), 'utf8');
  for (const section of ['Reuse context', 'Implement and integrate', 'Check the affected scope', 'Hand off evidence']) {
    assert.ok(apply.includes(`## ${section}`), section);
  }
  assert.match(apply, /Explore is not a prerequisite/);
  assert.match(apply, /Do not classify failures by matching test names or\s+error counts/);
  assert.match(apply, /baseline timeout does not explain a new assertion failure/);
  assert.match(apply, /Do not stash, reset, switch branches or restore other people's work/);
  assert.match(apply, /not approval to publish/);
  assert.match(apply, /write\s+it\s+first,\s+see\s+it\s+fail\s+for\s+the\s+expected\s+reason/);
  assert.match(apply, /state\s+the\s+exception\s+and\s+the\s+evidence\s+that\s+replaces\s+it/);
  assert.match(apply, /existing\s+behavior\s+that\s+shares\s+the\s+changed\s+code/);
  assert.match(apply, /there\s+is\s+no\s+rule\s+of\s+one\s+test\s+per\s+requirement/);
  assert.match(apply, /fail-before\s+and\s+pass-after\s+evidence/i);
  for (const name of ['mdd-plan', 'mdd-tasks']) {
    const text = fs.readFileSync(join(root, `agents/${name}.md`), 'utf8');
    assert.match(text, /existing\s+behavior\s+it\s+must\s+keep\s+working/, name);
  }
  assert.ok(apply.includes(assetText(PACKAGE_ROOT, 'assets/opencode/contracts/actor.md').content.trimEnd()));
});

test('installed exploration and coordination support Apply without duplicate discovery or writers', t => {
  const root = fixture(t);
  initProject(root);
  const explore = fs.readFileSync(join(root, 'agents/mdd-explore.md'), 'utf8');
  const coordinator = fs.readFileSync(join(root, 'agents/mdd-orchestrator.md'), 'utf8');
  assert.match(explore, /When preparing an implementation/);
  assert.match(explore, /Do not run a full suite merely to inventory it/);
  assert.match(coordinator, /Reuse existing exploration/);
  assert.match(coordinator, /confirm the previous actor has stopped/);
  assert.match(coordinator, /Reassign ownership before/);
});

// Contract delivery assertions, not a simulation of agent judgment or test selection.
test('installed Verify preserves route context and evidence-based outcomes', t => {
  const root = fixture(t);
  initProject(root);
  const verify = fs.readFileSync(join(root, 'agents/mdd-verify.md'), 'utf8');
  for (const section of ['Use the actual run context', 'Select bounded checks', 'Try to break the change', 'Assess failures and coverage', 'Report the checked state']) {
    assert.ok(verify.includes(`## ${section}`), section);
  }
  assert.match(verify, /\*\*Low\*\*/);
  assert.match(verify, /\*\*Medium\*\*/);
  assert.match(verify, /\*\*High\*\*/);
  assert.match(verify, /Do not require artifacts the route did not produce/);
  assert.match(verify, /A passing isolated rerun alone does not establish an unrelated cause/);
  assert.match(verify, /A missing service explains why a check could not run, not whether the behavior works/);
  assert.match(verify, /`blocked` when required evidence is missing/);
  assert.doesNotMatch(verify, /Environmental results never block/);
  assert.match(verify, /Write your own probes from the request, requirements and scenarios, not from Apply's tests/);
  assert.match(verify, /a rejected or failing operation leaves stored state/);
  assert.match(verify, /a \*\*blocker\*\* is caused by the change, reproducible with realistic input and absent\s+at the baseline/);
  assert.match(verify, /probes never modify the shared working tree/);
  assert.match(verify, /not shell-specific\s+syntax/);
});

test('installed coordinator preserves evidence gaps and checked-state traceability', t => {
  const root = fixture(t);
  initProject(root);
  const coordinator = fs.readFileSync(join(root, 'agents/mdd-orchestrator.md'), 'utf8');
  assert.match(coordinator, /Verify remains optional on low/);
  assert.match(coordinator, /Do not automatically send evidence-only gaps to Apply/);
  assert.match(coordinator, /affected integration\s+checks/);
  assert.match(coordinator, /Advisories[^\n]*never start a correction round/);
  assert.match(coordinator, /Record the checked revision and relevant uncommitted changes/);
  assert.doesNotMatch(coordinator, /missing service\) is `environmental`: it does not block/);
});

// Checks prompt delivery, not runtime enforcement or agent judgment.
test('installed coordinator and actors distinguish material scope from corrections', t => {
  const root = fixture(t);
  initProject(root);
  const installed = name => fs.readFileSync(join(root, `agents/mdd-${name}.md`), 'utf8').replace(/\s+/g, ' ');
  const coordinator = installed('orchestrator');
  const material = coordinator.split('**Material scope.**')[1]?.split('## 6.')[0] ?? '';
  const correction = coordinator.split('## 7. Verify, correct and close')[1]?.split('**Resume.**')[0] ?? '';
  const resume = coordinator.split('**Resume.**')[1]?.split('**Context notice.**')[0] ?? '';
  assert.match(material, /compare the proposed action, including cumulative changes, with the last approved scope/);
  assert.match(material, /explicit, informed approval before adopting the delta or starting affected work/);
  assert.match(material, /A generic “continue” does not approve it\./);
  assert.match(resume, /Confirmation to resume is not approval of a material proposal; apply section 5\./);
  assert.match(correction, /Assess the combined change against current acceptance; a scoped pass cannot replace whole-change verification\./);
  assert.match(coordinator, /Link the pending decision from Now/);
  assert.match(correction, /Count rounds, not tasks/);
  assert.match(correction, /A scoped Verify can start a repair for a demonstrated defect/);
  const apply = installed('apply');
  const implementation = apply.split('## Implement and integrate')[1]?.split('## Check the affected scope')[0] ?? '';
  const verify = installed('verify');
  for (const actor of [apply, verify]) {
    assert.match(actor, /separate the approved obligation from the proposed response/);
  }
  assert.match(apply, /Repair only assigned, authorized implementation defects/);
  assert.match(verify, /An unlisted case can demonstrate unmet approved acceptance/);
  assert.match(implementation, /Stop affected work if the proposed remedy changes delivery, material design constraints or required proof or gates\./);
  assert.match(implementation, /initial and correction assignments.*new material architecture or risk.*listed files/);
  assert.match(material, /exclusions and an observable endpoint/);
  assert.match(coordinator, /on approval retain its bounds in Decisions and link them from Now/);
  assert.match(correction, /previously unattempted causal chain starts at round one of two/);
  assert.match(correction, /Round two requires verified net progress/);
  assert.match(correction, /compare blockers and unmet requirements before and after each chain's repair/);
  assert.match(correction, /regressions inherit the originating gap's history; evidenced independent defects get their own budget/);
  assert.match(correction, /Stop automatic repair of that chain if the first round shows no net progress or the second leaves gaps/);
  assert.match(correction, /If linkage is unknown, record it and seek a minimal comparison before granting a fresh budget/);
  assert.match(verify, /causal link or uncertainty.*before and after.*combined acceptance/);
  assert.match(installed('plan'), /before committing dependent work.*smallest faithful probe.*success criterion.*fallback/);
});

test('installed coordinator spot-checks reported checks', t => {
  const root = fixture(t);
  initProject(root);
  const coordinator = fs.readFileSync(join(root, 'agents/mdd-orchestrator.md'), 'utf8');
  assert.match(coordinator, /rerun\s+the\s+cheapest\s+reported\s+check/);
  assert.match(coordinator, /same\s+command\s+and\s+working\s+directory/);
  assert.match(coordinator, /on\s+low\s+without\s+Verify,\s+one\s+check\s+you\s+ran\s+is\s+required/);
  assert.match(coordinator, /mismatch[\s\S]{0,100}handle\s+the\s+report\s+as\s+`failed`/);
  assert.match(coordinator, /do\s+not\s+swap\s+in\s+another\s+check/);
});

test('installed coordinator and Apply keep Apply inside its edit surface', t => {
  const root = fixture(t);
  initProject(root);
  const coordinator = fs.readFileSync(join(root, 'agents/mdd-orchestrator.md'), 'utf8');
  const apply = fs.readFileSync(join(root, 'agents/mdd-apply.md'), 'utf8');
  assert.match(coordinator, /Apply\s+the\s+exact\s+task\s+IDs,\s+its\s+edit\s+surface/);
  assert.match(coordinator, /tracked\s+generated\s+files/);
  assert.match(coordinator, /compare\s+the\s+changed\s+and\s+untracked\s+files/);
  assert.match(coordinator, /git\s+status\s+--porcelain\s+--untracked-files=all/);
  assert.match(coordinator, /never\s+restore\s+files\s+yourself/);
  assert.match(coordinator, /run\s+no\s+repository-wide\s+formatters,\s+generators,\s+installs/);
  assert.match(coordinator, /one\s+integration\s+check\s+over\s+the\s+combined\s+change/);
  assert.match(apply, /change\s+only\s+the\s+files\s+in\s+your\s+edit\s+surface/);
  assert.match(apply, /report\s+`blocked`,\s+naming\s+the\s+file\s+and\s+why/);
  assert.match(apply, /changed\s+files\s+are\s+inside\s+your\s+edit\s+surface/);
  for (const name of ['mdd-plan', 'mdd-tasks']) {
    const text = fs.readFileSync(join(root, `agents/${name}.md`), 'utf8');
    assert.match(text, /every\s+file\s+(?:it|each\s+one)\s+may\s+change/, name);
  }
});

test('installed agents deliver task-specific implementation guidance', t => {
  const root = fixture(t);
  initProject(root);
  const installed = name => fs.readFileSync(join(root, `agents/mdd-${name}.md`), 'utf8').replace(/\s+/g, ' ');

  assert.match(installed('plan'), /in the task description, name the chosen approach and the relevant source seam or constraint/);
  assert.match(installed('plan'), /Leave obvious mechanics to Apply/);
  assert.match(installed('tasks'), /point to the relevant Plan section or decision ID in the Plan artifact rather than repeating it/);
  assert.match(installed('orchestrator'), /For medium Apply, point to the assigned Plan task and its implementation cue, if any/);
  assert.match(installed('orchestrator'), /For high Apply, point to the assigned Tasks entry and pass its selected Plan section or decision ID with the artifact path, not the Plan prose/);
  assert.match(installed('apply'), /On medium and high, check the assigned implementation cue or Plan references against current sources/);
  assert.match(installed('apply'), /adapt discretionary details within scope without seeking approval/);
  assert.match(installed('apply'), /material contradiction.*?report the conflict and evidence using the existing `blocked` or `failed` outcome/);
});

test('installed Plan and routing guidance cover both routes and distinguish legacy resume cases', t => {
  const root = fixture(t);
  initProject(root);
  const installed = name => fs.readFileSync(join(root, `agents/mdd-${name}.md`), 'utf8').replace(/\s+/g, ' ');
  const plan = installed('plan');
  const coordinator = installed('orchestrator');
  assert.match(plan, /same technical quality standard on medium and high/);
  assert.match(plan, /\*\*Medium\*\*:.*?Acceptance.*?Decisions.*?Tasks.*?Checks/);
  assert.match(plan, /\*\*High\*\*:.*?approved Propose and Spec.*?requirement-linked.*?simple local change.*?`mdd-tasks`/);
  assert.match(plan, /route-changing uncertainty.*?`blocked`.*?dependent Apply.*?high route/);
  assert.match(plan, /no solution within approved scope.*?`failed`/);
  assert.match(coordinator, /`mdd-explore` \(if needed\) → `mdd-plan` → `mdd-apply`/);
  assert.match(coordinator, /`mdd-explore` → `mdd-propose` → `mdd-spec` → `mdd-plan` → `mdd-tasks` → `mdd-apply`.*?→ `mdd-verify`/);
  assert.match(coordinator, /completed legacy `NN-design\.md` remains valid downstream input/);
  assert.match(coordinator, /Only a pending legacy `mdd-design` dispatch maps to high-route `mdd-plan` with the same prior inputs/);
  assert.match(installed('verify'), /Plan for interfaces\/failure handling\/compatibility\/rollout decisions, and Tasks for coverage/);
  for (const name of ['tasks', 'apply', 'verify']) assert.match(installed(name), /completed legacy `NN-design\.md`/);
});

// Checks prompt delivery, not a live model's judgment about a particular blocker.
test('installed planning actors and coordinator check local facts before escalation', t => {
  const root = fixture(t);
  initProject(root);
  const installed = name => fs.readFileSync(join(root, `agents/mdd-${name}.md`), 'utf8').replace(/\s+/g, ' ');
  for (const name of ['explore', 'propose', 'spec', 'plan', 'tasks']) {
    const actor = installed(name);
    assert.match(actor, /reuse existing exploration and check the relevant current sources/, name);
    assert.match(actor, /smallest safe, authorized check/, name);
    assert.match(actor, /Missing evidence is not disproof/, name);
    assert.match(actor, /note advisory risks without gating work/, name);
  }
  const coordinator = installed('orchestrator');
  assert.match(coordinator, /Before forwarding an actor question, escalating a planning blocker/);
  assert.match(coordinator, /Do not forward locally answerable questions/);
});

test('installed Plan delivers handoff, TDD and self-review guidance', t => {
  const root = fixture(t);
  initProject(root);
  const plan = fs.readFileSync(join(root, 'agents/mdd-plan.md'), 'utf8').replace(/\s+/g, ' ');

  assert.match(plan, /dependent tasks exchange a non-obvious interface/);
  assert.match(plan, /producer delivers and the consumer expects/);
  assert.match(plan, /names, types or exact source references/);
  assert.match(plan, /independent tasks need no redundant interface detail/);

  assert.match(plan, /deterministic, locally runnable behavior changes/);
  assert.match(plan, /fail-before and pass-after steps/);
  assert.match(plan, /exact commands and the observable result expected from each/);
  assert.match(plan, /non-TDD work/);
  assert.match(plan, /justified exception and the evidence that replaces it/);

  assert.match(plan, /structured self-review/);
  assert.match(plan, /acceptance coverage/);
  assert.match(plan, /cross-task interface consistency/);
  assert.match(plan, /proportion between plan detail and implementation decisions/);
  assert.match(plan, /repair vague steps/);
  assert.match(plan, /remove unnecessary code transcription/);

  assert.match(plan, /bounded review of implicit input classes and failure modes relevant to approved behavior/);
  assert.match(plan, /map each retained risk to a scenario, task or check or record that none were found/);
  assert.match(plan, /record a gap rather than widening scope/);

  assert.match(plan, /stable IDs \(`R1`\)/);
  assert.match(plan, /every file each one may change/);
  assert.match(plan, /List every predecessor by ID and why it must finish first \(`—` when none\)/);
  assert.match(plan, /Parallel batches have at most three Apply actors, disjoint edit surfaces/);
  assert.match(plan, /existing behavior it must keep working/);
  assert.match(plan, /Independent Verify.*?across the whole change.*?exact commands/);
  assert.match(plan, /external proof \(only observable outside the workspace\)/);
  assert.match(plan, /Start with the smallest complete, maintainable solution/);
  assert.match(plan, /Never commit, push, open a PR/);
  assert.doesNotMatch(plan, /git commit|commit after each task/i);
});

// Exercise delivery to both producers, not live graph construction or scheduling judgment.
test('installed medium Plan and high Tasks share task-graph guidance', t => {
  const root = fixture(t);
  initProject(root);
  const contractPath = 'contracts/task-graph.md';
  const installed = name => fs.readFileSync(join(root, `agents/mdd-${name}.md`), 'utf8');
  const producers = ['plan', 'tasks'].map(installed);
  for (const text of producers) {
    assert.match(text, /^## Shared task graph$/m);
    assert.doesNotMatch(text, /<!-- mdd:include /);
  }
  const graph = assetText(PACKAGE_ROOT, `assets/opencode/${contractPath}`).content.trimEnd();
  for (const text of producers) assert.equal(text.split(graph).length - 1, 1);
  assert.ok(!installed('apply').includes(graph));
  assert.ok(!fs.existsSync(join(root, contractPath)));
  assert.match(producers[0], /\*\*Medium\*\*:.*?use the shared task graph/s);
  assert.match(producers[1], /Independently decompose.*?do not make or revise\s+material technical decisions/s);

  const guidance = graph.replace(/\s+/g, ' ');
  for (const [scenario, rule] of Object.entries({
    selection: /minimum necessary.*?concrete prerequisite.*?Keep tests, docs, consumers and configuration.*?fresh Apply.*?arbitrary/,
    orderedHandoff: /canonical execution table.*?cards and run-file Plan rows in table order/,
    missingPredecessor: /`T2` needs `T9`.*?missing predecessor/,
    cycle: /`T1` needs `T2` and `T2` needs `T1`.*?cycle/,
    dependentDisjoint: /dependent tasks stay sequential even with disjoint files/i,
    independentShared: /independent tasks sharing a file must be serialized.*?writer order.*?preserve/,
    batches: /singleton.*?at most three Apply actors.*?disjoint edit surfaces/,
    sharedOutputs: /no shared-output rewrites.*?after the batch.*?combined-change integration check/,
    taskCards: /Purpose and coverage.*?Inputs.*?Dependencies.*?Exact edit surface.*?Expected change.*?Preserve.*?Local checks.*?Done and handoff/,
    coverage: /every applicable requirement, scenario and material decision.*?task IDs and proof owners.*?external.*?uncovered.*?non-applicable/,
    gates: /blocked tasks.*?safe independent work.*?needed evidence.*?next owner.*?not mark.*?ready/,
    checkOwners: /Apply-local.*?Coordinator integration.*?Independent Verify.*?working directory.*?prerequisites.*?required/,
    correctionIdentity: /IDs are not scheduling priorities.*?never renumber.*?correction IDs.*?causal history.*?approval/,
  })) assert.match(guidance, rule, scenario);
});

// Consumer delivery only: these assertions do not run a scheduler or evaluate agent judgment.
test('installed consumers follow the canonical execution handoff', t => {
  const root = fixture(t);
  initProject(root);
  const installed = name => fs.readFileSync(join(root, `agents/mdd-${name}.md`), 'utf8').replace(/\s+/g, ' ');
  const coordinator = installed('orchestrator');
  const apply = installed('apply');
  const verify = installed('verify');
  assert.match(coordinator, /canonical execution table from medium Plan or high Tasks.*?not.*?task IDs/);
  assert.match(coordinator, /missing predecessors or cycles.*?shared-file writer order.*?recheck.*?before dispatch/);
  assert.match(coordinator, /blocked tasks.*?safe independent work.*?needed evidence.*?next owner.*?section 5/);
  assert.match(coordinator, /up to three `mdd-apply`.*?no dependencies.*?disjoint files/);
  assert.match(coordinator, /no repository-wide formatters.*?shared outputs.*?after the batch.*?integration check/);
  assert.match(coordinator, /project.*?Plan rows.*?canonical table order.*?never renumber.*?correction IDs/);
  assert.match(coordinator, /unique correction rows.*?originating gap.*?rounds used and remaining/);
  assert.match(coordinator, /legacy handoff without a graph.*?do not retrofit/);
  for (const text of [apply, verify]) {
    assert.match(text, /Execution:.*?Order \/ ID.*?Predecessors and reason.*?Batch.*?R\/S\/D coverage/);
    assert.match(text, /Proof and gates:.*?proof owner.*?prerequisites.*?safe independent work.*?next owner/);
  }
  assert.match(apply, /assigned task card.*?predecessor outputs.*?exact edit surface.*?Preserve.*?done condition/);
  assert.match(apply, /pending coordinator integration and independent Verify proof separately; neither is established by task-local success/);
  assert.match(verify, /reverse coverage matrix.*?each applicable requirement, scenario and material decision.*?uncovered.*?non-applicable/);
  assert.match(verify, /unresolved gates.*?not evidence.*?actual checked state/);
});

// Checks delivery of the guidance into installed agents only, not agent compliance or speed.
test('installed guidance builds tests at the cheapest faithful layer and reuses unchanged evidence', t => {
  const root = fixture(t);
  initProject(root);
  const expected = {
    'mdd-apply': ['at the cheapest faithful layer', 'when timing logic is the subject', 'a lower-level test does not replace them',
      'a variant that depends on that boundary still needs a real test', 'do not repeat a full end-to-end flow for each variant or requirement',
      'task-local checks the plan or tasks assign', 'without sharing mutable state between tests'],
    'mdd-plan': ['task-local checks Apply runs', 'not in every task', 'cheapest faithful test layer', 'where the guarantee depends on that boundary'],
    'mdd-tasks': ['task-local checks Apply runs', 'not in every task'],
    'mdd-verify': ['combined-change integration check', 'cheapest layer that can expose the risk',
      'Do not rebuild a costly scenario matrix', 'Do not silently omit a required check'],
    'mdd-orchestrator': ["also serves as the batch's spot check", 'combined-change integration result',
      'is the closing rerun when no relevant input changed after it', 'on low without Verify, one check you ran is required'],
  };
  for (const [name, anchors] of Object.entries(expected)) {
    const text = fs.readFileSync(join(root, `agents/${name}.md`), 'utf8').replace(/\s+/g, ' ');
    for (const anchor of anchors) assert.ok(text.includes(anchor), `${name}: ${anchor}`);
  }
});

test('installed coordinator and actors pass and load skills by path', t => {
  const root = fixture(t);
  initProject(root);
  const coordinator = fs.readFileSync(join(root, 'agents/mdd-orchestrator.md'), 'utf8');
  assert.match(coordinator, /resolve\s+them\s+once\s+per\s+run/);
  assert.match(coordinator, /`-\s+Skills:\s+<path>\s+\(<actors>\)`/);
  assert.match(coordinator, /exact\s+`SKILL\.md`\s+paths/);
  assert.match(coordinator, /not\s+bare\s+names/);
  const sections = coordinator.split(/^## /m);
  const standalone = sections.find(section => section.startsWith('8. Standalone features'));
  assert.ok(standalone);
  const ship = standalone.split('\n').find(row => row.startsWith('| `/ship`,'));
  assert.ok(ship, 'section 8 routes explicit /ship requests');
  assert.match(ship, /Read the installed skill `mdd-ship`/);
  assert.match(ship, /explicit authorization to commit, push and open or update the PR for that change only/);
  assert.match(ship, /starts no run/);
  assert.match(ship, /Drafting alone \(`mdd-pr-body`\) still authorizes nothing/);
  assert.match(coordinator, /`mdd-grill`,\s+`mdd-pr-body`,\s+`mdd-judgment-day`\s+and\s+`mdd-ship`\s+stay\s+with\s+you/);
  assert.ok(sections.find(section => section.startsWith('7.'))?.includes(
    '- Closing never authorizes commit, push, PR, a security review or Judgment Day. Those need their\n  own explicit request.',
  ));
  assert.ok(coordinator.includes('| Commit, push, open a PR for finished work | Do exactly what was asked with git/gh. Not a new run. |'));
  const plan = fs.readFileSync(join(root, 'agents/mdd-plan.md'), 'utf8');
  assert.match(plan, /read\s+each\s+`SKILL\.md`\s+at\s+its\s+path\s+before\s+other\s+work/);
  assert.match(plan, /never\s+widen\s+scope\s+or\s+permissions/);
  assert.match(plan, /-\s+Skills:\s+loaded\s+…\s+\/\s+failed\s+…\s+\(reason\)/);
  const apply = fs.readFileSync(join(root, 'agents/mdd-apply.md'), 'utf8');
  assert.doesNotMatch(apply, /If\s+a\s+supplied\s+skill\s+helps\s+this\s+task,\s+load\s+it/);
});

test('installed run-file persistence templates keep runs local or shared as documented', t => {
  const root = fixture(t);
  initProject(root);
  const orchestrator = fs.readFileSync(join(root, 'agents/mdd-orchestrator.md'), 'utf8');
  const templates = [...orchestrator.matchAll(/```gitignore\n([\s\S]*?)```/g)].map(match => match[1]);
  const local = templates.find(text => text.startsWith('# mdd: local\n'));
  const versioned = templates.find(text => text.startsWith('# mdd: versioned\n'));
  assert.ok(local, 'local template is a fenced gitignore block starting with its marker');
  assert.ok(versioned, 'versioned template is a fenced gitignore block starting with its marker');
  assert.match(orchestrator, /topic_key`?\s+`mdd\/run\/<id>`/);
  assert.match(orchestrator, /The\s+local\s+file\s+wins/);
  assert.match(orchestrator, /Work\s+continues\s+when\s+the\s+memory\s+tools\s+are\s+unavailable/);
  assert.doesNotMatch(orchestrator, /create it with `\*`/);
});

// Guards that the reporting guidance is installed and the boundaries are preserved, not that a model follows it.
test('installed reporting guidance explains results, continues without pausing and closes by route', t => {
  const root = fixture(t);
  initProject(root);
  const flat = path => fs.readFileSync(join(root, path), 'utf8').replace(/\s+/g, ' ');
  const has = (text, anchor, id) => assert.ok(text.includes(anchor), `${id}: ${anchor}`);
  const orchestrator = flat('agents/mdd-orchestrator.md');
  const anchors = {
    A1: 'continue the same turn', A2: 'without waiting for acknowledgement',
    A3: 'not just the actor name, outcome or artifact link', A4: 'what it proposes or decides and why',
    A5: 'what actually changed', A6: 'what was checked, the real result',
    A7: '`failed` or `blocked`: what is wrong or missing', A8: 'do not reread full artifacts just to summarize',
    A9: 'At every level, state the substantive result', A10: 'Use extra detail for evidence and decisions, not filler',
    A11: 'route actually taken', A12: 'no independent Verify ran', A13: 'Close in the same turn',
    A14: 'If closing without another actor, use only the closing reply',
    A15: "Don't present `closed-unverified` or `abandoned` as success",
    A16: 'Failed or blocked Verify alone is not closure',
    P1: '**Automatic:** continue from actor to actor without asking',
    P2: 'Ask only decisions the user alone can make',
    P3: '(`Continuar`, `Ajustar`, `Pausar`)',
    P4: "Apply `summary` from the preferences line (default `adaptive`) only to the orchestrator's user-facing text",
    P4a: 'progress updates, direct answers and diagnoses, explanations before questions, and final replies',
    P4b: 'Never vary actor prompts, internal reports, artifacts, run files or verification requirements by `summary`',
    P4c: '**`low` (Bajo):** Give the outcome and its practical consequence in a short paragraph when possible',
    P4d: '**`medium` (Medio):** Also explain why the chosen approach fits and what key findings support the result',
    P4e: 'explicitly separate the rationale, evidence and follow-up',
    P4f: 'explain what that evidence does and does not establish',
    P4g: 'Use the selected `summary` level (section 6)',
    P4h: 'omit commands, paths, counts and rejected options unless the user needs them',
    P5: "Closing with gaps requires the user's choice, not inferred consent",
    P6: 'Artifacts, prompts to actors and the run file stay in English',
    P7: 'Never present an unrun check as passed or a failure as success',
    P8: 'Closing never authorizes commit, push, PR', P9: 'Verify remains optional on low',
    P13: 'independently checks requirements, scenarios, tasks',
  };
  for (const [id, anchor] of Object.entries(anchors)) has(orchestrator, anchor, id);

  const section = number => orchestrator.split(`## ${number}. `)[1]?.split(`## ${number + 1}. `)[0] ?? '';
  has(section(3), 'what you understood, the level and the next actor', 'opening');
  const reporting = section(6);
  const sharedReporting = orchestrator.split('## Reporting ')[1].split('## Skills')[0];
  has(sharedReporting, '**`adaptive` (A criterio del orquestador):** Do not apply a fixed detail preset', 'adaptive reporting');
  has(reporting, "Lead with what the result means for the user's request", 'conclusion');
  has(reporting, 'state your recommendation, why, and what the evidence does not yet support', 'decision');
  has(reporting, 'Otherwise lead with the concrete change or finding', 'progress');
  has(reporting, 'reports and the run file as evidence, not as an outline', 'evidence');
  has(reporting, 'progress commentary and the following reply as one conversation', 'continuity');
  has(reporting, 'add the new result or consequence without repeating the setup', 'new information');
  has(reporting, 'practical meaning before an internal label', 'labels');
  has(reporting, 'On resumption, at a stage change or when asked what remains', 'orientation');
  has(reporting, 'distinguish the next step from the remaining scope', 'remaining work');

  const questions = orchestrator.split('## Interaction ')[1].split('## Reporting')[0];
  has(questions, 'a decision the user owns', 'ownership');
  has(questions, 'preceding chat message, explain why the recommended choice fits', 'recommendation');
  has(questions, 'each option by what it enables, postpones or rules out', 'consequences');
  has(questions, 'before each actor dispatch, even in a batch, ask with the native question tool', 'interactive consent');
  has(questions, 'A clear answer in chat counts as an answer too', 'chat consent');
  has(questions, 'cannot scroll. Each question is one short Spanish sentence', 'form size');
  has(questions, 'at most 30 characters, options have a one-sentence description', 'form limits');
  has(questions, 'recommended option comes first and ends with ` (Recomendada)`', 'option order');
  has(questions, 'right before the question, never inside the form', 'context placement');

  const closing = section(7);
  has(closing, 'Close in the same turn with one Spanish reply for the route actually taken', 'single close');
  has(closing, 'Lead with what the user can now do or what prevented delivery', 'delivery');
  has(closing, 'approach and key decisions through their consequences', 'rationale');
  has(closing, "last actor's result, actual checks and remaining limits", 'closing evidence');
  has(closing, 'State the independent Verify result or say if no independent Verify ran', 'verification');
  has(closing, 'Do not replay the phases', 'synthesis');

  assert.doesNotMatch(orchestrator, /zero token|no token cost|prevents? compaction/i, 'N2');
  assert.equal(AGENTS.some(name => /report/.test(name)), false, 'N1: no reporting agent');
  const routeActors = ['explore', 'risk', 'plan', 'propose', 'spec', 'tasks', 'apply', 'verify'];
  for (const name of routeActors) {
    const actor = flat(`agents/mdd-${name}.md`);
    has(actor, 'explains your result to the user from this report', `A17 ${name}`);
    has(actor, 'substantive result of your phase', `A18 ${name}`);
    has(actor, 'Two to five sentences a person reads first', `P10 ${name}`);
    has(actor, 'Write the report and the artifact in English', `P12 ${name}`);
  }
  const apply = fs.readFileSync(join(root, 'agents/mdd-apply.md'), 'utf8');
  for (const heading of ['## Outcome', '## Summary', '## Details', '## Open items', '## Questions']) {
    assert.ok(apply.includes(`\n${heading}\n`), `P11: ${heading}`);
  }
});

// Builds and tests rarely notice re-encoded text, so the guidance must reach every writer.
test('installed writers keep native-write and damaged-text guidance', t => {
  const root = fixture(t);
  initProject(root);
  const installed = path => fs.readFileSync(join(root, path), 'utf8');
  for (const name of ['mdd-apply', 'mdd-verify', 'mdd-explore']) {
    const actor = installed(`agents/${name}.md`);
    assert.ok(actor.includes('## Files and text'), name);
    assert.match(actor, /Create and edit files with the host's native write and edit tools/, name);
    assert.match(actor, /Shell output is not file content/, name);
  }
  assert.match(installed('agents/mdd-apply.md'), /check your changed files for the\s+damaged-text signatures/);
  assert.match(installed('agents/mdd-verify.md'), /Always add a text-integrity check of the changed text files/);
  const coordinator = installed('agents/mdd-orchestrator.md');
  assert.match(coordinator, /\*\*Files and text\.\*\*/);
  assert.match(coordinator, /gh pr create --body-file <file>/);
  assert.match(installed('skills/mdd-pr-body/SKILL.md'), /never redirect a command's output into it/);
  assert.match(installed('agents/mdd-jd-fix.md'), /not shell rewrites/);
});

test('installedAsset rejects an unknown contract marker', t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'mdd-assets-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(join(root, 'assets/opencode/agents'), { recursive: true });
  fs.writeFileSync(join(root, 'assets/opencode/agents/mdd-plan.md'), 'x\n<!-- mdd:include contracts/unknown.md -->\n');
  assert.throws(() => installedAsset(root, 'assets/opencode/agents/mdd-plan.md'), /Unknown MDD contract/);
});

test('unregisterTuiPlugin removes only the retired MDD entry and preserves other plugins and keys', () => {
  const original = { $schema: 'https://opencode.ai/v2/cli.json', theme: { name: 'smoke' }, attention: { sound: true, notifications: false },
    plugins: ['other', RETIRED_TUI_PLUGIN_SPEC, { package: 'local.tsx', options: { flag: true } }, { package: RETIRED_TUI_PLUGIN_SPEC, options: {} }] };
  const result = unregisterTuiPlugin(JSON.stringify(original));
  assert.equal(typeof result, 'string');
  assert.ok(result.endsWith('\n'));
  assert.deepEqual(JSON.parse(result), { ...original, plugins: ['other', { package: 'local.tsx', options: { flag: true } }] });
  assert.equal(unregisterTuiPlugin(result), undefined, 'a cleaned file has nothing left to change');
  assert.deepEqual(JSON.parse(unregisterTuiPlugin(JSON.stringify({ plugins: [RETIRED_TUI_PLUGIN_SPEC] }))), { plugins: [] });
});

test('unregisterTuiPlugin leaves configs MDD never touched alone', () => {
  for (const text of [undefined, '{broken', '[]', 'null', '"text"', '{}', '{"plugins":"not-a-list"}',
    JSON.stringify({ plugins: ['other', { package: 'local.tsx' }] }),
    JSON.stringify({ plugins: ['./mdd/node_modules/my-driven-development/dist/other.js'] })]) {
    assert.equal(unregisterTuiPlugin(text), undefined, String(text));
  }
});

test('setup removes the retired sidebar from cli.json and nothing else, then stays idempotent', t => {
  const root = fixture(t);
  const original = { theme: { name: 'smoke' }, attention: { sound: true }, plugins: ['other', RETIRED_TUI_PLUGIN_SPEC, { package: 'local.tsx', options: { flag: true } }] };
  fs.writeFileSync(join(root, TUI_CONFIG_PATH), JSON.stringify(original));
  const plan = planProject(root);
  const entry = plan.find(file => file.name === TUI_CONFIG_PATH);
  assert.equal(entry?.action, 'update');
  assert.equal(plan.length, MDD_ASSETS.length + 3);
  const result = initProject(root);
  assert.equal(result.created, MDD_ASSETS.length + 2, 'cli.json is updated in place, not created');
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(join(root, 'mdd/setup-assets.json'), 'utf8')), TUI_CONFIG_PATH), false, 'cli.json is the user file and never recorded as MDD-owned');
  const firstRun = snapshot(root);
  assert.deepEqual(JSON.parse(fs.readFileSync(join(root, TUI_CONFIG_PATH), 'utf8')), { ...original, plugins: ['other', { package: 'local.tsx', options: { flag: true } }] });
  assert.equal(planProject(root).some(file => file.name === TUI_CONFIG_PATH), false);
  const cleaned = fs.readFileSync(join(root, TUI_CONFIG_PATH), 'utf8');
  assert.equal(initProject(root).created, 0);
  assert.equal(fs.readFileSync(join(root, TUI_CONFIG_PATH), 'utf8'), cleaned);
  assert.deepEqual(snapshot(root), firstRun, 'the second run is byte-identical to the first');
});

for (const [label, text] of [['malformed', '{broken'], ['foreign', JSON.stringify({ plugins: ['other'], theme: 'x' })]]) {
  test(`a ${label} cli.json without the MDD entry is left byte-for-byte and does not block setup`, t => {
    const root = fixture(t);
    fs.writeFileSync(join(root, TUI_CONFIG_PATH), text);
    assert.equal(planProject(root).some(file => file.name === TUI_CONFIG_PATH), false);
    assert.equal(initProject(root).created, MDD_ASSETS.length + 2);
    assert.equal(fs.readFileSync(join(root, TUI_CONFIG_PATH), 'utf8'), text);
    assert.equal(fs.readFileSync(join(root, LOADER_PATH), 'utf8'), LOADER_TEXT);
  });
}

test('a tui.json from OpenCode V1 no longer blocks setup and is never touched', t => {
  const root = fixture(t);
  const text = JSON.stringify({ theme: 'user-theme', plugin: ['user-plugin'] });
  fs.writeFileSync(join(root, 'tui.json'), text);
  initProject(root);
  assert.equal(fs.readFileSync(join(root, 'tui.json'), 'utf8'), text);
  assert.equal(fs.existsSync(join(root, TUI_CONFIG_PATH)), false);
});

test('setup migrates a recorded older asset above the packaged size limit without relaxing ownership', t => {
  const root = fixture(t); initProject(root);
  const name = 'agents/mdd-orchestrator.md';
  const legacy = 'x'.repeat(16015);
  fs.writeFileSync(join(root, name), legacy);
  assert.throws(() => initProject(root, true), /refuses to overwrite different content: agents\/mdd-orchestrator.md/);
  assert.equal(fs.readFileSync(join(root, name), 'utf8'), legacy);
  const metadata = join(root, 'mdd/setup-assets.json');
  const manifest = JSON.parse(fs.readFileSync(metadata, 'utf8'));
  manifest[name] = assetText(root, name, 65536).digest;
  fs.writeFileSync(metadata, JSON.stringify(manifest));
  initProject(root, true);
  assert.equal(assetText(root, name).digest, installedAsset(PACKAGE_ROOT, 'assets/opencode/agents/mdd-orchestrator.md').digest);
});

test('update replaces a recorded older composed agent but refuses a user-edited one', t => {
  const root = fixture(t); initProject(root);
  const name = 'agents/mdd-plan.md';
  // A user edit after install: the digest no longer matches the recorded one.
  fs.writeFileSync(join(root, name), 'user edit');
  const before = snapshot(root);
  assert.throws(() => initProject(root, true), /refuses to overwrite different content: agents\/mdd-plan.md/);
  assert.throws(() => initProject(root), /refuses to overwrite/);
  assert.deepEqual(snapshot(root), before);
});

const retiredDesign = 'agents/mdd-design.md';
const setupLedger = 'mdd/setup-assets.json';

function legacyDesignFixture(t, recorded = true) {
  const root = fixture(t);
  initProject(root);
  fs.writeFileSync(join(root, retiredDesign), '# Legacy Design\n');
  fs.writeFileSync(join(root, 'agents/custom.md'), 'unrelated agent');
  if (recorded) {
    const ledger = join(root, setupLedger);
    const manifest = JSON.parse(fs.readFileSync(ledger, 'utf8'));
    manifest[retiredDesign] = assetText(root, retiredDesign).digest;
    fs.writeFileSync(ledger, JSON.stringify(manifest));
  }
  return root;
}

test('legacy Design retirement removes only the unchanged recorded asset and is idempotent', t => {
  const root = legacyDesignFixture(t);
  assert.equal(planProject(root, true).find(file => file.name === retiredDesign)?.action, 'remove');
  initProject(root, true);
  assert.equal(fs.existsSync(join(root, retiredDesign)), false);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(join(root, setupLedger), 'utf8')), retiredDesign), false);
  assert.equal(fs.readFileSync(join(root, 'agents/custom.md'), 'utf8'), 'unrelated agent');
  const before = snapshot(root);
  assert.equal(initProject(root, true).created, 0);
  assert.deepEqual(snapshot(root), before);
});

test('legacy Design retirement refuses edited recorded bytes before any setup writes', t => {
  const root = legacyDesignFixture(t);
  fs.writeFileSync(join(root, retiredDesign), 'user edit');
  fs.rmSync(join(root, LOADER_PATH)); // Setup would otherwise make a visible write.
  const before = snapshot(root);
  const reconciliation = /agents\/mdd-design\.md.*reconciled explicitly/;
  assert.throws(() => planProject(root, true), reconciliation);
  assert.throws(() => initProject(root, true), reconciliation);
  assert.deepEqual(snapshot(root), before);
});

test('legacy Design retirement preserves an unrecorded copy without claiming it', t => {
  const root = legacyDesignFixture(t, false);
  const before = snapshot(root);
  assert.equal(planProject(root, true).some(file => file.name === retiredDesign), false);
  initProject(root, true);
  assert.deepEqual(snapshot(root), before);
});

test('init refuses a conflicting owned file before creating other assets', t => {
  const root = fixture(t); const path = join(root, 'agents/mdd-verify.md'); fs.mkdirSync(join(root, 'agents'), { recursive: true });
  fs.writeFileSync(path, 'existing user content'); const before = snapshot(root);
  assert.throws(() => initProject(root), /refuses to overwrite/); assert.deepEqual(snapshot(root), before);
});

test('init installs all namespaced Judgment Day actors as composed and preserves foreign actors', t => {
  const root = fixture(t);
  fs.mkdirSync(join(root, 'agents'));
  fs.writeFileSync(join(root, 'agents/jd-judge-a.md'), 'foreign judge');
  initProject(root);
  for (const role of ['mdd-jd-judge-a', 'mdd-jd-judge-b', 'mdd-jd-fix']) {
    const name = `assets/opencode/agents/${role}.md`;
    assert.ok(MDD_ASSETS.includes(name), role);
    assert.equal(fs.readFileSync(join(root, `agents/${role}.md`), 'utf8'), composed(name));
  }
  assert.equal(fs.readFileSync(join(root, 'agents/jd-judge-a.md'), 'utf8'), 'foreign judge');
  assert.equal(initProject(root).created, 0);
});

test('init refuses foreign content at each namespaced Judgment Day destination without partial writes', t => {
  for (const role of ['mdd-jd-judge-a', 'mdd-jd-judge-b', 'mdd-jd-fix']) {
    const root = fixture(t);
    fs.mkdirSync(join(root, 'agents'));
    fs.writeFileSync(join(root, `agents/${role}.md`), 'foreign content');
    const before = snapshot(root);
    assert.throws(() => initProject(root), /refuses to overwrite/);
    assert.deepEqual(snapshot(root), before);
  }
});

test('init installs the complete Judgment Day skill/reference pair and keeps unrelated shared skills', t => {
  const root = fixture(t);
  fs.mkdirSync(join(root, 'skills/judgment-day'), { recursive: true });
  fs.writeFileSync(join(root, 'skills/judgment-day/SKILL.md'), 'foreign standalone skill');
  initProject(root);
  for (const file of ['SKILL.md', 'references/prompts-and-formats.md']) {
    const source = `assets/opencode/skills/mdd-judgment-day/${file}`;
    assert.ok(MDD_ASSETS.includes(source));
    assert.equal(fs.readFileSync(join(root, `skills/mdd-judgment-day/${file}`), 'utf8'), fs.readFileSync(source, 'utf8'));
  }
  const before = snapshot(root);
  assert.equal(initProject(root).created, 0); assert.deepEqual(snapshot(root), before);
  assert.equal(fs.readFileSync(join(root, 'skills/judgment-day/SKILL.md'), 'utf8'), 'foreign standalone skill');
});

for (const file of ['SKILL.md', 'references/prompts-and-formats.md']) {
  test(`init preserves foreign Judgment Day ${file} before any partial installation`, t => {
    const root = fixture(t); const path = join(root, `skills/mdd-judgment-day/${file}`);
    fs.mkdirSync(join(path, '..'), { recursive: true }); fs.writeFileSync(path, 'foreign content');
    const before = snapshot(root);
    assert.throws(() => initProject(root), /refuses to overwrite/); assert.deepEqual(snapshot(root), before);
  });
}

// An installation from before the question session has neither mdd-grill file. Updating must add
// both and replace the recorded older coordinator without touching a user's own grilling skills.
test('update from a release without mdd-grill adds the skill pair and keeps the user grilling skills', t => {
  const root = fixture(t);
  const foreign = ['skills/grilling/SKILL.md', 'skills/grill-me/SKILL.md', 'skills/grill-with-docs/SKILL.md'];
  for (const name of foreign) { fs.mkdirSync(join(root, name, '..'), { recursive: true }); fs.writeFileSync(join(root, name), `foreign ${name}`); }
  initProject(root);
  const grill = ['skills/mdd-grill/SKILL.md', 'skills/mdd-grill/NOTICE'];
  const ledger = join(root, 'mdd/setup-assets.json'), manifest = JSON.parse(fs.readFileSync(ledger, 'utf8'));
  for (const name of grill) { fs.rmSync(join(root, name)); delete manifest[name]; }
  fs.rmdirSync(join(root, 'skills/mdd-grill'));
  const older = '---\nmode: primary\n---\n\nAn older coordinator without the question session.\n';
  fs.writeFileSync(join(root, 'agents/mdd-orchestrator.md'), older);
  manifest['agents/mdd-orchestrator.md'] = assetText(root, 'agents/mdd-orchestrator.md').digest;
  fs.writeFileSync(ledger, JSON.stringify(manifest));
  const result = initProject(root, true);
  assert.equal(result.created, grill.length);
  for (const name of grill) assert.equal(fs.readFileSync(join(root, name), 'utf8'), fs.readFileSync(`assets/opencode/${name}`, 'utf8'), name);
  assert.equal(fs.readFileSync(join(root, 'agents/mdd-orchestrator.md'), 'utf8'), composed('assets/opencode/agents/mdd-orchestrator.md'));
  for (const name of foreign) assert.equal(fs.readFileSync(join(root, name), 'utf8'), `foreign ${name}`, name);
  const recorded = JSON.parse(fs.readFileSync(ledger, 'utf8'));
  for (const name of grill) assert.equal(recorded[name], assetText(root, name).digest, name);
  assert.ok(Buffer.byteLength(fs.readFileSync(ledger)) < 16384, 'the ledger stays inside its read bound');
  assert.equal(initProject(root, true).created, 0);
});

for (const file of ['SKILL.md', 'NOTICE']) {
  test(`init preserves a foreign mdd-grill ${file} before any partial installation`, t => {
    const root = fixture(t); const path = join(root, `skills/mdd-grill/${file}`);
    fs.mkdirSync(join(path, '..'), { recursive: true }); fs.writeFileSync(path, 'foreign content');
    const before = snapshot(root);
    assert.throws(() => initProject(root), /refuses to overwrite different content: skills\/mdd-grill/);
    assert.deepEqual(snapshot(root), before);
  });
}

const EXPLAIN = ['SKILL.md', 'assets/template.html', 'references/authoring.md'];

test('init installs the mdd-explain skill, template and reference verbatim, records them and routes explicit artifact requests only', t => {
  const root = fixture(t);
  initProject(root);
  const ledger = join(root, 'mdd/setup-assets.json'), manifest = JSON.parse(fs.readFileSync(ledger, 'utf8'));
  for (const file of EXPLAIN) {
    const source = `assets/opencode/skills/mdd-explain/${file}`, name = `skills/mdd-explain/${file}`;
    assert.ok(MDD_ASSETS.includes(source), source);
    assert.equal(fs.readFileSync(join(root, name), 'utf8'), fs.readFileSync(source, 'utf8'), name);
    assert.equal(manifest[name], assetText(PACKAGE_ROOT, source).digest, name);
  }
  const orchestrator = fs.readFileSync(join(root, 'agents/mdd-orchestrator.md'), 'utf8');
  assert.match(orchestrator, /Read the installed skill `mdd-explain`/);
  assert.match(orchestrator, /native `general`/);
  assert.match(orchestrator, /starts no run/);
  assert.match(orchestrator, /Question, explanation, investigation \| Answer directly\./);
  assert.equal(fs.existsSync(join(root, 'agents/mdd-explain.md')), false, 'the skill adds no actor');
  const before = snapshot(root);
  assert.equal(initProject(root).created, 0); assert.deepEqual(snapshot(root), before);
});

test('update from a ledger without mdd-explain adds all three files and keeps an unrelated skill', t => {
  const root = fixture(t);
  fs.mkdirSync(join(root, 'skills/explain'), { recursive: true }); fs.writeFileSync(join(root, 'skills/explain/SKILL.md'), 'foreign explain skill');
  initProject(root);
  const ledger = join(root, 'mdd/setup-assets.json'), manifest = JSON.parse(fs.readFileSync(ledger, 'utf8'));
  const names = EXPLAIN.map(file => `skills/mdd-explain/${file}`);
  for (const name of names) { fs.rmSync(join(root, name)); delete manifest[name]; }
  fs.rmdirSync(join(root, 'skills/mdd-explain/assets')); fs.rmdirSync(join(root, 'skills/mdd-explain/references')); fs.rmdirSync(join(root, 'skills/mdd-explain'));
  fs.writeFileSync(ledger, JSON.stringify(manifest));
  const result = initProject(root, true);
  assert.equal(result.created, names.length);
  for (const name of names) assert.equal(fs.readFileSync(join(root, name), 'utf8'), fs.readFileSync(`assets/opencode/${name}`, 'utf8'), name);
  assert.equal(fs.readFileSync(join(root, 'skills/explain/SKILL.md'), 'utf8'), 'foreign explain skill');
  const recorded = JSON.parse(fs.readFileSync(ledger, 'utf8'));
  for (const name of names) assert.equal(recorded[name], assetText(root, name).digest, name);
  assert.ok(Buffer.byteLength(fs.readFileSync(ledger)) < 16384, 'the ledger stays inside its read bound');
  assert.equal(initProject(root, true).created, 0);
});

for (const file of EXPLAIN) {
  test(`init preserves a foreign mdd-explain ${file} before any partial installation`, t => {
    const root = fixture(t); const path = join(root, `skills/mdd-explain/${file}`);
    fs.mkdirSync(join(path, '..'), { recursive: true }); fs.writeFileSync(path, 'foreign content');
    const before = snapshot(root);
    assert.throws(() => initProject(root), /refuses to overwrite different content: skills\/mdd-explain/);
    assert.deepEqual(snapshot(root), before);
  });
}

const SHIP = ['skills/mdd-ship/SKILL.md', 'commands/ship.md'];

function assertShipInstalled(root) {
  const ledger = fs.readFileSync(join(root, 'mdd/setup-assets.json'));
  const manifest = JSON.parse(ledger);
  for (const name of SHIP) {
    const source = `assets/opencode/${name}`;
    assert.deepEqual(fs.readFileSync(join(root, name)), fs.readFileSync(source), name);
    assert.equal(manifest[name], assetText(PACKAGE_ROOT, source).digest, name);
  }
  assert.ok(ledger.length < 16384, 'the ledger stays inside its read bound');
}

test('init installs the mdd-ship skill and command verbatim and records both once', t => {
  const root = fixture(t);
  initProject(root);
  assertShipInstalled(root);
  const before = snapshot(root);
  assert.equal(initProject(root).created, 0);
  assert.deepEqual(snapshot(root), before);
});

for (const name of SHIP) {
  test(`init refuses a foreign ${name} without partially installing assets`, t => {
    const root = fixture(t);
    const path = join(root, name);
    fs.mkdirSync(join(path, '..'), { recursive: true });
    fs.writeFileSync(path, 'foreign content');
    const before = snapshot(root);
    assert.throws(() => initProject(root), error => error.message.startsWith(`MDD init refuses to overwrite different content: ${name}.`));
    assert.deepEqual(snapshot(root), before);
  });
}

test('update adds both ship assets missing from the ledger and preserves an unrelated command', t => {
  const root = fixture(t);
  initProject(root);
  const ledger = join(root, 'mdd/setup-assets.json');
  const manifest = JSON.parse(fs.readFileSync(ledger));
  for (const name of SHIP) { fs.rmSync(join(root, name)); delete manifest[name]; }
  fs.writeFileSync(ledger, JSON.stringify(manifest));
  const other = join(root, 'commands/other.md');
  fs.writeFileSync(other, 'foreign command');
  assert.equal(initProject(root, true).created, SHIP.length);
  assertShipInstalled(root);
  assert.equal(fs.readFileSync(other, 'utf8'), 'foreign command');
});

test('doctor flags an edited ship command and clears the action after restoration', async t => {
  const root = fixture(t);
  initProject(root);
  const command = join(root, 'commands/ship.md');
  const original = fs.readFileSync(command);
  const check = async () => (await doctor(root)).checks.find(item => item.check === 'agents-and-skills');
  fs.appendFileSync(command, '\nuser edit\n');
  const before = snapshot(root);
  const edited = await check();
  assert.equal(edited.status, 'action');
  assert.match(edited.message, /agente, skill o comando/);
  assert.deepEqual(snapshot(root), before);
  fs.writeFileSync(command, original);
  const restored = await check();
  assert.equal(restored.status, 'ok');
  assert.match(restored.message, /agentes, skills y comandos/);
});

test('init refuses linked target directories without writing outside the target', t => {
  const root = fixture(t); const outside = fixture(t, false);
  link(outside, join(root, 'agents'));
  const before = snapshot(outside); assert.throws(() => initProject(root)); assert.deepEqual(snapshot(outside), before);
});
test('init requires a locally installed built package and never installs dependencies itself', t => {
  const root = fixture(t, false); const before = snapshot(root);
  assert.throws(() => initProject(root), /Run mdd setup/); assert.deepEqual(snapshot(root), before);
});
test('init refuses hardlinked owned files without replacement', t => {
  const root = fixture(t); const shared = join(root, 'shared.md'); fs.writeFileSync(shared, 'existing');
  fs.mkdirSync(join(root, 'agents'), { recursive: true }); fs.linkSync(shared, join(root, 'agents/mdd-plan.md'));
  assert.throws(() => initProject(root)); assert.equal(fs.readFileSync(shared, 'utf8'), 'existing');
});

test('doctor reports missing setup read-only without creating settings or metadata', async t => {
  const root = fixture(t, false); const before = snapshot(root);
  const report = await doctor(root);
  assert.equal(report.ready, false); assert.deepEqual(snapshot(root), before);
  assert.equal(report.scope, 'global-installation-only');
  assert.ok(report.checks.some(check => check.check === 'installed-package' && check.status === 'action'));
  assert.ok(report.checks.some(check => check.check === 'agents-and-skills' && check.status === 'action'));
  assert.ok(report.checks.some(check => check.check === 'settings' && check.status === 'ok'));
  assert.equal(fs.existsSync(join(root, 'mdd')), false);
});

test('doctor is ready after install, runs only the retained checks and changes nothing', async t => {
  const root = fixture(t); initProject(root);
  const before = snapshot(root); const report = await doctor(root);
  assert.equal(report.ready, true, JSON.stringify(report, null, 2));
  assert.deepEqual(report.checks.map(check => check.check),
    // Deliberately extended: one offline, informational optional-integrations check is appended last.
    ['workspace', 'node', 'installed-package', 'build', 'dependencies', 'agents-and-skills', 'loader', 'package-freshness', 'settings', 'integrations']);
  assert.ok(report.checks.every(check => check.status !== 'action'));
  assert.equal(report.checks.find(check => check.check === 'dependencies').status, 'ok');
  assert.equal(report.checks.find(check => check.check === 'integrations').status, 'info');
  assert.equal(report.checks.find(check => check.check === 'package-freshness').status, 'ok');
  assert.match(report.checks.find(check => check.check === 'settings').message, /Perfil activo .default./);
  // Engram is now an optional integration named only inside that one info check; retired subsystems stay absent.
  assert.doesNotMatch(JSON.stringify(report.checks.filter(check => check.check !== 'integrations')), /engram|preflight|telemetr|storage/i);
  assert.doesNotMatch(JSON.stringify(report), /preflight|telemetr|storage/i);
  assert.deepEqual(snapshot(root), before);
});

test('optional integrations never change readiness: absent, broken, conflicting or unreadable states stay informational and offline', async t => {
  const root = fixture(t); initProject(root);
  const trap = { fetch: () => assert.fail('doctor must not use the network'), run: () => assert.fail('doctor must not start a subprocess') };
  t.mock.method(globalThis, 'fetch', () => assert.fail('doctor must not use the network'));
  const baseline = await doctor(root, trap);
  assert.equal(baseline.ready, true, JSON.stringify(baseline, null, 2));
  const coreOnly = report => JSON.stringify(report.checks.filter(check => check.check !== 'integrations'));
  const states = [
    '{ broken',
    JSON.stringify({ mcp: { servers: { engram: { type: 'local', command: ['/somewhere/else/engram', 'mcp'] }, context7: { type: 'local', command: ['x'] } } } }),
    JSON.stringify({ mcp: { servers: { codegraph: { enabled: false } } } }),
  ];
  for (const text of states) {
    fs.writeFileSync(join(root, 'opencode.json'), text);
    const before = snapshot(root); const report = await doctor(root, trap);
    const info = report.checks.find(check => check.check === 'integrations');
    assert.equal(info.status, 'info');
    assert.match(info.message, /Integraciones opcionales/);
    assert.equal(report.ready, true, JSON.stringify(report, null, 2));
    assert.equal(coreOnly(report), coreOnly(baseline));
    assert.deepEqual(snapshot(root), before, 'doctor changes nothing');
  }
  // A genuine core problem still decides readiness, independently of the optional check.
  fs.rmSync(join(root, LOADER_PATH));
  const broken = await doctor(root, trap);
  assert.equal(broken.ready, false);
  assert.equal(broken.checks.find(check => check.check === 'integrations').status, 'info');
});

test('doctor points an installed package that differs from the running one at mdd-ai use, not at the retired in-place update', async t => {
  const root = fixture(t); initProject(root);
  fs.appendFileSync(join(root, 'mdd/node_modules/my-driven-development/dist/shared/safe-paths.js'), '\n// stale runtime\n');
  const before = snapshot(root); const report = await doctor(root);
  const freshness = report.checks.find(check => check.check === 'package-freshness');
  assert.equal(freshness.status, 'info');
  assert.match(freshness.message, /mdd-ai use dev/);
  assert.match(freshness.message, /mdd-ai use <versión>/);
  assert.doesNotMatch(freshness.message, /mdd-ai update/);
  assert.deepEqual(snapshot(root), before);
});

test('doctor reports the active preferences from the global settings', async t => {
  const root = fixture(t); initProject(root);
  const settings = defaultSettings(); settings.profiles.default.answers = { mode: 'automatic', summary: 'detailed' }; saveSettings(root, settings);
  const report = await doctor(root);
  assert.equal(report.ready, true);
  assert.match(report.checks.find(check => check.check === 'settings').message, /Modo: automatic\. Detalle: detailed\./);
  delete settings.profiles.default.answers.summary;
  saveSettings(root, settings);
  const unset = await doctor(root);
  assert.match(unset.checks.find(check => check.check === 'settings').message, /Modo: automatic\. Detalle: adaptive\./);
});

test('doctor flags a hand-edited installed agent, a raw uncomposed agent and a missing loader', async t => {
  const root = fixture(t); initProject(root);
  const agent = join(root, 'agents/mdd-plan.md');
  fs.writeFileSync(agent, `${fs.readFileSync(agent, 'utf8')}\nuser edit\n`);
  let report = await doctor(root);
  assert.equal(report.ready, false);
  assert.equal(report.checks.find(check => check.check === 'agents-and-skills').status, 'action');
  // The raw asset with its include markers is not what MDD installs.
  fs.writeFileSync(agent, assetText(PACKAGE_ROOT, 'assets/opencode/agents/mdd-plan.md').content);
  report = await doctor(root);
  assert.equal(report.checks.find(check => check.check === 'agents-and-skills').status, 'action');
  fs.writeFileSync(agent, composed('assets/opencode/agents/mdd-plan.md'));
  fs.rmSync(join(root, LOADER_PATH));
  report = await doctor(root);
  assert.equal(report.checks.find(check => check.check === 'agents-and-skills').status, 'ok');
  assert.equal(report.checks.find(check => check.check === 'loader').status, 'action');
  assert.equal(report.ready, false);
});

test('doctor flags a missing plugin dependency', async t => {
  const root = fixture(t); initProject(root);
  const plugin = join(root, 'mdd/node_modules/@opencode/plugin');
  fs.rmSync(plugin, { recursive: true, force: true });
  const before = snapshot(root); const report = await doctor(root);
  assert.equal(report.ready, false);
  assert.equal(report.checks.find(check => check.check === 'dependencies').status, 'action');
  assert.deepEqual(snapshot(root), before);
  assert.equal(fs.lstatSync(plugin, { throwIfNoEntry: false }), undefined);
});

test('doctor accepts a resolvable OpenCode plugin without enforcing an exact version', async t => {
  const root = fixture(t); initProject(root);
  const pkg = join(root, 'mdd/node_modules/my-driven-development');
  const plugin = join(pkg, 'node_modules/@opencode/plugin');
  const manifest = join(plugin, 'package.json');
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(join(plugin, 'index.js'), '');

  for (const version of ['2.0.22', '2.6.0']) {
    fs.writeFileSync(manifest, JSON.stringify({ name: '@opencode/plugin', version, main: 'index.js' }));
    assert.equal(findPackageJSON('@opencode/plugin', join(pkg, 'package.json')), manifest);

    const before = snapshot(root);
    const report = await doctor(root);
    assert.equal(report.checks.find(check => check.check === 'dependencies').status, 'ok', version);
    assert.equal(report.ready, true, version);
    assert.deepEqual(snapshot(root), before);
  }
});

test('doctor does not echo malformed configuration', async t => {
  const root = fixture(t); initProject(root); fs.writeFileSync(join(root, 'mdd/mdd.config.json'), '{"secret":"do-not-print"');
  const before = snapshot(root); const report = await doctor(root);
  assert.equal(report.ready, false); assert.ok(!JSON.stringify(report).includes('do-not-print')); assert.deepEqual(snapshot(root), before);
  assert.equal(report.checks.find(check => check.check === 'settings').status, 'action');
});

test('doctor accepts settings with retired keys and reports them ready', async t => {
  const root = fixture(t); initProject(root);
  fs.writeFileSync(join(root, 'mdd/mdd.config.json'), JSON.stringify({ ...defaultSettings(), engram: { endpoint: 'http://127.0.0.1:7437' }, telemetry: { enabled: true }, workers: { enabled: false } }));
  const report = await doctor(root);
  assert.equal(report.ready, true, JSON.stringify(report));
});

test('installed and source config editors refuse without a TTY and save preferences with one', async t => {
  const root = fixture(t);
  const installedCli = join(root, 'mdd/node_modules/my-driven-development/dist/cli.js');
  for (const cli of [installedCli, resolve('dist/cli.js')]) {
    const result = spawnSync(process.execPath, [cli, 'config'], { cwd: root, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /terminal interactiva/);
  }
  assert.equal(fs.existsSync(join(root, 'mdd/mdd.config.json')), false);
  const installedUI = await import(pathToFileURL(join(root, 'mdd/node_modules/my-driven-development/dist/config/config-ui.js')).href);
  for (const editor of [runConfigUI, installedUI.runConfigUI]) {
    const lines = ['3', '1', '2', '4'];
    assert.equal(await editor(root, { isTTY: true, read: async () => lines.shift(), write() {} }), 'saved');
    const saved = JSON.parse(fs.readFileSync(join(root, 'mdd/mdd.config.json'), 'utf8'));
    assert.deepEqual(saved.profiles.default.answers, { mode: 'automatic', summary: 'medium' });
    fs.unlinkSync(join(root, 'mdd/mdd.config.json'));
  }
});

test('CLI doctor uses fake global roots; retired init and target arguments are rejected', t => {
  const root = fixture(t); initProject(root); const cli = resolve('dist/cli.js');
  const report = spawnSync(process.execPath, [cli, 'doctor'], { cwd: root, encoding: 'utf8' }); assert.equal(report.status, 0, report.stderr);
  assert.equal(JSON.parse(report.stdout).ready, true);
  const init = spawnSync(process.execPath, [cli, 'init'], { cwd: root, encoding: 'utf8' }); assert.equal(init.status, 2);
  assert.match(init.stderr, /Comando desconocido: init/);
  const extra = spawnSync(process.execPath, [cli, 'doctor', 'extra'], { cwd: root, encoding: 'utf8' }); assert.equal(extra.status, 2);
  const retired = spawnSync(process.execPath, [cli, 'setup', root], { encoding: 'utf8' }); assert.equal(retired.status, 2); assert.match(retired.stderr, /Uso: mdd-ai setup/);
  const missing = fixture(t, false);
  const notReady = spawnSync(process.execPath, [cli, 'doctor'], { cwd: missing, encoding: 'utf8', env: { ...process.env, HOME: join(missing, '..'), USERPROFILE: join(missing, '..'), XDG_CONFIG_HOME: join(missing, '..') } });
  assert.equal(notReady.status, 1);
  assert.equal(JSON.parse(notReady.stdout).ready, false);
});

test('supported Node version boundaries accept 24.6+/24.x and 26.4+/26.x and reject the rest', () => {
  assert.equal(isSupportedNodeVersion('24.6.0'), true);
  assert.equal(isSupportedNodeVersion('24.13.4'), true);
  assert.equal(isSupportedNodeVersion('26.4.0'), true);
  assert.equal(isSupportedNodeVersion('26.9.0'), true);
  assert.equal(isSupportedNodeVersion('24.5.9'), false);
  assert.equal(isSupportedNodeVersion('25.0.0'), false);
  assert.equal(isSupportedNodeVersion('26.3.9'), false);
});
