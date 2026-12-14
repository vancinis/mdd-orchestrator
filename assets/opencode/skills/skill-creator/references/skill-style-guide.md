# A practical skill authoring guide

<!-- Rewritten for MDD from an upstream guide; see ../NOTICE for changes and license. -->

| Reader question | What to write |
|---|---|
| Is this meant for my task? | Use a stable directory ID and a matching `name`; give `description` a short, single-line quoted value that names the trigger and result. |
| What do I need before acting? | State required inputs, scope and permission checks before irreversible steps. |
| What do I actually do? | Put steps in execution order. Add branches only where different inputs change the action. |
| What do I leave behind? | Name the output and the evidence that demonstrates success. Explain how to report a blocked or unverified result. |

Include license and maintainer/version metadata that reflect the actual source. Keep durable support files in `references/` or `assets/` next to `SKILL.md`; do not depend on your machine or another tool's checkout. Carry applicable license and attribution notices with adapted content.

Before handing it off, check a matching request and a near miss against the trigger. Read each referenced path from the skill directory and confirm it's included in the delivered layout. Register project skills by exact path so another tool's same-name skill cannot be selected accidentally.
