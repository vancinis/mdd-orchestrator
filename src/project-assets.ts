import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { scopedPath } from './shared/safe-paths.js';
import { MODEL_ROLES, agentFor } from './settings.js';

export const PACKAGE_ROOT = fileURLToPath(new URL('../', import.meta.url));

/** Free's package-only contract is loaded by the plugin, not expanded in the installed agents. */
export const FREE_COORDINATOR_ASSET = 'assets/opencode/contracts/free-coordinator.md';
const COMMON_COORDINATOR_ASSET = 'assets/opencode/contracts/coordinator-common.md';
const FREE_LIMIT = 32 * 1024;

/** Shared guides composed into the agents at install time. They are never installed on their own. */
export const MDD_CONTRACTS = Object.freeze([
  COMMON_COORDINATOR_ASSET,
  'assets/opencode/contracts/workflow.md',
  'assets/opencode/contracts/run-file.md',
  'assets/opencode/contracts/actor.md',
  'assets/opencode/contracts/task-graph.md',
]);

/** Assets installed into the user's OpenCode config, where the host resolves them by name. */
export const MDD_ASSETS = Object.freeze([
  ...MODEL_ROLES.map(role => `assets/opencode/agents/${agentFor(role)}.md`),
  'assets/opencode/skills/mdd-cleanup/SKILL.md', 'assets/opencode/skills/mdd-doc/SKILL.md',
  'assets/opencode/skills/mdd-pr-body/SKILL.md',
  'assets/opencode/skills/mdd-pr-body/assets/template.md',
  'assets/opencode/skills/mdd-judgment-day/SKILL.md',
  'assets/opencode/skills/mdd-judgment-day/references/prompts-and-formats.md',
  'assets/opencode/skills/mdd-grill/SKILL.md', 'assets/opencode/skills/mdd-grill/NOTICE',
  'assets/opencode/skills/mdd-explain/SKILL.md', 'assets/opencode/skills/mdd-explain/assets/template.html',
  'assets/opencode/skills/mdd-explain/references/authoring.md',
  'assets/opencode/skills/mdd-ship/SKILL.md', 'assets/opencode/commands/ship.md',
  'assets/opencode/plugins/mdd-profile/tui.ts',
]);

// These skill IDs can already belong to the user. Keep even identical copies out of host ownership.
export const MDD_PACKAGED_ASSETS = Object.freeze([
  ...MDD_ASSETS, ...MDD_CONTRACTS, FREE_COORDINATOR_ASSET,
  'assets/opencode/skills/work-unit-commits/SKILL.md', 'assets/opencode/skills/work-unit-commits/NOTICE',
  'assets/opencode/skills/skill-creator/SKILL.md', 'assets/opencode/skills/skill-creator/NOTICE',
  'assets/opencode/skills/skill-creator/references/skill-style-guide.md',
  'assets/opencode/skills/skill-registry/SKILL.md', 'assets/opencode/skills/skill-registry/NOTICE',
  'assets/opencode/skills/skill-registry/assets/refresh.mjs',
]);

type Asset = { path: string; content: string; digest: string };
const digestOf = (text: string) => createHash('sha256').update(text).digest('hex');

/** `max` is optional: without it the asset is read whole, with no size limit. */
export function assetText(root: string, name: string, max?: number): Asset {
  const path = scopedPath(root, name);
  const fd = fs.openSync(path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1) throw new Error(`Asset is not a safe regular file: ${name}.`);
    if (max !== undefined && info.size > max) throw new Error(`Asset exceeds its size limit: ${name} (${info.size} bytes; maximum ${max}).`);
    const bytes = fs.readFileSync(fd);
    if (max !== undefined && bytes.length > max) throw new Error(`Asset exceeds its size limit: ${name} (maximum ${max} bytes).`);
    return { path: name, content: new TextDecoder('utf-8', { fatal: true }).decode(bytes), digest: createHash('sha256').update(bytes).digest('hex') };
  } finally { fs.closeSync(fd); }
}

const INCLUDE = /<!-- mdd:include (contracts\/[a-z0-9-]+\.md) -->/g;

export function freeCoordinatorSystem(packageRoot = PACKAGE_ROOT): string {
  const policy = [FREE_COORDINATOR_ASSET, COMMON_COORDINATOR_ASSET]
    .map(name => freePolicyPart(packageRoot, name)).join('\n\n');
  if (Buffer.byteLength(policy) > FREE_LIMIT) {
    throw new Error(`MDD: no se pudo iniciar el coordinador Free: los contratos juntos superan ${FREE_LIMIT} bytes.`);
  }
  return policy;
}

function freePolicyPart(packageRoot: string, name: string): string {
  try {
    const { content } = assetText(packageRoot, name, FREE_LIMIT);
    if (!content.trim()) throw new Error('El archivo está vacío.');
    if (content.includes('\0')) throw new Error('El archivo contiene bytes nulos.');
    if (/<!--\s*mdd:include\b/i.test(content)) throw new Error('El archivo contiene una plantilla sin resolver.');
    if (/^[ \t]*MDD preferences:/m.test(content)) throw new Error('El archivo incluye una línea de preferencias reservada.');
    return content;
  } catch (error) {
    throw new Error(`MDD: no se pudo iniciar el coordinador Free (${name}): ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/**
 * The exact text MDD installs for a packaged asset: agent files have their contract markers
 * replaced by the contract text, so each installed agent is self-contained and readable.
 */
export function installedAsset(packageRoot: string, name: string): Asset {
  const source = assetText(packageRoot, name);
  if (!name.startsWith('assets/opencode/agents/')) return source;
  const content = source.content.replace(INCLUDE, (_marker, contract: string) => {
    const path = `assets/opencode/${contract}`;
    if (!MDD_CONTRACTS.includes(path)) throw new Error(`Unknown MDD contract in ${name}: ${contract}`);
    return assetText(packageRoot, path).content.trimEnd();
  });
  return { path: name, content, digest: digestOf(content) };
}

/** Where a packaged asset lives under the OpenCode config root. */
export function installedName(name: string): string {
  return name.replace('assets/opencode/', '');
}
