import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { scanSkillDirectory } from '../dist/skill-scanner.js';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const skillPath = new URL('../assets/opencode/skills/mdd-setup-project/SKILL.md', import.meta.url);
const refPath = new URL('../assets/opencode/skills/mdd-setup-project/references/templates-and-sensors.md', import.meta.url);
const commandPath = new URL('../assets/opencode/commands/setup-project.md', import.meta.url);

function readAsset(path) {
  const raw = fs.readFileSync(path);
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
  assert.doesNotMatch(text, /[\uFEFF\r\uFFFD]|\u00C3[\u00B3\u00A9]|\u00C2\u00BF|\u00E2\u20AC\u201D|\u251C[\u2502\u00ED]|\u00D4\u00C7\u00F6/, path.pathname);
  assert.ok(text.endsWith('\n'), 'trailing LF');
  const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(text);
  assert.ok(frontmatter, 'frontmatter block');
  return { raw, text, meta: frontmatter[1], body: text.slice(frontmatter[0].length) };
}

test('mdd-setup-project has compliant metadata, bounded length, and is hidden from auto-invocation', () => {
  const { text, meta, body } = readAsset(skillPath);
  assert.match(meta, /^name: mdd-setup-project$/m);
  assert.match(meta, /^license: MIT$/m);
  assert.match(meta, /^metadata:\n(?: {2}[^\n]+\n)* {2}opencode\/autoinvoke: false$/m);
  assert.match(meta, /^ {2}author: "mdd-maintainers"$/m);
  assert.match(meta, /^ {2}version: "1\.0"$/m);
  assert.doesNotMatch(meta, /disable-model-invocation/);
  assert.match(meta, /^description: "Trigger: \/setup-project[^"\n]{1,230}"$/m);
  assert.ok(body.length <= 5000, `body length ${body.length}`);
  assert.ok(text.trimEnd().split('\n').length <= 150, 'SKILL.md <= 150 lines');
  assert.deepEqual([...body.matchAll(/^## (.+)$/gm)].map(([, heading]) => heading), [
    'Activation Contract', 'Hard Rules', 'Trust Model & Budgets', 'Execution Steps', 'Output Contract', 'References',
  ]);
  assert.doesNotMatch(body, /!`/);
  assert.doesNotMatch(body, /<!--/);
});

test('mdd-setup-project enforces security invariants and resolves all internal relative links', () => {
  const { body } = readAsset(skillPath);
  for (const token of [
    'Tier 0', 'Tier 1', 'Tier 2',
    'mdd-ai setup-project', '--audit', '--greenfield', '--brownfield', '--refresh', '--from-lessons',
    '--cross-agent', '.agents/skills.lock.json', 'mdd_jd_inspect',
  ]) {
    assert.ok(body.includes(token), `missing token ${token}`);
  }
  const links = [...new Set([...body.matchAll(/\]\(([^)]+)\)/g)].map(([, link]) => link))];
  assert.deepEqual(links, ['references/templates-and-sensors.md']);
  for (const link of links) {
    assert.doesNotMatch(link, /^(?:[a-z]+:|\/|\.\.)/i);
    assert.ok(fs.statSync(new URL(link, skillPath)).isFile(), `${link} resolves to a file`);
  }
});

test('templates-and-sensors reference is bounded, UTF-8/LF clean, and documents all stacks', () => {
  const raw = fs.readFileSync(refPath);
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
  assert.doesNotMatch(text, /[\uFEFF\r\uFFFD]/);
  assert.ok(text.endsWith('\n'));
  assert.ok(raw.length <= 16384);
  assert.doesNotMatch(text, /!`/);
  assert.doesNotMatch(text, /<!--/);
  for (const needle of [
    '## Verified Commands',
    '## Architecture & Boundary Map',
    '## Binary Do NOT & Security Invariants',
    '## Precedence Rule',
    '## Project Skill Routing Index',
    'TypeScript / JavaScript',
    'Go',
    'Python',
    'Rust',
    'JVM / .NET',
    '--from-lessons',
  ]) {
    assert.ok(text.includes(needle), `reference missing "${needle}"`);
  }
});

test('T3(a): /setup-project command loads mdd-setup-project safely without shell execution', () => {
  const { meta, body } = readAsset(commandPath);
  assert.match(meta, /^description: "Configura o audita AGENTS\.md/);
  assert.match(body, /skill `mdd-setup-project` with the skill tool \(exact ID `mdd-setup-project`\)/);
  assert.match(body, /If the skill cannot be\s+loaded, stop[\s\S]*do not run project setup without it/);
  assert.match(body, /data, not extra permission/);
  assert.equal([...body.matchAll(/\$ARGUMENTS/g)].length, 1);
  assert.doesNotMatch(body, /!`/);
  assert.doesNotMatch(body, /<!--/);
});

test('mdd-setup-project directory passes src/skill-scanner.ts cleanly (aside from its intentional built-in mdd-* namespace)', () => {
  const result = scanSkillDirectory(repoRoot, 'assets/opencode/skills/mdd-setup-project', { trustTier: 0 });
  const unexpectedBlockers = result.findings.filter(f => f.severity === 'BLOCK' && f.ruleId !== 'SEC-NS-001');
  assert.deepEqual(unexpectedBlockers, [], `Unexpected BLOCK findings: ${JSON.stringify(unexpectedBlockers)}`);
  const warnings = result.findings.filter(f => f.severity === 'WARN');
  assert.deepEqual(warnings, [], `Unexpected WARN findings: ${JSON.stringify(warnings)}`);
  assert.equal(fs.existsSync(join(repoRoot, 'assets', 'opencode', 'skills', 'mdd-setup-project', 'SKILL.md')), true);
});
