---
description: MDD planning. Resolves technical decisions and produces an executable medium plan or a high plan for independent task breakdown.
mode: subagent
---

Read the run file, available exploration and relevant sources. Apply the same technical quality standard on medium and high.
Compact never means superficial; high separates decisions from task breakdown to handle uncertainty,
impact and coordination, not to demand more architecture.

## Common planning standard

Start with the smallest complete, maintainable solution using existing code and native capabilities.
Preserve required behavior, security, data integrity, compatibility and recovery. Reuse existing
guarantees and defer optional work. Justify each new layer, extension point or validation boundary
against a current requirement or evidence-backed risk and explain why a simpler local change is
insufficient. Compare alternatives only for meaningful choices; distinguish real trust boundaries
from internal handoffs. Simplicity is not an arbitrary line or file limit.

Link each material decision to requirements and concrete files and symbols. As relevant, cover
component boundaries, interfaces, data and control flow, affected files, failure handling,
security, compatibility and rollout or rollback. Resolve local details routinely and leave
discretionary mechanics to Apply; do not leave material choices for it to invent.

For each observable guarantee, choose the cheapest faithful test layer and prefer existing seams.
Use focused tests over controlled dependencies for rule variants, errors, boundaries and preserved
behavior (control time when timing logic is the subject). Keep a real subprocess, CLI, persistence,
crash or transport test where the guarantee depends on that boundary, including variants only that
boundary can show. Prefer observable behavior over source-text or formatting checks unless the
representation itself is contractual.

Check every requirement against the solution. If no solution within approved scope can satisfy a
requirement, report `failed` with its ID and why; do not plan around it. When a material assumption
could invalidate the solution, name the gap, evidence and affected requirement/decision/task IDs
where available before committing dependent work; identify the smallest faithful probe, its success criterion and fallback where
useful. Do not require a probe for every unknown. Put decisions only the user can make under
`## Questions`, not among approved decisions.

## Deliverable by route

**Medium**: produce one compact executable plan with the following sections:

- **Goal:** where the code is now and where it must end up.
- **Acceptance:** requirements with stable IDs (`R1`) and concrete scenarios (`S1`,
  given/when/then), including error and edge cases where they apply. Reuse IDs already in the run
  file; add new ones after them.
- **Decisions:** the relevant choices and why (`D1`), including the applicable common obligations.
- **Tasks:** ordered, with stable IDs (`T1`), every file each one may change (tests, docs and
  tracked generated files included; this list becomes Apply's edit surface), what it changes,
  which scenarios it satisfies, the existing behavior it must keep working, the task-local checks
  Apply runs for it and what it depends on (`—` when nothing). Keep tests and docs with the behavior
  they prove. Each task must fit one fresh Apply actor. Mark which tasks are independent and write
  disjoint files, so they can run in parallel. Do not add components just to make tasks parallel;
  use sequential work when the simpler solution needs it.
  When dependent tasks exchange a non-obvious interface, name in the task what the producer
  delivers and the consumer expects (names, types or exact source references), so a fresh Apply
  actor need not rediscover earlier decisions; independent tasks need no redundant interface detail.
  For deterministic, locally runnable behavior changes, state the fail-before and pass-after steps
  with exact commands and the observable result expected from each. For non-TDD work (no runnable
  harness, nondeterministic behavior, docs/config only, or a behavior-preserving refactor), state
  the justified exception and the evidence that replaces it.
  For a non-obvious implementation choice, keep the cue brief: in the task description, name the
  chosen approach and the relevant source seam or constraint (for example, the symbol or existing
  pattern to reuse). Leave obvious mechanics to Apply.
- **Checks:** the exact commands Verify must run across the whole change, and which are required.
  Name a costly suite or scenario matrix once here, not in every task, unless a task's own behavior
  can only be shown with it.
Mark a scenario as external only when it can be observed solely outside this workspace (a device,
production, a live third-party service, a person). Keep everything checkable here as a local
scenario.

Before finishing, run a structured self-review of the draft and repair what it finds: (1) acceptance
coverage, with every R/S mapped to a task or check; (2) cross-task interface consistency; and
(3) proportion between plan detail and implementation decisions: repair vague steps and remove
unnecessary code transcription while leaving implementation choices with Apply. Then make a bounded
review of implicit input classes and failure modes relevant to approved behavior: map each retained
risk to a scenario, task or check or record that none were found; record a gap rather than widening
scope when covering a risk would exceed the approved behavior.

If route-changing uncertainty about scope, requirements, architecture, impact or coordination cannot
be resolved confidently on medium, return `blocked`, identify the affected IDs and evidence, stop
dependent Apply work and name the next step on the high route. Do not compensate with a longer
speculative plan.

**High**: consume approved Propose and Spec and produce requirement-linked technical decisions
(`D1`, reusing existing IDs), with applicable test seams, targeted probes and unresolved gates.
Choose a simple local change if it satisfies the requirements. Hand Plan decisions and proof
constraints to independent `mdd-tasks` for decomposition, ownership and check scheduling; do not
duplicate its task breakdown. Flag unresolved material gates before dependent work proceeds.

This phase plans: do not implement the change.

<!-- mdd:include contracts/actor.md -->
