import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, relative, resolve } from 'node:path';
import { isReservedSkillName } from './project-assets.js';
import { fileDigest, scopedPath } from './safe-paths.js';
import {
  CAPS,
  checkActiveSkillBudget,
  scanAgentsMd,
  scanSkillDirectory,
  type RuleId,
  type ScanSummary,
  type ScannedFileKind,
  type TrustTier,
} from './skill-scanner.js';
import { objectWithKeys, ValidationError } from './validation.js';

export const LOCKFILE_REL_PATH = '.agents/skills.lock.json' as const;
export const SKILLS_ROOT_REL = '.agents/skills' as const;
export const LOCKFILE_MAX_BYTES = 65536;
export const INJECTION_HEADER = 'Verified project skills (mandatory load before work):' as const;
export const AGENTS_DRIFT_PREFIX = 'MDD project context notice:' as const;

export const ROUTABLE_ACTORS = Object.freeze([
  'mdd-apply',
  'mdd-verify',
  'mdd-plan',
  'mdd-tasks',
] as const);

export type RoutableActor = (typeof ROUTABLE_ACTORS)[number];
export type CrossAgentMode = 'none' | 'claude-pointer' | 'claude-mirror';

export type SkillOrigin =
  | {
    readonly kind: 'local-distilled';
    readonly sourceCommit: string | null;
    readonly exemplars: readonly string[];
  }
  | {
    readonly kind: 'git-pinned';
    readonly repoUrl: string;
    readonly subpath: string;
    readonly commitSha: string;
  };

export interface LockedFileEntry {
  readonly sha256: string;
  readonly bytes: number;
  readonly kind: ScannedFileKind;
}

export interface AcknowledgedWarning {
  readonly ruleId: string;
  readonly file: string;
  readonly sha256: string;
  readonly note: string;
}

export interface LockedSkillEntry {
  readonly name: string;
  readonly path: string;
  readonly trustTier: TrustTier;
  readonly origin: SkillOrigin;
  readonly files: Readonly<Record<string, LockedFileEntry>>;
  readonly treeDigest: string;
  readonly scan: {
    readonly scannerVersion: string;
    readonly rulesetHash: string;
    readonly scannedAt: string;
    readonly verdict: 'pass' | 'pass-with-warnings';
    readonly blockCount: 0;
    readonly warnCount: number;
    readonly acknowledgedWarnings: readonly AcknowledgedWarning[];
  };
  readonly approval: {
    readonly approvedAt: string;
    readonly actor: string;
    readonly method: 'interactive-diff' | 'cli-explicit-review';
    readonly scriptsApproved: boolean;
  };
  readonly routing: {
    readonly phases: readonly RoutableActor[];
    readonly globs: readonly string[];
    readonly triggers: readonly string[];
  };
}

export interface RootAgentsLock {
  readonly path: 'AGENTS.md';
  readonly sha256: string;
  readonly lines: number;
  readonly bytes: number;
  readonly verifiedAt: string;
}

export interface SkillsLockfile {
  readonly schemaVersion: 1;
  readonly generator: {
    readonly name: 'mdd-setup-project';
    readonly version: string;
    readonly scannerVersion: string;
    readonly rulesetHash: string;
  };
  readonly policy: {
    readonly maxSkills: number;
    readonly allowExternalTier2: boolean;
    readonly scriptsAllowedByDefault: false;
    readonly crossAgentMode: CrossAgentMode;
  };
  readonly rootAgents: RootAgentsLock;
  readonly mirrors?: Readonly<Record<string, string>>;
  readonly skills: Readonly<Record<string, LockedSkillEntry>>;
}

export type VerificationStatus =
  | 'verified'
  | 'no-project-skills'
  | 'tampered'
  | 'unverified-local'
  | 'scanner-blocked'
  | 'reserved-collision';

export interface VerifiedSkillRecord {
  readonly name: string;
  readonly path: string;
  readonly sha256: string;
  readonly shortSha: string;
  readonly skillBytes: number;
  readonly totalBytes: number;
  readonly entry: LockedSkillEntry;
}

export interface RootAgentsCheckResult {
  readonly status: 'verified' | 'drifted' | 'scanner-blocked';
  readonly expectedSha256: string;
  readonly actualSha256?: string;
  readonly notice?: string;
  readonly reason?: string;
  readonly ruleIds?: readonly RuleId[];
}

export interface SkillVerificationResult {
  readonly status: VerificationStatus;
  readonly skillName: string;
  readonly skillPath: string;
  readonly reason: string;
  readonly verified?: VerifiedSkillRecord;
  readonly file?: string;
  readonly expectedSha256?: string;
  readonly actualSha256?: string;
  readonly ruleIds?: readonly RuleId[];
}

export interface ProjectSkillsVerificationResult {
  readonly status: VerificationStatus;
  readonly reason: string;
  readonly skills: readonly VerifiedSkillRecord[];
  readonly lockfile?: SkillsLockfile;
  readonly agentsCheck?: RootAgentsCheckResult;
  readonly failure?: SkillVerificationResult;
}

export interface MatchContext {
  readonly actor: RoutableActor;
  readonly prompt: string;
  readonly editPaths?: readonly string[];
}

export interface SkillMatchResult {
  readonly matched: readonly VerifiedSkillRecord[];
  readonly omitted: readonly VerifiedSkillRecord[];
  readonly combinedBytes: number;
  readonly budget: ScanSummary;
  readonly exceededBudget: boolean;
}

const SHA256_RE = /^[0-9a-f]{64}$/;
const COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/;
const SCANNER_VER_RE = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const REL_FILE_PATH_RE = /^(?:SKILL\.md|NOTICE|LICENSE|references\/[A-Za-z0-9._-]+\.md|scripts\/[A-Za-z0-9._-]+)$/;
const MIRROR_PATH_RE = /^(?:CLAUDE\.md|\.claude\/skills\/[a-z0-9][a-z0-9-]{0,63}\/[A-Za-z0-9._/-]+)$/;
const HTTPS_REPO_RE = /^https:\/\/[A-Za-z0-9.-]+(?:\/[A-Za-z0-9._-]+){2,}$/;
const SUBPATH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const RULE_ID_RE = /^SEC-[A-Z]{3}-[0-9]{3}$/;
const ISO_DATETIME_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})$/;
const FORBIDDEN_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

/** Compute the canonical SHA-256 tree digest matching packageDigest sorting semantics. */
export function computeTreeDigest(files: Readonly<Record<string, { readonly sha256: string }>>): string {
  const keys = Object.keys(files).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const payload = keys.map(relPath => `${relPath}:${files[relPath]!.sha256}\n`).join('');
  return createHash('sha256').update(payload).digest('hex');
}

export function isRoutableActor(agent: string): agent is RoutableActor {
  return (ROUTABLE_ACTORS as readonly string[]).includes(agent);
}

function assertPlainMap(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ValidationError(`${path} must be an object.`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new ValidationError(`${path} must be a plain object.`);
  }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') {
      throw new ValidationError(`${path} cannot contain symbol properties.`);
    }
    if (FORBIDDEN_MAP_KEYS.has(key)) {
      throw new ValidationError(`${path}.${key} is a forbidden property name.`);
    }
  }
  return value as Record<string, unknown>;
}

function assertString(value: unknown, path: string, pattern?: RegExp, minLength = 1, maxLength = 4096): string {
  if (typeof value !== 'string') {
    throw new ValidationError(`${path} must be a string.`);
  }
  if (value.length < minLength || value.length > maxLength) {
    throw new ValidationError(`${path} length must be between ${minLength} and ${maxLength}.`);
  }
  if (pattern && !pattern.test(value)) {
    throw new ValidationError(`${path} does not match expected format.`);
  }
  return value;
}

function assertIntRange(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new ValidationError(`${path} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function assertBoolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') {
    throw new ValidationError(`${path} must be a boolean.`);
  }
  return value;
}

function assertDateTime(value: unknown, path: string): string {
  const iso = assertString(value, path, ISO_DATETIME_RE, 20, 64);
  if (Number.isNaN(Date.parse(iso))) {
    throw new ValidationError(`${path} must be a valid ISO-8601 date-time.`);
  }
  return iso;
}

function assertNoMissingOrExtraSegments(pathValue: string, fieldPath: string): void {
  const parts = pathValue.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part))) {
    throw new ValidationError(`${fieldPath} contains unsafe path segment.`);
  }
}

function expectedKindForRelPath(relPath: string): ScannedFileKind {
  if (relPath === 'SKILL.md') return 'skill';
  if (relPath === 'NOTICE' || relPath === 'LICENSE') return 'notice';
  if (relPath.startsWith('references/')) return 'reference';
  return 'script';
}

function validateOrigin(raw: unknown, path: string): SkillOrigin {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ValidationError(`${path} must be an object.`);
  }
  const kindValue = (raw as Record<string, unknown>).kind;
  if (kindValue === 'local-distilled') {
    const obj = objectWithKeys(raw, path, ['kind', 'sourceCommit', 'exemplars']);
    const rawCommit = obj.sourceCommit;
    if (rawCommit !== null && rawCommit !== undefined && (typeof rawCommit !== 'string' || !COMMIT_RE.test(rawCommit))) {
      throw new ValidationError(`${path}.sourceCommit must be null or a 40/64-char hex commit SHA.`);
    }
    if (rawCommit === undefined) {
      throw new ValidationError(`${path}.sourceCommit is required.`);
    }
    if (!Array.isArray(obj.exemplars) || obj.exemplars.length > 8) {
      throw new ValidationError(`${path}.exemplars must be an array of at most 8 strings.`);
    }
    const exemplars = obj.exemplars.map((item, idx) => assertString(item, `${path}.exemplars[${idx}]`, undefined, 1, 256));
    return { kind: 'local-distilled', sourceCommit: rawCommit, exemplars };
  }
  if (kindValue === 'git-pinned') {
    const obj = objectWithKeys(raw, path, ['kind', 'repoUrl', 'subpath', 'commitSha']);
    const repoUrl = assertString(obj.repoUrl, `${path}.repoUrl`, HTTPS_REPO_RE, 10, 512);
    const subpath = assertString(obj.subpath, `${path}.subpath`, SUBPATH_RE, 1, 256);
    assertNoMissingOrExtraSegments(subpath, `${path}.subpath`);
    const commitSha = assertString(obj.commitSha, `${path}.commitSha`, COMMIT_RE, 40, 64);
    return { kind: 'git-pinned', repoUrl, subpath, commitSha };
  }
  throw new ValidationError(`${path}.kind must be "local-distilled" or "git-pinned".`);
}

function validateSkillEntry(raw: unknown, key: string): LockedSkillEntry {
  const path = `skills.${key}`;
  if (!SKILL_NAME_RE.test(key)) {
    throw new ValidationError(`${path} key does not match allowed skill name pattern.`);
  }
  if (isReservedSkillName(key)) {
    throw new ValidationError(`${path} collides with reserved MDD namespace.`);
  }
  const obj = objectWithKeys(raw, path, [
    'name', 'path', 'trustTier', 'origin', 'files', 'treeDigest', 'scan', 'approval', 'routing',
  ]);
  const name = assertString(obj.name, `${path}.name`, SKILL_NAME_RE, 1, 64);
  if (name !== key) {
    throw new ValidationError(`${path}.name "${name}" must match map key "${key}".`);
  }
  const skillPath = assertString(obj.path, `${path}.path`, undefined, 1, 128);
  const expectedSkillPath = `.agents/skills/${key}/SKILL.md`;
  if (skillPath !== expectedSkillPath) {
    throw new ValidationError(`${path}.path must equal "${expectedSkillPath}".`);
  }
  if (obj.trustTier !== 0 && obj.trustTier !== 1 && obj.trustTier !== 2) {
    throw new ValidationError(`${path}.trustTier must be 0, 1, or 2.`);
  }
  const origin = validateOrigin(obj.origin, `${path}.origin`);

  const filesMap = assertPlainMap(obj.files, `${path}.files`);
  const fileKeys = Object.keys(filesMap);
  if (fileKeys.length < 1 || fileKeys.length > CAPS.FOLDER_MAX_FILES) {
    throw new ValidationError(`${path}.files must contain 1 to ${CAPS.FOLDER_MAX_FILES} entries.`);
  }
  if (!fileKeys.includes('SKILL.md')) {
    throw new ValidationError(`${path}.files must include "SKILL.md".`);
  }
  const files: Record<string, LockedFileEntry> = {};
  let totalBytes = 0;
  for (const relPath of fileKeys) {
    if (!REL_FILE_PATH_RE.test(relPath)) {
      throw new ValidationError(`${path}.files["${relPath}"] has disallowed relative path.`);
    }
    assertNoMissingOrExtraSegments(relPath, `${path}.files["${relPath}"]`);
    const fileObj = objectWithKeys(filesMap[relPath], `${path}.files["${relPath}"]`, ['sha256', 'bytes', 'kind']);
    const sha256 = assertString(fileObj.sha256, `${path}.files["${relPath}"].sha256`, SHA256_RE, 64, 64);
    const bytes = assertIntRange(fileObj.bytes, `${path}.files["${relPath}"].bytes`, 1, CAPS.SUPPORT_MAX_BYTES);
    const kind = fileObj.kind;
    if (kind !== 'skill' && kind !== 'reference' && kind !== 'notice' && kind !== 'script') {
      throw new ValidationError(`${path}.files["${relPath}"].kind is invalid.`);
    }
    if (kind !== expectedKindForRelPath(relPath)) {
      throw new ValidationError(`${path}.files["${relPath}"].kind "${kind}" does not match file path.`);
    }
    totalBytes += bytes;
    files[relPath] = { sha256, bytes, kind };
  }
  if (totalBytes > CAPS.FOLDER_MAX_BYTES) {
    throw new ValidationError(`${path}.files total bytes exceed ${CAPS.FOLDER_MAX_BYTES}.`);
  }

  const treeDigest = assertString(obj.treeDigest, `${path}.treeDigest`, SHA256_RE, 64, 64);

  const scanObj = objectWithKeys(obj.scan, `${path}.scan`, [
    'scannerVersion', 'rulesetHash', 'scannedAt', 'verdict', 'blockCount', 'warnCount', 'acknowledgedWarnings',
  ]);
  const scannerVersion = assertString(scanObj.scannerVersion, `${path}.scan.scannerVersion`, SCANNER_VER_RE, 5, 32);
  const rulesetHash = assertString(scanObj.rulesetHash, `${path}.scan.rulesetHash`, SHA256_RE, 64, 64);
  const scannedAt = assertDateTime(scanObj.scannedAt, `${path}.scan.scannedAt`);
  if (scanObj.verdict !== 'pass' && scanObj.verdict !== 'pass-with-warnings') {
    throw new ValidationError(`${path}.scan.verdict must be "pass" or "pass-with-warnings".`);
  }
  if (scanObj.blockCount !== 0) {
    throw new ValidationError(`${path}.scan.blockCount must be 0.`);
  }
  const warnCount = assertIntRange(scanObj.warnCount, `${path}.scan.warnCount`, 0, 10000);
  if (!Array.isArray(scanObj.acknowledgedWarnings)) {
    throw new ValidationError(`${path}.scan.acknowledgedWarnings must be an array.`);
  }
  const acknowledgedWarnings = scanObj.acknowledgedWarnings.map((item, idx) => {
    const wObj = objectWithKeys(item, `${path}.scan.acknowledgedWarnings[${idx}]`, ['ruleId', 'file', 'sha256', 'note']);
    const ruleId = assertString(wObj.ruleId, `${path}.scan.acknowledgedWarnings[${idx}].ruleId`, RULE_ID_RE, 11, 11);
    const file = assertString(wObj.file, `${path}.scan.acknowledgedWarnings[${idx}].file`, REL_FILE_PATH_RE, 1, 128);
    assertNoMissingOrExtraSegments(file, `${path}.scan.acknowledgedWarnings[${idx}].file`);
    const sha256 = assertString(wObj.sha256, `${path}.scan.acknowledgedWarnings[${idx}].sha256`, SHA256_RE, 64, 64);
    const note = assertString(wObj.note, `${path}.scan.acknowledgedWarnings[${idx}].note`, undefined, 1, 240);
    return { ruleId, file, sha256, note };
  });

  const approvalObj = objectWithKeys(obj.approval, `${path}.approval`, [
    'approvedAt', 'actor', 'method', 'scriptsApproved',
  ]);
  const approvedAt = assertDateTime(approvalObj.approvedAt, `${path}.approval.approvedAt`);
  const actor = assertString(approvalObj.actor, `${path}.approval.actor`, undefined, 1, 120);
  if (approvalObj.method !== 'interactive-diff' && approvalObj.method !== 'cli-explicit-review') {
    throw new ValidationError(`${path}.approval.method is invalid.`);
  }
  const scriptsApproved = assertBoolean(approvalObj.scriptsApproved, `${path}.approval.scriptsApproved`);

  const routingObj = objectWithKeys(obj.routing, `${path}.routing`, ['phases', 'globs', 'triggers']);
  if (!Array.isArray(routingObj.phases) || routingObj.phases.length < 1 || routingObj.phases.length > 4) {
    throw new ValidationError(`${path}.routing.phases must have 1 to 4 entries.`);
  }
  const seenPhases = new Set<RoutableActor>();
  const phases: RoutableActor[] = [];
  for (let i = 0; i < routingObj.phases.length; i++) {
    const phase = routingObj.phases[i];
    if (typeof phase !== 'string' || !isRoutableActor(phase)) {
      throw new ValidationError(`${path}.routing.phases[${i}] is invalid.`);
    }
    if (seenPhases.has(phase)) {
      throw new ValidationError(`${path}.routing.phases contains duplicate "${phase}".`);
    }
    seenPhases.add(phase);
    phases.push(phase);
  }
  if (!Array.isArray(routingObj.globs) || routingObj.globs.length < 1 || routingObj.globs.length > 12) {
    throw new ValidationError(`${path}.routing.globs must have 1 to 12 entries.`);
  }
  const globs = routingObj.globs.map((g, idx) => assertString(g, `${path}.routing.globs[${idx}]`, undefined, 1, 120));
  if (!Array.isArray(routingObj.triggers) || routingObj.triggers.length < 1 || routingObj.triggers.length > 10) {
    throw new ValidationError(`${path}.routing.triggers must have 1 to 10 entries.`);
  }
  const triggers = routingObj.triggers.map((t, idx) => assertString(t, `${path}.routing.triggers[${idx}]`, undefined, 1, 80));

  return {
    name,
    path: skillPath,
    trustTier: obj.trustTier,
    origin,
    files,
    treeDigest,
    scan: {
      scannerVersion,
      rulesetHash,
      scannedAt,
      verdict: scanObj.verdict,
      blockCount: 0,
      warnCount,
      acknowledgedWarnings,
    },
    approval: {
      approvedAt,
      actor,
      method: approvalObj.method,
      scriptsApproved,
    },
    routing: { phases, globs, triggers },
  };
}

/** Strictly parse and validate `.agents/skills.lock.json` text (Draft 2020-12 schema). */
export function parseLockfile(text: string): SkillsLockfile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new ValidationError(`Invalid JSON in lockfile: ${err instanceof Error ? err.message : String(err)}`);
  }

  const root = objectWithKeys(raw, 'lockfile', [
    'schemaVersion', 'generator', 'policy', 'rootAgents', 'mirrors', 'skills',
  ]);
  for (const requiredKey of ['schemaVersion', 'generator', 'policy', 'rootAgents', 'skills'] as const) {
    if (root[requiredKey] === undefined) {
      throw new ValidationError(`lockfile.${requiredKey} is required.`);
    }
  }
  if (root.schemaVersion !== 1) {
    throw new ValidationError('lockfile.schemaVersion must equal 1.');
  }

  const genObj = objectWithKeys(root.generator, 'lockfile.generator', [
    'name', 'version', 'scannerVersion', 'rulesetHash',
  ]);
  if (genObj.name !== 'mdd-setup-project') {
    throw new ValidationError('lockfile.generator.name must equal "mdd-setup-project".');
  }
  const genVersion = assertString(genObj.version, 'lockfile.generator.version', SEMVER_RE, 5, 64);
  const genScannerVersion = assertString(genObj.scannerVersion, 'lockfile.generator.scannerVersion', SCANNER_VER_RE, 5, 32);
  const genRulesetHash = assertString(genObj.rulesetHash, 'lockfile.generator.rulesetHash', SHA256_RE, 64, 64);

  const policyObj = objectWithKeys(root.policy, 'lockfile.policy', [
    'maxSkills', 'allowExternalTier2', 'scriptsAllowedByDefault', 'crossAgentMode',
  ]);
  const maxSkills = assertIntRange(policyObj.maxSkills, 'lockfile.policy.maxSkills', 1, CAPS.MAX_ACTIVE_SKILLS);
  const allowExternalTier2 = assertBoolean(policyObj.allowExternalTier2, 'lockfile.policy.allowExternalTier2');
  if (policyObj.scriptsAllowedByDefault !== false) {
    throw new ValidationError('lockfile.policy.scriptsAllowedByDefault must be false.');
  }
  const crossAgentMode = policyObj.crossAgentMode;
  if (crossAgentMode !== 'none' && crossAgentMode !== 'claude-pointer' && crossAgentMode !== 'claude-mirror') {
    throw new ValidationError('lockfile.policy.crossAgentMode must be "none", "claude-pointer", or "claude-mirror".');
  }

  const rootAgentsObj = objectWithKeys(root.rootAgents, 'lockfile.rootAgents', [
    'path', 'sha256', 'lines', 'bytes', 'verifiedAt',
  ]);
  if (rootAgentsObj.path !== 'AGENTS.md') {
    throw new ValidationError('lockfile.rootAgents.path must equal "AGENTS.md".');
  }
  const rootAgents: RootAgentsLock = {
    path: 'AGENTS.md',
    sha256: assertString(rootAgentsObj.sha256, 'lockfile.rootAgents.sha256', SHA256_RE, 64, 64),
    lines: assertIntRange(rootAgentsObj.lines, 'lockfile.rootAgents.lines', 1, 1000),
    bytes: assertIntRange(rootAgentsObj.bytes, 'lockfile.rootAgents.bytes', 1, LOCKFILE_MAX_BYTES),
    verifiedAt: assertDateTime(rootAgentsObj.verifiedAt, 'lockfile.rootAgents.verifiedAt'),
  };

  let mirrors: Record<string, string> | undefined;
  if (root.mirrors !== undefined) {
    const mirrorsMap = assertPlainMap(root.mirrors, 'lockfile.mirrors');
    mirrors = {};
    for (const mirrorKey of Object.keys(mirrorsMap)) {
      if (!MIRROR_PATH_RE.test(mirrorKey)) {
        throw new ValidationError(`lockfile.mirrors["${mirrorKey}"] is not an allowed mirror path.`);
      }
      assertNoMissingOrExtraSegments(mirrorKey, `lockfile.mirrors["${mirrorKey}"]`);
      mirrors[mirrorKey] = assertString(mirrorsMap[mirrorKey], `lockfile.mirrors["${mirrorKey}"]`, SHA256_RE, 64, 64);
    }
  }

  const skillsMap = assertPlainMap(root.skills, 'lockfile.skills');
  const skillKeys = Object.keys(skillsMap);
  if (skillKeys.length > CAPS.MAX_ACTIVE_SKILLS || skillKeys.length > maxSkills) {
    throw new ValidationError(`lockfile.skills cannot contain more than ${Math.min(CAPS.MAX_ACTIVE_SKILLS, maxSkills)} entries.`);
  }
  const skills: Record<string, LockedSkillEntry> = {};
  for (const key of skillKeys.sort()) {
    skills[key] = validateSkillEntry(skillsMap[key], key);
  }

  return {
    schemaVersion: 1,
    generator: {
      name: 'mdd-setup-project',
      version: genVersion,
      scannerVersion: genScannerVersion,
      rulesetHash: genRulesetHash,
    },
    policy: {
      maxSkills,
      allowExternalTier2,
      scriptsAllowedByDefault: false,
      crossAgentMode,
    },
    rootAgents,
    ...(mirrors !== undefined ? { mirrors } : {}),
    skills,
  };
}

/** Validate and canonically serialize a SkillsLockfile to UTF-8 LF JSON. */
export function serializeLockfile(lockfile: SkillsLockfile): string {
  const validated = parseLockfile(JSON.stringify(lockfile));
  return `${JSON.stringify(validated, null, 2)}\n`;
}

type ReadLockfileResult =
  | { readonly kind: 'ok'; readonly lockfile: SkillsLockfile }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unsafe-link'; readonly reason: string }
  | { readonly kind: 'malformed'; readonly reason: string };

function readLockfileInternal(repoRoot: string): ReadLockfileResult {
  const agentsDirStat = fs.lstatSync(resolve(repoRoot, '.agents'), { throwIfNoEntry: false });
  if (agentsDirStat && (agentsDirStat.isSymbolicLink() || !agentsDirStat.isDirectory())) {
    return { kind: 'unsafe-link', reason: 'Unsafe symlink or non-directory at ".agents".' };
  }
  const lockStat = fs.lstatSync(resolve(repoRoot, LOCKFILE_REL_PATH), { throwIfNoEntry: false });
  if (!lockStat) {
    return { kind: 'absent' };
  }
  if (lockStat.isSymbolicLink() || !lockStat.isFile() || lockStat.nlink !== 1) {
    return { kind: 'unsafe-link', reason: `Unsafe symlink, hardlink, or non-regular file at "${LOCKFILE_REL_PATH}".` };
  }

  let fullPath: string;
  try {
    fullPath = scopedPath(repoRoot, LOCKFILE_REL_PATH, false);
  } catch (err) {
    return { kind: 'unsafe-link', reason: err instanceof Error ? err.message : `Unsafe path "${LOCKFILE_REL_PATH}".` };
  }

  let fd: number;
  try {
    fd = fs.openSync(fullPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (err) {
    return { kind: 'malformed', reason: `Failed to open "${LOCKFILE_REL_PATH}": ${err instanceof Error ? err.message : String(err)}` };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) {
      return { kind: 'unsafe-link', reason: `Linked or non-regular lockfile "${LOCKFILE_REL_PATH}".` };
    }
    if (stat.size > LOCKFILE_MAX_BYTES) {
      return { kind: 'malformed', reason: `"${LOCKFILE_REL_PATH}" exceeds ${LOCKFILE_MAX_BYTES}-byte limit (${stat.size} bytes).` };
    }
    const raw = fs.readFileSync(fd);
    const text = utf8Decoder.decode(raw);
    return { kind: 'ok', lockfile: parseLockfile(text) };
  } catch (err) {
    return { kind: 'malformed', reason: `Malformed "${LOCKFILE_REL_PATH}": ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    fs.closeSync(fd);
  }
}

export function readLockfile(repoRoot: string): SkillsLockfile {
  const result = readLockfileInternal(repoRoot);
  if (result.kind !== 'ok') {
    throw new Error(result.kind === 'absent' ? `Missing "${LOCKFILE_REL_PATH}".` : result.reason);
  }
  return result.lockfile;
}

const AGENTS_HALT_PREFIXES = ['SEC-ENC-', 'SEC-INJ-'] as const;
const AGENTS_HALT_EXACT = new Set<RuleId>(['SEC-EXE-001', 'SEC-FS-001']);

function isAgentsBlockingRule(ruleId: RuleId): boolean {
  return AGENTS_HALT_EXACT.has(ruleId) || AGENTS_HALT_PREFIXES.some(prefix => ruleId.startsWith(prefix));
}

/** Verify root `AGENTS.md` for security BLOCK rules and benign hash drift vs lockfile. */
export function verifyRootAgentsMd(repoRoot: string, rootAgents: RootAgentsLock): RootAgentsCheckResult {
  const agentsPath = resolve(repoRoot, 'AGENTS.md');
  const stat = fs.lstatSync(agentsPath, { throwIfNoEntry: false });
  if (!stat) {
    return {
      status: 'drifted',
      expectedSha256: rootAgents.sha256,
      notice: `AGENTS.md is missing compared to ${LOCKFILE_REL_PATH} (expected sha:${rootAgents.sha256.slice(0, 8)}); run /setup-project --audit.`,
    };
  }
  const scan = scanAgentsMd(repoRoot, 'AGENTS.md', { preexistingAgentsMd: true });
  const haltFindings = scan.findings.filter(f => f.severity === 'BLOCK' && isAgentsBlockingRule(f.ruleId));
  if (haltFindings.length > 0) {
    const ruleIds = [...new Set(haltFindings.map(f => f.ruleId))];
    return {
      status: 'scanner-blocked',
      expectedSha256: rootAgents.sha256,
      ...(scan.file ? { actualSha256: scan.file.sha256 } : {}),
      ruleIds,
      reason: `AGENTS.md triggered fail-closed security rule(s) ${ruleIds.join(', ')}: ${haltFindings[0]!.message} Inspect AGENTS.md and run /setup-project --audit.`,
    };
  }
  const actualSha256 = scan.file?.sha256 ?? '';
  if (actualSha256 !== rootAgents.sha256) {
    return {
      status: 'drifted',
      expectedSha256: rootAgents.sha256,
      actualSha256,
      notice: `AGENTS.md drifted from ${LOCKFILE_REL_PATH} (expected sha:${rootAgents.sha256.slice(0, 8)}, actual sha:${actualSha256.slice(0, 8)}); run /setup-project --audit to reconcile.`,
    };
  }
  return { status: 'verified', expectedSha256: rootAgents.sha256, actualSha256 };
}

function normalizeSkillRef(skillNameOrPath: string): { readonly ok: true; readonly name: string } | { readonly ok: false; readonly reason: string } {
  const normalized = skillNameOrPath.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!normalized || /[\x00-\x1f]/.test(normalized) || isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized)) {
    return { ok: false, reason: `Unsafe project skill reference "${skillNameOrPath}".` };
  }
  const parts = normalized.split('/');
  if (parts.some(p => !p || p === '.' || p === '..')) {
    return { ok: false, reason: `Path traversal or empty segment in project skill reference "${skillNameOrPath}".` };
  }
  if (parts.length === 1) {
    return { ok: true, name: parts[0]! };
  }
  if (parts[0] === '.agents' && parts[1] === 'skills') {
    if (parts.length === 3) return { ok: true, name: parts[2]! };
    if (parts.length === 4 && parts[3] === 'SKILL.md') return { ok: true, name: parts[2]! };
  }
  return { ok: false, reason: `Non-canonical project skill path "${skillNameOrPath}".` };
}

function inspectSkillsRootEntries(repoRoot: string):
  | { readonly state: 'absent' }
  | { readonly state: 'unsafe'; readonly reason: string }
  | { readonly state: 'present'; readonly dirs: readonly string[]; readonly unexpectedFiles: readonly string[] } {
  const dotAgents = fs.lstatSync(resolve(repoRoot, '.agents'), { throwIfNoEntry: false });
  if (!dotAgents) return { state: 'absent' };
  if (dotAgents.isSymbolicLink() || !dotAgents.isDirectory()) {
    return { state: 'unsafe', reason: 'Unsafe symlink or non-directory at ".agents".' };
  }
  const skillsRoot = resolve(repoRoot, SKILLS_ROOT_REL);
  const rootStat = fs.lstatSync(skillsRoot, { throwIfNoEntry: false });
  if (!rootStat) return { state: 'absent' };
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { state: 'unsafe', reason: `Unsafe symlink or non-directory at "${SKILLS_ROOT_REL}".` };
  }
  const dirs: string[] = [];
  const unexpectedFiles: string[] = [];
  for (const name of fs.readdirSync(skillsRoot).sort()) {
    const stat = fs.lstatSync(resolve(skillsRoot, name));
    if (stat.isSymbolicLink()) {
      return { state: 'unsafe', reason: `Unsafe symlink/junction at "${SKILLS_ROOT_REL}/${name}".` };
    }
    if (stat.isDirectory()) {
      dirs.push(name);
    } else {
      unexpectedFiles.push(name);
    }
  }
  return { state: 'present', dirs, unexpectedFiles };
}

function collectDiskFiles(skillRoot: string, relBase: string): { readonly files: string[] } | { readonly unsafe: string } {
  const files: string[] = [];
  const walk = (dir: string): string | undefined => {
    for (const entryName of fs.readdirSync(dir).sort()) {
      const candidate = resolve(dir, entryName);
      const rel = relative(skillRoot, candidate).replaceAll('\\', '/');
      const fullRel = `${relBase}/${rel}`;
      const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
      if (!stat) return `Missing filesystem entry "${fullRel}".`;
      if (stat.isSymbolicLink()) return `Symlink/junction rejected at "${fullRel}".`;
      try {
        scopedPath(skillRoot, rel, stat.isDirectory());
      } catch (err) {
        return `Unsafe path "${fullRel}": ${err instanceof Error ? err.message : String(err)}`;
      }
      if (stat.isDirectory()) {
        const nested = walk(candidate);
        if (nested !== undefined) return nested;
        continue;
      }
      if (!stat.isFile() || stat.nlink !== 1) {
        return `Hardlink (nlink=${stat.nlink}) or non-regular file rejected at "${fullRel}".`;
      }
      files.push(rel);
    }
    return undefined;
  };
  const err = walk(skillRoot);
  if (err !== undefined) return { unsafe: err };
  return { files: files.sort() };
}

function verifySingleSkillWithLock(
  repoRoot: string,
  skillName: string,
  lockfile: SkillsLockfile,
): SkillVerificationResult {
  const skillRelDir = `${SKILLS_ROOT_REL}/${skillName}`;
  const skillPath = `${skillRelDir}/SKILL.md`;

  // 2. Namespace check (defense-in-depth even if lockfile was bypassed/hand-edited).
  if (isReservedSkillName(skillName)) {
    return {
      status: 'reserved-collision',
      skillName,
      skillPath,
      reason: `Project skill "${skillName}" collides with reserved MDD namespace (SEC-NS-001). Remove or rename "${skillRelDir}".`,
      ruleIds: ['SEC-NS-001'],
    };
  }

  const entry = lockfile.skills[skillName];
  if (!entry) {
    return {
      status: 'unverified-local',
      skillName,
      skillPath,
      reason: `Project skill "${skillRelDir}" is not recorded in ${LOCKFILE_REL_PATH}. Review with /setup-project --audit and sign with /setup-project --refresh.`,
    };
  }

  // 3. Filesystem containment & exact tree completeness.
  let skillRoot: string;
  try {
    skillRoot = scopedPath(repoRoot, skillRelDir, true);
  } catch (err) {
    return {
      status: 'tampered',
      skillName,
      skillPath,
      file: skillRelDir,
      reason: `Locked project skill directory "${skillRelDir}" is missing or unsafe (${err instanceof Error ? err.message : String(err)}). Run /setup-project --audit or /setup-project --refresh.`,
    };
  }

  const diskWalk = collectDiskFiles(skillRoot, skillRelDir);
  if ('unsafe' in diskWalk) {
    return {
      status: 'tampered',
      skillName,
      skillPath,
      file: skillRelDir,
      reason: `${diskWalk.unsafe} Run /setup-project --audit.`,
    };
  }

  const expectedFiles = Object.keys(entry.files).sort();
  const expectedSet = new Set(expectedFiles);
  const diskSet = new Set(diskWalk.files);
  for (const rel of expectedFiles) {
    if (!diskSet.has(rel)) {
      return {
        status: 'tampered',
        skillName,
        skillPath,
        file: `${skillRelDir}/${rel}`,
        reason: `Locked file "${skillRelDir}/${rel}" is missing from disk. Run /setup-project --audit or /setup-project --refresh.`,
      };
    }
  }
  for (const rel of diskWalk.files) {
    if (!expectedSet.has(rel)) {
      return {
        status: 'tampered',
        skillName,
        skillPath,
        file: `${skillRelDir}/${rel}`,
        reason: `Unrecorded file "${skillRelDir}/${rel}" found inside locked skill directory. Remove it or run /setup-project --refresh.`,
      };
    }
  }

  // 4. Per-file SHA-256 + byte verification and canonical treeDigest check.
  const actualDigests: Record<string, { sha256: string }> = {};
  let totalBytes = 0;
  for (const rel of expectedFiles) {
    const lockedFile = entry.files[rel]!;
    const fullRel = `${skillRelDir}/${rel}`;
    let fullFilePath: string;
    try {
      fullFilePath = scopedPath(skillRoot, rel, false);
    } catch (err) {
      return {
        status: 'tampered',
        skillName,
        skillPath,
        file: fullRel,
        reason: `Unsafe locked file "${fullRel}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    let actualSha: string;
    let actualBytes: number;
    try {
      const st = fs.lstatSync(fullFilePath);
      if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
        return {
          status: 'tampered',
          skillName,
          skillPath,
          file: fullRel,
          reason: `Linked or non-regular file detected at "${fullRel}".`,
        };
      }
      actualBytes = st.size;
      actualSha = fileDigest(fullFilePath);
    } catch (err) {
      return {
        status: 'tampered',
        skillName,
        skillPath,
        file: fullRel,
        reason: `Failed integrity read on "${fullRel}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (actualSha !== lockedFile.sha256 || actualBytes !== lockedFile.bytes) {
      return {
        status: 'tampered',
        skillName,
        skillPath,
        file: fullRel,
        expectedSha256: lockedFile.sha256,
        actualSha256: actualSha,
        reason: `Tamper/drift detected on "${fullRel}": expected sha256 ${lockedFile.sha256} (${lockedFile.bytes} B), actual ${actualSha} (${actualBytes} B). Run /setup-project --audit or /setup-project --refresh.`,
      };
    }
    actualDigests[rel] = { sha256: actualSha };
    totalBytes += actualBytes;
  }

  const actualTreeDigest = computeTreeDigest(actualDigests);
  if (actualTreeDigest !== entry.treeDigest) {
    return {
      status: 'tampered',
      skillName,
      skillPath,
      file: LOCKFILE_REL_PATH,
      expectedSha256: entry.treeDigest,
      actualSha256: actualTreeDigest,
      reason: `Tree digest mismatch for "${skillName}" in ${LOCKFILE_REL_PATH}: expected ${entry.treeDigest}, actual ${actualTreeDigest}. Run /setup-project --audit or /setup-project --refresh.`,
    };
  }

  // 5. Live BLOCK re-scan against on-disk bytes (prevents stale/forged lockfile bypass).
  const liveScan = scanSkillDirectory(repoRoot, skillRelDir, {
    trustTier: entry.trustTier,
    allowScripts: entry.approval.scriptsApproved,
  });
  if (liveScan.blockCount > 0) {
    const blockFindings = liveScan.findings.filter(f => f.severity === 'BLOCK');
    const ruleIds = [...new Set(blockFindings.map(f => f.ruleId))];
    const first = blockFindings[0]!;
    return {
      status: 'scanner-blocked',
      skillName,
      skillPath,
      file: `${skillRelDir}/${first.file}`,
      ruleIds,
      reason: `Project skill "${skillName}" failed live security scan (${ruleIds.join(', ')} at ${skillRelDir}/${first.file}): ${first.message} Remediate and re-sign via /setup-project --refresh.`,
    };
  }

  const skillFile = entry.files['SKILL.md']!;
  return {
    status: 'verified',
    skillName,
    skillPath,
    reason: `Verified "${skillName}" (sha:${skillFile.sha256.slice(0, 8)}).`,
    verified: {
      name: skillName,
      path: entry.path,
      sha256: skillFile.sha256,
      shortSha: skillFile.sha256.slice(0, 8),
      skillBytes: skillFile.bytes,
      totalBytes,
      entry,
    },
  };
}

/** Verify a single project skill name or `.agents/skills/<name>[/SKILL.md]` path fail-closed. */
export function verifyProjectSkill(
  repoRoot: string,
  skillNameOrPath: string,
  preloadedLockfile?: SkillsLockfile,
): SkillVerificationResult {
  const ref = normalizeSkillRef(skillNameOrPath);
  if (!ref.ok) {
    return {
      status: 'tampered',
      skillName: skillNameOrPath,
      skillPath: skillNameOrPath,
      reason: ref.reason,
    };
  }
  const skillName = ref.name;
  const skillRelDir = `${SKILLS_ROOT_REL}/${skillName}`;
  const skillPath = `${skillRelDir}/SKILL.md`;

  if (isReservedSkillName(skillName)) {
    return {
      status: 'reserved-collision',
      skillName,
      skillPath,
      reason: `Project skill "${skillName}" collides with reserved MDD namespace (SEC-NS-001). Remove or rename "${skillRelDir}".`,
      ruleIds: ['SEC-NS-001'],
    };
  }
  if (!SKILL_NAME_RE.test(skillName)) {
    return {
      status: 'tampered',
      skillName,
      skillPath,
      reason: `Invalid project skill directory name "${skillName}".`,
    };
  }

  let lockfile = preloadedLockfile;
  if (!lockfile) {
    const rootInspection = inspectSkillsRootEntries(repoRoot);
    if (rootInspection.state === 'unsafe') {
      return { status: 'tampered', skillName, skillPath, reason: rootInspection.reason };
    }
    const readResult = readLockfileInternal(repoRoot);
    if (readResult.kind === 'unsafe-link') {
      return { status: 'tampered', skillName, skillPath, file: LOCKFILE_REL_PATH, reason: readResult.reason };
    }
    if (readResult.kind === 'malformed') {
      return {
        status: 'unverified-local',
        skillName,
        skillPath,
        file: LOCKFILE_REL_PATH,
        reason: `${readResult.reason} Run /setup-project --audit or /setup-project --refresh.`,
      };
    }
    if (readResult.kind === 'absent') {
      if (rootInspection.state === 'absent' || (rootInspection.dirs.length === 0 && rootInspection.unexpectedFiles.length === 0)) {
        return {
          status: 'no-project-skills',
          skillName,
          skillPath,
          reason: `No project skills configured (${SKILLS_ROOT_REL}/ and ${LOCKFILE_REL_PATH} are absent).`,
        };
      }
      return {
        status: 'unverified-local',
        skillName,
        skillPath,
        file: LOCKFILE_REL_PATH,
        reason: `${SKILLS_ROOT_REL}/ exists without ${LOCKFILE_REL_PATH}. Run /setup-project --audit and sign skills with /setup-project --refresh.`,
      };
    }
    lockfile = readResult.lockfile;
  }

  return verifySingleSkillWithLock(repoRoot, skillName, lockfile);
}

/** Verify all project skills under `.agents/skills/` against `.agents/skills.lock.json` and root `AGENTS.md`. */
export function verifyProjectSkills(repoRoot: string): ProjectSkillsVerificationResult {
  const rootInspection = inspectSkillsRootEntries(repoRoot);
  if (rootInspection.state === 'unsafe') {
    return { status: 'tampered', reason: rootInspection.reason, skills: [] };
  }

  if (rootInspection.state === 'present') {
    for (const dirName of rootInspection.dirs) {
      if (isReservedSkillName(dirName)) {
        const failure: SkillVerificationResult = {
          status: 'reserved-collision',
          skillName: dirName,
          skillPath: `${SKILLS_ROOT_REL}/${dirName}/SKILL.md`,
          file: `${SKILLS_ROOT_REL}/${dirName}`,
          ruleIds: ['SEC-NS-001'],
          reason: `Project skill directory "${SKILLS_ROOT_REL}/${dirName}" collides with reserved MDD namespace (SEC-NS-001). Remove or rename it.`,
        };
        return { status: 'reserved-collision', reason: failure.reason, skills: [], failure };
      }
    }
  }

  const readResult = readLockfileInternal(repoRoot);
  if (readResult.kind === 'unsafe-link') {
    return { status: 'tampered', reason: readResult.reason, skills: [] };
  }
  if (readResult.kind === 'absent') {
    if (rootInspection.state === 'absent' || (rootInspection.dirs.length === 0 && rootInspection.unexpectedFiles.length === 0)) {
      return { status: 'no-project-skills', reason: 'No project skills configured.', skills: [] };
    }
    return {
      status: 'unverified-local',
      reason: `Found unverified entries in "${SKILLS_ROOT_REL}/" without "${LOCKFILE_REL_PATH}". Run /setup-project --audit and /setup-project --refresh before dispatching actors.`,
      skills: [],
    };
  }
  if (readResult.kind === 'malformed') {
    return {
      status: 'unverified-local',
      reason: `${readResult.reason} Run /setup-project --audit or /setup-project --refresh.`,
      skills: [],
    };
  }

  const lockfile = readResult.lockfile;
  if (rootInspection.state === 'present') {
    if (rootInspection.unexpectedFiles.length > 0) {
      const unexpected = `${SKILLS_ROOT_REL}/${rootInspection.unexpectedFiles[0]!}`;
      return {
        status: 'tampered',
        reason: `Unexpected non-directory file "${unexpected}" under ${SKILLS_ROOT_REL}/. Remove it or run /setup-project --audit.`,
        skills: [],
        lockfile,
      };
    }
    for (const dirName of rootInspection.dirs) {
      if (!Object.prototype.hasOwnProperty.call(lockfile.skills, dirName)) {
        const failure: SkillVerificationResult = {
          status: 'unverified-local',
          skillName: dirName,
          skillPath: `${SKILLS_ROOT_REL}/${dirName}/SKILL.md`,
          file: `${SKILLS_ROOT_REL}/${dirName}`,
          reason: `Unverified project skill directory "${SKILLS_ROOT_REL}/${dirName}" is missing from ${LOCKFILE_REL_PATH}. Run /setup-project --audit and /setup-project --refresh.`,
        };
        return { status: 'unverified-local', reason: failure.reason, skills: [], lockfile, failure };
      }
    }
  }

  const verifiedSkills: VerifiedSkillRecord[] = [];
  for (const name of Object.keys(lockfile.skills).sort()) {
    const res = verifySingleSkillWithLock(repoRoot, name, lockfile);
    if (res.status !== 'verified' || !res.verified) {
      return { status: res.status, reason: res.reason, skills: [], lockfile, failure: res };
    }
    verifiedSkills.push(res.verified);
  }

  const agentsCheck = verifyRootAgentsMd(repoRoot, lockfile.rootAgents);
  if (agentsCheck.status === 'scanner-blocked') {
    return {
      status: 'scanner-blocked',
      reason: agentsCheck.reason ?? 'AGENTS.md failed live security scan.',
      skills: [],
      lockfile,
      agentsCheck,
    };
  }

  return {
    status: 'verified',
    reason: `Verified ${verifiedSkills.length} project skill(s).`,
    skills: verifiedSkills,
    lockfile,
    agentsCheck,
  };
}

/** Extract `.agents/skills/<name>` skill references explicitly mentioned in a prompt. */
export function extractReferencedSkillNames(prompt: string): readonly string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const match of prompt.matchAll(/(?:^|[\s(`"'\[=:])(?:\.[\\/])?\.agents[\\/]skills[\\/]([^\s/\\`"'\]),:;]+)/g)) {
    const name = match[1]!;
    if (!seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }
  return names;
}

function segmentMatch(pattern: string, segment: string): boolean {
  const pLen = pattern.length;
  const sLen = segment.length;
  let prev = new Array<boolean>(sLen + 1).fill(false);
  prev[0] = true;
  for (let i = 1; i <= pLen; i++) {
    const pCh = pattern[i - 1]!;
    const curr = new Array<boolean>(sLen + 1).fill(false);
    if (pCh === '*') {
      curr[0] = prev[0]!;
      for (let j = 1; j <= sLen; j++) {
        curr[j] = Boolean(prev[j] || curr[j - 1]);
      }
    } else {
      for (let j = 1; j <= sLen; j++) {
        if ((pCh === '?' || pCh === segment[j - 1]) && prev[j - 1]) {
          curr[j] = true;
        }
      }
    }
    prev = curr;
  }
  return Boolean(prev[sLen]);
}

function matchGlob(glob: string, filePath: string): boolean {
  const gNorm = glob.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
  const pNorm = filePath.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!gNorm || !pNorm) return false;
  const gSegs = gNorm.split('/');
  const pSegs = pNorm.split('/');
  const gLen = gSegs.length;
  const pLen = pSegs.length;

  let prev = new Array<boolean>(pLen + 1).fill(false);
  prev[0] = true;
  for (let i = 1; i <= gLen; i++) {
    const gSeg = gSegs[i - 1]!;
    const curr = new Array<boolean>(pLen + 1).fill(false);
    if (gSeg === '**') {
      curr[0] = prev[0]!;
      for (let j = 1; j <= pLen; j++) {
        curr[j] = Boolean(prev[j] || curr[j - 1]);
      }
    } else {
      for (let j = 1; j <= pLen; j++) {
        if (prev[j - 1] && segmentMatch(gSeg, pSegs[j - 1]!)) {
          curr[j] = true;
        }
      }
    }
    prev = curr;
  }
  return Boolean(prev[pLen]);
}

function extractCandidatePaths(prompt: string, editPaths: readonly string[] | undefined): readonly string[] {
  const candidates = new Set<string>();
  for (const p of editPaths ?? []) {
    const clean = p.replaceAll('\\', '/').replace(/^\.\//, '').trim();
    if (clean) candidates.add(clean);
  }
  for (const rawToken of prompt.split(/[\s,()<>[\]{}"'`]+/)) {
    const trimmed = rawToken
      .replace(/[.:;!?]+$/, '')
      .replace(/#L\d+(?:-L?\d+)?$/, '')
      .replace(/:\d+(?::\d+)?$/, '')
      .replaceAll('\\', '/')
      .replace(/^\.\//, '');
    if (trimmed.includes('/') && /^[A-Za-z0-9._@-]+(?:\/[A-Za-z0-9._@-]+)+$/.test(trimmed)) {
      candidates.add(trimmed);
    }
  }
  return [...candidates];
}

/** Match verified skills against actor phase, explicit references, path globs, and triggers within 24 KiB cap. */
export function matchProjectSkills(
  verifiedSkills: readonly VerifiedSkillRecord[],
  context: MatchContext,
): SkillMatchResult {
  const explicitRefs = new Set(extractReferencedSkillNames(context.prompt));
  const candidatePaths = extractCandidatePaths(context.prompt, context.editPaths);
  const promptLower = context.prompt.toLowerCase();

  const ranked: { readonly skill: VerifiedSkillRecord; readonly priority: number }[] = [];
  for (const skill of verifiedSkills) {
    if (!skill.entry.routing.phases.includes(context.actor)) continue;
    const isExplicit = explicitRefs.has(skill.name);
    const globHit = skill.entry.routing.globs.some(glob => candidatePaths.some(p => matchGlob(glob, p)));
    const triggerHit = skill.entry.routing.triggers.some(trig => promptLower.includes(trig.toLowerCase()));
    if (!isExplicit && !globHit && !triggerHit) continue;
    const priority = isExplicit ? 0 : globHit ? 1 : 2;
    ranked.push({ skill, priority });
  }

  ranked.sort((a, b) => a.priority - b.priority || (a.skill.name < b.skill.name ? -1 : a.skill.name > b.skill.name ? 1 : 0));

  const matched: VerifiedSkillRecord[] = [];
  const omitted: VerifiedSkillRecord[] = [];
  let combinedBytes = 0;

  for (const { skill } of ranked) {
    if (matched.length >= CAPS.MAX_ACTIVE_SKILLS) {
      omitted.push(skill);
      continue;
    }
    if (combinedBytes + skill.skillBytes > CAPS.INJECT_BLOCK_BYTES) {
      omitted.push(skill);
      continue;
    }
    matched.push(skill);
    combinedBytes += skill.skillBytes;
  }

  const budget = checkActiveSkillBudget({
    activeSkillCount: matched.length,
    combinedInjectedBytes: combinedBytes,
  });

  return {
    matched,
    omitted,
    combinedBytes,
    budget,
    exceededBudget: omitted.length > 0 || budget.blockCount > 0,
  };
}

/** Format the compact, idempotent mandatory-load project skills header for actor injection. */
export function formatVerifiedSkillsInjection(
  matched: readonly VerifiedSkillRecord[],
  agentsDriftNotice?: string,
): string {
  const lines: string[] = [];
  if (matched.length > 0) {
    lines.push(INJECTION_HEADER);
    for (const skill of matched) {
      lines.push(`- ${skill.path} [sha:${skill.shortSha}] (${skill.name})`);
    }
  }
  if (agentsDriftNotice) {
    lines.push(`${AGENTS_DRIFT_PREFIX} ${agentsDriftNotice}`);
  }
  return lines.join('\n');
}
