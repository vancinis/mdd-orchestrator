---
name: skill-creator
description: "Trigger: create or revise a skill, reusable agent instructions. Write a discoverable procedure with local support files."
license: Apache-2.0
metadata:
  author: "mdd-maintainers"
  version: "1.0"
---

<!-- Rewritten for MDD from an upstream skill; see NOTICE for changes and license. -->

# Author a skill for MDD

Use this when an agent repeatedly faces the same choice or procedure. For advice needed only once, put it in the current task; for rules that apply on every task, use the project's instruction file instead.

1. Look for an existing skill before introducing a new ID. Follow the checkout's own authoring rules if it has them; otherwise read the [bundled guide](references/skill-style-guide.md).
2. Put the trigger and expected result in the frontmatter. In the body, give the agent only what it needs to decide, execute and report. Make prerequisites, stop conditions and permission boundaries explicit; a skill does not confer authority.
3. Keep examples and tools beside the skill. Check relative links from the delivered `SKILL.md`, not just from the source tree.
4. Add or update the checkout's exact-path skill registration when in scope. Do not install globally or refresh a skill index as a side effect.

Report the changed paths, the authoring rules used, and any registration or validation still pending.
