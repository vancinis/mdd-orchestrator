---
name: skill-registry
description: "Trigger: update skills, skill registry, actualizar skills, after skill changes. Index skills by trigger and exact path."
license: MIT
metadata:
  author: "mdd-maintainers"
  version: "1.0"
---

## Activation Contract

Use when the user explicitly requests a registry refresh, including after installing, removing, or moving skills.

## Hard Rules

- The index does not replace `SKILL.md`. Delegate exact paths, not summaries or bare names.
- Do not refresh during setup or ordinary run startup. Never edit `.gitignore`, host settings, or memory.
- Do not replace a foreign registry unless the user explicitly authorizes replacement.

## Decision Gates

- Precedence: reserved MDD built-in skills resolve from host/package without project shadowing; otherwise precedence is explicit project registrations, `.agents/skills`, `.opencode/skills`, host config `skills`, packaged skills. First name wins; ties within a source use path order.
- Missing sources are fine. Reserved project names (`mdd-*` and built-ins), oversized (`> 65536` bytes) or invalid-UTF-8 files, invalid frontmatter, and linked inputs are reported and skipped; unsafe output paths are refused.

## Execution Steps

1. Resolve project skill references from `AGENTS.md` to exact `SKILL.md` paths inside the requested checkout.
2. Invoke the sibling helper by exact path:

   ```text
   node "<skill-dir>/assets/refresh.mjs" --cwd "<checkout>" --config-root "<OpenCode config root>"
   ```

   Repeat `--project-skill "<path>"` for explicit registrations. Omit `--config-root` if unknown; do not guess. Package discovery defaults to the `skills` directory containing this skill; override with `--package-skills "<skills dir>"` if needed. Add `--replace-foreign` only after authorization.
3. Read `.atl/skill-registry.md`; use decoded cell text for exact paths when reading raw Markdown.

Scan immediate skill folders only, enforcing bounded 65536-byte UTF-8 regular-file reads (`nlink === 1`, no symlinks). Use top-level one-line `name` and `description` scalars (plain, single-quoted, or JSON double-quoted; no inline comments). `_shared` and `skill-registry` are excluded everywhere, and project sources also skip reserved MDD/built-in namespaces.

## Output Contract

Return the registry path, skill count, skipped inputs, and whether it was written, unchanged, or refused.

## References

- [Refresh helper](assets/refresh.mjs)
- [Attribution and license](NOTICE)
