import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, normalize, relative, resolve, sep } from 'node:path';
import type { InstallationEnvironment } from './installation-paths.js';
import { gitExecutable } from './judgment-day.js';
import { retryTransient } from './local-files.js';
import { fileDigest, scopedPath } from './safe-paths.js';
import {
  computeTreeDigest,
  LOCKFILE_REL_PATH,
  serializeLockfile,
  SKILLS_ROOT_REL,
  verifyProjectSkills,
  type CrossAgentMode,
  type LockedFileEntry,
  type LockedSkillEntry,
  type RootAgentsCheckResult,
  type SkillsLockfile,
} from './skill-provenance.js';
import {
  assertReviewDigestsFresh,
  captureReviewDigests,
  QuarantineError,
  quarantineGitEnv,
  stageExternalSkill,
  type ReviewDigests,
  type SkillAllowlist,
  type StageExternalResult,
} from './skill-quarantine.js';
import {
  CAPS,
  checkActiveSkillBudget,
  RULESET_HASH,
  SCANNER_VERSION,
  scanAgentsMd,
  scanAgentsMdBuffer,
  scanSkillBuffer,
  scanSkillDirectory,
  scanSkillFile,
  type ScanFinding,
} from './skill-scanner.js';
import { ValidationError } from './validation.js';

export const SETUP_PROJECT_USAGE = `MDD /setup-project — preparación segura de contexto del proyecto

Uso:
  mdd-ai setup-project [opciones]

Opciones:
  --greenfield                  fuerza flujo de proyecto nuevo (greenfield)
  --brownfield                  fuerza flujo de repositorio existente (brownfield)
  --audit                       auditoría de solo lectura (sin escrituras)
  --refresh                     reconcilia drift, reglas locales y lockfile
  --from-lessons                en --refresh, evalúa .mdd/lessons.md (sensor primero)
  --allow-tier1                 habilita skills externos desde el allowlist global
  --skill <repo@sha:subpath>    agrega un skill Tier 1 fijado por SHA (repetible)
  --quarantine-external <spec>  aísla un skill Tier 2 fijado por SHA en cuarentena
  --allow-scripts               permite revisión explícita de scripts de texto
  --cross-agent <modo>          none (defecto) | claude-pointer | claude-mirror
  --dry-run                     ejecuta análisis, escaneo y preview sin escribir
  --json                        imprime salida estructurada en JSON
  --help, -h                    muestra esta ayuda

Códigos de salida: 0 éxito limpio; 1 drift, advertencias o conflictos de destino; 2 bloqueo de seguridad o uso inválido.
`;

export interface SetupProjectFlags {
  readonly modeOverride?: 'greenfield' | 'brownfield';
  readonly audit: boolean;
  readonly refresh: boolean;
  readonly fromLessons: boolean;
  readonly allowTier1: boolean;
  readonly tier1Specs: readonly string[];
  readonly quarantineExternal?: string;
  readonly allowScripts: boolean;
  readonly crossAgent: CrossAgentMode;
  readonly dryRun: boolean;
  readonly json: boolean;
  readonly help: boolean;
}

export interface TargetValidationSuccess {
  readonly ok: true;
  readonly root: string;
  readonly headCommit: string | null;
  readonly dirtyFiles: readonly string[];
}

export interface TargetValidationFailure {
  readonly ok: false;
  readonly reason: string;
  readonly unsafePath?: string;
}

export type TargetValidationResult = TargetValidationSuccess | TargetValidationFailure;

export type DetectedStack = 'typescript' | 'javascript' | 'go' | 'python' | 'rust' | 'jvm' | 'dotnet';

export interface StackSensorStatus {
  readonly stack: DetectedStack;
  readonly detectedSensors: readonly string[];
  readonly missingSensors: readonly string[];
  readonly recommendedConfigExample: string;
}

export interface DisqualifiedFile {
  readonly path: string;
  readonly reasons: readonly string[];
}

export interface LessonClassification {
  readonly text: string;
  readonly disposition: 'sensor-first' | 'prose-candidate';
  readonly sensorHint?: string;
}

export interface InstructionScanIssue {
  readonly file: string;
  readonly blockCount: number;
  readonly warnCount: number;
  readonly findings: readonly ScanFinding[];
}

export interface RepoAnalysis {
  readonly root: string;
  readonly detectedMode: 'greenfield' | 'brownfield';
  readonly stacks: readonly DetectedStack[];
  readonly verifiedCommands: readonly string[];
  readonly topDirectories: readonly string[];
  readonly sensors: readonly StackSensorStatus[];
  readonly sensorGaps: readonly string[];
  readonly goldenExemplars: readonly string[];
  readonly disqualifiedFiles: readonly DisqualifiedFile[];
  readonly recommendedDoNotRules: readonly string[];
  readonly existingInstructions: readonly InstructionScanIssue[];
  readonly blockedInstructions: readonly InstructionScanIssue[];
}

export interface MirrorAuditIssue {
  readonly path: string;
  readonly kind: 'missing' | 'unsafe' | 'drift' | 'poisoned';
  readonly detail: string;
}

export interface AuditReport {
  readonly exitCode: 0 | 1 | 2;
  readonly mode: 'greenfield' | 'brownfield';
  readonly target: TargetValidationResult;
  readonly provenanceStatus: string;
  readonly rootAgentsCheck?: RootAgentsCheckResult;
  readonly rulesetCurrent: boolean;
  readonly warnings: readonly string[];
  readonly blockers: readonly string[];
  readonly mirrorIssues: readonly MirrorAuditIssue[];
  readonly staleExemplars: readonly string[];
  readonly staleCommands: readonly string[];
  readonly sensorGaps: readonly string[];
  readonly recommendations: readonly string[];
}

export interface PendingWriteFile {
  readonly path: string;
  readonly content: string;
}

export interface AtomicWriteHooks {
  readonly beforeWrite?: (relPath: string, index: number) => void;
  readonly beforeRollback?: (relPath: string) => void;
}

export interface AtomicWriteResult {
  readonly ok: boolean;
  readonly written: readonly string[];
  readonly rolledBack: readonly string[];
  readonly residual: readonly string[];
  readonly error?: string;
}

export interface SetupProjectDeps {
  readonly env?: InstallationEnvironment;
  readonly globalAllowlist?: SkillAllowlist;
  readonly repoAllowlistTightening?: SkillAllowlist;
  readonly resolveTransportUrl?: (repoUrl: string) => string;
  readonly actor?: string;
  readonly now?: () => Date;
  readonly writeHooks?: AtomicWriteHooks;
  readonly allowDirtyTargets?: boolean;
}

export interface SetupProjectResult {
  readonly exitCode: 0 | 1 | 2;
  readonly action: 'audit' | 'dry-run' | 'write' | 'blocked' | 'conflict' | 'error';
  readonly mode: 'greenfield' | 'brownfield';
  readonly summary: string;
  readonly audit?: AuditReport;
  readonly analysis?: RepoAnalysis;
  readonly lessons?: readonly LessonClassification[];
  readonly plannedFiles?: readonly string[];
  readonly diffs?: readonly { readonly path: string; readonly bytes: number; readonly lines: number; readonly sha256: string }[];
  readonly blockers: readonly string[];
  readonly warnings: readonly string[];
  readonly dirtyTargetConflicts: readonly string[];
  readonly writeResult?: AtomicWriteResult;
}

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  'target',
  '.venv',
  'venv',
  'vendor',
  '.agents',
  '.claude',
  '.mdd',
  '.next',
  '.turbo',
]);
const SOURCE_EXTS = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  '.go', '.py', '.rs', '.java', '.kt', '.cs', '.rb', '.php',
]);
const MAX_ANALYZE_FILES = 400;
const MAX_ANALYZE_BYTES = 32768;
const SNAPSHOT_MAX_BYTES = 65536;
const GIT_TIMEOUT_MS = 15000;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function samePath(a: string, b: string): boolean {
  const left = normalize(resolve(a));
  const right = normalize(resolve(b));
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function readPackageVersion(): string {
  try {
    const pkgPath = new URL('../package.json', import.meta.url);
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version ? parsed.version : '0.11.0';
  } catch {
    return '0.11.0';
  }
}

/** Parse and validate `mdd-ai setup-project` flags strictly (invalid usage throws ValidationError -> exit 2). */
export function parseSetupProjectArgs(args: readonly string[]): SetupProjectFlags {
  let modeOverride: 'greenfield' | 'brownfield' | undefined;
  let audit = false;
  let refresh = false;
  let fromLessons = false;
  let allowTier1 = false;
  const tier1Specs: string[] = [];
  let quarantineExternal: string | undefined;
  let allowScripts = false;
  let crossAgent: CrossAgentMode = 'none';
  let dryRun = false;
  let json = false;
  let help = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--greenfield') {
      if (modeOverride === 'brownfield') throw new ValidationError('No podés combinar --greenfield con --brownfield.');
      modeOverride = 'greenfield';
    } else if (arg === '--brownfield') {
      if (modeOverride === 'greenfield') throw new ValidationError('No podés combinar --greenfield con --brownfield.');
      modeOverride = 'brownfield';
    } else if (arg === '--audit') {
      audit = true;
    } else if (arg === '--refresh') {
      refresh = true;
    } else if (arg === '--from-lessons') {
      fromLessons = true;
    } else if (arg === '--allow-tier1') {
      allowTier1 = true;
    } else if (arg === '--allow-scripts') {
      allowScripts = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--skill') {
      const value = args[++i];
      if (!value || value.startsWith('-')) throw new ValidationError('Falta el valor de --skill <https-url@sha:subpath>.');
      tier1Specs.push(value);
    } else if (arg === '--quarantine-external') {
      const value = args[++i];
      if (!value || value.startsWith('-')) throw new ValidationError('Falta el valor de --quarantine-external <https-url@sha:subpath>.');
      if (quarantineExternal !== undefined) throw new ValidationError('Especificá un único --quarantine-external por ejecución.');
      quarantineExternal = value;
    } else if (arg === '--cross-agent') {
      const value = args[++i];
      if (value !== 'none' && value !== 'claude-pointer' && value !== 'claude-mirror') {
        throw new ValidationError(`Valor inválido para --cross-agent: "${value ?? ''}". Usá none | claude-pointer | claude-mirror.`);
      }
      crossAgent = value;
    } else {
      throw new ValidationError(`Opción desconocida en setup-project: "${arg}". Ejecutá mdd-ai setup-project --help.`);
    }
  }

  if (help) {
    return {
      ...(modeOverride ? { modeOverride } : {}),
      audit,
      refresh,
      fromLessons,
      allowTier1,
      tier1Specs,
      ...(quarantineExternal !== undefined ? { quarantineExternal } : {}),
      allowScripts,
      crossAgent,
      dryRun,
      json,
      help,
    };
  }

  if (audit && (refresh || fromLessons || allowTier1 || tier1Specs.length > 0 || quarantineExternal !== undefined || allowScripts || modeOverride !== undefined)) {
    throw new ValidationError('--audit es de solo lectura y no se puede combinar con flags de escritura o selección de modo.');
  }
  if (fromLessons && !refresh) {
    throw new ValidationError('--from-lessons requiere --refresh.');
  }
  if (tier1Specs.length > 0 && !allowTier1) {
    throw new ValidationError('--skill requiere --allow-tier1.');
  }

  return {
    ...(modeOverride ? { modeOverride } : {}),
    audit,
    refresh,
    fromLessons,
    allowTier1,
    tier1Specs,
    ...(quarantineExternal !== undefined ? { quarantineExternal } : {}),
    allowScripts,
    crossAgent,
    dryRun,
    json,
    help,
  };
}

function runGitRead(gitBin: string, repoRoot: string, args: readonly string[], env?: NodeJS.ProcessEnv): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(gitBin, ['-C', repoRoot, '-c', 'core.fsmonitor=false', ...args], {
      cwd: repoRoot,
      env: quarantineGitEnv(env),
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout, stderr: '' };
  } catch (err) {
    const raw = err as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, stdout: raw.stdout ?? '', stderr: raw.stderr ?? raw.message ?? '' };
  }
}

/** Validate that targetPath is a real, non-symlinked, non-bare Git worktree root with safe target paths. */
export function validateProjectTarget(targetPath: string, options: { readonly env?: NodeJS.ProcessEnv } = {}): TargetValidationResult {
  const candidate = resolve(targetPath);
  const topStat = fs.lstatSync(candidate, { throwIfNoEntry: false });
  if (!topStat || topStat.isSymbolicLink() || !topStat.isDirectory()) {
    return { ok: false, reason: 'La ruta objetivo no existe, es un enlace simbólico o no es un directorio.', unsafePath: candidate };
  }

  let real: string;
  try {
    real = fs.realpathSync(candidate);
  } catch {
    return { ok: false, reason: 'No se pudo resolver el directorio objetivo.' };
  }
  if (dirname(real) === real) {
    return { ok: false, reason: 'No se permite inicializar /setup-project en la raíz del sistema de archivos.' };
  }
  const home = options.env?.HOME ?? options.env?.USERPROFILE ?? homedir();
  try {
    if (home && samePath(real, fs.realpathSync(home))) {
      return { ok: false, reason: 'No se permite inicializar /setup-project en el directorio personal del usuario.' };
    }
  } catch { /* ignore absent home */ }

  let gitBin: string;
  try {
    gitBin = gitExecutable(real);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'Git de confianza no disponible.' };
  }

  const bareCheck = runGitRead(gitBin, real, ['rev-parse', '--is-bare-repository'], options.env);
  if (bareCheck.ok && bareCheck.stdout.trim() === 'true') {
    return { ok: false, reason: 'No se permite inicializar /setup-project en un repositorio bare.' };
  }

  const topCheck = runGitRead(gitBin, real, ['rev-parse', '--show-toplevel'], options.env);
  if (!topCheck.ok || !topCheck.stdout.trim()) {
    return { ok: false, reason: 'El directorio objetivo no es un repositorio Git con árbol de trabajo.' };
  }
  let topReal: string;
  try {
    topReal = fs.realpathSync(topCheck.stdout.trim());
  } catch {
    return { ok: false, reason: 'Git reportó un worktree raíz inaccesible.' };
  }
  if (!samePath(topReal, real)) {
    return { ok: false, reason: `La ruta debe ser la raíz exacta del repositorio Git (${topReal}).` };
  }

  const dotGit = fs.lstatSync(join(real, '.git'), { throwIfNoEntry: false });
  if (!dotGit || dotGit.isSymbolicLink() || !(dotGit.isDirectory() || dotGit.isFile())) {
    return { ok: false, reason: 'Falta .git válido (no symlink) en la raíz del repositorio.' };
  }

  for (const dirRel of ['.agents', '.agents/skills', '.claude', '.claude/skills']) {
    const st = fs.lstatSync(join(real, dirRel), { throwIfNoEntry: false });
    if (st && (st.isSymbolicLink() || !st.isDirectory())) {
      return { ok: false, reason: `Ruta insegura (symlink o no-directorio) en "${dirRel}".`, unsafePath: dirRel };
    }
    if (st) {
      try { scopedPath(real, dirRel, true); } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : `Ruta insegura "${dirRel}".`, unsafePath: dirRel };
      }
    }
  }
  for (const fileRel of ['AGENTS.md', LOCKFILE_REL_PATH, 'CLAUDE.md']) {
    const st = fs.lstatSync(join(real, fileRel), { throwIfNoEntry: false });
    if (st) {
      try { scopedPath(real, fileRel, false); } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : `Archivo inseguro "${fileRel}".`, unsafePath: fileRel };
      }
    }
  }

  const headRes = runGitRead(gitBin, real, ['rev-parse', '--verify', 'HEAD'], options.env);
  const headCommit = headRes.ok && /^[0-9a-f]{40,64}$/.test(headRes.stdout.trim()) ? headRes.stdout.trim() : null;

  const statusRes = runGitRead(gitBin, real, ['status', '--porcelain', '--untracked-files=all', '-z'], options.env);
  const dirtyFiles: string[] = [];
  if (statusRes.ok && statusRes.stdout) {
    const tokens = statusRes.stdout.split('\0').filter(Boolean);
    for (let idx = 0; idx < tokens.length; idx++) {
      const rec = tokens[idx]!;
      const code = rec.slice(0, 2);
      const pathPart = rec.slice(3).replaceAll('\\', '/');
      if (pathPart) dirtyFiles.push(pathPart);
      if ((code[0] === 'R' || code[0] === 'C') && tokens[idx + 1]) {
        dirtyFiles.push(tokens[++idx]!.replaceAll('\\', '/'));
      }
    }
  }

  return { ok: true, root: real, headCommit, dirtyFiles: [...new Set(dirtyFiles)].sort() };
}

function readUtf8Bounded(repoRoot: string, relPath: string, maxBytes = MAX_ANALYZE_BYTES): string | undefined {
  let resolvedPath: string;
  try {
    resolvedPath = scopedPath(repoRoot, relPath, false);
  } catch {
    return undefined;
  }
  if (!fs.existsSync(resolvedPath)) return undefined;
  const fd = fs.openSync(resolvedPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) return undefined;
    return utf8Decoder.decode(fs.readFileSync(fd));
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

function detectFileAntiPatterns(content: string): string[] {
  const reasons: string[] = [];
  if (/eslint-disable|@ts-nocheck|@ts-ignore|@ts-expect-error|\/\/\s*nolint|#\s*noqa|#\s*type:\s*ignore|#\[allow\(|@SuppressWarnings|#pragma\s+warning\s+disable/.test(content)) {
    reasons.push('lint/type-suppression');
  }
  if (/\b(?:SELECT|INSERT|UPDATE|DELETE)\b[^;\n]*(?:\$\{|\+\s*[a-zA-Z_$])/i.test(content)) {
    reasons.push('raw-sql-concatenation');
  }
  if (/AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9_]{20,}|-----BEGIN\s+(?:RSA |EC |OPENSSH )?PRIVATE KEY-----|(?:api_?key|secret|password|token)\s*[:=]\s*['"][^'"\s]{12,}['"]/i.test(content)) {
    reasons.push('hardcoded-secret');
  }
  if (/rejectUnauthorized\s*:\s*false|InsecureSkipVerify\s*:\s*true|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0|verify\s*=\s*False/.test(content)) {
    reasons.push('disabled-tls-verification');
  }
  if (/\beval\s*\(|new\s+Function\s*\(/.test(content)) {
    reasons.push('dynamic-eval');
  }
  return reasons;
}

function detectSensors(repoRoot: string, stacks: readonly DetectedStack[]): {
  readonly sensors: StackSensorStatus[];
  readonly sensorGaps: string[];
} {
  const pkgText = readPackageVersionOrJson(repoRoot);
  const pkg = safeJsonObject(pkgText);
  const devDeps = safeStringRecord(pkg?.devDependencies);
  const deps = safeStringRecord(pkg?.dependencies);
  const allJsDeps = { ...deps, ...devDeps };
  const tsconfigText = readUtf8Bounded(repoRoot, 'tsconfig.json');
  const golangciText = readUtf8Bounded(repoRoot, '.golangci.yml') ?? readUtf8Bounded(repoRoot, '.golangci.yaml');
  const pyprojectText = readUtf8Bounded(repoRoot, 'pyproject.toml');
  const cargoText = readUtf8Bounded(repoRoot, 'Cargo.toml');

  const sensors: StackSensorStatus[] = [];
  const sensorGaps: string[] = [];

  if (stacks.includes('typescript') || stacks.includes('javascript')) {
    const detected: string[] = [];
    const missing: string[] = [];
    const hasStrictTs = Boolean(tsconfigText && /"strict"\s*:\s*true/.test(tsconfigText));
    if (stacks.includes('typescript')) {
      if (hasStrictTs) detected.push('tsc --strict');
      else missing.push('tsconfig strict: true');
    }
    const hasBoundarySensor = Boolean(
      allJsDeps['eslint-plugin-boundaries'] ||
      allJsDeps['dependency-cruiser'] ||
      allJsDeps['eslint-plugin-import'] ||
      fs.existsSync(join(repoRoot, '.dependency-cruiser.cjs')) ||
      fs.existsSync(join(repoRoot, '.dependency-cruiser.js')),
    );
    if (hasBoundarySensor) detected.push('js/ts-boundary-linter');
    else missing.push('dependency-cruiser or eslint-plugin-boundaries');

    const stack: DetectedStack = stacks.includes('typescript') ? 'typescript' : 'javascript';
    sensors.push({
      stack,
      detectedSensors: detected,
      missingSensors: missing,
      recommendedConfigExample: 'Enforce module edges in .dependency-cruiser.cjs with message: "Violated boundary rule in AGENTS.md — use domain facade."',
    });
    for (const m of missing) sensorGaps.push(`${stack}: missing ${m}`);
  }

  if (stacks.includes('go')) {
    const detected: string[] = ['go vet'];
    const missing: string[] = [];
    const hasGoArch = Boolean(
      (golangciText && /depguard/.test(golangciText)) ||
      fs.existsSync(join(repoRoot, '.go-arch-lint.yml')) ||
      fs.existsSync(join(repoRoot, 'arch-go.yml')),
    );
    if (hasGoArch) detected.push('depguard/go-arch-lint');
    else missing.push('depguard (golangci-lint) or go-arch-lint');
    sensors.push({
      stack: 'go',
      detectedSensors: detected,
      missingSensors: missing,
      recommendedConfigExample: 'Configure depguard deny desc naming the forbidden import and canonical internal package from AGENTS.md.',
    });
    for (const m of missing) sensorGaps.push(`go: missing ${m}`);
  }

  if (stacks.includes('python')) {
    const detected: string[] = [];
    const missing: string[] = [];
    if (pyprojectText && /importlinter/.test(pyprojectText)) detected.push('import-linter');
    else if (fs.existsSync(join(repoRoot, '.importlinter'))) detected.push('import-linter');
    else missing.push('import-linter');
    if (pyprojectText && /\bruff\b/.test(pyprojectText)) detected.push('ruff');
    else missing.push('ruff');
    if (pyprojectText && /\b(?:mypy|pyright)\b/.test(pyprojectText)) detected.push('mypy/pyright');
    else missing.push('mypy or pyright');
    sensors.push({
      stack: 'python',
      detectedSensors: detected,
      missingSensors: missing,
      recommendedConfigExample: 'Add [tool.importlinter] contracts in pyproject.toml referencing AGENTS.md boundary layers.',
    });
    for (const m of missing) sensorGaps.push(`python: missing ${m}`);
  }

  if (stacks.includes('rust')) {
    const detected: string[] = ['cargo clippy'];
    const missing: string[] = [];
    if (!fs.existsSync(join(repoRoot, 'deny.toml'))) missing.push('cargo-deny (deny.toml)');
    else detected.push('cargo-deny');
    if (cargoText && /\[workspace\]/.test(cargoText)) detected.push('workspace-crates');
    sensors.push({
      stack: 'rust',
      detectedSensors: detected,
      missingSensors: missing,
      recommendedConfigExample: 'Enforce crate boundaries in Cargo.toml [workspace] and clippy.toml disallowed-methods reasons.',
    });
    for (const m of missing) sensorGaps.push(`rust: missing ${m}`);
  }

  return { sensors, sensorGaps };
}

function readPackageVersionOrJson(repoRoot: string): string | undefined {
  return readUtf8Bounded(repoRoot, 'package.json');
}

function safeJsonObject(text: string | undefined): Record<string, unknown> | undefined {
  if (!text) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function safeStringRecord(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function scanExistingInstructionFile(repoRoot: string, relPath: string): InstructionScanIssue | undefined {
  const full = join(repoRoot, relPath);
  if (!fs.existsSync(full)) return undefined;
  const summary = scanAgentsMd(repoRoot, relPath, { preexistingAgentsMd: true });
  if (summary.blockCount === 0 && summary.warnCount === 0) return undefined;
  return {
    file: relPath,
    blockCount: summary.blockCount,
    warnCount: summary.warnCount,
    findings: summary.findings,
  };
}

/** Read-only repository audit: detects greenfield/brownfield, commands, sensors, anti-patterns, and instruction health. */
export function analyzeRepository(repoRoot: string): RepoAnalysis {
  const sourceFiles: string[] = [];
  const allTopDirs = new Set<string>();
  const stackSet = new Set<DetectedStack>();
  const goldenExemplars: string[] = [];
  const disqualifiedFiles: DisqualifiedFile[] = [];
  const antiPatternSet = new Set<string>();

  if (fs.existsSync(join(repoRoot, 'tsconfig.json'))) stackSet.add('typescript');
  if (fs.existsSync(join(repoRoot, 'package.json'))) stackSet.add('javascript');
  if (fs.existsSync(join(repoRoot, 'go.mod'))) stackSet.add('go');
  if (fs.existsSync(join(repoRoot, 'pyproject.toml')) || fs.existsSync(join(repoRoot, 'requirements.txt'))) stackSet.add('python');
  if (fs.existsSync(join(repoRoot, 'Cargo.toml'))) stackSet.add('rust');
  if (fs.existsSync(join(repoRoot, 'pom.xml')) || fs.existsSync(join(repoRoot, 'build.gradle')) || fs.existsSync(join(repoRoot, 'build.gradle.kts'))) stackSet.add('jvm');

  let visited = 0;
  const walk = (dir: string, depth: number): void => {
    if (visited >= MAX_ANALYZE_FILES) return;
    let names: string[];
    try {
      names = fs.readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (visited >= MAX_ANALYZE_FILES) break;
      const full = join(dir, name);
      const stat = fs.lstatSync(full, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        if (SKIP_DIRS.has(name) || name.startsWith('.')) continue;
        if (depth === 0) allTopDirs.add(name);
        walk(full, depth + 1);
        continue;
      }
      if (!stat.isFile()) continue;
      visited++;
      const rel = relative(repoRoot, full).replaceAll('\\', '/');
      const dot = name.lastIndexOf('.');
      const ext = dot >= 0 ? name.slice(dot).toLowerCase() : '';
      if (ext === '.ts' || ext === '.tsx' || ext === '.mts' || ext === '.cts') stackSet.add('typescript');
      else if (ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs') stackSet.add('javascript');
      else if (ext === '.go') stackSet.add('go');
      else if (ext === '.py') stackSet.add('python');
      else if (ext === '.rs') stackSet.add('rust');
      else if (ext === '.java' || ext === '.kt') stackSet.add('jvm');
      else if (ext === '.cs') stackSet.add('dotnet');

      if (!SOURCE_EXTS.has(ext)) continue;
      sourceFiles.push(rel);
      const content = readUtf8Bounded(repoRoot, rel);
      if (content === undefined) continue;
      const reasons = detectFileAntiPatterns(content);
      if (reasons.length > 0) {
        disqualifiedFiles.push({ path: rel, reasons });
        for (const r of reasons) antiPatternSet.add(r);
      } else if (!/(?:^|\/)(?:tests?|__tests__|fixtures)\//.test(rel) && !/\.(?:test|spec)\.[a-z]+$/i.test(rel)) {
        const lineCount = Math.max(1, Math.min(40, content.split('\n').length));
        if (goldenExemplars.length < 6) {
          goldenExemplars.push(`${rel}#L1-L${lineCount}`);
        }
      }
    }
  };
  walk(repoRoot, 0);

  // Extract verified commands read-only from manifests.
  const commands: string[] = [];
  const pkg = safeJsonObject(readPackageVersionOrJson(repoRoot));
  const scripts = safeStringRecord(pkg?.scripts);
  const pkgRunner = fs.existsSync(join(repoRoot, 'pnpm-lock.yaml')) ? 'pnpm' : fs.existsSync(join(repoRoot, 'yarn.lock')) ? 'yarn' : 'npm';
  for (const scriptName of ['typecheck', 'build', 'lint', 'check', 'test']) {
    if (scripts[scriptName]) {
      commands.push(scriptName === 'test' && pkgRunner === 'npm' ? 'npm test' : `${pkgRunner} run ${scriptName}`);
    }
  }
  if (fs.existsSync(join(repoRoot, 'go.mod'))) {
    commands.push('go vet ./...', 'go test ./...');
  }
  if (fs.existsSync(join(repoRoot, 'pyproject.toml'))) {
    const pyText = readUtf8Bounded(repoRoot, 'pyproject.toml') ?? '';
    if (pyText.includes('pytest')) commands.push('pytest');
    if (pyText.includes('ruff')) commands.push('ruff check .');
  }
  if (fs.existsSync(join(repoRoot, 'Cargo.toml'))) {
    commands.push('cargo clippy -- -D warnings', 'cargo test');
  }
  if (commands.length === 0) {
    const makefile = readUtf8Bounded(repoRoot, 'Makefile');
    if (makefile && /^test:/m.test(makefile)) commands.push('make test');
  }

  const stacks = [...stackSet];
  const { sensors, sensorGaps } = detectSensors(repoRoot, stacks);
  const detectedMode: 'greenfield' | 'brownfield' = sourceFiles.length === 0 ? 'greenfield' : 'brownfield';

  const recommendedDoNotRules: string[] = [];
  if (antiPatternSet.has('lint/type-suppression')) {
    recommendedDoNotRules.push('Do NOT add lint or type suppressions (`eslint-disable`, `@ts-ignore`, `@ts-nocheck`, `//nolint`, `# noqa`) to silence sensor errors.');
  }
  if (antiPatternSet.has('raw-sql-concatenation')) {
    recommendedDoNotRules.push('Do NOT build SQL queries with string concatenation or template interpolation; use parameterized queries.');
  }
  if (antiPatternSet.has('hardcoded-secret')) {
    recommendedDoNotRules.push('Do NOT embed API keys, tokens, or private key material in source, skills, or tests.');
  }
  if (antiPatternSet.has('disabled-tls-verification')) {
    recommendedDoNotRules.push('Do NOT set `rejectUnauthorized: false` or `InsecureSkipVerify: true`; require strict TLS certificate checks.');
  }
  if (antiPatternSet.has('dynamic-eval')) {
    recommendedDoNotRules.push('Do NOT use dynamic code execution (`eval`, `new Function`).');
  }

  // Scan pre-existing instruction files.
  const existingInstructions: InstructionScanIssue[] = [];
  for (const rel of ['AGENTS.md', 'CLAUDE.md'] as const) {
    const issue = scanExistingInstructionFile(repoRoot, rel);
    if (issue) existingInstructions.push(issue);
  }
  for (const rootDir of [SKILLS_ROOT_REL, '.opencode/skills']) {
    const abs = join(repoRoot, rootDir);
    if (fs.existsSync(abs) && fs.lstatSync(abs).isDirectory()) {
      for (const name of fs.readdirSync(abs).sort()) {
        const skillDirAbs = join(abs, name);
        if (!fs.lstatSync(skillDirAbs).isDirectory()) continue;
        const summary = scanSkillDirectory(repoRoot, `${rootDir}/${name}`, { trustTier: 0 });
        if (summary.blockCount > 0 || summary.warnCount > 0) {
          existingInstructions.push({
            file: `${rootDir}/${name}/SKILL.md`,
            blockCount: summary.blockCount,
            warnCount: summary.warnCount,
            findings: summary.findings,
          });
        }
      }
    }
  }
  const blockedInstructions = existingInstructions.filter(item => item.blockCount > 0);

  return {
    root: repoRoot,
    detectedMode,
    stacks,
    verifiedCommands: commands,
    topDirectories: [...allTopDirs].slice(0, 8),
    sensors,
    sensorGaps: detectedMode === 'brownfield' ? sensorGaps : [],
    goldenExemplars,
    disqualifiedFiles,
    recommendedDoNotRules,
    existingInstructions,
    blockedInstructions,
  };
}

/** Read `.mdd/lessons.md` safely and classify entries using the deterministic-sensor-first filter. */
export function classifyLessonsFromFile(repoRoot: string): LessonClassification[] {
  const text = readUtf8Bounded(repoRoot, '.mdd/lessons.md', CAPS.MAX_READ_BYTES);
  if (!text) return [];
  const results: LessonClassification[] = [];
  for (const rawLine of text.split('\n')) {
    const trimmed = rawLine.trim();
    const match = /^[-*]\s+(.+)$/.exec(trimmed);
    if (!match) continue;
    const item = match[1]!.trim();
    if (!item) continue;
    if (/\b(?:import|boundary|layer|lint|eslint|type|strict|sql|concat|eval|secret|token|unused|depguard|arch)\b/i.test(item)) {
      results.push({
        text: item,
        disposition: 'sensor-first',
        sensorHint: 'Prefer encoding this invariant as a deterministic linter, compiler, or architecture boundary sensor rule before adding skill prose.',
      });
    } else {
      results.push({ text: item, disposition: 'prose-candidate' });
    }
  }
  return results;
}

function checkCommandDrift(repoRoot: string): string[] {
  const stale: string[] = [];
  const agents = readUtf8Bounded(repoRoot, 'AGENTS.md');
  if (!agents) return stale;
  const pkg = safeJsonObject(readPackageVersionOrJson(repoRoot));
  const scripts = safeStringRecord(pkg?.scripts);
  if (pkg) {
    for (const match of agents.matchAll(/\b(?:npm|pnpm|yarn)\s+run\s+([a-zA-Z0-9:_-]+)/g)) {
      const scriptName = match[1]!;
      if (!Object.prototype.hasOwnProperty.call(scripts, scriptName)) {
        stale.push(`AGENTS.md cites missing package.json script "${scriptName}".`);
      }
    }
  }
  return stale;
}

function stripLineFragment(exemplarRef: string): string {
  return exemplarRef.replace(/#L\d+(?:-L?\d+)?$/, '').replaceAll('\\', '/');
}

function checkExemplarDrift(repoRoot: string, lockfile: SkillsLockfile, gitBin: string, env?: NodeJS.ProcessEnv): string[] {
  const stale: string[] = [];
  for (const entry of Object.values(lockfile.skills)) {
    if (entry.origin.kind !== 'local-distilled') continue;
    for (const ex of entry.origin.exemplars) {
      const fileRel = stripLineFragment(ex);
      let resolved: string;
      try {
        resolved = scopedPath(repoRoot, fileRel, false);
      } catch {
        stale.push(`Skill "${entry.name}" exemplar "${ex}" uses an unsafe path.`);
        continue;
      }
      if (!fs.existsSync(resolved)) {
        stale.push(`Skill "${entry.name}" cites missing exemplar "${ex}".`);
        continue;
      }
      if (entry.origin.sourceCommit) {
        const diff = runGitRead(gitBin, repoRoot, ['diff', '--name-only', `${entry.origin.sourceCommit}..HEAD`, '--', fileRel], env);
        if (diff.ok && diff.stdout.trim()) {
          stale.push(`Skill "${entry.name}" exemplar "${fileRel}" changed since recorded commit ${entry.origin.sourceCommit.slice(0, 7)}.`);
        }
      }
    }
  }
  return stale;
}

function auditMirrors(repoRoot: string, lockfile: SkillsLockfile): MirrorAuditIssue[] {
  const issues: MirrorAuditIssue[] = [];
  const mirrors = lockfile.mirrors ?? {};
  for (const [mirrorRel, expectedSha] of Object.entries(mirrors)) {
    let fullPath: string;
    try {
      fullPath = scopedPath(repoRoot, mirrorRel, false);
    } catch (err) {
      issues.push({ path: mirrorRel, kind: 'unsafe', detail: err instanceof Error ? err.message : 'Unsafe mirror path.' });
      continue;
    }
    if (!fs.existsSync(fullPath)) {
      issues.push({ path: mirrorRel, kind: 'missing', detail: `Mirror file "${mirrorRel}" is missing.` });
      continue;
    }

    const scanResult = mirrorRel === 'CLAUDE.md'
      ? scanAgentsMd(repoRoot, mirrorRel, { preexistingAgentsMd: true })
      : (() => {
        const parts = mirrorRel.split('/');
        const folderName = parts[2] ?? '';
        const innerRel = parts.slice(3).join('/');
        const skillRoot = scopedPath(repoRoot, `.claude/skills/${folderName}`, true);
        const kind = innerRel === 'SKILL.md' ? 'skill' : innerRel === 'NOTICE' || innerRel === 'LICENSE' ? 'notice' : innerRel.startsWith('scripts/') ? 'script' : 'reference';
        return scanSkillFile(skillRoot, innerRel, {
          trustTier: 0,
          relPath: innerRel,
          kind,
          skillRoot,
          ...(kind === 'skill' && folderName ? { folderName } : {}),
        });
      })();

    if (scanResult.blockCount > 0) {
      const rules = [...new Set(scanResult.findings.filter(f => f.severity === 'BLOCK').map(f => f.ruleId))].join(', ');
      issues.push({ path: mirrorRel, kind: 'poisoned', detail: `Mirror "${mirrorRel}" triggered security BLOCK rule(s): ${rules}.` });
      continue;
    }

    let actualSha: string;
    try {
      actualSha = fileDigest(fullPath);
    } catch (err) {
      issues.push({ path: mirrorRel, kind: 'unsafe', detail: err instanceof Error ? err.message : 'Unsafe mirror read.' });
      continue;
    }
    if (actualSha !== expectedSha) {
      issues.push({
        path: mirrorRel,
        kind: 'drift',
        detail: `Mirror "${mirrorRel}" drifted out-of-band (expected ${expectedSha.slice(0, 8)}, actual ${actualSha.slice(0, 8)}).`,
      });
    }
  }

  if (lockfile.policy.crossAgentMode === 'claude-pointer' && !Object.prototype.hasOwnProperty.call(mirrors, 'CLAUDE.md')) {
    issues.push({ path: 'CLAUDE.md', kind: 'missing', detail: 'crossAgentMode "claude-pointer" requires CLAUDE.md in lockfile.mirrors.' });
  }
  if (lockfile.policy.crossAgentMode === 'claude-mirror') {
    for (const skill of Object.values(lockfile.skills)) {
      const expectedMirror = `.claude/skills/${skill.name}/SKILL.md`;
      const mirrorDigest = mirrors[expectedMirror];
      if (!mirrorDigest) {
        issues.push({ path: expectedMirror, kind: 'missing', detail: `Missing mirror stamp for "${skill.name}" under claude-mirror mode.` });
      } else if (mirrorDigest !== skill.files['SKILL.md']?.sha256) {
        issues.push({ path: expectedMirror, kind: 'drift', detail: `Mirror stamp "${expectedMirror}" disagrees with SSOT ".agents/skills/${skill.name}/SKILL.md".` });
      }
    }
  }

  return issues;
}

/** Execute 100% read-only audit against lockfile, scanner rules, mirrors, semantic exemplars, commands, and sensors. */
export function auditProject(repoRoot: string, options: { readonly env?: NodeJS.ProcessEnv } = {}): AuditReport {
  const target = validateProjectTarget(repoRoot, options);
  if (!target.ok) {
    return {
      exitCode: 2,
      mode: 'brownfield',
      target,
      provenanceStatus: 'invalid-target',
      rulesetCurrent: true,
      warnings: [],
      blockers: [target.reason],
      mirrorIssues: [],
      staleExemplars: [],
      staleCommands: [],
      sensorGaps: [],
      recommendations: [],
    };
  }

  const analysis = analyzeRepository(target.root);
  const blockers: string[] = [];
  const warnings: string[] = [];
  const recommendations: string[] = [];

  for (const blocked of analysis.blockedInstructions) {
    const rules = [...new Set(blocked.findings.filter(f => f.severity === 'BLOCK').map(f => f.ruleId))].join(', ');
    blockers.push(`Instruction file "${blocked.file}" triggered BLOCK rule(s): ${rules}.`);
  }

  const verification = verifyProjectSkills(target.root);
  if (verification.status === 'tampered' || verification.status === 'unverified-local' || verification.status === 'scanner-blocked' || verification.status === 'reserved-collision') {
    blockers.push(verification.reason);
    return {
      exitCode: 2,
      mode: analysis.detectedMode,
      target,
      provenanceStatus: verification.status,
      ...(verification.agentsCheck ? { rootAgentsCheck: verification.agentsCheck } : {}),
      rulesetCurrent: verification.lockfile ? verification.lockfile.generator.rulesetHash === RULESET_HASH : false,
      warnings,
      blockers,
      mirrorIssues: [],
      staleExemplars: [],
      staleCommands: [],
      sensorGaps: analysis.sensorGaps,
      recommendations,
    };
  }

  if (verification.status === 'no-project-skills') {
    if (blockers.length > 0) {
      return {
        exitCode: 2,
        mode: analysis.detectedMode,
        target,
        provenanceStatus: verification.status,
        rulesetCurrent: false,
        warnings,
        blockers,
        mirrorIssues: [],
        staleExemplars: [],
        staleCommands: [],
        sensorGaps: analysis.sensorGaps,
        recommendations,
      };
    }
    warnings.push('No .agents/skills.lock.json found; run mdd-ai setup-project to onboard this workspace.');
    return {
      exitCode: 1,
      mode: analysis.detectedMode,
      target,
      provenanceStatus: verification.status,
      rulesetCurrent: false,
      warnings,
      blockers,
      mirrorIssues: [],
      staleExemplars: [],
      staleCommands: [],
      sensorGaps: analysis.sensorGaps,
      recommendations: ['Initialize AGENTS.md and .agents/skills.lock.json with mdd-ai setup-project.'],
    };
  }

  const lockfile = verification.lockfile!;
  const rulesetCurrent = lockfile.generator.scannerVersion === SCANNER_VERSION && lockfile.generator.rulesetHash === RULESET_HASH;
  if (!rulesetCurrent) {
    warnings.push(`Lockfile ruleset (${lockfile.generator.scannerVersion}) differs from active scanner (${SCANNER_VERSION}); run --refresh.`);
  }

  if (verification.agentsCheck?.status === 'drifted' && verification.agentsCheck.notice) {
    warnings.push(verification.agentsCheck.notice);
  }

  // Re-run directory scans to surface any WARN advisories cleanly.
  for (const skill of verification.skills) {
    const scan = scanSkillDirectory(target.root, `${SKILLS_ROOT_REL}/${skill.name}`, {
      trustTier: skill.entry.trustTier,
      allowScripts: skill.entry.approval.scriptsApproved,
    });
    for (const f of scan.findings) {
      if (f.severity === 'WARN') warnings.push(`[${f.ruleId}] .agents/skills/${skill.name}/${f.file}: ${f.message}`);
    }
  }
  const agentsScan = scanAgentsMd(target.root, 'AGENTS.md', { preexistingAgentsMd: true });
  for (const f of agentsScan.findings) {
    if (f.severity === 'WARN') warnings.push(`[${f.ruleId}] AGENTS.md: ${f.message}`);
  }

  const mirrorIssues = auditMirrors(target.root, lockfile);
  for (const issue of mirrorIssues) {
    if (issue.kind === 'poisoned' || issue.kind === 'unsafe') blockers.push(issue.detail);
    else warnings.push(issue.detail);
  }

  const gitBin = gitExecutable(target.root);
  const staleExemplars = checkExemplarDrift(target.root, lockfile, gitBin, options.env);
  const staleCommands = checkCommandDrift(target.root);
  for (const s of staleExemplars) warnings.push(s);
  for (const c of staleCommands) warnings.push(c);
  for (const g of analysis.sensorGaps) recommendations.push(`Add deterministic sensor: ${g}`);

  const exitCode: 0 | 1 | 2 = blockers.length > 0
    ? 2
    : (warnings.length > 0 || staleExemplars.length > 0 || staleCommands.length > 0 || analysis.sensorGaps.length > 0 || !rulesetCurrent)
      ? 1
      : 0;

  return {
    exitCode,
    mode: analysis.detectedMode,
    target,
    provenanceStatus: verification.status,
    ...(verification.agentsCheck ? { rootAgentsCheck: verification.agentsCheck } : {}),
    rulesetCurrent,
    warnings,
    blockers,
    mirrorIssues,
    staleExemplars,
    staleCommands,
    sensorGaps: analysis.sensorGaps,
    recommendations,
  };
}

function formatAgentsMd(analysis: RepoAnalysis, skills: readonly LockedSkillEntry[], crossAgent: CrossAgentMode): string {
  const lines: string[] = [
    '# AGENTS.md',
    '',
    '## Verified Commands',
  ];
  if (analysis.verifiedCommands.length > 0) {
    for (const cmd of analysis.verifiedCommands.slice(0, 6)) lines.push(`- \`${cmd}\``);
  } else {
    lines.push('- Configure and verify build/test commands in CI before implementation.');
  }

  lines.push('', '## Architecture & Boundary Map');
  if (analysis.topDirectories.length > 0) {
    for (const dir of analysis.topDirectories.slice(0, 6)) {
      lines.push(`- \`${dir}/\` — keep dependencies directed inward and respect module boundaries.`);
    }
  } else {
    lines.push('- Keep domain logic decoupled from I/O adapters and external transports.');
  }
  if (analysis.sensors.length > 0) {
    for (const s of analysis.sensors.slice(0, 3)) {
      if (s.missingSensors.length > 0) {
        lines.push(`- Deterministic sensor gap (${s.stack}): add ${s.missingSensors.join(', ')}.`);
      }
    }
  }

  lines.push('', '## Binary Do NOT & Security Invariants');
  const doNot = analysis.recommendedDoNotRules.length > 0
    ? analysis.recommendedDoNotRules
    : ['Do NOT suppress typechecking, tests, or deterministic boundary linters to make a change pass.'];
  for (const rule of doNot.slice(0, 4)) lines.push(`- ${rule}`);

  lines.push(
    '',
    '## Precedence Rule',
    '1. Explicit user/task prompt and MDD workflow/actor security contracts.',
    '2. Verified project security invariants and local architecture conventions in this repository.',
    '3. Generic external best practices.',
    '',
    '## Project Skill Routing Index',
  );
  if (skills.length === 0) {
    lines.push('- None registered (cross-agent mode: `' + crossAgent + '`).');
  } else {
    for (const skill of skills) {
      lines.push(`- \`${skill.name}\` | globs: \`${skill.routing.globs.join(', ')}\` | phases: ${skill.routing.phases.join(', ')} | [${skill.path}](${skill.path})`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

function generateClaudePointer(): string {
  return [
    '# CLAUDE.md',
    '',
    'Read [AGENTS.md](AGENTS.md) and active skills under `.agents/skills/` before making changes.',
    'Project conventions, verified commands, and binary security invariants live solely in `AGENTS.md` and `.agents/skills.lock.json`.',
    '',
  ].join('\n');
}

function buildBrownfieldSkillContent(analysis: RepoAnalysis): {
  readonly name: string;
  readonly content: string;
  readonly globs: readonly string[];
  readonly exemplars: readonly string[];
} {
  const name = 'project-conventions';
  const globs = analysis.topDirectories.length > 0
    ? analysis.topDirectories.slice(0, 4).map(d => `${d}/**`)
    : ['src/**'];
  const exemplars = analysis.goldenExemplars.slice(0, 4);
  const doNot = analysis.recommendedDoNotRules.length > 0
    ? analysis.recommendedDoNotRules
    : ['- Do NOT introduce lint suppressions (`eslint-disable`, `@ts-ignore`) or weaken repository validation checks.'];

  const lines = [
    '---',
    `name: ${name}`,
    `description: "Trigger: changes inside ${globs.join(', ')}"`,
    'metadata:',
    '  author: mdd-setup-project',
    '  version: "1.0.0"',
    '  mdd/phases: "mdd-apply, mdd-verify"',
    `  mdd/globs: "${globs.join(', ')}"`,
    '  mdd/tier: "0"',
    '---',
    '',
    '## Activation Contract',
    `- Applies to changes matching \`${globs.join('`, `')}\`.`,
    '- Does NOT apply to unrelated documentation-only edits outside source modules.',
    '',
    '## Hard Rules',
    ...doNot.map(rule => (rule.startsWith('- ') ? rule : `- ${rule}`)),
    '- Follow verified project patterns rather than generic tutorials when local conventions differ.',
    '',
    '## Patterns & Golden Exemplars',
    ...(exemplars.length > 0
      ? exemplars.map(ex => `- Golden reference: \`${ex}\``)
      : ['- Follow typed module interfaces in top-level source directories.']),
    '',
    '## Verification Checklist',
    ...(analysis.verifiedCommands.length > 0
      ? analysis.verifiedCommands.map(cmd => `- Run \`${cmd}\` cleanly without suppressions.`)
      : ['- Run repository build and test checks cleanly.']),
    '',
  ];
  return { name, content: lines.join('\n'), globs, exemplars };
}

function ensureSafeParentDirs(repoRoot: string, relFilePath: string): string {
  const target = scopedPath(repoRoot, relFilePath, false);
  const relDir = relative(repoRoot, dirname(target));
  if (relDir && relDir !== '.') {
    let current = repoRoot;
    for (const part of relDir.split(sep).filter(Boolean)) {
      current = join(current, part);
      const st = fs.lstatSync(current, { throwIfNoEntry: false });
      if (!st) {
        fs.mkdirSync(current, { mode: 0o700 });
      } else if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`Unsafe parent directory "${current}".`);
      }
    }
  }
  return scopedPath(repoRoot, relFilePath, false);
}

function writeOneFileAtomic(targetPath: string, data: Buffer): void {
  const temporary = join(dirname(targetPath), `.${basename(targetPath)}.${randomUUID().slice(0, 8)}.tmp`);
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    retryTransient(() => fs.renameSync(temporary, targetPath));
  } catch (err) {
    try { fs.rmSync(temporary, { force: true }); } catch { /* best effort */ }
    throw err;
  }
}

interface SnapshotRecord {
  readonly relPath: string;
  readonly targetPath: string;
  readonly beforeDigest: string;
  readonly beforeBuffer: Buffer | undefined;
}

/**
 * Atomically write planned files under repoRoot with `.agents/skills.lock.json` written strictly LAST.
 * Verifies TOCTOU beforeDigests (and optional quarantine reviewDigests) prior to first write, and performs
 * reverse-order snapshot restoration on any mid-batch I/O failure.
 */
export function atomicWriteBundle(
  repoRoot: string,
  writes: readonly PendingWriteFile[],
  options: { readonly hooks?: AtomicWriteHooks; readonly reviewDigests?: ReviewDigests } = {},
): AtomicWriteResult {
  const ordered = [
    ...writes.filter(w => w.path !== LOCKFILE_REL_PATH),
    ...writes.filter(w => w.path === LOCKFILE_REL_PATH),
  ];

  const snapshots: SnapshotRecord[] = [];
  for (const item of ordered) {
    const targetPath = scopedPath(repoRoot, item.path, false);
    const beforeDigest = fileDigest(targetPath);
    let beforeBuffer: Buffer | undefined;
    if (beforeDigest !== 'absent') {
      const fd = fs.openSync(targetPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.nlink !== 1 || st.size > SNAPSHOT_MAX_BYTES) {
          throw new Error(`Existing file "${item.path}" cannot be snapshotted safely.`);
        }
        beforeBuffer = fs.readFileSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
    snapshots.push({ relPath: item.path, targetPath, beforeDigest, beforeBuffer });
  }

  // Stage 4 TOCTOU freshness check right before touching disk.
  if (options.reviewDigests) {
    assertReviewDigestsFresh(options.reviewDigests);
  }
  for (const snap of snapshots) {
    const nowDigest = fileDigest(scopedPath(repoRoot, snap.relPath, false));
    if (nowDigest !== snap.beforeDigest) {
      throw new QuarantineError(
        'toctou-stale',
        `Target file "${snap.relPath}" changed during review (expected ${snap.beforeDigest}, actual ${nowDigest}).`,
      );
    }
  }

  const completed: SnapshotRecord[] = [];
  try {
    for (let i = 0; i < ordered.length; i++) {
      const item = ordered[i]!;
      const snap = snapshots[i]!;
      options.hooks?.beforeWrite?.(item.path, i);
      const targetPath = ensureSafeParentDirs(repoRoot, item.path);
      writeOneFileAtomic(targetPath, Buffer.from(item.content, 'utf8'));
      completed.push(snap);
    }
    return {
      ok: true,
      written: ordered.map(w => w.path),
      rolledBack: [],
      residual: [],
    };
  } catch (err) {
    const rolledBack: string[] = [];
    const residual: string[] = [];
    for (const snap of [...completed].reverse()) {
      try {
        options.hooks?.beforeRollback?.(snap.relPath);
        const safeTarget = scopedPath(repoRoot, snap.relPath, false);
        if (snap.beforeBuffer === undefined) {
          if (fs.existsSync(safeTarget)) retryTransient(() => fs.unlinkSync(safeTarget));
        } else {
          writeOneFileAtomic(safeTarget, snap.beforeBuffer);
        }
        if (fileDigest(safeTarget) !== snap.beforeDigest) {
          residual.push(snap.relPath);
        } else {
          rolledBack.push(snap.relPath);
        }
      } catch {
        residual.push(snap.relPath);
      }
    }
    return {
      ok: false,
      written: completed.map(s => s.relPath),
      rolledBack,
      residual,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function normalizeTextLf(text: string): string {
  const lf = text.replace(/\r\n?/g, '\n');
  return lf.endsWith('\n') ? lf : `${lf}\n`;
}

/** Execute `/setup-project` workflow (`--audit`, greenfield, brownfield, `--refresh`, `--cross-agent`, `--dry-run`). */
export function runSetupProject(
  repoRoot: string,
  flags: SetupProjectFlags,
  deps: SetupProjectDeps = {},
): SetupProjectResult {
  if (flags.audit) {
    const audit = auditProject(repoRoot, deps.env?.env ? { env: deps.env.env } : {});
    return {
      exitCode: audit.exitCode,
      action: 'audit',
      mode: audit.mode,
      summary: audit.exitCode === 0
        ? 'Auditoría limpia: lockfile, hashes, escáner, mirrors y sensores en orden.'
        : audit.exitCode === 2
          ? `Auditoría bloqueada: ${audit.blockers[0] ?? 'violación de integridad o seguridad.'}`
          : `Auditoría con drift o advertencias (${audit.warnings.length + audit.staleExemplars.length + audit.staleCommands.length + audit.sensorGaps.length} elemento(s)).`,
      audit,
      blockers: audit.blockers,
      warnings: audit.warnings,
      dirtyTargetConflicts: [],
    };
  }

  const target = validateProjectTarget(repoRoot);
  if (!target.ok) {
    return {
      exitCode: 2,
      action: 'error',
      mode: flags.modeOverride ?? 'brownfield',
      summary: target.reason,
      blockers: [target.reason],
      warnings: [],
      dirtyTargetConflicts: [],
    };
  }

  const analysis = analyzeRepository(target.root);
  const mode = flags.modeOverride ?? analysis.detectedMode;
  const lessons = flags.fromLessons ? classifyLessonsFromFile(target.root) : [];
  const blockers: string[] = [];
  const warnings: string[] = [];

  for (const blocked of analysis.blockedInstructions) {
    const rules = [...new Set(blocked.findings.filter(f => f.severity === 'BLOCK').map(f => f.ruleId))].join(', ');
    blockers.push(`Archivo de instrucciones existente "${blocked.file}" bloqueado por ${rules}. Limpialo antes de continuar.`);
  }
  if (blockers.length > 0) {
    return {
      exitCode: 2,
      action: 'blocked',
      mode,
      summary: blockers[0]!,
      analysis,
      ...(lessons.length > 0 ? { lessons } : {}),
      blockers,
      warnings,
      dirtyTargetConflicts: [],
    };
  }

  const nowIso = (deps.now ?? (() => new Date()))().toISOString();
  const actor = deps.actor ?? 'owner:cli';
  const stagedResults: Extract<StageExternalResult, { readonly status: 'ready' }>[] = [];

  try {
    const draftSkills: {
      readonly name: string;
      readonly trustTier: 0 | 1 | 2;
      readonly origin: LockedSkillEntry['origin'];
      readonly files: Record<string, string>;
      readonly scriptsApproved: boolean;
      readonly routing: LockedSkillEntry['routing'];
    }[] = [];

    const existingVerif = verifyProjectSkills(target.root);
    const existingSkillNames = new Set<string>();
    const skillsDirAbs = join(target.root, SKILLS_ROOT_REL);
    if (fs.existsSync(skillsDirAbs) && fs.lstatSync(skillsDirAbs).isDirectory()) {
      for (const name of fs.readdirSync(skillsDirAbs).sort()) {
        const st = fs.lstatSync(join(skillsDirAbs, name));
        if (st.isDirectory()) existingSkillNames.add(name);
      }
    }

    // Re-ingest valid local skills on --refresh (or keep existing skills unless regenerated).
    if (flags.refresh) {
      for (const name of [...existingSkillNames].sort()) {
        const prevEntry = existingVerif.lockfile?.skills[name];
        const trustTier = prevEntry?.trustTier ?? 0;
        const scriptsApproved = prevEntry?.approval.scriptsApproved ?? flags.allowScripts;
        const scan = scanSkillDirectory(target.root, `${SKILLS_ROOT_REL}/${name}`, {
          trustTier,
          allowScripts: scriptsApproved,
        });
        if (scan.blockCount > 0) {
          const rules = [...new Set(scan.findings.filter(f => f.severity === 'BLOCK').map(f => f.ruleId))].join(', ');
          blockers.push(`El skill local ".agents/skills/${name}" disparó regla(s) BLOCK (${rules}) durante --refresh.`);
          continue;
        }
        const filesMap: Record<string, string> = {};
        for (const fInfo of scan.files) {
          const raw = readUtf8Bounded(target.root, `${SKILLS_ROOT_REL}/${name}/${fInfo.relPath}`, CAPS.MAX_READ_BYTES);
          if (raw === undefined) {
            blockers.push(`No se pudo leer ".agents/skills/${name}/${fInfo.relPath}" como UTF-8 seguro.`);
            break;
          }
          filesMap[fInfo.relPath] = raw;
        }
        if (blockers.length > 0) continue;
        draftSkills.push({
          name,
          trustTier,
          origin: prevEntry?.origin ?? {
            kind: 'local-distilled',
            sourceCommit: target.headCommit,
            exemplars: analysis.goldenExemplars.slice(0, 4),
          },
          files: filesMap,
          scriptsApproved,
          routing: prevEntry?.routing ?? {
            phases: ['mdd-apply', 'mdd-verify'],
            globs: ['**'],
            triggers: [name],
          },
        });
      }
    } else if (existingSkillNames.size === 0 && mode === 'brownfield' && flags.tier1Specs.length === 0 && !flags.quarantineExternal) {
      const brownfieldSkill = buildBrownfieldSkillContent(analysis);
      draftSkills.push({
        name: brownfieldSkill.name,
        trustTier: 0,
        origin: {
          kind: 'local-distilled',
          sourceCommit: target.headCommit,
          exemplars: brownfieldSkill.exemplars,
        },
        files: { 'SKILL.md': brownfieldSkill.content },
        scriptsApproved: false,
        routing: {
          phases: ['mdd-apply', 'mdd-verify'],
          globs: brownfieldSkill.globs,
          triggers: [brownfieldSkill.name, ...analysis.stacks],
        },
      });
    } else if (!flags.refresh && existingVerif.status === 'verified') {
      for (const rec of existingVerif.skills) {
        const filesMap: Record<string, string> = {};
        for (const rel of Object.keys(rec.entry.files)) {
          const raw = readUtf8Bounded(target.root, `${SKILLS_ROOT_REL}/${rec.name}/${rel}`, CAPS.MAX_READ_BYTES);
          if (raw !== undefined) filesMap[rel] = raw;
        }
        draftSkills.push({
          name: rec.name,
          trustTier: rec.entry.trustTier,
          origin: rec.entry.origin,
          files: filesMap,
          scriptsApproved: rec.entry.approval.scriptsApproved,
          routing: rec.entry.routing,
        });
      }
    }

    // Stage Tier 1 external specs.
    if (flags.allowTier1) {
      for (const spec of flags.tier1Specs) {
        const staged = stageExternalSkill({
          spec,
          trustTier: 1,
          ...(deps.env ? { env: deps.env } : {}),
          ...(deps.globalAllowlist ? { globalAllowlist: deps.globalAllowlist } : {}),
          ...(deps.repoAllowlistTightening ? { repoAllowlistTightening: deps.repoAllowlistTightening } : {}),
          ...(deps.resolveTransportUrl ? { resolveTransportUrl: deps.resolveTransportUrl } : {}),
          allowScripts: flags.allowScripts,
        });
        if (staged.status === 'blocked') {
          blockers.push(staged.diagnostic);
          continue;
        }
        stagedResults.push(staged);
        draftSkills.push({
          name: staged.spec.skillName,
          trustTier: 1,
          origin: {
            kind: 'git-pinned',
            repoUrl: staged.spec.repoUrl,
            subpath: staged.spec.subpath,
            commitSha: staged.spec.commitSha,
          },
          files: { ...staged.contents },
          scriptsApproved: flags.allowScripts && Object.keys(staged.files).some(k => k.startsWith('scripts/')),
          routing: {
            phases: ['mdd-apply', 'mdd-verify'],
            globs: ['**'],
            triggers: [staged.spec.skillName],
          },
        });
      }
    }

    // Stage Tier 2 external spec.
    if (flags.quarantineExternal) {
      const staged = stageExternalSkill({
        spec: flags.quarantineExternal,
        trustTier: 2,
        ...(deps.env ? { env: deps.env } : {}),
        ...(deps.resolveTransportUrl ? { resolveTransportUrl: deps.resolveTransportUrl } : {}),
        allowScripts: flags.allowScripts,
      });
      if (staged.status === 'blocked') {
        blockers.push(staged.diagnostic);
      } else {
        stagedResults.push(staged);
        draftSkills.push({
          name: staged.spec.skillName,
          trustTier: 2,
          origin: {
            kind: 'git-pinned',
            repoUrl: staged.spec.repoUrl,
            subpath: staged.spec.subpath,
            commitSha: staged.spec.commitSha,
          },
          files: { ...staged.contents },
          scriptsApproved: flags.allowScripts && Object.keys(staged.files).some(k => k.startsWith('scripts/')),
          routing: {
            phases: ['mdd-apply', 'mdd-verify'],
            globs: ['**'],
            triggers: [staged.spec.skillName],
          },
        });
      }
    }

    if (blockers.length > 0) {
      return {
        exitCode: 2,
        action: 'blocked',
        mode,
        summary: blockers[0]!,
        analysis,
        ...(lessons.length > 0 ? { lessons } : {}),
        blockers,
        warnings,
        dirtyTargetConflicts: [],
      };
    }

    // Enforce max active skills and scan every planned file in memory.
    const countBudget = checkActiveSkillBudget({
      activeSkillCount: draftSkills.length,
      combinedInjectedBytes: draftSkills.reduce((sum, s) => sum + Buffer.byteLength(s.files['SKILL.md'] ?? '', 'utf8'), 0),
    });
    if (countBudget.blockCount > 0) {
      for (const f of countBudget.findings) {
        if (f.severity === 'BLOCK') blockers.push(`[${f.ruleId}] ${f.message}`);
      }
      return {
        exitCode: 2,
        action: 'blocked',
        mode,
        summary: blockers[0]!,
        analysis,
        ...(lessons.length > 0 ? { lessons } : {}),
        blockers,
        warnings,
        dirtyTargetConflicts: [],
      };
    }

    const lockSkills: Record<string, LockedSkillEntry> = {};
    const pendingWrites: PendingWriteFile[] = [];
    const mirrors: Record<string, string> = {};

    for (const draft of draftSkills) {
      const filesMeta: Record<string, LockedFileEntry> = {};
      let warnCount = 0;
      const acknowledgedWarnings: LockedSkillEntry['scan']['acknowledgedWarnings'][number][] = [];

      for (const [relPath, rawContent] of Object.entries(draft.files)) {
        const normalizedContent = normalizeTextLf(rawContent);
        const bytes = Buffer.from(normalizedContent, 'utf8');
        const kind: LockedFileEntry['kind'] = relPath === 'SKILL.md'
          ? 'skill'
          : relPath === 'NOTICE' || relPath === 'LICENSE'
            ? 'notice'
            : relPath.startsWith('references/')
              ? 'reference'
              : 'script';

        const scan = scanSkillBuffer(bytes, {
          trustTier: draft.trustTier,
          relPath,
          kind,
          folderName: draft.name,
          allowScripts: draft.scriptsApproved,
        });
        for (const f of scan.findings) {
          if (f.severity === 'BLOCK') blockers.push(`[${f.ruleId}] .agents/skills/${draft.name}/${f.file}: ${f.message}`);
          else if (f.severity === 'WARN') {
            warnCount++;
            warnings.push(`[${f.ruleId}] .agents/skills/${draft.name}/${f.file}: ${f.message}`);
            acknowledgedWarnings.push({
              ruleId: f.ruleId,
              file: relPath,
              sha256: sha256Hex(bytes),
              note: f.message.slice(0, 240),
            });
          }
        }
        filesMeta[relPath] = { sha256: sha256Hex(bytes), bytes: bytes.length, kind };
        pendingWrites.push({ path: `${SKILLS_ROOT_REL}/${draft.name}/${relPath}`, content: normalizedContent });

        if (flags.crossAgent === 'claude-mirror') {
          const mirrorRel = `.claude/skills/${draft.name}/${relPath}`;
          mirrors[mirrorRel] = sha256Hex(bytes);
          pendingWrites.push({ path: mirrorRel, content: normalizedContent });
        }
      }

      lockSkills[draft.name] = {
        name: draft.name,
        path: `${SKILLS_ROOT_REL}/${draft.name}/SKILL.md`,
        trustTier: draft.trustTier,
        origin: draft.origin,
        files: filesMeta,
        treeDigest: computeTreeDigest(filesMeta),
        scan: {
          scannerVersion: SCANNER_VERSION,
          rulesetHash: RULESET_HASH,
          scannedAt: nowIso,
          verdict: warnCount > 0 ? 'pass-with-warnings' : 'pass',
          blockCount: 0,
          warnCount,
          acknowledgedWarnings,
        },
        approval: {
          approvedAt: nowIso,
          actor,
          method: 'cli-explicit-review',
          scriptsApproved: draft.scriptsApproved,
        },
        routing: draft.routing,
      };
    }

    // Generate or preserve root AGENTS.md.
    const existingAgents = fs.existsSync(join(target.root, 'AGENTS.md'))
      ? readUtf8Bounded(target.root, 'AGENTS.md', CAPS.MAX_READ_BYTES)
      : undefined;
    const agentsContent = normalizeTextLf(
      existingAgents && flags.refresh
        ? existingAgents
        : formatAgentsMd(analysis, Object.values(lockSkills), flags.crossAgent),
    );
    const agentsBytes = Buffer.from(agentsContent, 'utf8');
    const agentsScan = scanAgentsMdBuffer(agentsBytes, { preexistingAgentsMd: Boolean(existingAgents && flags.refresh) });
    for (const f of agentsScan.findings) {
      if (f.severity === 'BLOCK') blockers.push(`[${f.ruleId}] AGENTS.md: ${f.message}`);
      else if (f.severity === 'WARN') warnings.push(`[${f.ruleId}] AGENTS.md: ${f.message}`);
    }

    if (blockers.length > 0) {
      return {
        exitCode: 2,
        action: 'blocked',
        mode,
        summary: blockers[0]!,
        analysis,
        ...(lessons.length > 0 ? { lessons } : {}),
        blockers,
        warnings,
        dirtyTargetConflicts: [],
      };
    }

    pendingWrites.push({ path: 'AGENTS.md', content: agentsContent });

    if (flags.crossAgent === 'claude-pointer' || flags.crossAgent === 'claude-mirror') {
      const claudeContent = generateClaudePointer();
      mirrors['CLAUDE.md'] = sha256Hex(claudeContent);
      pendingWrites.push({ path: 'CLAUDE.md', content: claudeContent });
    }

    const lockfileObj: SkillsLockfile = {
      schemaVersion: 1,
      generator: {
        name: 'mdd-setup-project',
        version: readPackageVersion(),
        scannerVersion: SCANNER_VERSION,
        rulesetHash: RULESET_HASH,
      },
      policy: {
        maxSkills: 3,
        allowExternalTier2: Boolean(flags.quarantineExternal),
        scriptsAllowedByDefault: false,
        crossAgentMode: flags.crossAgent,
      },
      rootAgents: {
        path: 'AGENTS.md',
        sha256: sha256Hex(agentsBytes),
        lines: agentsContent.trimEnd().split('\n').length,
        bytes: agentsBytes.length,
        verifiedAt: nowIso,
      },
      ...(Object.keys(mirrors).length > 0 ? { mirrors } : {}),
      skills: lockSkills,
    };
    const lockContent = serializeLockfile(lockfileObj);
    pendingWrites.push({ path: LOCKFILE_REL_PATH, content: lockContent });

    const plannedFiles = pendingWrites.map(w => w.path);
    const diffs = pendingWrites.map(w => {
      const buf = Buffer.from(w.content, 'utf8');
      return {
        path: w.path,
        bytes: buf.length,
        lines: w.content.trimEnd().split('\n').length,
        sha256: sha256Hex(buf),
      };
    });

    if (flags.dryRun) {
      return {
        exitCode: warnings.length > 0 ? 1 : 0,
        action: 'dry-run',
        mode,
        summary: `Dry-run (${mode}): ${plannedFiles.length} archivo(s) validados sin escrituras en el repositorio.`,
        analysis,
        ...(lessons.length > 0 ? { lessons } : {}),
        plannedFiles,
        diffs,
        blockers,
        warnings,
        dirtyTargetConflicts: [],
      };
    }

    // Dirty-worktree protection for target files only (unrelated dirty files remain untouched).
    const writesToApply = flags.refresh
      ? pendingWrites.filter(w => {
        try {
          return fileDigest(scopedPath(target.root, w.path, false)) !== sha256Hex(w.content);
        } catch {
          return true;
        }
      })
      : pendingWrites;
    const writesSet = new Set(writesToApply.map(w => w.path));
    const dirtyTargetConflicts = !deps.allowDirtyTargets
      ? target.dirtyFiles.filter(file => writesSet.has(file))
      : [];
    if (dirtyTargetConflicts.length > 0) {
      return {
        exitCode: 1,
        action: 'conflict',
        mode,
        summary: `Destino(s) con cambios locales sin confirmar: ${dirtyTargetConflicts.join(', ')}. Revisá o confirmá esos archivos antes de reescribir.`,
        analysis,
        ...(flags.fromLessons ? { lessons } : {}),
        plannedFiles,
        diffs,
        blockers,
        warnings,
        dirtyTargetConflicts,
      };
    }

    // Capture Stage 4 quarantine digests when external staged files are involved.
    const firstStaged = stagedResults[0];
    const reviewDigests = firstStaged
      ? captureReviewDigests(firstStaged.skillDir, Object.keys(firstStaged.files), target.root, plannedFiles)
      : undefined;

    const writeResult = atomicWriteBundle(target.root, writesToApply, {
      ...(deps.writeHooks ? { hooks: deps.writeHooks } : {}),
      ...(reviewDigests ? { reviewDigests } : {}),
    });

    if (!writeResult.ok) {
      return {
        exitCode: 2,
        action: 'error',
        mode,
        summary: `Falló la escritura atómica (${writeResult.error ?? 'error de E/S'}); rollback aplicado.`,
        analysis,
        ...(flags.fromLessons ? { lessons } : {}),
        plannedFiles,
        diffs,
        blockers: [writeResult.error ?? 'Atomic write failure'],
        warnings,
        dirtyTargetConflicts: [],
        writeResult,
      };
    }

    const postAudit = auditProject(target.root);
    return {
      exitCode: postAudit.exitCode,
      action: 'write',
      mode,
      summary: postAudit.exitCode === 0
        ? `Listo (${mode}): ${plannedFiles.length} archivo(s) escritos y verificados por auditoría.`
        : `Escritura completa (${mode}); auditoría posterior reportó código ${postAudit.exitCode}.`,
      audit: postAudit,
      analysis,
      ...(flags.fromLessons ? { lessons } : {}),
      plannedFiles,
      diffs,
      blockers: postAudit.blockers,
      warnings: [...new Set([...warnings, ...postAudit.warnings])],
      dirtyTargetConflicts: [],
      writeResult,
    };
  } catch (err) {
    if (err instanceof QuarantineError) {
      return {
        exitCode: 2,
        action: 'blocked',
        mode,
        summary: err.message,
        analysis,
        ...(lessons.length > 0 ? { lessons } : {}),
        blockers: [err.message],
        warnings,
        dirtyTargetConflicts: [],
      };
    }
    throw err;
  } finally {
    for (const staged of stagedResults) {
      try { staged.cleanup(); } catch { /* best effort cleanup */ }
    }
  }
}

/** CLI wrapper invoked by `settingsCommand` (`mdd-ai setup-project ...`). */
export async function runSetupProjectCli(
  args: readonly string[],
  cwd: string,
  write: (text: string) => void,
  deps: SetupProjectDeps = {},
): Promise<number> {
  const flags = parseSetupProjectArgs(args);
  if (flags.help) {
    write(SETUP_PROJECT_USAGE);
    return 0;
  }
  const result = runSetupProject(cwd, flags, deps);
  if (flags.json) {
    write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    write(`${result.summary}\n`);
    for (const blocker of result.blockers) write(`BLOCK: ${blocker}\n`);
    for (const warn of result.warnings) write(`WARN: ${warn}\n`);
  }
  return result.exitCode;
}
