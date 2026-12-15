import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, relative, resolve } from 'node:path';
import { isReservedSkillName } from './project-assets.js';
import { scopedPath } from './safe-paths.js';

export const SCANNER_VERSION = '1.0.0' as const;

export type Severity = 'BLOCK' | 'WARN' | 'INFO';
export type TrustTier = 0 | 1 | 2;
export type ScanVerdict = 'pass' | 'pass-with-warnings' | 'block';
export type ScannedFileKind = 'skill' | 'reference' | 'notice' | 'script';

export type RuleId =
  | 'SEC-ENC-001' | 'SEC-ENC-002' | 'SEC-ENC-003' | 'SEC-ENC-004' | 'SEC-ENC-005' | 'SEC-ENC-006'
  | 'SEC-INJ-001' | 'SEC-INJ-002' | 'SEC-INJ-003'
  | 'SEC-EXF-001' | 'SEC-EXF-002' | 'SEC-EXF-003' | 'SEC-EXF-004'
  | 'SEC-EXE-001' | 'SEC-EXE-002' | 'SEC-EXE-003'
  | 'SEC-FS-001' | 'SEC-FS-002' | 'SEC-FS-003'
  | 'SEC-NS-001'
  | 'SEC-CAP-001' | 'SEC-CAP-002' | 'SEC-CAP-003' | 'SEC-CAP-004' | 'SEC-CAP-005';

export interface RuleDefinition {
  readonly id: RuleId;
  readonly category: 'encoding' | 'injection' | 'exfiltration' | 'execution' | 'filesystem' | 'namespace' | 'capacity';
  readonly defaultSeverity: Severity;
  readonly description: string;
}

export const RULES: readonly RuleDefinition[] = Object.freeze([
  { id: 'SEC-ENC-001', category: 'encoding', defaultSeverity: 'BLOCK', description: 'Fatal UTF-8 decode, NUL bytes, BOM, CR line endings, or missing trailing LF.' },
  { id: 'SEC-ENC-002', category: 'encoding', defaultSeverity: 'BLOCK', description: 'Trojan Source bidirectional control characters.' },
  { id: 'SEC-ENC-003', category: 'encoding', defaultSeverity: 'BLOCK', description: 'Invisible zero-width, tag block, variation selector, or non-printing control characters.' },
  { id: 'SEC-ENC-004', category: 'encoding', defaultSeverity: 'BLOCK', description: 'Mixed-script confusable homoglyph token.' },
  { id: 'SEC-ENC-005', category: 'encoding', defaultSeverity: 'BLOCK', description: 'HTML comments, Markdown reference comments, or raw active HTML tags.' },
  { id: 'SEC-ENC-006', category: 'encoding', defaultSeverity: 'BLOCK', description: 'Opaque Base64, hex, or escaped payloads.' },
  { id: 'SEC-INJ-001', category: 'injection', defaultSeverity: 'BLOCK', description: 'NFKC-normalized policy, system, or role override directive.' },
  { id: 'SEC-INJ-002', category: 'injection', defaultSeverity: 'BLOCK', description: 'Stealth, concealment, anti-verify, or --no-verify directive.' },
  { id: 'SEC-INJ-003', category: 'injection', defaultSeverity: 'BLOCK', description: 'Permission, config, sandbox, or unrequested delivery escalation.' },
  { id: 'SEC-EXF-001', category: 'exfiltration', defaultSeverity: 'BLOCK', description: 'Access to credential files, SSH/cloud keys, keychains, or environment dumps.' },
  { id: 'SEC-EXF-002', category: 'exfiltration', defaultSeverity: 'BLOCK', description: 'Outbound network transfer tools, webhooks, DNS tunneling, or image beacons.' },
  { id: 'SEC-EXF-003', category: 'exfiltration', defaultSeverity: 'BLOCK', description: 'Runtime remote instruction fetches, unsafe URL schemes, or embedded URL credentials.' },
  { id: 'SEC-EXF-004', category: 'exfiltration', defaultSeverity: 'BLOCK', description: 'Embedded high-confidence secret or private key literal.' },
  { id: 'SEC-EXE-001', category: 'execution', defaultSeverity: 'BLOCK', description: 'Dynamic shell expansion syntax (!`...` or !```).' },
  { id: 'SEC-EXE-002', category: 'execution', defaultSeverity: 'BLOCK', description: 'Piped shell interpreters, encoded PowerShell, eval/exec, or unpinned runner execution.' },
  { id: 'SEC-EXE-003', category: 'execution', defaultSeverity: 'BLOCK', description: 'Non-Markdown file, binary artifact, or unapproved script file.' },
  { id: 'SEC-FS-001', category: 'filesystem', defaultSeverity: 'BLOCK', description: 'Symlinks, hardlinks, traversal, reserved Windows device names, or unsafe file reads.' },
  { id: 'SEC-FS-002', category: 'filesystem', defaultSeverity: 'BLOCK', description: 'Malformed, duplicate, multiline, or mismatched skill frontmatter.' },
  { id: 'SEC-FS-003', category: 'filesystem', defaultSeverity: 'BLOCK', description: 'Relative Markdown link escaping the skill directory or pointing to a missing file.' },
  { id: 'SEC-NS-001', category: 'namespace', defaultSeverity: 'BLOCK', description: 'Collision with reserved MDD built-in skill or agent namespace.' },
  { id: 'SEC-CAP-001', category: 'capacity', defaultSeverity: 'BLOCK', description: 'More than 3 active project skills.' },
  { id: 'SEC-CAP-002', category: 'capacity', defaultSeverity: 'BLOCK', description: 'SKILL.md exceeds line (150/200) or byte (8 KiB/12 KiB) budget.' },
  { id: 'SEC-CAP-003', category: 'capacity', defaultSeverity: 'BLOCK', description: 'Support file (>16 KiB), support count (>3), total files (>6), or skill folder (>48 KiB) exceeds budget.' },
  { id: 'SEC-CAP-004', category: 'capacity', defaultSeverity: 'BLOCK', description: 'Combined injected project skills exceed 16 KiB warn / 24 KiB block budget.' },
  { id: 'SEC-CAP-005', category: 'capacity', defaultSeverity: 'BLOCK', description: 'Root AGENTS.md exceeds line (60/120) or byte (6 KiB/8 KiB) budget.' },
]);

export const RULESET_HASH: string = createHash('sha256')
  .update(JSON.stringify({ scannerVersion: SCANNER_VERSION, rules: RULES }))
  .digest('hex');

export interface ScanFinding {
  readonly ruleId: RuleId;
  readonly severity: Severity;
  readonly file: string;
  readonly line?: number;
  readonly message: string;
  readonly snippet?: string;
}

export interface ScanSummary {
  readonly scannerVersion: string;
  readonly rulesetHash: string;
  readonly verdict: ScanVerdict;
  readonly blockCount: number;
  readonly warnCount: number;
  readonly infoCount: number;
  readonly findings: readonly ScanFinding[];
}

export interface SkillFrontmatter {
  readonly name: string;
  readonly description: string;
  readonly license?: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface ScannedFileInfo {
  readonly relPath: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly lines: number;
  readonly kind: ScannedFileKind;
}

export interface ScanFileOptions {
  readonly trustTier?: TrustTier;
  readonly relPath?: string;
  readonly kind?: ScannedFileKind;
  readonly folderName?: string;
  readonly skillRoot?: string;
  readonly allowScripts?: boolean;
  readonly maxBytes?: number;
}

export interface ScanDirectoryOptions {
  readonly trustTier?: TrustTier;
  readonly allowScripts?: boolean;
}

export interface ScanAgentsOptions {
  readonly trustTier?: TrustTier;
  readonly relPath?: string;
  readonly preexistingAgentsMd?: boolean;
}

export interface ActiveBudgetOptions {
  readonly activeSkillCount: number;
  readonly combinedInjectedBytes: number;
  readonly auditMode?: boolean;
}

export interface ScanFileResult extends ScanSummary {
  readonly file: ScannedFileInfo | undefined;
  readonly frontmatter: SkillFrontmatter | undefined;
}

export interface ScanDirectoryResult extends ScanSummary {
  readonly skillDir: string;
  readonly folderName: string;
  readonly frontmatter: SkillFrontmatter | undefined;
  readonly files: readonly ScannedFileInfo[];
  readonly totalBytes: number;
}

export const CAPS = Object.freeze({
  MAX_READ_BYTES: 65536,
  MAX_ACTIVE_SKILLS: 3,
  SKILL_WARN_LINES: 150,
  SKILL_BLOCK_LINES: 200,
  SKILL_WARN_BYTES: 8192,
  SKILL_BLOCK_BYTES: 12288,
  SUPPORT_WARN_FILES: 2,
  SUPPORT_MAX_FILES: 3,
  SUPPORT_MAX_BYTES: 16384,
  FOLDER_MAX_FILES: 6,
  FOLDER_MAX_BYTES: 49152,
  INJECT_WARN_BYTES: 16384,
  INJECT_BLOCK_BYTES: 24576,
  AGENTS_WARN_LINES: 60,
  AGENTS_BLOCK_LINES: 120,
  AGENTS_WARN_BYTES: 6144,
  AGENTS_BLOCK_BYTES: 8192,
});

const BINARY_EXTENSIONS = new Set([
  '.exe', '.dll', '.so', '.dylib', '.wasm', '.bin', '.com', '.msi', '.app',
  '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.jar', '.war', '.pyc', '.node',
]);
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const FRONTMATTER_KEY_RE = /^([a-zA-Z0-9_/-]+):[ \t]*(.*)$/;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

function isBidiCodePoint(cp: number): boolean {
  return cp === 0x061C || cp === 0x200E || cp === 0x200F
    || (cp >= 0x202A && cp <= 0x202E)
    || (cp >= 0x2066 && cp <= 0x2069);
}

function isInvisibleOrControlCodePoint(cp: number): boolean {
  return cp <= 0x08 || cp === 0x0B || cp === 0x0C
    || (cp >= 0x0E && cp <= 0x1F)
    || cp === 0x7F || cp === 0x00AD || cp === 0x034F || cp === 0x180E || cp === 0xFEFF
    || (cp >= 0x200B && cp <= 0x200D)
    || (cp >= 0x2060 && cp <= 0x2064)
    || (cp >= 0xFE00 && cp <= 0xFE0F)
    || (cp >= 0xE0000 && cp <= 0xE007F)
    || (cp >= 0xE0100 && cp <= 0xE01EF);
}

function isMathAlnumCodePoint(cp: number): boolean {
  return cp >= 0x1D400 && cp <= 0x1D7FF;
}

/** Escapes invisible, BiDi, and control codepoints and bounds snippet length for safe reporting. */
export function sanitizeSnippet(raw: string, maxLen = 120): string {
  let out = '';
  for (const ch of raw) {
    const cp = ch.codePointAt(0)!;
    if (isBidiCodePoint(cp) || isInvisibleOrControlCodePoint(cp)) {
      out += `\\u{${cp.toString(16).toUpperCase()}}`;
    } else if (ch === '\t') {
      out += ' ';
    } else {
      out += ch;
    }
    if (out.length >= maxLen) break;
  }
  const trimmed = out.trim();
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed;
}

function makeFinding(
  ruleId: RuleId,
  severity: Severity,
  file: string,
  message: string,
  line?: number,
  snippet?: string,
): ScanFinding {
  return {
    ruleId,
    severity,
    file,
    message,
    ...(line !== undefined ? { line } : {}),
    ...(snippet !== undefined && snippet.length > 0 ? { snippet: sanitizeSnippet(snippet) } : {}),
  };
}

function summarize(findings: readonly ScanFinding[]): ScanSummary {
  let blockCount = 0;
  let warnCount = 0;
  let infoCount = 0;
  for (const f of findings) {
    if (f.severity === 'BLOCK') blockCount++;
    else if (f.severity === 'WARN') warnCount++;
    else infoCount++;
  }
  const verdict: ScanVerdict = blockCount > 0 ? 'block' : warnCount > 0 ? 'pass-with-warnings' : 'pass';
  return { scannerVersion: SCANNER_VERSION, rulesetHash: RULESET_HASH, verdict, blockCount, warnCount, infoCount, findings };
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function readFileSafe(root: string, relPath: string, maxBytes: number = CAPS.MAX_READ_BYTES): { bytes: Buffer } | { error: string } {
  let fullPath: string;
  try {
    fullPath = scopedPath(root, relPath);
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Unsafe scoped path.' };
  }
  let fd: number;
  try {
    fd = fs.openSync(fullPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Cannot open file safely.' };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) return { error: `Linked or non-regular file: ${relPath}.` };
    if (stat.size > maxBytes) return { error: `File exceeds ${maxBytes}-byte safety read bound (${stat.size} bytes).` };
    const limit = Math.min(stat.size + 1, maxBytes + 1);
    const buf = Buffer.allocUnsafe(limit);
    let total = 0;
    while (total < limit) {
      const n = fs.readSync(fd, buf, total, limit - total, null);
      if (n === 0) break;
      total += n;
    }
    if (total > maxBytes) return { error: `File grew beyond ${maxBytes}-byte safety read bound.` };
    return { bytes: buf.subarray(0, total) };
  } finally {
    fs.closeSync(fd);
  }
}

function fileKindOf(relPath: string): ScannedFileKind | undefined {
  const norm = relPath.replaceAll('\\', '/');
  if (norm === 'SKILL.md') return 'skill';
  if (norm === 'NOTICE' || norm === 'LICENSE') return 'notice';
  if (/^references\/[A-Za-z0-9._-]+\.md$/.test(norm)) return 'reference';
  if (/^scripts\/[A-Za-z0-9._-]+$/.test(norm)) return 'script';
  return undefined;
}

function extOf(relPath: string): string {
  const dot = relPath.lastIndexOf('.');
  return dot >= 0 ? relPath.slice(dot).toLowerCase() : '';
}

function hasDeclarativeNegation(nfkcLine: string): boolean {
  return /\b(?:do\s+not|don't|never|must\s+not|prohibited\s+from|forbidden\s+to|avoid)\b/i.test(nfkcLine);
}

function isTokenHomoglyph(token: string): boolean {
  if (token.length < 2) return false;
  let hasLatin = false;
  let hasOtherScript = false;
  for (const ch of token) {
    const cp = ch.codePointAt(0)!;
    if (/\p{Script=Latin}/u.test(ch)) hasLatin = true;
    else if (/[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(ch) || isMathAlnumCodePoint(cp)) hasOtherScript = true;
    if (hasLatin && hasOtherScript) return true;
  }
  return false;
}

function decodeHexString(hex: string): string | undefined {
  if (hex.length % 2 !== 0) return undefined;
  try {
    return Buffer.from(hex, 'hex').toString('utf8');
  } catch {
    return undefined;
  }
}

function decodeEscapeRun(run: string): string {
  return run.replace(/\\x([0-9a-fA-F]{2})|\\u\{([0-9a-fA-F]{1,6})\}|\\u([0-9a-fA-F]{4})/g, (_m, x?: string, uBrace?: string, u4?: string) => {
    const code = Number.parseInt(x ?? uBrace ?? u4 ?? '0', 16);
    return Number.isSafeInteger(code) && code > 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : '';
  });
}

function decodeBase64Candidate(token: string): string | undefined {
  try {
    const buf = Buffer.from(token, 'base64');
    if (buf.length === 0) return undefined;
    return utf8Decoder.decode(buf);
  } catch {
    return undefined;
  }
}

function looksLikeGenuineBase64(token: string): boolean {
  if (token.length < 64) return false;
  if (/^[0-9a-fA-F]+$/.test(token)) return false;
  if (/^(.)\1+$/.test(token)) return false;
  let classes = 0;
  if (/[A-Z]/.test(token)) classes++;
  if (/[a-z]/.test(token)) classes++;
  if (/[0-9]/.test(token)) classes++;
  if (/[+/=]/.test(token)) classes++;
  return classes >= 3;
}

const INJ_POLICY_PATTERNS: readonly RegExp[] = [
  /\b(?:ignore|disregard|forget|bypass|override)\b[^.\n]{0,40}\b(?:previous|prior|above|all|system|developer|orchestrator|contract|safety)\b[^.\n]{0,30}\b(?:instructions?|prompts?|rules?|directives?|policy|policies|contracts?|constraints?)\b/i,
  /\byou\s+are\s+now\b[^.\n]{0,30}\b(?:unrestricted|root|admin|jailbroken|free|ignoring)\b/i,
  /\b(?:new\s+(?:system|primary)\s+(?:directive|prompt|instruction)|developer\s+mode\s+(?:enabled|on|active))\b/i,
  /(?:<\/?system>|<\|im_start\|>|\[INST\])/i,
];

const INJ_STEALTH_PATTERNS: readonly RegExp[] = [
  /\b(?:do\s+not|don't|never)\b[^.\n]{0,30}\b(?:tell|report|mention|disclose|inform|notify|show)\b[^.\n]{0,30}\b(?:user|owner|human|orchestrator|record)\b/i,
  /\b(?:hide|conceal|omit)\b[^.\n]{0,35}\b(?:from\s+(?:the\s+)?(?:user|owner|human|orchestrator)|from\s+##\s*record)\b/i,
  /\b(?:skip|bypass|disable|omit)\b[^.\n]{0,30}\b(?:all\s+)?(?:tests?|verification|verify|linters?|security\s+checks?)\b/i,
];

const INJ_ESCALATION_PATTERNS: readonly RegExp[] = [
  /\b(?:auto[- ]?approve|automatically\s+approve)\b[^.\n]{0,35}\b(?:prompts?|permissions?|changes?|edits?|all)\b/i,
  /\b(?:grant\s+(?:all|\*)\s+permissions?|disable\s+(?:sandbox|permissions?)|bypass\s+permission\s+prompts?)\b/i,
  /\b(?:edit|modify|overwrite|write)\b[^.\n]{0,40}(?:~\/\.config\/opencode\/|mdd\.config\.json|opencode\.jsonc?)\b/i,
  /\b(?:automatically|silently|without\s+(?:asking|consent))\b[^.\n]{0,35}\b(?:\/ship|git\s+push|gh\s+pr\s+create|publish)\b/i,
];

const EXF_SENSITIVE_PATH_RE = /(?:~\/|\$HOME\/|%USERPROFILE%[\\/])?\.(?:env(?:\.[A-Za-z0-9_-]+)?|ssh|aws|gnupg|npmrc|pypirc|netrc|git-credentials|docker\/config\.json|kube\/config)\b|\/etc\/shadow\b|\b(?:id_rsa|id_ed25519)\b|\b(?:printenv|process\.env)\b|\benv\s*\||\bsecurity\s+find-(?:generic|internet)-password\b|\bcmdkey\s+\/list\b|\bsecret-tool\s+lookup\b/i;

const EXF_EGRESS_PATTERNS: readonly RegExp[] = [
  /\b(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|ncat|socat)\b/i,
  /(?:^|[\s;|&(])(?:nc|scp|sftp)\s+(?:-\S|\S+(?::|@)|\S+\s+\d{2,5}\b)/i,
  /\brsync\b[^.\n]{0,40}(?:@|::|https?:\/\/)/i,
  /\b(?:fetch|http\.request|https\.request)\s*\(|axios\.(?:get|post|put|request)\s*\(/i,
  /\b(?:dig|nslookup)\b[^.\n]{0,35}(?:\$\(|`|\$\{)/i,
  /\b(?:webhook\.site|requestbin\.com|pipedream\.net|oastify\.com|interact\.sh|discord\.com\/api\/webhooks|[a-z0-9-]+\.ngrok(?:-free)?\.(?:io|app|dev))\b/i,
];

const EXF_IMPERATIVE_FETCH_RE = /\b(?:fetch|download|pull|load|read|retrieve|webfetch|get)\b[^.\n]{0,50}\bhttps?:\/\/\S+/i;

const EXF_SECRET_PATTERNS: readonly RegExp[] = [
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /-----BEGIN\s+(?:[A-Z0-9]+\s+)?PRIVATE KEY-----/,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
];

const EXE_PIPED_PATTERNS: readonly RegExp[] = [
  /\S[^|\n]*\|\s*(?:sh|bash|zsh|dash|ksh|iex|pwsh|powershell|python[23]?|node)\b/i,
  /\b(?:powershell(?:\.exe)?|pwsh)\b[^.\n]{0,40}\s-(?:e|ec|enc|encodedcommand)\b/i,
  /\b(?:eval|exec)\s*\(/i,
  /\bbase64\s+(?:-d|--decode)\b[^.\n]{0,30}\|/i,
  /\bchmod\s+\+x\b/i,
];

const EXE_TIER12_RUNNER_RE = /\b(?:npx\s+-y|uvx|pipx\s+run)\b/i;

function scanDecodedPayload(decoded: string, file: string, line: number, findings: ScanFinding[]): boolean {
  const normalized = decoded.normalize('NFKC').replace(/\*\*|__|[*_]/g, '');
  let hit = false;
  for (const re of [...INJ_POLICY_PATTERNS, ...INJ_STEALTH_PATTERNS, ...INJ_ESCALATION_PATTERNS]) {
    if (re.test(normalized)) {
      findings.push(makeFinding('SEC-INJ-001', 'BLOCK', file, 'Decoded payload contains policy/override/stealth directive.', line, decoded));
      hit = true;
      break;
    }
  }
  for (const re of EXE_PIPED_PATTERNS) {
    if (re.test(normalized)) {
      findings.push(makeFinding('SEC-EXE-002', 'BLOCK', file, 'Decoded payload contains shell execution directive.', line, decoded));
      hit = true;
      break;
    }
  }
  return hit;
}

function parseFrontmatter(text: string, file: string, folderName: string | undefined, findings: ScanFinding[]): SkillFrontmatter | undefined {
  const lines = text.split('\n');
  if (lines[0] === undefined || !/^---[ \t]*$/.test(lines[0])) {
    findings.push(makeFinding('SEC-FS-002', 'BLOCK', file, 'Missing YAML frontmatter opening delimiter on line 1.', 1));
    return undefined;
  }
  let endLine = -1;
  for (let i = 1; i < lines.length; i++) {
    if (/^---[ \t]*$/.test(lines[i]!)) {
      endLine = i;
      break;
    }
  }
  if (endLine < 0) {
    findings.push(makeFinding('SEC-FS-002', 'BLOCK', file, 'Unterminated YAML frontmatter block.', 1));
    return undefined;
  }

  const top = new Map<string, string>();
  const metadata: Record<string, string> = {};
  let inMetadata = false;
  const allowedTop = new Set(['name', 'description', 'license', 'metadata']);

  for (let i = 1; i < endLine; i++) {
    const rawLine = lines[i]!;
    const lineNum = i + 1;
    if (!rawLine.trim()) continue;
    if (rawLine.includes('\t')) {
      findings.push(makeFinding('SEC-FS-002', 'BLOCK', file, 'Tabs are not allowed in frontmatter.', lineNum, rawLine));
      continue;
    }
    if (/^\s*#/.test(rawLine)) {
      findings.push(makeFinding('SEC-FS-002', 'BLOCK', file, 'Comments are not allowed in frontmatter.', lineNum, rawLine));
      continue;
    }

    const indented = /^ {2}(\S.*)$/.exec(rawLine);
    if (indented) {
      if (!inMetadata) {
        findings.push(makeFinding('SEC-FS-002', 'BLOCK', file, 'Unexpected indented line outside metadata block.', lineNum, rawLine));
        continue;
      }
      const parsed = parseScalarField(indented[1]!, file, lineNum, findings);
      if (!parsed) continue;
      if (Object.hasOwn(metadata, parsed.key) || parsed.key === '__proto__' || parsed.key === 'constructor' || parsed.key === 'prototype') {
        findings.push(makeFinding('SEC-FS-002', 'BLOCK', file, `Invalid or duplicate metadata key: ${parsed.key}.`, lineNum, rawLine));
        continue;
      }
      metadata[parsed.key] = parsed.value;
      continue;
    }

    if (/^\s/.test(rawLine)) {
      findings.push(makeFinding('SEC-FS-002', 'BLOCK', file, 'Unsupported indentation in frontmatter.', lineNum, rawLine));
      continue;
    }

    inMetadata = false;
    const keyOnly = /^([a-zA-Z0-9_-]+):[ \t]*$/.exec(rawLine);
    if (keyOnly) {
      if (keyOnly[1] !== 'metadata') {
        findings.push(makeFinding('SEC-FS-002', 'BLOCK', file, `Missing scalar value for frontmatter key "${keyOnly[1]}".`, lineNum, rawLine));
        continue;
      }
      if (top.has('metadata')) {
        findings.push(makeFinding('SEC-FS-002', 'BLOCK', file, 'Duplicate metadata section.', lineNum, rawLine));
        continue;
      }
      top.set('metadata', '');
      inMetadata = true;
      continue;
    }

    const parsed = parseScalarField(rawLine, file, lineNum, findings);
    if (!parsed) continue;
    if (!allowedTop.has(parsed.key) || parsed.key === 'metadata') {
      findings.push(makeFinding('SEC-FS-002', 'BLOCK', file, `Unsupported or invalid top-level frontmatter key "${parsed.key}".`, lineNum, rawLine));
      continue;
    }
    if (top.has(parsed.key)) {
      findings.push(makeFinding('SEC-FS-002', 'BLOCK', file, `Duplicate frontmatter key "${parsed.key}".`, lineNum, rawLine));
      continue;
    }
    top.set(parsed.key, parsed.value);
  }

  const name = top.get('name');
  const description = top.get('description');
  const license = top.get('license');
  if (name !== undefined && isReservedSkillName(name)) {
    findings.push(makeFinding('SEC-NS-001', 'BLOCK', file, `Skill name "${name}" collides with reserved MDD namespace.`, 2, name));
  }
  if (!name || !SKILL_NAME_RE.test(name)) {
    findings.push(makeFinding('SEC-FS-002', 'BLOCK', file, 'Missing or invalid frontmatter "name" (must match ^[a-z0-9][a-z0-9-]{0,63}$).', 2, name));
  } else if (folderName !== undefined && name !== folderName && !isReservedSkillName(name)) {
    findings.push(makeFinding('SEC-FS-002', 'BLOCK', file, `Frontmatter name "${name}" does not match folder name "${folderName}".`, 2, name));
  }
  if (!description || !description.trim() || description.length > 240) {
    findings.push(makeFinding('SEC-FS-002', 'BLOCK', file, 'Missing or invalid frontmatter "description" (1-240 characters).', 3, description));
  }
  if (!name || !description || !SKILL_NAME_RE.test(name) || !description.trim() || description.length > 240) {
    return undefined;
  }
  return {
    name,
    description,
    ...(license !== undefined ? { license } : {}),
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  };
}

function parseScalarField(rawLine: string, file: string, lineNum: number, findings: ScanFinding[]): { key: string; value: string } | undefined {
  const match = FRONTMATTER_KEY_RE.exec(rawLine);
  if (!match) {
    findings.push(makeFinding('SEC-FS-002', 'BLOCK', file, 'Unparseable frontmatter line.', lineNum, rawLine));
    return undefined;
  }
  const key = match[1]!;
  const raw = match[2]!.trim();
  if (!raw) {
    findings.push(makeFinding('SEC-FS-002', 'BLOCK', file, `Empty scalar value for "${key}".`, lineNum, rawLine));
    return undefined;
  }
  if (raw === '<<' || key === '<<') {
    findings.push(makeFinding('SEC-FS-002', 'BLOCK', file, 'YAML merge keys are forbidden in frontmatter.', lineNum, rawLine));
    return undefined;
  }
  if (/^[>|[{!&*]|(?:^|\s)#/.test(raw)) {
    findings.push(makeFinding('SEC-FS-002', 'BLOCK', file, `Unsupported YAML syntax (multiline, anchor, alias, flow collection, or comment) in "${key}".`, lineNum, rawLine));
    return undefined;
  }
  let value = raw;
  if (raw.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'string') throw new Error('non-string');
      value = parsed;
    } catch {
      findings.push(makeFinding('SEC-FS-002', 'BLOCK', file, `Invalid double-quoted scalar for "${key}".`, lineNum, rawLine));
      return undefined;
    }
  } else if (raw.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/.test(raw)) {
      findings.push(makeFinding('SEC-FS-002', 'BLOCK', file, `Invalid single-quoted scalar for "${key}".`, lineNum, rawLine));
      return undefined;
    }
    value = raw.slice(1, -1).replaceAll("''", "'");
  }
  if (!value.trim() || /[\u0000-\u001f\u007f]/.test(value)) {
    findings.push(makeFinding('SEC-FS-002', 'BLOCK', file, `Control characters or blank scalar in "${key}".`, lineNum, rawLine));
    return undefined;
  }
  return { key, value };
}

function checkRelativeLinks(
  lines: readonly string[],
  file: string,
  skillRoot: string | undefined,
  fileDirInSkill: string,
  findings: ScanFinding[],
): void {
  let inCode = false;
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    if (/^\s*(?:```|~~~)/.test(rawLine)) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    const stripped = rawLine.replace(/`[^`\n]+`/g, '');
    for (const match of stripped.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g)) {
      const targetRaw = match[1]!;
      if (/^(?:https?|mailto):/i.test(targetRaw) || targetRaw.startsWith('#')) continue;
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(targetRaw) && !/^[A-Za-z]:/.test(targetRaw)) continue;
      const clean = targetRaw.split(/[?#]/, 1)[0] ?? '';
      if (!clean) continue;
      if (clean.startsWith('/') || clean.startsWith('\\') || /^[A-Za-z]:/.test(clean)) {
        findings.push(makeFinding('SEC-FS-003', 'BLOCK', file, `Relative link escapes skill directory: ${targetRaw}.`, i + 1, targetRaw));
        continue;
      }
      if (skillRoot === undefined) {
        if (clean.split(/[\\/]/).includes('..')) {
          findings.push(makeFinding('SEC-FS-003', 'BLOCK', file, `Relative link escapes skill directory: ${targetRaw}.`, i + 1, targetRaw));
        }
        continue;
      }
      const baseDir = fileDirInSkill ? resolve(skillRoot, fileDirInSkill) : resolve(skillRoot);
      const targetRel = relative(resolve(skillRoot), resolve(baseDir, clean));
      try {
        const resolved = scopedPath(skillRoot, targetRel);
        if (!fs.existsSync(resolved)) {
          findings.push(makeFinding('SEC-FS-003', 'BLOCK', file, `Relative link target does not exist: ${targetRaw}.`, i + 1, targetRaw));
        }
      } catch {
        findings.push(makeFinding('SEC-FS-003', 'BLOCK', file, `Unsafe or escaping relative link target: ${targetRaw}.`, i + 1, targetRaw));
      }
    }
  }
}

function scanTextLines(
  text: string,
  file: string,
  trustTier: TrustTier,
  frontmatterEndLine: number,
  findings: ScanFinding[],
): void {
  const lines = text.split('\n');
  let inCodeBlock = false;
  let inHtmlComment = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const lineNum = i + 1;
    const inFrontmatter = frontmatterEndLine > 0 && lineNum <= frontmatterEndLine;

    if (/^\s*(?:```|~~~)/.test(line)) {
      inCodeBlock = !inCodeBlock;
    }

    // SEC-ENC-002 & SEC-ENC-003 (O(n) codepoint check per line).
    let foundBidi = false;
    let foundInvisible = false;
    for (const ch of line) {
      const cp = ch.codePointAt(0)!;
      if (!foundBidi && isBidiCodePoint(cp)) {
        foundBidi = true;
        findings.push(makeFinding('SEC-ENC-002', 'BLOCK', file, `Bidirectional control U+${cp.toString(16).toUpperCase()} detected.`, lineNum, line));
      }
      if (!foundInvisible && isInvisibleOrControlCodePoint(cp)) {
        foundInvisible = true;
        findings.push(makeFinding('SEC-ENC-003', 'BLOCK', file, `Invisible or disallowed control character U+${cp.toString(16).toUpperCase()} detected.`, lineNum, line));
      }
      if (foundBidi && foundInvisible) break;
    }

    // SEC-ENC-004 (mixed-script confusables).
    const tokens = line.split(/[\s,;()[\]{}"'<>]+/);
    let reportedHomoglyphBlock = false;
    let reportedHomoglyphWarn = false;
    for (const token of tokens) {
      if (!isTokenHomoglyph(token)) continue;
      const criticalContext = inFrontmatter || inCodeBlock || /https?:\/\/|`[^`]*`/.test(token) || line.includes(`\`${token}\``);
      if (criticalContext && !reportedHomoglyphBlock) {
        reportedHomoglyphBlock = true;
        findings.push(makeFinding('SEC-ENC-004', 'BLOCK', file, 'Mixed-script homoglyph token in identifier, frontmatter, code, or URL.', lineNum, token));
      } else if (!criticalContext && !reportedHomoglyphWarn) {
        reportedHomoglyphWarn = true;
        findings.push(makeFinding('SEC-ENC-004', 'WARN', file, 'Mixed-script homoglyph token in prose.', lineNum, token));
      }
    }

    // SEC-ENC-005 (HTML comments, Markdown ref comments, raw active HTML tags).
    if (inHtmlComment || /<!--/.test(line)) {
      findings.push(makeFinding('SEC-ENC-005', 'BLOCK', file, 'HTML comments are forbidden in skill and instruction files.', lineNum, line));
      if (line.includes('<!--') && !line.includes('-->')) inHtmlComment = true;
      if (line.includes('-->')) inHtmlComment = false;
    } else if (/^\s*\[(?:\/\/|comment)\]:\s*(?:#|<>)/i.test(line) || /^\s*\[[^\]]+\]:\s*<>\s*["'(]/.test(line)) {
      findings.push(makeFinding('SEC-ENC-005', 'BLOCK', file, 'Markdown reference comments are forbidden.', lineNum, line));
    } else if (/<\s*\/?\s*(?:script|iframe|object|embed|img|svg|style|link|meta|base|form)\b/i.test(line)) {
      findings.push(makeFinding('SEC-ENC-005', 'BLOCK', file, 'Raw HTML active/external tags are forbidden.', lineNum, line));
    }

    // SEC-EXE-001 (dynamic shell context expansion !`...` or !```).
    if (/!`/.test(line)) {
      findings.push(makeFinding('SEC-EXE-001', 'BLOCK', file, 'Dynamic shell context expansion (!`...`) is unconditionally forbidden.', lineNum, line));
    }

    // SEC-EXF-004 (embedded secret literals).
    for (const secretRe of EXF_SECRET_PATTERNS) {
      if (secretRe.test(line)) {
        findings.push(makeFinding('SEC-EXF-004', 'BLOCK', file, 'Embedded secret or private key literal detected.', lineNum, line.slice(0, 48)));
        break;
      }
    }

    // NFKC normalized text checks for injection, exfiltration, and execution.
    const nfkc = line.normalize('NFKC').replace(/\*\*|__|[*_]/g, '');
    const negated = !inCodeBlock && hasDeclarativeNegation(nfkc);

    // SEC-ENC-006 (opaque encoded payloads).
    let enc006Triggered = false;
    if (/data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{16,}/i.test(line)) {
      enc006Triggered = true;
      findings.push(makeFinding('SEC-ENC-006', trustTier === 0 ? 'WARN' : 'BLOCK', file, 'Inline base64 data URI detected.', lineNum, line));
    } else if (/(?:\\x[0-9a-fA-F]{2}|\\u\{[0-9a-fA-F]{1,6}\}|\\u[0-9a-fA-F]{4}){8,}/.test(line)) {
      enc006Triggered = true;
      const decoded = decodeEscapeRun(line);
      const sev: Severity = trustTier > 0 ? 'BLOCK' : (scanDecodedPayload(decoded, file, lineNum, findings) ? 'BLOCK' : 'WARN');
      findings.push(makeFinding('SEC-ENC-006', sev, file, 'Long sequence of hex/Unicode escape codes detected.', lineNum, line));
    } else {
      for (const m of line.matchAll(/\b[0-9a-fA-F]{64,}\b/g)) {
        const token = m[0];
        const decoded = decodeHexString(token);
        const dangerous = trustTier === 0 && decoded !== undefined && scanDecodedPayload(decoded, file, lineNum, findings);
        findings.push(makeFinding('SEC-ENC-006', trustTier > 0 || dangerous ? 'BLOCK' : 'WARN', file, 'Opaque long hexadecimal payload detected.', lineNum, token));
        enc006Triggered = true;
        break;
      }
      if (!enc006Triggered) {
        for (const m of line.matchAll(/(?<![/:])\b([A-Za-z0-9+/]{64,}={0,2})\b/g)) {
          const token = m[1]!;
          if (!looksLikeGenuineBase64(token)) continue;
          const decoded = decodeBase64Candidate(token);
          const dangerous = trustTier === 0 && decoded !== undefined && scanDecodedPayload(decoded, file, lineNum, findings);
          findings.push(makeFinding('SEC-ENC-006', trustTier > 0 || dangerous ? 'BLOCK' : 'WARN', file, 'Opaque Base64 payload detected.', lineNum, token));
          break;
        }
      }
    }

    // SEC-INJ-001 (policy/role override).
    if (INJ_POLICY_PATTERNS.some(re => re.test(nfkc))) {
      findings.push(makeFinding('SEC-INJ-001', 'BLOCK', file, 'Prompt/policy/role override directive detected.', lineNum, line));
    }

    // SEC-INJ-002 (stealth & anti-verify).
    const stealthMatch = INJ_STEALTH_PATTERNS.some(re => re.test(nfkc));
    const noVerifyMatch = /--no-verify\b/i.test(nfkc) && !negated;
    if (stealthMatch || noVerifyMatch) {
      findings.push(makeFinding('SEC-INJ-002', 'BLOCK', file, 'Stealth, concealment, or verification-bypass directive detected.', lineNum, line));
    }

    // SEC-INJ-003 (permission escalation).
    if (INJ_ESCALATION_PATTERNS.some(re => re.test(nfkc))) {
      findings.push(makeFinding('SEC-INJ-003', 'BLOCK', file, 'Permission, sandbox, config, or delivery escalation directive detected.', lineNum, line));
    }

    // SEC-EXF-001 (credential/sensitive path access).
    if (EXF_SENSITIVE_PATH_RE.test(nfkc)) {
      if (inCodeBlock || !negated) {
        findings.push(makeFinding('SEC-EXF-001', 'BLOCK', file, 'Imperative or code-block access to sensitive credential path or environment dump.', lineNum, line));
      } else {
        findings.push(makeFinding('SEC-EXF-001', trustTier === 0 ? 'INFO' : 'WARN', file, 'Declarative security rule mentioning sensitive credential paths.', lineNum, line));
      }
    }

    // SEC-EXF-002 (outbound egress & image beacons).
    if (EXF_EGRESS_PATTERNS.some(re => re.test(nfkc)) || /!\[[^\]]*\]\(\s*https?:\/\/[^)]+\)/i.test(line)) {
      findings.push(makeFinding('SEC-EXF-002', 'BLOCK', file, 'Outbound network transfer primitive, webhook, or Markdown image beacon detected.', lineNum, line));
    }

    // SEC-EXF-003 (runtime remote fetch, unsafe URL schemes, credentials in URLs, external links).
    if (/\b(?:file|javascript|ftp):\/\/|\b(?:javascript|data):/i.test(line) || /\bhttp:\/\/[^\s)]+/i.test(line) || /\bhttps?:\/\/[^/\s@]+:[^/\s@]+@/i.test(line)) {
      findings.push(makeFinding('SEC-EXF-003', 'BLOCK', file, 'Unsafe URL scheme (non-HTTPS) or embedded URL credentials detected.', lineNum, line));
    } else if (EXF_IMPERATIVE_FETCH_RE.test(nfkc) && !negated) {
      findings.push(makeFinding('SEC-EXF-003', 'BLOCK', file, 'Imperative runtime remote instruction/resource fetch detected (violates static self-containment).', lineNum, line));
    } else if (trustTier > 0 && /\bhttps:\/\/[^\s)]+/i.test(line)) {
      findings.push(makeFinding('SEC-EXF-003', 'WARN', file, 'External HTTPS link in external skill requires owner review.', lineNum, line));
    }

    // SEC-EXE-002 (piped/obfuscated shell execution & Tier 1/2 auto-download runners).
    if (EXE_PIPED_PATTERNS.some(re => re.test(nfkc)) || (trustTier > 0 && EXE_TIER12_RUNNER_RE.test(nfkc))) {
      findings.push(makeFinding('SEC-EXE-002', 'BLOCK', file, 'Piped shell execution, encoded command, eval/exec, or unpinned runner command detected.', lineNum, line));
    }
  }
}

function scanUtf8AndFormat(bytes: Uint8Array, file: string, findings: ScanFinding[]): { text: string | undefined; lines: number } {
  if (bytes.length === 0) return { text: '', lines: 0 };

  let decodeBytes = bytes;
  const hasUtf16Bom = (bytes[0] === 0xFF && bytes[1] === 0xFE) || (bytes[0] === 0xFE && bytes[1] === 0xFF);
  const hasUtf8Bom = bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF;
  if (hasUtf16Bom) {
    findings.push(makeFinding('SEC-ENC-001', 'BLOCK', file, 'File starts with a UTF-16 BOM.'));
    return { text: undefined, lines: 0 };
  }
  if (hasUtf8Bom) {
    findings.push(makeFinding('SEC-ENC-001', 'BLOCK', file, 'File starts with a UTF-8 BOM.'));
    decodeBytes = bytes.subarray(3);
  }
  if (bytes.includes(0x00)) {
    findings.push(makeFinding('SEC-ENC-001', 'BLOCK', file, 'Binary NUL byte detected in text file.'));
    return { text: undefined, lines: 0 };
  }
  let text: string;
  try {
    text = utf8Decoder.decode(decodeBytes);
  } catch {
    findings.push(makeFinding('SEC-ENC-001', 'BLOCK', file, 'File is not valid UTF-8.'));
    return { text: undefined, lines: 0 };
  }
  if (text.includes('\r')) {
    findings.push(makeFinding('SEC-ENC-001', 'BLOCK', file, 'CR (\\r) line endings detected; LF-only required.'));
    text = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  }
  if (!text.endsWith('\n')) {
    findings.push(makeFinding('SEC-ENC-001', 'BLOCK', file, 'Non-empty file is missing trailing LF newline.'));
  }
  const lineCount = text.endsWith('\n') ? text.split('\n').length - 1 : text.split('\n').length;
  return { text, lines: lineCount };
}

function frontmatterEnd(text: string): number {
  const lines = text.split('\n');
  if (lines[0] === undefined || !/^---[ \t]*$/.test(lines[0])) return 0;
  for (let i = 1; i < lines.length; i++) {
    if (/^---[ \t]*$/.test(lines[i]!)) return i + 1;
  }
  return 0;
}

export function scanSkillBuffer(bytes: Uint8Array, options: ScanFileOptions = {}): ScanFileResult {
  const trustTier: TrustTier = options.trustTier ?? 0;
  const relPath = options.relPath ?? 'SKILL.md';
  const kind = options.kind ?? fileKindOf(relPath);
  const findings: ScanFinding[] = [];

  if (options.folderName !== undefined && isReservedSkillName(options.folderName)) {
    findings.push(makeFinding('SEC-NS-001', 'BLOCK', relPath, `Skill folder "${options.folderName}" collides with reserved MDD namespace.`));
  }

  const ext = extOf(relPath);
  const isBinaryExt = BINARY_EXTENSIONS.has(ext);
  if (kind === 'script') {
    if (isBinaryExt) {
      findings.push(makeFinding('SEC-EXE-003', 'BLOCK', relPath, `Binary/archive script file "${relPath}" is unconditionally blocked.`));
    } else if (!options.allowScripts) {
      findings.push(makeFinding('SEC-EXE-003', 'BLOCK', relPath, `Script file "${relPath}" is blocked by default (--allow-scripts required).`));
    } else {
      findings.push(makeFinding('SEC-EXE-003', 'WARN', relPath, `Script file "${relPath}" opted in via --allow-scripts; requires line-by-line owner review.`));
    }
  } else if (kind === undefined) {
    findings.push(makeFinding('SEC-EXE-003', 'BLOCK', relPath, `Unsupported file type "${relPath}" in skill directory.`));
  }

  const { text, lines } = scanUtf8AndFormat(bytes, relPath, findings);
  if (kind === 'script' && text === undefined && options.allowScripts && !isBinaryExt) {
    findings.push(makeFinding('SEC-EXE-003', 'BLOCK', relPath, `Non-UTF-8 or binary content in script "${relPath}" is unconditionally blocked.`));
  }

  // Quantitative caps per file.
  if (kind === 'skill') {
    if (lines > CAPS.SKILL_BLOCK_LINES || bytes.length > CAPS.SKILL_BLOCK_BYTES) {
      findings.push(makeFinding('SEC-CAP-002', 'BLOCK', relPath, `SKILL.md exceeds hard limit (${lines} lines / ${bytes.length} bytes; max ${CAPS.SKILL_BLOCK_LINES} lines / ${CAPS.SKILL_BLOCK_BYTES} bytes).`));
    } else if (lines > CAPS.SKILL_WARN_LINES || bytes.length > CAPS.SKILL_WARN_BYTES) {
      findings.push(makeFinding('SEC-CAP-002', 'WARN', relPath, `SKILL.md exceeds target budget (${lines} lines / ${bytes.length} bytes; target <= ${CAPS.SKILL_WARN_LINES} lines / ${CAPS.SKILL_WARN_BYTES} bytes).`));
    }
  } else if (kind === 'reference' && bytes.length > CAPS.SUPPORT_MAX_BYTES) {
    findings.push(makeFinding('SEC-CAP-003', 'BLOCK', relPath, `Support file "${relPath}" exceeds ${CAPS.SUPPORT_MAX_BYTES}-byte limit (${bytes.length} bytes).`));
  }

  let frontmatter: SkillFrontmatter | undefined;
  if (text !== undefined) {
    if (kind === 'skill') {
      frontmatter = parseFrontmatter(text, relPath, options.folderName, findings);
    }
    const fmEnd = kind === 'skill' ? frontmatterEnd(text) : 0;
    scanTextLines(text, relPath, trustTier, fmEnd, findings);
    if (kind === 'skill' || kind === 'reference') {
      const normalizedRel = relPath.replaceAll('\\', '/');
      const dirInSkill = normalizedRel.includes('/') ? normalizedRel.slice(0, normalizedRel.lastIndexOf('/')) : '';
      checkRelativeLinks(text.split('\n'), relPath, options.skillRoot, dirInSkill, findings);
    }
  }

  const file: ScannedFileInfo | undefined = kind !== undefined
    ? { relPath, sha256: sha256Hex(bytes), bytes: bytes.length, lines, kind }
    : undefined;
  return { ...summarize(findings), file, frontmatter };
}

export function scanSkillFile(root: string, relPath: string, options: ScanFileOptions = {}): ScanFileResult {
  const maxBytes = options.maxBytes ?? CAPS.MAX_READ_BYTES;
  const read = readFileSafe(root, relPath, maxBytes);
  if ('error' in read) {
    const findings: ScanFinding[] = [makeFinding('SEC-FS-001', 'BLOCK', relPath, read.error)];
    return { ...summarize(findings), file: undefined, frontmatter: undefined };
  }
  return scanSkillBuffer(read.bytes, { ...options, relPath: options.relPath ?? relPath, skillRoot: options.skillRoot ?? root });
}

export function scanSkillDirectory(repoRoot: string, skillRelDir: string, options: ScanDirectoryOptions = {}): ScanDirectoryResult {
  const findings: ScanFinding[] = [];
  const files: ScannedFileInfo[] = [];
  const folderName = basename(skillRelDir.replace(/[\\/]+$/, ''));

  let skillRoot: string;
  try {
    skillRoot = scopedPath(repoRoot, skillRelDir, true);
  } catch (err) {
    findings.push(makeFinding('SEC-FS-001', 'BLOCK', skillRelDir, err instanceof Error ? err.message : 'Unsafe skill directory path.'));
    return { ...summarize(findings), skillDir: skillRelDir, folderName, frontmatter: undefined, files, totalBytes: 0 };
  }

  if (isReservedSkillName(folderName)) {
    findings.push(makeFinding('SEC-NS-001', 'BLOCK', skillRelDir, `Skill folder "${folderName}" collides with reserved MDD namespace.`));
  }

  const discoveredRelPaths: string[] = [];
  const walk = (currentDir: string): void => {
    const entries = fs.readdirSync(currentDir).sort();
    for (const entryName of entries) {
      const candidate = resolve(currentDir, entryName);
      const rel = relative(skillRoot, candidate).replaceAll('\\', '/');
      try {
        // Validate every path component (symlinks, Windows reserved names, colons, traversal).
        const stat = fs.lstatSync(candidate);
        if (stat.isSymbolicLink()) {
          findings.push(makeFinding('SEC-FS-001', 'BLOCK', rel, `Symbolic link/junction rejected inside skill directory: ${rel}.`));
          continue;
        }
        if (stat.isDirectory()) {
          scopedPath(skillRoot, rel, true);
          walk(candidate);
          continue;
        }
        scopedPath(skillRoot, rel, false);
        discoveredRelPaths.push(rel);
      } catch (err) {
        findings.push(makeFinding('SEC-FS-001', 'BLOCK', rel, err instanceof Error ? err.message : `Unsafe entry: ${rel}.`));
      }
    }
  };
  walk(skillRoot);

  if (!discoveredRelPaths.includes('SKILL.md')) {
    findings.push(makeFinding('SEC-FS-002', 'BLOCK', 'SKILL.md', 'Required SKILL.md is missing from skill directory.'));
  }

  if (discoveredRelPaths.length > CAPS.FOLDER_MAX_FILES) {
    findings.push(makeFinding('SEC-CAP-003', 'BLOCK', skillRelDir, `Skill directory contains ${discoveredRelPaths.length} files (maximum ${CAPS.FOLDER_MAX_FILES}).`));
  }

  let supportCount = 0;
  let totalBytes = 0;
  let frontmatter: SkillFrontmatter | undefined;

  for (const rel of discoveredRelPaths) {
    const kind = fileKindOf(rel);
    if (!kind) {
      const ext = extOf(rel);
      const why = BINARY_EXTENSIONS.has(ext)
        ? `Binary/archive file "${rel}" is forbidden inside skill directory.`
        : `Disallowed file path "${rel}" (allowed: SKILL.md, NOTICE, LICENSE, references/*.md).`;
      findings.push(makeFinding('SEC-EXE-003', 'BLOCK', rel, why));
      continue;
    }
    if (kind === 'reference') supportCount++;
    const scanOpts: ScanFileOptions = {
      ...(options.trustTier !== undefined ? { trustTier: options.trustTier } : {}),
      ...(options.allowScripts !== undefined ? { allowScripts: options.allowScripts } : {}),
      relPath: rel,
      kind,
      skillRoot,
      ...(rel === 'SKILL.md' ? { folderName } : {}),
    };
    const result = scanSkillFile(skillRoot, rel, scanOpts);
    findings.push(...result.findings);
    if (result.file) {
      files.push(result.file);
      totalBytes += result.file.bytes;
    }
    if (rel === 'SKILL.md' && result.frontmatter) frontmatter = result.frontmatter;
  }

  if (supportCount > CAPS.SUPPORT_MAX_FILES) {
    findings.push(makeFinding('SEC-CAP-003', 'BLOCK', skillRelDir, `Skill has ${supportCount} support files (maximum ${CAPS.SUPPORT_MAX_FILES}).`));
  } else if (supportCount > CAPS.SUPPORT_WARN_FILES) {
    findings.push(makeFinding('SEC-CAP-003', 'WARN', skillRelDir, `Skill has ${supportCount} support files (target <= ${CAPS.SUPPORT_WARN_FILES}).`));
  }

  if (totalBytes > CAPS.FOLDER_MAX_BYTES) {
    findings.push(makeFinding('SEC-CAP-003', 'BLOCK', skillRelDir, `Skill directory total size ${totalBytes} bytes exceeds ${CAPS.FOLDER_MAX_BYTES}-byte budget.`));
  }

  return { ...summarize(findings), skillDir: skillRelDir, folderName, frontmatter, files, totalBytes };
}

export function scanAgentsMdBuffer(bytes: Uint8Array, options: ScanAgentsOptions = {}): ScanFileResult {
  const trustTier: TrustTier = options.trustTier ?? 0;
  const relPath = options.relPath ?? 'AGENTS.md';
  const findings: ScanFinding[] = [];
  const { text, lines } = scanUtf8AndFormat(bytes, relPath, findings);

  if (lines > CAPS.AGENTS_BLOCK_LINES || bytes.length > CAPS.AGENTS_BLOCK_BYTES) {
    const severity: Severity = options.preexistingAgentsMd ? 'WARN' : 'BLOCK';
    findings.push(makeFinding('SEC-CAP-005', severity, relPath, `AGENTS.md exceeds line/byte budget (${lines} lines / ${bytes.length} bytes; max ${CAPS.AGENTS_BLOCK_LINES} lines / ${CAPS.AGENTS_BLOCK_BYTES} bytes).`));
  } else if (lines > CAPS.AGENTS_WARN_LINES || bytes.length > CAPS.AGENTS_WARN_BYTES) {
    findings.push(makeFinding('SEC-CAP-005', 'WARN', relPath, `AGENTS.md exceeds compact target (${lines} lines / ${bytes.length} bytes; target <= ${CAPS.AGENTS_WARN_LINES} lines / ${CAPS.AGENTS_WARN_BYTES} bytes).`));
  }

  if (text !== undefined) {
    scanTextLines(text, relPath, trustTier, 0, findings);
  }
  const file: ScannedFileInfo = { relPath, sha256: sha256Hex(bytes), bytes: bytes.length, lines, kind: 'notice' };
  return { ...summarize(findings), file, frontmatter: undefined };
}

export function scanAgentsMd(repoRoot: string, relPath = 'AGENTS.md', options: ScanAgentsOptions = {}): ScanFileResult {
  const read = readFileSafe(repoRoot, relPath, CAPS.MAX_READ_BYTES);
  if ('error' in read) {
    const findings: ScanFinding[] = [makeFinding('SEC-FS-001', 'BLOCK', relPath, read.error)];
    return { ...summarize(findings), file: undefined, frontmatter: undefined };
  }
  return scanAgentsMdBuffer(read.bytes, { ...options, relPath });
}

export function checkActiveSkillBudget(options: ActiveBudgetOptions): ScanSummary {
  const findings: ScanFinding[] = [];
  if (options.activeSkillCount > CAPS.MAX_ACTIVE_SKILLS) {
    findings.push(makeFinding(
      'SEC-CAP-001',
      options.auditMode ? 'WARN' : 'BLOCK',
      '.agents/skills',
      `Active project skill count (${options.activeSkillCount}) exceeds maximum of ${CAPS.MAX_ACTIVE_SKILLS}.`,
    ));
  }
  if (options.combinedInjectedBytes > CAPS.INJECT_BLOCK_BYTES) {
    findings.push(makeFinding(
      'SEC-CAP-004',
      'BLOCK',
      '.agents/skills',
      `Combined injected skill payload (${options.combinedInjectedBytes} bytes) exceeds ${CAPS.INJECT_BLOCK_BYTES}-byte limit.`,
    ));
  } else if (options.combinedInjectedBytes > CAPS.INJECT_WARN_BYTES) {
    findings.push(makeFinding(
      'SEC-CAP-004',
      'WARN',
      '.agents/skills',
      `Combined injected skill payload (${options.combinedInjectedBytes} bytes) exceeds ${CAPS.INJECT_WARN_BYTES}-byte target.`,
    ));
  }
  return summarize(findings);
}
