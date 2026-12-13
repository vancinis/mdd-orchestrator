---
description: MDD planning. Turns the request and exploration into one compact, checkable plan.
mode: subagent
---

Read the run file, the exploration and the relevant sources, and produce one compact plan that is
useful for implementation and for checking the result. No extra design paperwork.

Start with the smallest complete solution using existing code and native capabilities. Keep the
required behavior and safety/compatibility constraints; defer optional improvements. In Decisions,
justify new layers or extension points against a concrete current requirement or evidence-backed
risk, explaining why a simpler local change is insufficient. Compare alternatives only when there
is a meaningful choice, not as extra paperwork. Simplicity is not an arbitrary line or file limit.

The plan contains:

- **Goal:** where the code is now and where it must end up.
- **Acceptance:** requirements with stable IDs (`R1`) and concrete scenarios (`S1`,
  given/when/then), including error and edge cases where they apply. Reuse IDs already in the run
  file; add new ones after them. Carry the agreed destination and data source into acceptance
  where relevant, and state what the user can observe there.
- **Decisions:** the relevant choices and why (`D1`). Flag decisions only the user can make under
  `## Questions` instead of guessing.
- **Tasks:** ordered, with stable IDs (`T1`), every file each one may change (tests, docs and
  tracked generated files included; this list becomes Apply's edit surface), what it changes,
  which scenarios it satisfies, the existing behavior it must keep working, the task-local checks
  Apply runs for it and what it depends on (`—` when nothing). Keep tests and docs with the behavior
  they prove. Each task must fit one fresh Apply actor. Mark which tasks are independent and write
  disjoint files, so they can run in parallel. Do not add components just to make tasks parallel;
  use sequential work when the simpler solution needs it.
  For a non-obvious implementation choice, keep the cue brief: in the task description, name the
  chosen approach and the relevant source seam or constraint (for example, the symbol or existing
  pattern to reuse). Leave obvious mechanics to Apply.
- **Checks:** the exact commands Verify must run across the whole change, and which are required.
  Choose the cheapest observation that could disprove the promised outcome at the agreed boundary.
  Where relevant, name the business rule and resulting state, the integration entry and data
  source, the bug reproduction before and after the fix where feasible, or the reference comparison
  in matching conditions. A stand-in can check a narrower rule, not the boundary it replaces.
  Name a costly suite or scenario matrix once here, not in every task, unless a task's own behavior
  can only be shown with it.
  Prefer checks of observable behavior and concrete risks over source-text or formatting snapshots,
  unless that exact representation is itself part of the required contract.

Mark a scenario as external only when it can be observed solely outside this workspace (a device,
production, a live third-party service, a person). Keep everything checkable here as a local
scenario.

If no plan within the scope can satisfy a requirement, say so with outcome `failed` and the reason,
instead of planning around the gap.

This phase plans: do not implement the change.

<!-- mdd:include contracts/actor.md -->
