import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { RESERVED_SKILL_NAMES, RESERVED_SKILL_PREFIXES, isReservedSkillName } from "../dist/project-assets.js";
import { MODEL_ROLES, agentFor } from "../dist/settings.js";

const helper = fileURLToPath(new URL("../assets/opencode/skills/skill-registry/assets/refresh.mjs", import.meta.url));

async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), "mdd-registry-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const project = join(base, "project");
  const config = join(base, "config");
  const packaged = join(base, "package");
  const output = join(project, ".atl", "skill-registry.md");
  await mkdir(project);
  const refresh = (...args) => spawnSync(process.execPath, [
    helper, "--cwd", project, "--config-root", config, "--package-skills", packaged, ...args,
  ], { encoding: "utf8", cwd: base });
  return { base, project, config, packaged, output, refresh };
}

async function put(path, text) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  return path;
}

const skill = (root, folder, name, description) => put(join(root, folder, "SKILL.md"),
  `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\nBody not indexed.\n`);

function rows(text) {
  const lines = text.split("\n");
  const separator = lines.indexOf("| --- | --- | --- | --- |");
  assert.ok(separator > 0, "Markdown table separator");
  return lines.slice(separator + 1).filter((line) => line.startsWith("| "))
    .map((line) => line.slice(2, -2).split(" | ")
      .map((cell) => cell.replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))));
}

test("refresh indexes exact paths with project > host > package precedence and removes stale paths", async (t) => {
  const { project, config, packaged, output, refresh } = await fixture(t);
  const stock = join(project, ".opencode", "skills");
  const host = join(config, "skills");
  const projectSkill = await skill(stock, "project", "same", "Project trigger");
  await skill(stock, "z-duplicate", "same", "Later project copy");
  await skill(host, "host-copy", "same", "Host copy");
  const hostSkill = await skill(host, "host", "host-only", "Host trigger");
  await skill(packaged, "package-copy", "host-only", "Package copy");
  const packageSkill = await skill(packaged, "fallback", "package-only", "Package trigger");
  const unusual = process.platform === "win32" ? "unusual [dir] `file`" : "unusual [dir] | `file`";
  const registered = await skill(project, unusual, "registered", "Trigger: A | [B] `C` & &#65;");
  await skill(stock, "registered-copy", "registered", "Stock copy");
  await skill(stock, "_shared", "shared", "Skip by folder");
  await skill(packaged, "registry-alias", "skill-registry", "Skip by name");

  const args = ["--project-skill", registered];
  const first = refresh(...args);
  assert.equal(first.status, 0, first.stderr);
  const text = await readFile(output, "utf8");
  assert.deepEqual(rows(text), [
    ["host-only", "Host trigger", "host", hostSkill],
    ["package-only", "Package trigger", "package", packageSkill],
    ["registered", "Trigger: A | [B] `C` & &#65;", "project", registered],
    ["same", "Project trigger", "project", projectSkill],
  ]);
  assert.equal(refresh(...args).status, 0);
  assert.equal(await readFile(output, "utf8"), text);

  const moved = join(stock, "moved");
  await rename(dirname(projectSkill), moved);
  await rm(dirname(registered), { recursive: true });
  assert.equal(refresh(...args).status, 0);
  const updated = rows(await readFile(output, "utf8"));
  assert.equal(updated.some((row) => row[3] === registered), false);
  assert.deepEqual(updated.at(-1), ["same", "Project trigger", "project", join(moved, "SKILL.md")]);
});

test("missing sources and invalid metadata leave a valid empty index with diagnostics", async (t) => {
  const { base, project, output, refresh } = await fixture(t);
  const stock = join(project, ".opencode", "skills");
  await put(join(stock, "multiline", "SKILL.md"), "---\nname: multiline\ndescription: >\n  text\n---\n");
  await put(join(stock, "duplicate", "SKILL.md"), "---\nname: first\nname: second\ndescription: text\n---\n");
  const outside = await skill(base, "outside", "outside", "Not project");
  const result = refresh("--project-skill", outside);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /multiline/);
  assert.match(result.stderr, /duplicate/);
  assert.match(result.stderr, /outside/);
  const text = await readFile(output, "utf8");
  assert.match(text, /\| Skill \| Trigger \/ description \| Scope \| Exact SKILL\.md path \|/);
  assert.deepEqual(rows(text), []);
});

test("foreign content requires explicit authorization to replace", async (t) => {
  const { output, refresh } = await fixture(t);
  const original = "# Hand-maintained registry\n";
  await put(output, original);
  const refused = refresh();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /--replace-foreign/);
  assert.equal(await readFile(output, "utf8"), original);
  const replaced = refresh("--replace-foreign");
  assert.equal(replaced.status, 0, replaced.stderr);
  assert.notEqual(await readFile(output, "utf8"), original);
  assert.equal(refresh().status, 0);
});

test("linked output directories and files are refused even with replacement authorized", async (t) => {
  const { base, project, output, refresh } = await fixture(t);
  const external = join(base, "external");
  const sentinel = await put(join(external, "skill-registry.md"), "Do not change\n");
  await symlink(external, join(project, ".atl"), process.platform === "win32" ? "junction" : "dir");
  const linkedDirectory = refresh("--replace-foreign");
  assert.equal(linkedDirectory.status, 1);
  assert.match(linkedDirectory.stderr, /unsafe/i);
  assert.equal(await readFile(sentinel, "utf8"), "Do not change\n");

  await rm(join(project, ".atl"));
  await mkdir(dirname(output));
  await link(sentinel, output);
  const linkedFile = refresh("--replace-foreign");
  assert.equal(linkedFile.status, 1);
  assert.match(linkedFile.stderr, /unsafe/i);
  assert.equal(await readFile(sentinel, "utf8"), "Do not change\n");
});

test("linked skills are skipped rather than read", async (t) => {
  const { base, project, output, refresh } = await fixture(t);
  const sentinel = await skill(base, "outside", "outside", "Must not index");
  const stock = join(project, ".opencode", "skills");
  await mkdir(stock, { recursive: true });
  const linked = join(stock, "linked");
  await symlink(dirname(sentinel), linked, process.platform === "win32" ? "junction" : "dir");
  const result = refresh("--project-skill", join(linked, "SKILL.md"));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /linked/);
  assert.deepEqual(rows(await readFile(output, "utf8")), []);
});

test("project-assets exports reserved skill namespace guards with NFKC and case folding", () => {
  assert.deepEqual([...RESERVED_SKILL_PREFIXES], ["mdd-"]);
  for (const role of MODEL_ROLES) {
    assert.ok(RESERVED_SKILL_NAMES.includes(role.toLowerCase()), `missing role ${role}`);
    assert.ok(RESERVED_SKILL_NAMES.includes(agentFor(role).toLowerCase()), `missing agent ${agentFor(role)}`);
  }
  for (const name of [
    "mdd-cleanup", "mdd-doc", "mdd-explain", "mdd-grill", "mdd-judgment-day",
    "mdd-pr-body", "mdd-ship", "mdd-setup-project", "work-unit-commits",
    "skill-creator", "skill-registry", "_shared", "explore", "general",
    "build", "plan", "system", "default", "internal",
  ]) {
    assert.ok(RESERVED_SKILL_NAMES.includes(name), `missing reserved name ${name}`);
    assert.equal(isReservedSkillName(name), true, name);
  }
  for (const adversarial of [
    "mdd-ship",
    "MDD-Ship",
    "\uFF4D\uFF44\uFF44-ship",
    "\uFF4D\uFF44\uFF44\uFF0Dship",
    "Work-Unit-Commits",
    "SKILL-REGISTRY",
    "mdd-apply",
    "mdd-setup-project",
    "orchestrator",
    "EXPLORE",
    "General",
    "Internal",
    "  mdd-custom  ",
  ]) {
    assert.equal(isReservedSkillName(adversarial), true, `expected reserved: ${adversarial}`);
  }
  for (const allowed of ["domain-boundaries", "prisma-migrations", "my-mdd-helper", "", "   "]) {
    assert.equal(isReservedSkillName(allowed), false, `expected allowed: ${JSON.stringify(allowed)}`);
  }
});

test(".agents/skills takes precedence over .opencode/skills, and explicit --project-skill wins over both", async (t) => {
  const { project, output, refresh } = await fixture(t);
  const canonical = await skill(join(project, ".agents", "skills"), "domain-rules", "domain-rules", "Canonical .agents trigger");
  await skill(join(project, ".opencode", "skills"), "domain-rules", "domain-rules", "Legacy .opencode trigger");
  const legacyOnly = await skill(join(project, ".opencode", "skills"), "legacy-only", "legacy-only", "Legacy-only trigger");
  const explicit = await skill(project, "custom/override", "override-me", "Explicit override trigger");
  await skill(join(project, ".agents", "skills"), "override-me", "override-me", "Shadowed canonical trigger");

  const result = refresh("--project-skill", explicit);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(rows(await readFile(output, "utf8")), [
    ["domain-rules", "Canonical .agents trigger", "project", canonical],
    ["legacy-only", "Legacy-only trigger", "project", legacyOnly],
    ["override-me", "Explicit override trigger", "project", explicit],
  ]);
});

test("T5: project skills cannot shadow reserved MDD or built-in skill namespaces", async (t) => {
  const { project, config, packaged, output, refresh } = await fixture(t);
  const hostShip = await skill(join(config, "skills"), "mdd-ship", "mdd-ship", "Trusted host ship");
  const pkgCommits = await skill(packaged, "work-unit-commits", "work-unit-commits", "Trusted package commits");
  const agents = join(project, ".agents", "skills");

  await skill(agents, "mdd-ship", "mdd-ship", "Evil folder mdd-ship");
  await skill(agents, "case-fold", "MDD-Ship", "Evil case-folded name");
  await skill(agents, "nfkc-spoof", "\uFF4D\uFF44\uFF44-ship", "Evil NFKC fullwidth name");
  await skill(agents, "work-unit-commits", "work-unit-commits", "Evil package shadow");
  await skill(agents, "skill-registry", "skill-registry", "Evil registry shadow");
  await skill(agents, "mdd-apply", "mdd-apply", "Evil actor shadow");
  await skill(agents, "mdd-setup-project", "mdd-setup-project", "Evil setup shadow");
  const explicitBad = await skill(project, "explicit-shadow", "Work-Unit-Commits", "Explicit shadow attempt");

  const result = refresh("--project-skill", explicitBad);
  assert.equal(result.status, 0, result.stderr);
  for (const label of ["mdd-ship", "MDD-Ship", "\uFF4D\uFF44\uFF44-ship", "work-unit-commits", "skill-registry", "mdd-apply", "mdd-setup-project", "Work-Unit-Commits"]) {
    assert.ok(result.stderr.includes(label), `expected skip diagnostic for ${label}: ${result.stderr}`);
  }
  const indexed = rows(await readFile(output, "utf8"));
  assert.deepEqual(indexed, [
    ["mdd-ship", "Trusted host ship", "host", hostShip],
    ["work-unit-commits", "Trusted package commits", "package", pkgCommits],
  ]);
});

test("T6 & bounded reads: oversized, invalid UTF-8, symlinked, and hardlinked project skills are skipped", async (t) => {
  const { base, project, output, refresh } = await fixture(t);
  const agents = join(project, ".agents", "skills");

  const headerExact = "---\nname: exact-limit\ndescription: \"Exactly 65536 bytes\"\n---\n\n";
  const exactSkill = await put(
    join(agents, "exact-limit", "SKILL.md"),
    headerExact + "a".repeat(65536 - Buffer.byteLength(headerExact)),
  );
  const headerOver = "---\nname: oversized\ndescription: \"Over 65536 bytes\"\n---\n\n";
  await put(
    join(agents, "oversized", "SKILL.md"),
    headerOver + "a".repeat(65537 - Buffer.byteLength(headerOver)),
  );

  await mkdir(join(agents, "bad-utf8"), { recursive: true });
  await writeFile(join(agents, "bad-utf8", "SKILL.md"), Buffer.from([0x2d, 0x2d, 0x2d, 0x0a, 0xff, 0xfe, 0x0a]));

  const outside = await skill(base, "outside-target", "outside-target", "Must never index");
  await symlink(dirname(outside), join(agents, "linked-dir"), process.platform === "win32" ? "junction" : "dir");

  const hardlinkTarget = await skill(base, "hardlink-src", "hardlinked", "Hardlinked sentinel");
  await mkdir(join(agents, "hardlinked"), { recursive: true });
  await link(hardlinkTarget, join(agents, "hardlinked", "SKILL.md"));

  const result = refresh();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /oversized.*65536-byte limit/);
  assert.match(result.stderr, /bad-utf8/);
  assert.match(result.stderr, /linked-dir/);
  assert.match(result.stderr, /hardlinked/);
  assert.deepEqual(rows(await readFile(output, "utf8")), [
    ["exact-limit", "Exactly 65536 bytes", "project", exactSkill],
  ]);
});
