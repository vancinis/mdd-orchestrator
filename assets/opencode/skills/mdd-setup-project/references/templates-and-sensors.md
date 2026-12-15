# Templates and Stack Sensor Catalog

## 1. Root AGENTS.md Skeleton (`<= 60` Lines Target)

```markdown
# AGENTS.md

## Verified Commands
- `<build command>`
- `<typecheck / lint / arch-check command>`
- `<test command>`

## Architecture & Boundary Map
- `<dir>/` — responsibility and forbidden inbound/outbound edges.

## Binary Do NOT & Security Invariants
- `<specific, falsifiable project rule>`

## Precedence Rule
1. Explicit user/task prompt and MDD workflow/actor contracts.
2. Verified project security invariants and local architecture conventions.
3. Generic external practices.

## Project Skill Routing Index
- `<skill-name>` | globs: `<globs>` | phases: `mdd-apply, mdd-verify` | [.agents/skills/<skill-name>/SKILL.md](.agents/skills/<skill-name>/SKILL.md)
```

## 2. Project Skill Skeleton (`<= 150` Lines Target)

Single-line scalar frontmatter keys only (`SKILL.md` must match parent folder name; no YAML block
scalars, anchors, or inline comments):

```markdown
---
name: <skill-name>
description: "Trigger: changes touching <globs or component>"
metadata:
  author: mdd-setup-project
  version: "1.0.0"
  mdd/phases: "mdd-apply, mdd-verify"
  mdd/globs: "<globs>"
  mdd/tier: "0"
---

## Activation Contract
- Applies when editing `<globs>`. Does NOT apply to unrelated modules.

## Hard Rules
- `<binary project invariant or Do NOT constraint>`

## Patterns & Golden Exemplars
- Canonical pattern: `<verified-path#Lstart-Lend>`

## Verification Checklist
- Run `<verified command>` cleanly without lint or type suppressions.
```

## 3. Stack Deterministic Sensor Catalog

| Stack | Structural Boundary Sensors | Static / Type Sensors | Remediation Message Standard |
|---|---|---|---|
| **TypeScript / JavaScript** | `eslint-plugin-boundaries`, `dependency-cruiser`, `eslint-plugin-import` | `tsc --noEmit` (`strict: true`), restricted imports | Cite the broken module rule in `AGENTS.md` or `.agents/skills/<name>/SKILL.md` |
| **Go** | `depguard` (`golangci-lint`), `go-arch-lint`, `arch-go` | `go vet`, `staticcheck`, `golangci-lint` | `depguard` deny description names the disallowed package and canonical internal package |
| **Python** | `import-linter` (layers / forbidden contracts) | `ruff`, `mypy` or `pyright` | Contract name in `pyproject.toml` and CI check listed in `AGENTS.md` |
| **Rust** | Cargo workspace crate visibility boundaries | `cargo clippy -- -D warnings`, `cargo deny` | Workspace crate separation and `clippy.toml` disallowed-method reasons |
| **JVM / .NET** | `ArchUnit` (Java/Kotlin), `ArchUnitNET` / `NetArchTest` (C#) | SpotBugs / ErrorProne / Roslyn analyzers | Assertion failure names the violated layer rule and canonical exemplar path |

## 4. Lessons Evolution Checklist (`--refresh --from-lessons`)

1. Run deterministic audit (`mdd-ai setup-project --audit --json`) before proposing changes.
2. **Sensor-First Filter:** Ask whether a compiler flag, lint rule, or boundary test catches the
   failure deterministically. Propose sensor config diffs before editing prose.
3. **Budget-Preserving Consolidation:** When prose nuance is required, merge or tighten rules inside
   existing skills within `3` skills and `150` lines/skill rather than appending unboundedly.
