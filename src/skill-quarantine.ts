import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { installationPaths, type InstallationEnvironment } from './installation-paths.js';
import { gitExecutable } from './judgment-day.js';
import { LocalFiles, retryTransient } from './local-files.js';
import { fileDigest, scopedPath } from './safe-paths.js';
import { computeTreeDigest, type LockedFileEntry } from './skill-provenance.js';
import {
  CAPS,
  scanSkillDirectory,
  type ScanDirectoryResult,
  type ScannedFileKind,
} from './skill-scanner.js';
import { objectWithKeys, ValidationError } from './validation.js';
import { COMMIT_ID, diagnostic, FETCH_TIMEOUT_MS, REMOVED_ENV } from './version-source.js';

export const ALLOWLIST_LOCAL_NAME = 'mdd/skill-allowlist.json' as const;
export const ALLOWLIST_MAX_BYTES = 65536;
export const QUARANTINE_FETCH_TIMEOUT_MS = FETCH_TIMEOUT_MS;
export const QUARANTINE_MAX_FILES = CAPS.FOLDER_MAX_FILES;
export const QUARANTINE_MAX_FILE_BYTES = CAPS.SUPPORT_MAX_BYTES;
export const QUARANTINE_MAX_TOTAL_BYTES = CAPS.FOLDER_MAX_BYTES;

export type QuarantineErrorCode =
  | 'invalid-spec'
  | 'allowlist-denied'
  | 'allowlist-widening'
  | 'fetch-failed'
  | 'tree-unsafe'
  | 'scanner-blocked'
  | 'toctou-stale'
  | 'quarantine-unsafe';

export class QuarantineError extends Error {
  readonly code: QuarantineErrorCode;
  constructor(code: QuarantineErrorCode, message: string) {
    super(message);
    this.name = 'QuarantineError';
    this.code = code;
  }
}

export interface AllowlistRepoEntry {
  readonly repoUrl: string;
  readonly allowedSubpaths: readonly string[];
  readonly label?: string;
}

export interface SkillAllowlist {
  readonly schemaVersion: 1;
  readonly repos: readonly AllowlistRepoEntry[];
}

export interface ExternalSkillSpec {
  readonly repoUrl: string;
  readonly commitSha: string;
  readonly subpath: string;
  readonly skillName: string;
}

export interface ReviewDigests {
  readonly quarantineDir: string;
  readonly quarantineFiles: Readonly<Record<string, string>>;
  readonly repoRoot: string;
  readonly targetFiles: Readonly<Record<string, string>>;
}

export interface StageExternalOptions {
  readonly spec: string;
  readonly trustTier: 1 | 2;
  readonly env?: InstallationEnvironment;
  readonly globalAllowlist?: SkillAllowlist;
  readonly repoAllowlistTightening?: SkillAllowlist;
  readonly allowScripts?: boolean;
  readonly timeoutMs?: number;
  readonly sessionId?: string;
  /** Test-only transport mapper preserving HTTPS spec validation while routing to an offline bare repo fixture. */
  readonly resolveTransportUrl?: (repoUrl: string) => string;
}

export type StageExternalResult =
  | {
    readonly status: 'blocked';
    readonly spec: ExternalSkillSpec;
    readonly trustTier: 1 | 2;
    readonly quarantineDir: string;
    readonly cleanedUp: true;
    readonly scan: ScanDirectoryResult;
    readonly diagnostic: string;
  }
  | {
    readonly status: 'ready';
    readonly spec: ExternalSkillSpec;
    readonly trustTier: 1 | 2;
    readonly quarantineDir: string;
    readonly skillDir: string;
    readonly scan: ScanDirectoryResult;
    readonly files: Readonly<Record<string, LockedFileEntry>>;
    readonly contents: Readonly<Record<string, string>>;
    readonly treeDigest: string;
    readonly cleanup: () => void;
  };

const SUBPATH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
const SAFE_HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const SAFE_PATHNAME_RE = /^\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/;
const EXTRA_STRIPPED_GIT_ENV = [
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'GIT_PROXY_COMMAND',
  'GIT_EXTERNAL_DIFF',
  'GIT_TEMPLATE_DIR',
  'GIT_EXEC_PATH',
  'GIT_CONFIG',
  'GIT_CONFIG_SYSTEM',
] as const;
const GIT_OUTPUT_MAX = 2 * 1024 * 1024;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

function isDisallowedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (!lower || !lower.includes('.') || !SAFE_HOSTNAME_RE.test(lower)) return true;
  if (lower === 'localhost' || lower.endsWith('.localhost')) return true;
  if (lower.startsWith('127.') || lower === '0.0.0.0' || lower.startsWith('169.254.')) return true;
  return false;
}

/** Validate and canonicalize an HTTPS Git repository URL (no creds, query, fragment, port, or loopback). */
export function validateRepoUrl(url: unknown, fieldPath = 'repoUrl'): string {
  if (typeof url !== 'string' || !url || url.length > 512 || url.startsWith('-') || /[\s\x00-\x1f\x7f\\]/.test(url)) {
    throw new QuarantineError('invalid-spec', `${fieldPath} must be a compact HTTPS repository URL without control characters or whitespace.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new QuarantineError('invalid-spec', `${fieldPath} is not a valid URL.`);
  }
  if (parsed.protocol !== 'https:') {
    throw new QuarantineError('invalid-spec', `${fieldPath} must use https:// (got ${parsed.protocol}).`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.port) {
    throw new QuarantineError('invalid-spec', `${fieldPath} cannot include credentials, port, query, or fragment.`);
  }
  if (isDisallowedHost(parsed.hostname)) {
    throw new QuarantineError('invalid-spec', `${fieldPath} hostname "${parsed.hostname}" is disallowed.`);
  }
  const cleanPathname = parsed.pathname.replace(/\/+$/, '').replace(/\.git$/, '');
  if (!SAFE_PATHNAME_RE.test(cleanPathname)) {
    throw new QuarantineError('invalid-spec', `${fieldPath} path must contain at least owner/repo with safe ASCII segments.`);
  }
  const segments = cleanPathname.slice(1).split('/');
  if (segments.some(seg => !seg || seg === '.' || seg === '..' || WINDOWS_RESERVED_RE.test(seg) || /[. ]$/.test(seg))) {
    throw new QuarantineError('invalid-spec', `${fieldPath} contains unsafe path segments.`);
  }
  return `https://${parsed.hostname.toLowerCase()}${cleanPathname}`;
}

/** Validate a relative repository subpath (no traversal, drive/colon, links, or Windows device names). */
export function validateSubpath(subpath: unknown, fieldPath = 'subpath'): string {
  if (typeof subpath !== 'string' || !subpath || subpath.length > 256 || !SUBPATH_RE.test(subpath)) {
    throw new QuarantineError('invalid-spec', `${fieldPath} must be a safe relative POSIX path (1-256 characters).`);
  }
  for (const part of subpath.split('/')) {
    if (!part || part === '.' || part === '..' || part.includes(':') || /[. ]$/.test(part) || WINDOWS_RESERVED_RE.test(part)) {
      throw new QuarantineError('invalid-spec', `${fieldPath} contains unsafe path segment "${part}".`);
    }
  }
  return subpath;
}

/** Strictly parse the global or tightening Tier 1 skill allowlist (prototype-pollution safe). */
export function parseAllowlist(text: string): SkillAllowlist {
  if (Buffer.byteLength(text, 'utf8') > ALLOWLIST_MAX_BYTES) {
    throw new ValidationError(`Allowlist exceeds ${ALLOWLIST_MAX_BYTES}-byte limit.`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new ValidationError(`Invalid JSON in allowlist: ${err instanceof Error ? err.message : String(err)}`);
  }

  const root = objectWithKeys(raw, 'allowlist', ['schemaVersion', 'repos']);
  if (root.schemaVersion !== 1) {
    throw new ValidationError('allowlist.schemaVersion must equal 1.');
  }
  if (!Array.isArray(root.repos) || root.repos.length > 64) {
    throw new ValidationError('allowlist.repos must be an array of at most 64 entries.');
  }

  const seenRepos = new Set<string>();
  const repos: AllowlistRepoEntry[] = [];
  for (let i = 0; i < root.repos.length; i++) {
    const entryObj = objectWithKeys(root.repos[i], `allowlist.repos[${i}]`, ['repoUrl', 'allowedSubpaths', 'label']);
    let repoUrl: string;
    try {
      repoUrl = validateRepoUrl(entryObj.repoUrl, `allowlist.repos[${i}].repoUrl`);
    } catch (err) {
      throw new ValidationError(err instanceof Error ? err.message : String(err));
    }
    if (seenRepos.has(repoUrl)) {
      throw new ValidationError(`allowlist.repos contains duplicate repoUrl "${repoUrl}".`);
    }
    seenRepos.add(repoUrl);

    if (!Array.isArray(entryObj.allowedSubpaths) || entryObj.allowedSubpaths.length < 1 || entryObj.allowedSubpaths.length > 64) {
      throw new ValidationError(`allowlist.repos[${i}].allowedSubpaths must contain 1 to 64 paths.`);
    }
    const seenSubpaths = new Set<string>();
    const allowedSubpaths: string[] = [];
    for (let j = 0; j < entryObj.allowedSubpaths.length; j++) {
      let cleanSubpath: string;
      try {
        cleanSubpath = validateSubpath(entryObj.allowedSubpaths[j], `allowlist.repos[${i}].allowedSubpaths[${j}]`);
      } catch (err) {
        throw new ValidationError(err instanceof Error ? err.message : String(err));
      }
      if (seenSubpaths.has(cleanSubpath)) {
        throw new ValidationError(`allowlist.repos[${i}].allowedSubpaths contains duplicate "${cleanSubpath}".`);
      }
      seenSubpaths.add(cleanSubpath);
      allowedSubpaths.push(cleanSubpath);
    }

    let label: string | undefined;
    if (entryObj.label !== undefined) {
      if (typeof entryObj.label !== 'string' || !entryObj.label.trim() || entryObj.label.length > 120 || /[\x00-\x1f\x7f]/.test(entryObj.label)) {
        throw new ValidationError(`allowlist.repos[${i}].label must be a clean string of 1 to 120 characters.`);
      }
      label = entryObj.label;
    }

    repos.push({
      repoUrl,
      allowedSubpaths,
      ...(label !== undefined ? { label } : {}),
    });
  }

  return { schemaVersion: 1, repos };
}

export function serializeAllowlist(allowlist: SkillAllowlist): string {
  const validated = parseAllowlist(JSON.stringify(allowlist));
  return `${JSON.stringify(validated, null, 2)}\n`;
}

/** Read user-managed global Tier 1 allowlist from `<configRoot>/mdd/skill-allowlist.json` via LocalFiles. */
export function readGlobalAllowlist(env: InstallationEnvironment = {}): SkillAllowlist {
  const { configRoot } = installationPaths(env);
  if (!fs.existsSync(configRoot)) {
    return { schemaVersion: 1, repos: [] };
  }
  const text = new LocalFiles(configRoot).read(ALLOWLIST_LOCAL_NAME, ALLOWLIST_MAX_BYTES);
  if (text === undefined) {
    return { schemaVersion: 1, repos: [] };
  }
  return parseAllowlist(text);
}

/** Atomically write user-managed global Tier 1 allowlist via locked LocalFiles storage. */
export function writeGlobalAllowlist(allowlist: SkillAllowlist, env: InstallationEnvironment = {}): void {
  const serialized = serializeAllowlist(allowlist);
  const { configRoot } = installationPaths(env);
  fs.mkdirSync(configRoot, { recursive: true, mode: 0o700 });
  new LocalFiles(configRoot).update(ALLOWLIST_LOCAL_NAME, () => serialized, ALLOWLIST_MAX_BYTES);
}

function subpathCoveredByPrefix(candidate: string, prefix: string): boolean {
  return candidate === prefix || candidate.startsWith(`${prefix}/`);
}

/** Intersect optional repo tightening against global allowlist; rejects any repo attempt to widen permissions. */
export function intersectAllowlist(
  globalAllowlist: SkillAllowlist,
  repoTightening?: SkillAllowlist,
): SkillAllowlist {
  const normalizedGlobal = parseAllowlist(JSON.stringify(globalAllowlist));
  if (repoTightening === undefined) {
    return normalizedGlobal;
  }
  const normalizedRepo = parseAllowlist(JSON.stringify(repoTightening));
  const globalByRepo = new Map<string, AllowlistRepoEntry>();
  for (const entry of normalizedGlobal.repos) {
    globalByRepo.set(entry.repoUrl, entry);
  }

  const intersectedRepos: AllowlistRepoEntry[] = [];
  for (const repoEntry of normalizedRepo.repos) {
    const globalMatch = globalByRepo.get(repoEntry.repoUrl);
    if (!globalMatch) {
      throw new QuarantineError(
        'allowlist-widening',
        `Repository tightening cannot widen Tier 1 allowlist to unlisted repo "${repoEntry.repoUrl}".`,
      );
    }
    const validSubpaths: string[] = [];
    for (const sub of repoEntry.allowedSubpaths) {
      if (!globalMatch.allowedSubpaths.some(allowed => subpathCoveredByPrefix(sub, allowed))) {
        throw new QuarantineError(
          'allowlist-widening',
          `Repository tightening cannot widen subpath "${sub}" for "${repoEntry.repoUrl}" beyond global allowlist.`,
        );
      }
      validSubpaths.push(sub);
    }
    intersectedRepos.push({
      repoUrl: repoEntry.repoUrl,
      allowedSubpaths: validSubpaths,
      ...(repoEntry.label !== undefined ? { label: repoEntry.label } : globalMatch.label !== undefined ? { label: globalMatch.label } : {}),
    });
  }

  return { schemaVersion: 1, repos: intersectedRepos };
}

export function isAllowedByAllowlist(allowlist: SkillAllowlist, repoUrl: string, subpath: string): boolean {
  const canonicalUrl = validateRepoUrl(repoUrl, 'repoUrl');
  const canonicalSubpath = validateSubpath(subpath, 'subpath');
  const entry = allowlist.repos.find(item => item.repoUrl === canonicalUrl);
  if (!entry) return false;
  return entry.allowedSubpaths.some(prefix => subpathCoveredByPrefix(canonicalSubpath, prefix));
}

/** Strictly parse `<https-url>@<40|64-hex-sha>:<subpath>`; rejects floating branches, tags, and non-HTTPS URLs. */
export function parseExternalSkillSpec(spec: string): ExternalSkillSpec {
  if (typeof spec !== 'string' || !spec || spec.length > 1024 || spec.startsWith('-') || /[\s\x00-\x1f\x7f\\]/.test(spec)) {
    throw new QuarantineError('invalid-spec', 'External skill spec must be a compact string formatted as <https-url>@<40|64-hex-sha>:<subpath>.');
  }
  const atIndex = spec.indexOf('@');
  if (atIndex <= 0 || spec.indexOf('@', atIndex + 1) !== -1) {
    throw new QuarantineError('invalid-spec', 'External skill spec must contain exactly one "@" separating URL and commit SHA.');
  }
  const rawUrl = spec.slice(0, atIndex);
  const rest = spec.slice(atIndex + 1);
  const colonIndex = rest.indexOf(':');
  if (colonIndex <= 0 || colonIndex === rest.length - 1) {
    throw new QuarantineError('invalid-spec', 'External skill spec must include "<commit-sha>:<subpath>".');
  }
  const commitSha = rest.slice(0, colonIndex);
  const rawSubpath = rest.slice(colonIndex + 1);
  if (!COMMIT_ID.test(commitSha)) {
    throw new QuarantineError(
      'invalid-spec',
      `External skill spec requires a pinned lowercase 40- or 64-hex commit SHA (got "${commitSha}"); floating branches and tags are rejected.`,
    );
  }
  const repoUrl = validateRepoUrl(rawUrl, 'spec.repoUrl');
  const subpath = validateSubpath(rawSubpath, 'spec.subpath');
  const skillName = subpath.split('/').at(-1) ?? '';
  if (!SKILL_NAME_RE.test(skillName)) {
    throw new QuarantineError(
      'invalid-spec',
      `External skill leaf directory "${skillName}" must match ^[a-z0-9][a-z0-9-]{0,63}$.`,
    );
  }
  return { repoUrl, commitSha, subpath, skillName };
}

/** Clean isolated Git subprocess environment preventing host repo/config/SSH hook interference. */
export function quarantineGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const name of REMOVED_ENV) delete env[name];
  for (const name of EXTRA_STRIPPED_GIT_ENV) delete env[name];
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_OPTIONAL_LOCKS = '0';
  env.GIT_LITERAL_PATHSPECS = '1';
  env.GIT_ATTR_NOSYSTEM = '1';
  return env;
}

export function quarantineGitArgs(
  noHooksDir: string,
  extraArgs: readonly string[],
  options: { readonly allowLocalTransport?: boolean } = {},
): string[] {
  const transportFlags = options.allowLocalTransport
    ? ['-c', 'protocol.file.allow=always']
    : ['-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always'];
  return [
    '-c', `core.hooksPath=${noHooksDir}`,
    '-c', 'core.symlinks=false',
    '-c', 'core.fsmonitor=false',
    '-c', 'core.autocrlf=false',
    '-c', 'maintenance.auto=false',
    '-c', 'gc.auto=0',
    ...transportFlags,
    ...extraArgs,
  ];
}

/** Verify quarantined skill directory contains only regular non-linked files within hard count/byte caps. */
export function validateQuarantineTree(skillDir: string): { readonly files: readonly string[]; readonly totalBytes: number } {
  const top = fs.lstatSync(skillDir, { throwIfNoEntry: false });
  if (!top || top.isSymbolicLink() || !top.isDirectory()) {
    throw new QuarantineError('tree-unsafe', 'Quarantine skill directory is missing or not a real directory.');
  }
  const files: string[] = [];
  let totalBytes = 0;
  const walk = (dir: string): void => {
    for (const entryName of fs.readdirSync(dir).sort()) {
      const candidate = resolve(dir, entryName);
      const rel = relative(skillDir, candidate).replaceAll('\\', '/');
      if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
        throw new QuarantineError('tree-unsafe', `Quarantine entry escaped skill root: ${rel}`);
      }
      const stat = fs.lstatSync(candidate);
      if (stat.isSymbolicLink()) {
        throw new QuarantineError('tree-unsafe', `Symbolic link/junction rejected in quarantine: ${rel}.`);
      }
      try {
        scopedPath(skillDir, rel, stat.isDirectory());
      } catch (err) {
        throw new QuarantineError('tree-unsafe', err instanceof Error ? err.message : `Unsafe quarantine entry "${rel}".`);
      }
      if (stat.isDirectory()) {
        walk(candidate);
        continue;
      }
      if (!stat.isFile() || stat.nlink !== 1) {
        throw new QuarantineError('tree-unsafe', `Non-regular or hardlinked file rejected in quarantine: ${rel}.`);
      }
      if (stat.size > QUARANTINE_MAX_FILE_BYTES) {
        throw new QuarantineError('tree-unsafe', `Quarantined file "${rel}" exceeds ${QUARANTINE_MAX_FILE_BYTES} bytes (${stat.size} bytes).`);
      }
      totalBytes += stat.size;
      files.push(rel);
      if (files.length > QUARANTINE_MAX_FILES) {
        throw new QuarantineError('tree-unsafe', `Quarantined skill exceeds maximum ${QUARANTINE_MAX_FILES} files.`);
      }
      if (totalBytes > QUARANTINE_MAX_TOTAL_BYTES) {
        throw new QuarantineError('tree-unsafe', `Quarantined skill exceeds ${QUARANTINE_MAX_TOTAL_BYTES}-byte total budget.`);
      }
    }
  };
  walk(skillDir);
  if (files.length === 0) {
    throw new QuarantineError('tree-unsafe', 'Quarantined skill directory contains no files.');
  }
  return { files: files.sort(), totalBytes };
}

function stripReadOnlyAttributes(targetDir: string): void {
  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = join(dir, entry);
      const stat = fs.lstatSync(child, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        try { fs.chmodSync(child, 0o700); } catch { /* ignore */ }
        walk(child);
      } else if (stat.isFile()) {
        try { fs.chmodSync(child, 0o600); } catch { /* ignore */ }
      }
    }
  };
  const rootStat = fs.lstatSync(targetDir, { throwIfNoEntry: false });
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return;
  try { fs.chmodSync(targetDir, 0o700); } catch { /* ignore */ }
  walk(targetDir);
}

/** Reliably delete a session directory inside quarantineRoot, clearing Windows read-only Git objects safely. */
export function cleanupQuarantine(quarantineRoot: string, sessionDir: string): void {
  const rootResolved = resolve(quarantineRoot);
  const sessionResolved = resolve(sessionDir);
  const rel = relative(rootResolved, sessionResolved);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new QuarantineError('quarantine-unsafe', 'Quarantine cleanup refused path outside quarantineRoot.');
  }
  const stat = fs.lstatSync(sessionResolved, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isSymbolicLink()) {
    throw new QuarantineError('quarantine-unsafe', 'Quarantine cleanup refused symbolic link target.');
  }
  stripReadOnlyAttributes(sessionResolved);
  retryTransient(() => fs.rmSync(sessionResolved, { recursive: true, force: true }));
}

/** Wrap scanner-clean untrusted skill text in an isolated XML envelope, neutralizing embedded tag breakouts. */
export function wrapUntrustedCandidate(relPath: string, sha256: string, content: string): string {
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    throw new QuarantineError('invalid-spec', 'wrapUntrustedCandidate requires a 64-hex SHA-256 digest.');
  }
  const safePath = relPath.replace(/[\x00-\x1f\x7f"<>]/g, '_');
  const escaped = content.replace(/<(\s*\/?\s*untrusted_skill_candidate\b)/gi, '&lt;$1');
  return `<untrusted_skill_candidate path="${safePath}" sha256="${sha256}">\n${escaped}\n</untrusted_skill_candidate>`;
}

function ensureRealDirectory(base: string, relParts: readonly string[]): string {
  let current = resolve(base);
  const baseStat = fs.lstatSync(current, { throwIfNoEntry: false });
  if (!baseStat) {
    fs.mkdirSync(current, { recursive: true, mode: 0o700 });
  } else if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
    throw new QuarantineError('quarantine-unsafe', `Unsafe directory component "${current}".`);
  }
  for (const part of relParts) {
    current = join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) {
      fs.mkdirSync(current, { mode: 0o700 });
    } else if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new QuarantineError('quarantine-unsafe', `Symbolic link or non-directory refused at "${current}".`);
    }
  }
  return current;
}

function runQuarantineGit(
  gitBin: string,
  noHooksDir: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly timeoutMs: number; readonly allowLocalTransport?: boolean },
): Buffer {
  try {
    return execFileSync(gitBin, quarantineGitArgs(noHooksDir, args, options), {
      cwd: options.cwd,
      env: quarantineGitEnv(),
      timeout: options.timeoutMs,
      maxBuffer: GIT_OUTPUT_MAX,
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    throw new QuarantineError('fetch-failed', `Quarantine git step failed: ${diagnostic(err)}`);
  }
}

interface ParsedTreeEntry {
  readonly mode: string;
  readonly oid: string;
  readonly declaredSize: number;
  readonly relPath: string;
}

function parseLsTreeEntries(raw: Buffer, subpath: string): ParsedTreeEntry[] {
  const prefix = `${subpath}/`;
  const entries: ParsedTreeEntry[] = [];
  const records = raw.toString('utf8').split('\0').filter(Boolean);
  let cumulativeBytes = 0;

  for (const record of records) {
    const tab = record.indexOf('\t');
    if (tab <= 0) {
      throw new QuarantineError('tree-unsafe', 'Malformed git ls-tree entry inside quarantine.');
    }
    const meta = record.slice(0, tab);
    const gitFilePath = record.slice(tab + 1);
    const metaMatch = /^([0-7]{6}) ([a-z]+) ([0-9a-f]{40,64})\s+(\d+|-)$/.exec(meta);
    if (!metaMatch) {
      throw new QuarantineError('tree-unsafe', `Unrecognized git tree metadata for "${gitFilePath}".`);
    }
    const [, mode, type, oid, sizeStr] = metaMatch;
    if (mode === '120000' || mode === '160000' || type !== 'blob') {
      throw new QuarantineError('tree-unsafe', `Non-regular Git object rejected (${mode} ${type}) at "${gitFilePath}".`);
    }
    if (!gitFilePath.startsWith(prefix)) {
      throw new QuarantineError('tree-unsafe', `Expected "${subpath}" to be a skill directory containing files under "${prefix}".`);
    }
    const relPath = gitFilePath.slice(prefix.length);
    try {
      validateSubpath(relPath, `quarantine.${relPath}`);
    } catch (err) {
      throw new QuarantineError('tree-unsafe', err instanceof Error ? err.message : `Unsafe subpath "${relPath}".`);
    }
    const declaredSize = sizeStr === '-' ? -1 : Number(sizeStr);
    if (!Number.isSafeInteger(declaredSize) || declaredSize < 0) {
      throw new QuarantineError('tree-unsafe', `Invalid object size in Git tree for "${relPath}".`);
    }
    if (declaredSize > QUARANTINE_MAX_FILE_BYTES) {
      throw new QuarantineError('tree-unsafe', `Remote file "${relPath}" exceeds ${QUARANTINE_MAX_FILE_BYTES}-byte cap (${declaredSize} bytes).`);
    }
    cumulativeBytes += declaredSize;
    if (entries.length + 1 > QUARANTINE_MAX_FILES) {
      throw new QuarantineError('tree-unsafe', `Remote skill exceeds maximum ${QUARANTINE_MAX_FILES} files.`);
    }
    if (cumulativeBytes > QUARANTINE_MAX_TOTAL_BYTES) {
      throw new QuarantineError('tree-unsafe', `Remote skill exceeds ${QUARANTINE_MAX_TOTAL_BYTES}-byte total budget.`);
    }
    entries.push({ mode: mode!, oid: oid!, declaredSize, relPath });
  }

  if (entries.length === 0) {
    throw new QuarantineError('fetch-failed', `No files found at "${subpath}" in pinned commit.`);
  }
  return entries;
}

function readUtf8Safe(skillDir: string, relPath: string): string {
  const fullPath = scopedPath(skillDir, relPath, false);
  const fd = fs.openSync(fullPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > QUARANTINE_MAX_FILE_BYTES) {
      throw new QuarantineError('tree-unsafe', `Unsafe or oversized staged file "${relPath}".`);
    }
    return utf8Decoder.decode(fs.readFileSync(fd));
  } finally {
    fs.closeSync(fd);
  }
}

function formatBlockedDiagnostic(spec: ExternalSkillSpec, scan: ScanDirectoryResult): string {
  const blocked = scan.findings.filter(f => f.severity === 'BLOCK');
  const lines = blocked.map(f => `- [${f.ruleId}] ${f.file}${f.line !== undefined ? `:${f.line}` : ''}: ${f.message}`);
  const summary = `External skill "${spec.skillName}" (${spec.repoUrl}@${spec.commitSha}:${spec.subpath}) failed Stage 2 security scan (${scan.blockCount} BLOCK finding(s)):\n${lines.join('\n')}`;
  return diagnostic(new Error(summary));
}

/**
 * Execute Stages 1-3 of the Untrusted-Data Isolation Protocol (Section 3.6):
 * 1. Parse/pin commit SHA + enforce Tier 1 allowlist intersection (D2).
 * 2. Fetch into 0o700 out-of-repo quarantine via gitExecutable + noHooks + clean env, extract safely, validateTree.
 * 3. Run deterministic static scan (SEC-*): on BLOCK, wipe quarantine immediately in finally and return zero prose bytes.
 */
export function stageExternalSkill(options: StageExternalOptions): StageExternalResult {
  const parsed = parseExternalSkillSpec(options.spec);

  if (options.trustTier === 1) {
    const globalList = options.globalAllowlist ?? readGlobalAllowlist(options.env);
    const effective = intersectAllowlist(globalList, options.repoAllowlistTightening);
    if (!isAllowedByAllowlist(effective, parsed.repoUrl, parsed.subpath)) {
      throw new QuarantineError(
        'allowlist-denied',
        `Tier 1 skill "${parsed.repoUrl}" subpath "${parsed.subpath}" is not permitted by the global allowlist.`,
      );
    }
  }

  const paths = installationPaths(options.env);
  const ownedRoot = ensureRealDirectory(paths.configRoot, ['mdd']);
  const quarantineRoot = ensureRealDirectory(ownedRoot, ['quarantine']);
  scopedPath(ownedRoot, 'quarantine', true);

  const sessionId = options.sessionId ?? randomUUID().replaceAll('-', '').slice(0, 12);
  if (!/^[a-zA-Z0-9_-]{4,40}$/.test(sessionId)) {
    throw new QuarantineError('quarantine-unsafe', 'Invalid quarantine session identifier.');
  }
  const sessionDir = ensureRealDirectory(quarantineRoot, [sessionId]);
  const noHooksDir = ensureRealDirectory(sessionDir, ['no-hooks']);
  const repoDir = ensureRealDirectory(sessionDir, ['repo.git']);
  const stagedParent = ensureRealDirectory(sessionDir, ['staged']);
  const skillDir = ensureRealDirectory(stagedParent, [parsed.skillName]);
  const timeoutMs = options.timeoutMs ?? QUARANTINE_FETCH_TIMEOUT_MS;

  let keepQuarantine = false;
  try {
    const gitBin = gitExecutable(sessionDir);
    const transportUrl = options.resolveTransportUrl ? options.resolveTransportUrl(parsed.repoUrl) : parsed.repoUrl;
    const allowLocalTransport = Boolean(options.resolveTransportUrl);

    runQuarantineGit(gitBin, noHooksDir, ['init', '--bare', '--quiet', repoDir], { cwd: sessionDir, timeoutMs });
    try {
      runQuarantineGit(
        gitBin,
        noHooksDir,
        ['-C', repoDir, 'fetch', '--quiet', '--no-tags', '--depth=1', '--no-recurse-submodules', transportUrl, parsed.commitSha],
        { cwd: sessionDir, timeoutMs, allowLocalTransport },
      );
    } catch {
      runQuarantineGit(
        gitBin,
        noHooksDir,
        ['-C', repoDir, 'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', transportUrl, '+refs/heads/*:refs/quarantine/heads/*'],
        { cwd: sessionDir, timeoutMs, allowLocalTransport },
      );
    }

    const verifiedCommit = runQuarantineGit(
      gitBin,
      noHooksDir,
      ['-C', repoDir, 'rev-parse', '--verify', `${parsed.commitSha}^{commit}`],
      { cwd: sessionDir, timeoutMs },
    ).toString('utf8').trim();
    if (verifiedCommit !== parsed.commitSha) {
      throw new QuarantineError('fetch-failed', `Pinned commit verification failed (expected ${parsed.commitSha}, got ${verifiedCommit}).`);
    }

    const lsTreeRaw = runQuarantineGit(
      gitBin,
      noHooksDir,
      ['-C', repoDir, 'ls-tree', '-r', '-z', '-l', parsed.commitSha, '--', parsed.subpath],
      { cwd: sessionDir, timeoutMs },
    );
    const treeEntries = parseLsTreeEntries(lsTreeRaw, parsed.subpath);

    let extractedBytes = 0;
    for (const entry of treeEntries) {
      const blob = runQuarantineGit(
        gitBin,
        noHooksDir,
        ['-C', repoDir, 'cat-file', 'blob', entry.oid],
        { cwd: sessionDir, timeoutMs },
      );
      if (blob.length > QUARANTINE_MAX_FILE_BYTES) {
        throw new QuarantineError('tree-unsafe', `Extracted blob "${entry.relPath}" exceeds ${QUARANTINE_MAX_FILE_BYTES} bytes.`);
      }
      extractedBytes += blob.length;
      if (extractedBytes > QUARANTINE_MAX_TOTAL_BYTES) {
        throw new QuarantineError('tree-unsafe', `Extracted skill exceeds ${QUARANTINE_MAX_TOTAL_BYTES}-byte total budget.`);
      }
      const relParts = entry.relPath.split('/');
      if (relParts.length > 1) {
        ensureRealDirectory(skillDir, relParts.slice(0, -1));
      }
      const target = scopedPath(skillDir, entry.relPath, false);
      const fd = fs.openSync(target, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, blob);
      } finally {
        fs.closeSync(fd);
      }
    }

    // Discard bare git clone before scanning staged files.
    cleanupQuarantine(sessionDir, repoDir);
    validateQuarantineTree(skillDir);

    const scan = scanSkillDirectory(stagedParent, parsed.skillName, {
      trustTier: options.trustTier,
      allowScripts: options.allowScripts ?? false,
    });

    if (scan.blockCount > 0) {
      const diag = formatBlockedDiagnostic(parsed, scan);
      cleanupQuarantine(quarantineRoot, sessionDir);
      return {
        status: 'blocked',
        spec: parsed,
        trustTier: options.trustTier,
        quarantineDir: sessionDir,
        cleanedUp: true,
        scan,
        diagnostic: diag,
      };
    }

    const files: Record<string, LockedFileEntry> = {};
    const contents: Record<string, string> = {};
    for (const fileInfo of scan.files) {
      files[fileInfo.relPath] = {
        sha256: fileInfo.sha256,
        bytes: fileInfo.bytes,
        kind: fileInfo.kind as ScannedFileKind,
      };
      contents[fileInfo.relPath] = readUtf8Safe(skillDir, fileInfo.relPath);
    }
    const treeDigest = computeTreeDigest(files);
    keepQuarantine = true;
    return {
      status: 'ready',
      spec: parsed,
      trustTier: options.trustTier,
      quarantineDir: sessionDir,
      skillDir,
      scan,
      files,
      contents,
      treeDigest,
      cleanup: () => cleanupQuarantine(quarantineRoot, sessionDir),
    };
  } finally {
    if (!keepQuarantine) {
      try { cleanupQuarantine(quarantineRoot, sessionDir); } catch { /* best effort cleanup */ }
    }
  }
}

/** Capture pre-approval digests across staged quarantine files and target repository paths (Stage 4 TOCTOU). */
export function captureReviewDigests(
  quarantineSkillDir: string,
  quarantineRelPaths: readonly string[],
  repoRoot: string,
  targetRelPaths: readonly string[],
): ReviewDigests {
  validateQuarantineTree(quarantineSkillDir);
  const quarantineFiles: Record<string, string> = {};
  for (const rel of [...quarantineRelPaths].sort()) {
    const full = scopedPath(quarantineSkillDir, rel, false);
    const digest = fileDigest(full);
    if (digest === 'absent') {
      throw new QuarantineError('tree-unsafe', `Quarantined file "${rel}" is missing during digest capture.`);
    }
    quarantineFiles[rel] = digest;
  }

  const targetFiles: Record<string, string> = {};
  for (const rel of [...targetRelPaths].sort()) {
    const full = scopedPath(repoRoot, rel, false);
    targetFiles[rel] = fileDigest(full);
  }

  return {
    quarantineDir: resolve(quarantineSkillDir),
    quarantineFiles,
    repoRoot: resolve(repoRoot),
    targetFiles,
  };
}

/** Return a human-readable diagnostic if any staged quarantine file or target repo file changed since review. */
export function checkReviewDigestsStale(snapshot: ReviewDigests): string | undefined {
  let tree: { readonly files: readonly string[]; readonly totalBytes: number };
  try {
    tree = validateQuarantineTree(snapshot.quarantineDir);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }

  const expectedQuarantineKeys = Object.keys(snapshot.quarantineFiles).sort();
  if (tree.files.length !== expectedQuarantineKeys.length || tree.files.some((f, idx) => f !== expectedQuarantineKeys[idx])) {
    return 'Quarantined skill file set changed after owner review.';
  }

  for (const rel of expectedQuarantineKeys) {
    let actual: string;
    try {
      actual = fileDigest(scopedPath(snapshot.quarantineDir, rel, false));
    } catch (err) {
      return `Quarantined file "${rel}" became unsafe: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (actual !== snapshot.quarantineFiles[rel]) {
      return `Quarantined file "${rel}" changed since review (expected ${snapshot.quarantineFiles[rel]}, actual ${actual}).`;
    }
  }

  for (const rel of Object.keys(snapshot.targetFiles).sort()) {
    let actual: string;
    try {
      actual = fileDigest(scopedPath(snapshot.repoRoot, rel, false));
    } catch (err) {
      return `Target repository file "${rel}" became unsafe: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (actual !== snapshot.targetFiles[rel]) {
      return `Repository file "${rel}" changed since review (expected ${snapshot.targetFiles[rel]}, actual ${actual}).`;
    }
  }

  return undefined;
}

/** Assert TOCTOU freshness immediately prior to atomic write; throws QuarantineError('toctou-stale') on mismatch. */
export function assertReviewDigestsFresh(snapshot: ReviewDigests): void {
  const staleReason = checkReviewDigestsStale(snapshot);
  if (staleReason !== undefined) {
    throw new QuarantineError('toctou-stale', staleReason);
  }
}
