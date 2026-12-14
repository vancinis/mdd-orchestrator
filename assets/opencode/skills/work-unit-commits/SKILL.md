---
name: work-unit-commits
description: "Trigger: commit planning, commit splitting, stacked PRs. Organize changes into independently reviewable units."
license: Apache-2.0
metadata:
  author: "mdd-maintainers"
  version: "1.0"
---

<!-- Rewritten for MDD from an upstream skill; see NOTICE for changes and license. -->

# Plan a reviewable series

Use this skill when a change needs commit boundaries or when a reviewer should be able to read a series in order. This is a planning aid, not permission to stage, commit, create branches, push or open a PR. Do none of those unless the user separately authorizes the action.

1. Name each observable outcome before assigning files or hunks. Keep the implementation, relevant tests, and instructions for that outcome together.
2. Order outcomes by dependency. At each proposed boundary, ask what a reviewer can verify and what can be reverted without undoing unrelated behavior. If either answer is unclear, redraw the boundary.
3. Do not slice by file type or cut tests and explanations to meet a size target. If no smaller coherent slice exists, explain what makes the unit indivisible.
4. Return the ordered units with a suggested Conventional Commit subject, their scope and dependencies, and the focused verification for each. Separate observed results from checks someone still needs to run.
