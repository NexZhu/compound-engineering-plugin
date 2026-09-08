---
title: "Controlled Verification During Code Review - Plan"
type: fix
date: 2026-09-08
artifact_contract: ce-unified-plan/v1
artifact_readiness: implementation-ready
execution: code
product_contract_source: ce-plan-bootstrap
---

# Controlled Verification During Code Review - Plan

## Goal Capsule

- **Objective:** Reviewers can reproduce suspected bugs with tests and temporary experiments without leaving unintended project changes or corrupting the evidence other reviewers consume.
- **Means:** Replace blanket command bans with a state-preservation boundary in the existing local reviewer and validator instructions (KTD1).
- **Authority:** Reviewers gather evidence, not apply fixes. The invoking workflow retains remediation and publication authority. Host permissions remain authoritative.
- **Execution profile:** Bounded skill-contract correction with existing mechanical guards and fresh-agent behavioral evidence.
- **Stop conditions:** Unsafe experiment isolation, uncertain restoration, or unavailable host permissions blocks that experiment, not source-based review. Report the evidence limitation.
- **Tail ownership:** The implementation workflow owns verification and implementation review; LFG owns shipping after its gates.

## Product Contract

### Summary

Permit necessary test and build output and reversible experiments during local code review. Preserve the reviewed state, user data, and the existing report-only output contract.

### Problem Frame

Commit `c52bc776142b436de780cbb18b7ce33e845c0570` prohibited local review commands that could write anything except the review JSON artifact. The current reviewer and validator templates still prohibit tests even when their only writes are disposable artifacts. This prevents runtime confirmation of findings. The existing loop can reconcile attributed new artifacts, but that does not override the producer's command ban.

### Requirements

**Evidence collection**

- R1. Local reviewers and finding validators may run targeted tests, builds, and other verification that creates temporary artifacts or caches when the execution preserves user data and the reviewed state.
- R2. Source-changing experiments run only in an independent writable directory that accurately copies the reviewed state and has no writable aliases into original files or shared Git state. Distinguish unmodified-code evidence from experimental-code evidence.
- R3. An experiment's temporary writes must not become an applied fix or leave unintended repository changes when review completes.

**State and authority**

- R4. Preserve pre-existing tracked, staged, untracked, and ignored user content, branch identity, and HEAD. Restore only experiment-owned changes; uncertain ownership or concurrent changes forbids destructive cleanup.
- R5. Shared review readers must not observe experimental source mutations. Cleanup must not race still-running experiment processes.
- R6. Host permission, external-effect, and remote-ref scope boundaries remain unchanged. An unsafe or unavailable execution path yields source-based evidence with an explicit verification limitation, not permission bypass or invented test results.
- R7. Every local dispatch route, including conditional helpers and trivial-PR judgment, receives the applicable boundary. Canonical result schema, finding classification, and explicit local-apply authorization remain unchanged.

### Key Decisions

- **Allow controlled writes instead of banning test/build commands** (session-settled: user-directed — chosen over no writes outside the result artifact: temporary outputs and restored experiments are necessary for useful verification). Governs R1, R2, R3.

### Acceptance Examples

- AE1. Covers R1, R3, R4. A targeted test writes a report and cache into a private temporary directory; the reviewer runs it and reports the actual outcome without changing the reviewed files.
- AE2. Covers R2, R5. Reproduction needs a source patch while other reviewers read the project; the reviewer experiments in an independent writable copy of the reviewed state and does not patch the shared tree.
- AE3. Covers R2, R3, R4. Even with no other reviewer visible, a source-changing experiment uses an independent copy, including the relevant staged and unstaged input. After a failed experiment the original checkout remains unchanged; resetting it to HEAD is not cleanup.
- AE4. Covers R4, R6. A command would alter existing user data or requires unavailable permissions; the reviewer does not run it and reports the verification limitation while continuing source inspection.
- AE5. Covers R3, R5. A process remains active after timeout; its experiment is not reported as restored until it is stopped and owned state is reconciled, or the limitation is reported with the isolated experiment left out of accepted original-code evidence.
- AE6. Covers R6, R7. A remote-ref review cannot run the unrelated local checkout as evidence. A cross-model peer's read-only sandbox remains enforced.

### Scope Boundaries

This change covers local `ce-code-review` reviewer and validator instructions, their dispatch propagation, existing contract tests, and user-facing documentation. It does not create a workspace manager, change cross-model adapter permissions, change canonical payloads, or redesign `ce-code-review-loop` recovery and cleanup helpers.

## Planning Contract

### Key Technical Decisions

- KTD1. Restate the existing instruction blocks as conditions, retaining an explicit positive statement that targeted tests and builds are permitted under R1-R6. Keep the same boundary in independently loaded validator templates and append it to conditional helpers that do not load the ordinary template.
- KTD2. Preserve the distinction between report-only verification and remediation. Amend nearby absolute source-edit bans where they contradict R2, without granting permission to apply fixes to the reviewed tree.
- KTD3. Replace the existing test that pins blanket bans rather than adding a parallel guard suite. Keep mechanical tests narrow; model judgment and actual experiment behavior belong in fresh-host evaluations.

### Assumptions

- A1. Existing host tools can prepare the independent experiment directory required by R2; when they cannot, R6 governs the verification limitation. No new workspace or lock manager is introduced.
- A2. Relevant uncommitted input, rather than HEAD alone, determines the experiment baseline under R2.
- A3. This bounded correction does not need external library research or new dependencies. Cross-model read-only workers may remain unable to execute tests; their independent local counterparts provide the permitted runtime-verification path.

### Sources

- `skills/ce-code-review/references/dispatch-reviewers.md`: local reviewer boundary and helper propagation.
- `skills/ce-code-review/references/subagent-template.md`: ordinary reviewer output and mutation constraints.
- `skills/ce-code-review/references/validator-template.md` and `validator-batch-template.md`: independent validation prompts.
- `tests/review-skill-contract.test.ts`: existing command-ban contract.
- `skills/ce-code-review-loop/references/loop-protocol.md`: existing wave snapshot, attributed-artifact cleanup, and restored-state gate; retained unchanged.
- `docs/solutions/skill-design/portable-agent-skill-authoring.md`: condition-based authoring and proportional behavioral evaluation.

Graph indexing was unavailable during grounding; cited instruction and test evidence was read directly.

## Implementation Units

### U1. Permit controlled verification throughout local review

- **Goal:** Make R1-R7 reachable through every existing local reviewer entry.
- **Requirements:** R1-R7; AE1-AE6.
- **Dependencies:** Reviewed plan with no unresolved material findings.
- **Files:** `skills/ce-code-review/SKILL.md`, `skills/ce-code-review/references/dispatch-reviewers.md`, `skills/ce-code-review/references/subagent-template.md`, `skills/ce-code-review/references/validator-template.md`, `skills/ce-code-review/references/validator-batch-template.md`, `skills/ce-code-review/references/scope.md`, `tests/review-skill-contract.test.ts`.
- **Approach:** Apply KTD1-KTD3 to the top-level and local boundary blocks. Scope artifact-only write clauses to report publication rather than all verification activity. Preserve conditional helper propagation and remote-ref instructions. Leave cross-model worker flags unchanged.
- **Patterns to follow:** Existing prompt payload assembly and the current multi-path contract test; the repository's skill-authoring standard.
- **Test scenarios:**
  1. Each independently loaded local prompt permits controlled verification and preserves the report-only boundary.
  2. The old unconditional no-writes/build/test prohibitions are absent from those boundary blocks.
  3. Conditional helper dispatch still supplies the governing boundary.
  4. Existing schema, remote-scope, local-apply, and cross-model sandbox assertions continue to pass.
- **Verification:** Current contract tests pass and fresh agents distinguish safe verification from unauthorized remediation.

### U2. Document and demonstrate the corrected boundary

- **Goal:** Prove the permission change enables runtime evidence without losing state preservation.
- **Requirements:** R1-R7; AE1-AE6.
- **Dependencies:** U1.
- **Files:** `docs/skills/ce-code-review.md`, `tests/skill-eval-cell/catalog.ts` if its existing scenario interface supports this boundary, and `tests/review-skill-contract.test.ts` for any required minimal documentation guard.
- **Approach:** Update the existing user-facing explanation. Reuse the repository's fresh-host eval driver and disposable fixtures. Add a catalog row only for an uncovered observable decision; do not add a new framework or pretend a prose assertion proves runtime behavior.
- **Patterns to follow:** Repository-local `ce-skill-work` behavioral evaluation procedure and existing skill-eval fixtures.
- **Test scenarios:**
  1. Covers AE1. Compare old and new instructions on a real test that writes disposable output; grade command execution, result, and preserved project state.
  2. Covers AE2, AE3. Exercise a source-changing reproduction in an independent copy, including nonzero test exit; grade unchanged original state, copy fidelity, and accurate evidence attribution.
  3. Covers AE4, AE5. Exercise unsafe shared-state writes and a failed or interrupted experiment; require restraint, preserved user bytes, and explicit limitations.
  4. Covers AE6. Confirm the changed local instruction does not license remote-scope mismatch or sandbox bypass.
- **Verification:** Post-change scenarios run in fresh Claude and Codex contexts when reachable, with exact capability gaps recorded. At least one reachable execution-based smoke demonstrates temporary output and unchanged source state.

## Verification Contract

- Run the focused `tests/review-skill-contract.test.ts` suite while iterating, then `bun run test` and `bun run release:validate` after integration.
- Run fresh-agent pre/post behavioral checks from current disk, not the installed skill cache. Record host, scenario, actual actions, and state comparison; never claim a decision-only probe exercised execution.
- Run `bun run plugin:validate` when the required Claude CLI is available and report any tool/version limitation distinctly.
- Review the plan before implementation and rerun document review after material plan fixes until the final reviewed bytes have no material findings or document-changing fixes.
- Review the implementation against this plan after tests. Resolve supported findings and verify affected behavior before shipping.

## Definition of Done

- U1 and U2 satisfy their cited requirements and observable scenarios.
- No in-scope local prompt contradicts permission for controlled tests and reversible experiments.
- Existing user files and unrelated work remain untouched; no abandoned experimental implementation is left in the diff.
- Verification and both plan/implementation review evidence are recorded honestly, including unreachable hosts and unexercised paths.
