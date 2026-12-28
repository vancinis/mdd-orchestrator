## Shared task graph

For Free, carry forward dependencies and gates, exact ownership (including shared outputs),
preserved behavior, coverage and checks by owner. Serialize conflicts and wait for prerequisites.
The mandatory graph format and batch schedule below are classic only; Free has no actor cap.

Use this guidance when producing the medium Plan or high Tasks execution handoff. The graph is a
Markdown planning artifact, not a runtime scheduler or a change to the approval process.

### Select the work

Choose the minimum necessary implementation set. Each task must serve approved R/S/D coverage or a
concrete prerequisite of such work. Exclude optional work and phase-management activities. Keep
tests, docs, consumers and configuration with the behavior they support; do not split by file type.
One fresh Apply must be able to implement, check and hand off each coherent deliverable. Split only
where coherence, integration or proof burden warrants it, never by arbitrary file or line limits.
Do not add boundaries or intermediate states just to parallelize.

### Order tasks and assign batches

Use one canonical execution table: `Order / ID | Deliverable | Predecessors and reason | Batch |
Status | R/S/D coverage`. List every predecessor by ID and why it must finish first (`—` when
none). Check that every predecessor exists, then walk the dependencies from tasks with no
remaining predecessors. If unfinished tasks remain but none can be selected, report the cycle.
For example, `T2` needs `T9` with no `T9` row is a missing predecessor; `T1` needs `T2` and
`T2` needs `T1` is a cycle. Resolve invalid dependencies before handing off the affected work.

Put predecessors before dependents; keep cards and run-file Plan rows in table order. Assign new
IDs in execution order where possible. IDs are not scheduling priorities: change order or batch
without changing identity, but never renumber or reuse existing task or correction IDs, erase causal
history, or treat a schedule change as approval to expand scope.

On classic, a batch may be a singleton. Parallel batches have at most three Apply actors, disjoint edit
surfaces and no dependencies between their tasks, including indirect dependencies. Dependent
tasks stay sequential even with disjoint files; independent tasks sharing a file must be serialized.
Name the shared path and writer order in the table (as a sequencing reason) and what later writers
must preserve in their cards. Recheck the order for cycles after adding shared-file constraints.
Only dispatch ready tasks: predecessors must be complete and gates cleared. Record
that parallel actors perform no shared-output rewrites; after the batch the coordinator checks
ownership, then runs the combined-change integration check before another batch or Verify.

### Write task cards in table order

- **Purpose and coverage:** approved R/S/D IDs or concrete prerequisite role.
- **Inputs:** run and artifact references, relevant source seams and prerequisite outputs.
- **Dependencies:** predecessor IDs and reasons (or `—`); reference the table instead of repeating it.
- **Exact edit surface:** every file each one may change, including tests, docs and tracked generated
  files. This is Apply's write boundary.
- **Expected change:** the observable deliverable and applicable implementation cue or decision link.
- **Preserve:** existing behavior it must keep working, obligations from earlier writers and tests
  that prove preservation.
- **Local checks:** task-local checks Apply runs, including setup and what they prove.
- **Done and handoff:** observable finish condition, evidence to return and dependent integration.

### Review coverage, gates and checks

Map every applicable requirement, scenario and material decision back to task IDs and proof owners
in a reverse matrix. Qualify scenario IDs by requirement if reused. Separate local, integration and
independent evidence from external proof (only observable outside the workspace); name the external
owner and evidence needed. Call out uncovered items and explain non-applicable ones. Check the
reverse mapping against the reason to exist in each card.

List unresolved gates with affected R/S/D IDs, blocked tasks, safe independent work, needed evidence
and next owner; do not mark gated work ready. Carry forward Plan's probe, success criterion and
fallback when relevant. Return conflicts that need a material decision to the existing approval
process; do not plan around unmet acceptance.

Separate **Apply-local** checks in cards, **Coordinator integration** and batch spot checks, and
**Independent Verify** checks across the whole change. Give exact commands, working directory,
prerequisites (including when shared outputs can be rebuilt) and required status. For a manual
probe, give setup, action and expected evidence. Name costly suites or matrices once in the
whole-change checks, not in every task, unless needed to prove that task. Keep missing or stale
proof visible rather than treating planned checks as results.
