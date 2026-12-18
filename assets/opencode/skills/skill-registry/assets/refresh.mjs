import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const marker = "<!-- mdd:skill-registry v1 -->\n";
const excluded = new Set(["_shared", "skill-registry"]);
const MAX_SKILL_BYTES = 65536;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const RESERVED_SKILL_PREFIXES = ["mdd-"];
const RESERVED_SKILL_NAMES = new Set([
  "_shared",
  "build",
  "default",
  "explore",
  "general",
  "internal",
  "mdd-apply",
  "mdd-cleanup",
  "mdd-design",
  "mdd-doc",
  "mdd-explain",
  "mdd-explore",
  "mdd-grill",
  "mdd-jd-fix",
  "mdd-jd-judge-a",
  "mdd-jd-judge-b",
  "mdd-judgment-day",
  "mdd-orchestrator",
  "mdd-plan",
  "mdd-pr-body",
  "mdd-propose",
  "mdd-risk",
  "mdd-security",
  "mdd-setup-project",
  "mdd-ship",
  "mdd-spec",
  "mdd-tasks",
  "mdd-verify",
  "orchestrator",
  "plan",
  "skill-creator",
  "skill-registry",
  "system",
  "work-unit-commits",
]);
const usage = "Usage: node <refresh.mjs> --cwd <checkout> [--config-root <OpenCode config root>] "
  + "[--package-skills <skills dir>] [--project-skill <SKILL.md>]... [--replace-foreign]";

function isReservedSkillName(name) {
  const normalized = name.normalize("NFKC").trim().toLowerCase();
  if (!normalized) return false;
  return RESERVED_SKILL_PREFIXES.some((prefix) => normalized.startsWith(prefix)) || RESERVED_SKILL_NAMES.has(normalized);
}

function readBoundedUtf8(path, max = MAX_SKILL_BYTES) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1) throw new Error(`Unsafe file path: ${path}`);
    if (info.size > max) throw new Error(`Skill exceeds ${max}-byte limit: ${path}`);
    const limit = Math.min(info.size + 1, max + 1);
    const bytes = Buffer.allocUnsafe(limit);
    let total = 0;
    while (total < limit) {
      const read = readSync(fd, bytes, total, limit - total, null);
      if (read === 0) break;
      total += read;
    }
    if (total > max) throw new Error(`Skill exceeds ${max}-byte limit: ${path}`);
    return utf8.decode(bytes.subarray(0, total));
  } finally {
    closeSync(fd);
  }
}

function parseArgs(args) {
  const options = { projectSkills: [] };
  const paths = new Map([["--cwd", "cwd"], ["--config-root", "configRoot"], ["--package-skills", "packageSkills"]]);
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--replace-foreign") {
      options.replaceForeign = true;
      continue;
    }
    const key = paths.get(flag);
    const value = args[++i];
    if ((!key && flag !== "--project-skill") || !value || value.startsWith("--") || options[key]) {
      throw new Error(usage);
    }
    if (key) options[key] = resolve(value);
    else options.projectSkills.push(value);
  }
  if (!options.cwd) throw new Error(usage);
  options.packageSkills ??= fileURLToPath(new URL("../../", import.meta.url));
  return options;
}

function stat(path) {
  return lstatSync(path, { throwIfNoEntry: false });
}

// Inspect every component, including the source root; do not follow symlinks or junctions.
function inspect(path, kind) {
  const parent = dirname(path);
  if (parent !== path && !inspect(parent, "directory")) return false;
  const entry = stat(path);
  if (!entry) return false;
  const valid = kind === "directory" ? entry.isDirectory() : entry.isFile() && entry.nlink === 1;
  if (entry.isSymbolicLink() || !valid) throw new Error(`Unsafe ${kind} path: ${path}`);
  return entry;
}

function within(root, path) {
  const local = relative(root, path);
  return local !== "" && local !== ".." && !local.startsWith(`..${sep}`) && !isAbsolute(local);
}

// A deliberately limited frontmatter reader, not a YAML parser.
function metadata(text, { rejectReserved = false } = {}) {
  const [, header] = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(text) ?? [];
  if (!/^\uFEFF?---[ \t]*\r?\n/.test(text) || header === undefined) throw new Error("Missing frontmatter");
  const fields = new Map();
  const lines = header.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const match = /^(name|description):[ \t]*(.*)$/.exec(line);
    if (!match) continue;
    const [, key, raw] = match;
    if (fields.has(key)) throw new Error(`Duplicate ${key}`);
    const next = lines.slice(index + 1).find((line) => !/^\s*(?:#.*)?$/.test(line));
    if (next && /^\s/.test(next)) throw new Error(`Unsupported multiline ${key}`);
    let value = raw.trim();
    if (value.startsWith('"')) {
      value = JSON.parse(value);
    } else if (value.startsWith("'")) {
      if (!/^'(?:[^']|'')*'$/.test(value)) throw new Error(`Invalid ${key}`);
      value = value.slice(1, -1).replaceAll("''", "'");
    } else if (/^[>|[{!&*"'#%@`]|[ \t]#/.test(value)) {
      throw new Error(`Unsupported ${key} scalar`);
    }
    if (typeof value !== "string" || !value.trim() || /[\u0000-\u001f\u007f]/.test(value)) {
      throw new Error(`Invalid ${key}`);
    }
    fields.set(key, value);
  }
  const name = fields.get("name");
  const description = fields.get("description");
  if (rejectReserved && name && isReservedSkillName(name)) {
    throw new Error(`Reserved skill name: ${name}`);
  }
  if (!name || !/^[a-z0-9_-]+$/i.test(name) || !description) throw new Error("Invalid or missing name/description");
  return { name, description };
}

function discover({ cwd, projectSkills, configRoot, packageSkills }) {
  const skills = new Map();
  const sources = [];
  let skipped = 0;
  const skip = (path, error) => {
    skipped++;
    console.error(`Skipped ${JSON.stringify(path)}: ${error.message}`);
  };
  function add(path, scope, required = false) {
    const folder = basename(dirname(path));
    if (scope === "project") {
      if (folder === "_shared") return;
      if (isReservedSkillName(folder)) {
        skip(path, new Error(`Reserved skill folder: ${folder}`));
        return;
      }
    } else if (excluded.has(folder)) {
      return;
    }
    try {
      if (!inspect(path, "file")) {
        if (required) throw new Error("Missing SKILL.md");
        return;
      }
      const { name, description } = metadata(readBoundedUtf8(path), { rejectReserved: scope === "project" });
      if (!excluded.has(name) && !skills.has(name)) skills.set(name, { name, description, scope, path });
    } catch (error) {
      skip(path, error);
    }
  }
  function scan(root, scope) {
    sources.push({ root, scope });
    try {
      if (!inspect(root, "directory")) return;
      const entries = readdirSync(root, { withFileTypes: true });
      for (const entry of entries.sort((a, b) => compare(a.name, b.name))) {
        if (entry.isDirectory() || entry.isSymbolicLink()) add(join(root, entry.name, "SKILL.md"), scope);
      }
    } catch (error) {
      skip(root, error);
    }
  }
  for (const path of [...new Set(projectSkills.map((path) => resolve(cwd, path)))].sort(compare)) {
    if (!within(cwd, path) || basename(path) !== "SKILL.md") {
      skip(path, new Error("Expected an exact SKILL.md path inside the checkout"));
      continue;
    }
    sources.push({ root: path, scope: "project (explicit)" });
    add(path, "project", true);
  }
  scan(join(cwd, ".agents", "skills"), "project");
  scan(join(cwd, ".opencode", "skills"), "project");
  if (configRoot) scan(join(configRoot, "skills"), "host");
  scan(packageSkills, "package");
  return { skills: [...skills.values()].sort((a, b) => compare(a.name, b.name)), sources, skipped };
}

function compare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// Escape table and inline Markdown syntax without changing the rendered cell text.
function cell(value) {
  return value.replace(/[&<>|`\\*_[\]~\r\n]/g, (ch) => `&#${ch.codePointAt(0)};`);
}

function render({ skills, sources }) {
  return [
    marker.trimEnd(),
    "# Skill registry",
    "",
    "Use this index to select relevant exact paths for delegation. Read the full SKILL.md as the source of truth.",
    "",
    "Sources checked in precedence order:",
    ...sources.map(({ root, scope }) => `- ${scope}: ${cell(root)}`),
    "",
    "| Skill | Trigger / description | Scope | Exact SKILL.md path |",
    "| --- | --- | --- | --- |",
    ...skills.map(({ name, description, scope, path }) =>
      `| ${[name, description, scope, path].map(cell).join(" | ")} |`),
    "",
  ].join("\n");
}

function readOutput(path, replaceForeign) {
  if (!inspect(path, "file")) return undefined;
  const content = readFileSync(path);
  if (!content.subarray(0, marker.length).equals(Buffer.from(marker)) && !replaceForeign) {
    throw new Error(`Foreign registry left unchanged: ${path}. Use --replace-foreign only after explicit authorization.`);
  }
  return content;
}

function writeRegistry(path, content, replaceForeign) {
  const previous = readOutput(path, replaceForeign);
  if (previous?.equals(content)) return "unchanged";
  const directory = dirname(path);
  if (!inspect(directory, "directory")) mkdirSync(directory);
  const temporary = join(directory, `.skill-registry-${randomUUID()}.tmp`);
  let created = false;
  try {
    const fd = openSync(temporary, "wx");
    created = true;
    try {
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
    const current = readOutput(path, replaceForeign);
    if (previous ? !current?.equals(previous) : current) throw new Error(`Registry changed during refresh: ${path}`);
    renameSync(temporary, path);
    created = false;
    return "written";
  } finally {
    if (created) unlinkSync(temporary);
  }
}

try {
  const options = parseArgs(process.argv.slice(2));
  if (!inspect(options.cwd, "directory")) throw new Error(`Checkout directory does not exist: ${options.cwd}`);
  const result = discover(options);
  const path = join(options.cwd, ".atl", "skill-registry.md");
  const status = writeRegistry(path, Buffer.from(render(result)), options.replaceForeign);
  console.log(`${path}: ${status}; ${result.skills.length} skills; ${result.skipped} skipped inputs`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
