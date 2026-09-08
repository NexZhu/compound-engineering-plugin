---
title: "fix: Preserve terminal-designated assistant results across yield-only turns"
date: 2026-08-30
artifact_contract: ce-unified-plan/v1
artifact_readiness: implementation-ready
execution: code
product_contract_source: ce-plan-bootstrap
target_repository: can1357/oh-my-pi
target_baseline: v18.0.8
---

# Preserve Terminal-Designated Assistant Results Across Yield-Only Turns

## Goal Capsule

- **Objective:** A child agent that produced a complete valid result before a successful yield-only terminal turn completes successfully instead of surfacing `agent() subagent 'task' failed`.
- **Means:** Preserve the exact assistant result turn designated by terminal `useLastTurn` semantics, route schema-bound data-less terminal results to final validation, and clear only terminalization-specific failure state.
- **Authority:** `packages/coding-agent/src/tools/yield.ts` owns terminal yield eligibility; task monitor/assembly owns the designated result candidate; `packages/coding-agent/src/task/executor.ts` owns final classification; `runEvalAgent` consumes the resulting `SingleResult` unchanged.
- **Execution profile:** Focused upstream bug fix against `can1357/oh-my-pi`, using installed tag `v18.0.8` as the incident baseline and reconciling with current `main` before editing.
- **Stop conditions:** No unambiguous terminal-designated assistant result; schema-bound candidate is malformed or invalid; no-schema candidate is empty; or the run has a genuine provider/tool error, caller/runtime/budget/signal abort, stale-yield invalidation, nonblank failure diagnostics, serialization failure, or another independent failure.
- **Tail ownership:** Normal task finalization writes artifacts and returns success. Post-run isolated-change application remains authoritative in `runEvalAgent`. No Compound Engineering workaround, redispatch, or Homebrew Cellar patch.

---

## Product Contract

### Summary

A typed terminal result with no direct data may intentionally use an earlier assistant result. A later yield-only turn currently becomes the session's last assistant message, so salvage capture loses the earlier complete result even though event aggregation may still contain it. The finalizer then prefixes a null-yield warning and preserves a nonzero exit.

The fix will retain the exact assistant result candidate selected by `useLastTurn`, validate and canonically serialize it with the existing output machinery, and promote it only when terminalization-specific missing data is the sole correctable condition.

### Problem Frame

In the incident, the child emitted full canonical JSON, then a synthetic reminder led to a typed terminal `{ type: "result", result: {} }`. The yield tool reported success with `useLastTurn: true`, and the session disposed normally. Because the final assistant message was yield-only, `captureSalvage(session)` saw no result text. Aggregated raw event output retained the earlier JSON but is not a safe long-term result boundary because it can contain multiple assistant chunks or progress prose.

`finalizeSubprocessOutput` entered `hasYield && assembled.missingData`, prefixed `SYSTEM WARNING: Subagent called yield with null data.`, and left a nonzero exit intact. `finalizeRunResult` persisted warning-plus-JSON as a failed artifact, and `runEvalAgent` correctly translated that failed `SingleResult` to the generic Python bridge error.

One baseline question is load-bearing: current source inspection indicates schema-bound terminal `useLastTurn` yields may be rejected in `YieldTool.execute` before finalization. Implementation must first establish the incident's effective schema and trace the exact nonzero-exit transition, then update both the eligibility and finalization layers required by that evidence.

### Requirements

- R1. A successful typed terminal result with missing direct data MAY use the exact assistant result turn designated by `useLastTurn` when no explicit terminal data or completed incremental payload already supplies the result.
- R2. Recovery MUST use the existing deterministic parsing, output-schema validation, canonical serialization, and structured-output construction. It MUST NOT parse a last-looking substring from aggregate output.
- R3. With an effective output schema, the designated result MUST parse and validate before success. Schema-invalid, multiply framed, warning-prefixed, or otherwise ambiguous candidates remain failed.
- R4. Without an output schema, an unambiguous nonempty designated assistant result MAY succeed under existing plain-text fallback semantics. Empty designated text remains failed.
- R5. A recovered success MUST clear only terminalization-specific missing-data state, produce normal canonical output and structured data, omit the null-yield warning, and preserve ordinary completed status.
- R6. Recovery MUST NOT override explicit provider/tool errors, nonblank failure diagnostics, caller/runtime/budget/signal aborts, stale-yield or async-results-after-yield invalidation, serialization failure, or another independent execution failure.
- R7. Internal session termination used to stop a turn after a valid terminal yield is not, by itself, an independent failure. The finalization contract MUST distinguish it from genuine external/runtime abort provenance.
- R8. If recovery is ineligible or validation fails, current warning/failure/artifact-salvage behavior MUST remain available for diagnosis.
- R9. Explicit direct `data: null` rejection MUST remain unchanged. Schema-bound typed `useLastTurn` eligibility MAY be narrowed only enough to pass a missing-data result to final validation.
- R10. Explicit terminal data and completed incremental-section assembly MUST remain authoritative and bypass designated-result recovery.
- R11. Before changing finalization, implementation MUST trace and name the exact state transition that produced the incident's nonzero exit and define an exhaustive promotable-versus-independent-failure classification.
- R12. `runEvalAgent`, `_bridge_call`, `handle: true`, `agent://`, and `history://` public behavior MUST remain unchanged. Corrected successful task results should flow through existing code naturally.
- R13. Post-run `changesApplied === false` or nested patch failure remains authoritative in `runEvalAgent`; it is not executor-finalizer provenance.
- R14. The Homebrew binary under `/opt/homebrew/Cellar` MUST NOT be modified. The fix targets upstream source and tests.

### Acceptance Examples

- AE1. Given a child emits one schema-valid JSON result turn, then a later yield-only turn produces `{ type: "result", result: {} }`, when terminal `useLastTurn` is eligible and no independent failure occurred, then finalization exits 0, emits canonical JSON without a warning prefix, and exposes validated structured data.
- AE2. Given the same terminal pattern with one nonempty designated plain-text result and no schema, when no independent failure occurred, then finalization returns that result successfully.
- AE3. Given a schema-bound designated result that is empty, malformed, warning-prefixed, multiply framed, or schema-invalid, then finalization remains failed and preserves diagnostic artifact content. Given no schema, only an empty or absent designated result fails under the preserved plain-text semantics.
- AE4. Given a valid designated result plus provider/tool error, caller/runtime/budget/signal abort, stale-yield invalidation, or nonblank stderr, then the genuine failure remains authoritative.
- AE5. Given a valid terminal yield whose internal turn-stop marks `doneAborted`, then that internal scheduling signal does not block normal result success.
- AE6. Given explicit result data or assembled incremental sections, then current output assembly behavior is unchanged and no earlier assistant result is substituted.
- AE7. Given explicit direct null yield input, then the existing `data is required when yield indicates success` rejection remains.
- AE8. Given the exact reminder pattern from the incident, when finalization completes, then `runEvalAgent` returns the result rather than throwing a generic subagent failure.
- AE9. Given a genuine failed child with no valid terminal result, then `runEvalAgent` still throws with existing diagnostics and abort-reason mapping.
- AE10. Given recovered success with `handle: true`, then existing artifact retention and `agent://<id>` resolution behavior remains unchanged.
- AE11. Given a recovered child result followed by isolated apply failure, then `runEvalAgent` still rejects the operation under its existing post-run apply policy.

### Scope Boundaries

#### In Scope

- Terminal yield eligibility for schema-bound `useLastTurn` results.
- Exact assistant-result candidate retention across later yield-only turns.
- Terminal result assembly and final classification.
- Focused yield, finalizer, reminder-flow, and eval-bridge regression tests.
- Package changelog entry under the upstream repository's current convention.
- Public documentation only if current docs explicitly describe data-less terminal result semantics.

#### Deferred to Follow-Up Work

- Returning child IDs/details for every genuine bridge failure.
- General artifact adoption or cross-root child recovery.

#### Outside This Plan

- Patching the installed Homebrew Cellar binary.
- Changes to Compound Engineering review payloads or review-loop recovery.
- Treating aggregate `monitor.rawOutput()` or arbitrary nonempty output as a terminal result.
- Relaxing output-schema validation or explicit direct-null yield validation.
- Redesigning `agent://` or `history://` lookup semantics.

---

## Planning Contract

### Key Technical Decisions

- KTD1. **Reconcile eligibility before finalization.** Establish whether the incident had an effective schema and confirm current `YieldTool.execute` behavior. If schema-bound data-less `useLastTurn` is rejected before finalization, narrow that gate so the designated result reaches the existing parser/validator while explicit `data: null` remains rejected.
- KTD2. **Preserve a terminal-designated result, not aggregate output.** Capture the exact assistant result turn that `useLastTurn` refers to before a later yield-only turn replaces the session-level last message. Aggregate `rawOutput()` remains diagnostic/no-yield fallback input, not new terminal authority.
- KTD3. **Reuse validation, not source selection.** The designated result uses the same parser, schema validator, canonical serializer, and structured-output builder as existing fallback completion. It does not reuse aggregate-output selection semantics.
- KTD4. **Define failure provenance before promotion.** Trace the incident's nonzero exit and encode a typed classification: terminal missing data and internal yield turn-stop are promotable after candidate validation; provider/tool errors, caller/runtime/budget/signal aborts, stale-yield invalidation, and nonblank failure diagnostics are authoritative.
- KTD5. **Recover before warning injection.** Warning-prefixing corrupts schema JSON. The finalizer decides candidate eligibility and validation first; only an invalid or ineligible branch receives the current warning.
- KTD6. **Preserve bridge and post-run policy.** A completed `SingleResult` flows through existing eval/Python/handle behavior. Isolated apply failure remains a later `runEvalAgent` decision.
- KTD7. **Use the incident tag as baseline, current upstream as edit target.** Re-read exact symbols and tests on current `main`; adapt file ownership if code moved without weakening the observable contract.

### High-Level Technical Design

```mermaid
stateDiagram-v2
  [*] --> BaselineGate: Trace schema, yield eligibility, exit provenance
  BaselineGate --> AssembleYield: Contract established
  BaselineGate --> [*]: Evidence contradicts proposed path; revise plan

  AssembleYield --> ExplicitResult: Explicit result or complete sections
  AssembleYield --> MissingTerminalData: Successful useLastTurn result has no direct data
  ExplicitResult --> ExistingFinalize

  MissingTerminalData --> IndependentFailure: External/runtime failure provenance
  MissingTerminalData --> DesignatedCandidate: Only terminalization-specific missing data/internal turn-stop
  DesignatedCandidate --> ValidateSchema: Output schema configured
  DesignatedCandidate --> AcceptText: No schema and designated result nonempty
  ValidateSchema --> RecoveredSuccess: Parse and validation pass
  ValidateSchema --> DiagnosticFailure: Invalid or ambiguous
  AcceptText --> RecoveredSuccess
  DesignatedCandidate --> DiagnosticFailure: Result absent or empty

  RecoveredSuccess --> Completed: exit 0, no null warning
  DiagnosticFailure --> Failed: preserve failure/warning/artifact
  IndependentFailure --> Aborted: Existing status is aborted
  IndependentFailure --> Failed: Existing status is failed
  ExistingFinalize --> Completed
```

### Assumptions

- The task monitor can identify or be extended to retain the exact assistant result turn preceding a yield-only terminal action without copying unrelated transcript content.
- Existing output-schema machinery provides the canonical parse/validate/serialize behavior required after candidate selection.
- Current source exposes enough state to distinguish internal yield turn-stop from genuine independent failure, or can accept one narrow typed classification from its existing owner.

### Sequencing

1. Reconcile `v18.0.8`, current `main`, and incident evidence: effective schema, terminal-yield gate, designated result source, and exact nonzero-exit transition.
2. Pin yield eligibility, candidate selection, and provenance classification with focused RED tests.
3. Implement the smallest shared validation/finalization change across the proven owning layers.
4. Prove the real reminder/yield-only sequence through executor integration tests.
5. Prove eval bridge, post-run apply, handle, and artifact behavior; update changelog/docs if applicable.

---

## Implementation Units

### U1. Establish the terminalization contract

- **Goal:** Resolve the baseline facts that decide the owning source files and safe promotion gate before behavior changes.
- **Requirements:** R1-R4, R7, R9, R11; AE1-AE5, AE7.
- **Dependencies:** None.
- **Files:**
  - `packages/coding-agent/src/tools/yield.ts`
  - `packages/coding-agent/src/task/executor.ts`
  - `packages/coding-agent/src/task/yield-assembly.ts`
  - `packages/coding-agent/test/tools/yield.test.ts`
  - `packages/coding-agent/test/task/executor-warnings.test.ts`
- **Approach:**
  1. Confirm the incident's effective output schema from the invocation path and reconcile it with `YieldTool.execute` on both `v18.0.8` and current `main`.
  2. Trace the exact state transition that produced the nonzero exit, including whether `doneAborted` represented internal yield turn-stop or independent failure.
  3. Identify the precise assistant event/message that terminal `useLastTurn` designates, and verify aggregate `rawOutput()` can contain additional content.
  4. Write an exhaustive classification table in code/test terminology: eligible terminalization state versus authoritative failure states.
  5. Add RED tests for schema-bound terminal eligibility, explicit direct-null rejection, internal turn-stop success, and genuine failure preservation.
- **Stop condition:** If the evidence shows the incident did not exercise this path or there is no deterministic designated-result boundary, revise the architecture before editing finalization.
- **Verification:** The implementation owner can name the exact source state cleared on recovery and every state that remains authoritative.

### U2. Preserve and validate the designated assistant result

- **Goal:** Carry the exact terminal-designated assistant result through a later yield-only turn and finalize it using existing validation machinery.
- **Requirements:** R1-R12; AE1-AE10.
- **Dependencies:** U1.
- **Files:**
  - `packages/coding-agent/src/tools/yield.ts`
  - `packages/coding-agent/src/task/executor.ts`
  - `packages/coding-agent/src/task/yield-assembly.ts` only if assembly needs an explicit designated-candidate field.
  - `packages/coding-agent/test/tools/yield.test.ts`
  - `packages/coding-agent/test/task/executor-warnings.test.ts`
- **Approach:**
  1. Narrow schema-bound terminal `useLastTurn` rejection only as established by U1; keep explicit `data: null` rejection unchanged.
  2. Retain the exact designated assistant result before the yield-only turn can replace session-level salvage.
  3. Route that candidate through the existing parser, schema validator, canonical serializer, and structured-output builder.
  4. Gate success on U1's typed provenance classification. Internal yield turn-stop may clear; independent failure states may not.
  5. Recover before adding `SUBAGENT_WARNING_NULL_YIELD`; preserve the existing diagnostic branch when candidate selection or validation fails.
  6. Keep explicit terminal data and incremental sections authoritative.
- **Test scenarios:**
  - Schema-valid designated JSON -> canonical output, structured data, exit 0, no warning.
  - Nonempty no-schema designated text -> that exact text succeeds.
  - Schema-invalid, warning-prefixed, multiply framed, empty, or absent designated result -> current failure diagnostics.
  - Internal yield `doneAborted` plus valid candidate -> completed.
  - Provider/tool error, external abort, runtime/budget limit, signal abort, stale-yield invalidation, or nonblank stderr plus valid-looking candidate -> failure/aborted state preserved.
  - Explicit result and incremental-section precedence unchanged.
  - Explicit direct `data: null` remains rejected.
- **Verification:** Direct yield/finalizer tests prove one exact result candidate is selected and only terminalization-specific state is cleared.

### U3. Reproduce the reminder/yield-only child sequence

- **Goal:** Prove the exact event ordering that caused the incident now returns the earlier designated result without accepting aggregate progress output.
- **Requirements:** R1-R8, R10-R12; AE1-AE6, AE8-AE9.
- **Dependencies:** U2.
- **Files:**
  - `packages/coding-agent/test/task/executor-subagent-reminders.test.ts`
- **Approach:**
  1. Add a sequence with a complete assistant result, synthetic idle reminder, then a yield-only assistant turn with successful `useLastTurn` terminal metadata.
  2. Keep session-level final assistant salvage empty while the explicit designated candidate retains the earlier result.
  3. Include earlier progress text in one fixture to prove aggregate raw output is not substituted for the designated result.
  4. Assert completed status, canonical result, and absence of the null-yield warning.
  5. Add paired negative cases with no designated candidate and schema-invalid candidate.
- **Verification:** The integration fixture proves result selection follows terminal semantics rather than `getLastAssistantMessage()` or aggregate `rawOutput()`.

### U4. Verify eval bridge, post-run policy, and artifacts

- **Goal:** Confirm corrected successful finalization flows through `runEvalAgent`, while genuine failures, isolated apply policy, handles, and URLs remain unchanged.
- **Requirements:** R8-R14; AE8-AE11.
- **Dependencies:** U2-U3.
- **Files:**
  - `packages/coding-agent/test/eval/agent-bridge-policy.test.ts`
  - `packages/coding-agent/CHANGELOG.md`
  - `docs/tools/eval.md` only if current public text documents terminal yield fallback.
- **Approach:**
  1. Extend bridge-policy coverage so a recovered completed `SingleResult` returns rather than throwing.
  2. Retain genuine nonzero, provider/tool error, external abort, and blank-stderr abort-reason cases.
  3. Verify post-run `changesApplied === false` still rejects an otherwise completed child result.
  4. Verify `handle: true` retains current child artifact registration and `agent://` resolution on success.
  5. Leave `_bridge_call`, tool bridge envelopes, and URL registries unchanged.
  6. Add a concise changelog entry; update docs only if a documented claim changes.
- **Verification:** Focused bridge tests pass; no modifications occur under `/opt/homebrew/Cellar`.

---

## Verification Contract

| Check | Applies to | Expected outcome |
|---|---|---|
| Yield tool focused tests | U1-U2 | Schema-bound `useLastTurn` reaches validation; explicit direct null remains rejected |
| Executor finalizer focused tests | U1-U2 | Exact designated schema/text result recovers; independent failures stay authoritative |
| Reminder integration tests | U3 | Earlier result survives later yield-only turn; aggregate progress text is not substituted |
| Eval bridge policy tests | U4 | Recovered result returns; genuine failure and isolated apply rejection remain |
| Coding-agent package test script | Final change | Package contracts pass with no lifecycle or URL regression |
| Reproduction smoke path | Final change | A real/equivalent eval child emitting result then yield-only terminal returns through Python `agent()` without generic failure |
| Diff audit | Final change | No Homebrew Cellar, CE review, Python bridge, or internal URL changes |

---

## Risks & Dependencies

- **Ingress gate mismatch:** Schema-bound `useLastTurn` may currently fail before finalization. Mitigation: U1 proves and updates the actual owning gate before executor work.
- **Unknown nonzero provenance:** The incident's exit transition is not yet named. Mitigation: U1 is a hard design gate and defines the exhaustive classification before promotion logic.
- **Aggregate-output ambiguity:** Raw event output may concatenate progress and result turns. Mitigation: preserve an exact terminal-designated assistant result; use aggregate output only for existing diagnostics/no-yield semantics.
- **Internal versus external abort:** `doneAborted` may be a normal yield turn-stop. Mitigation: encode typed provenance and test internal completion separately from caller/runtime/signal aborts.
- **Warning corruption:** Prefixing the warning before validation makes schema JSON invalid. Mitigation: decide recovery first; warning only on the failed branch.
- **Current-main drift:** Upstream may have changed since `v18.0.8`. Mitigation: U1 re-reads exact symbols and tests on current `main` and adapts ownership without weakening the contract.
- **Lifecycle regression:** Success promotion may affect artifact status/retention. Mitigation: keep final artifact writing and handle registration unchanged; test bridge and handle behavior.

---

## Sources & Research

- `can1357/oh-my-pi` release tag `v18.0.8`
- `packages/coding-agent/src/tools/yield.ts`
- `packages/coding-agent/src/task/executor.ts`
- `packages/coding-agent/src/task/yield-assembly.ts`
- `packages/coding-agent/src/eval/agent-bridge.ts`
- `packages/coding-agent/src/eval/py/tool-bridge.ts`
- `packages/coding-agent/src/eval/py/prelude.py`
- `packages/coding-agent/test/tools/yield.test.ts`
- `packages/coding-agent/test/task/executor-warnings.test.ts`
- `packages/coding-agent/test/task/executor-subagent-reminders.test.ts`
- `packages/coding-agent/test/eval/agent-bridge-policy.test.ts`
- Incident runner transcript and artifact for `CanonicalRetry116`
- Installed binary provenance: Homebrew `omp` `18.0.8`, sourced from `can1357/oh-my-pi` release assets

---

## Definition of Done

- The incident's effective schema, yield-tool eligibility, designated assistant result boundary, and nonzero-exit provenance are traced and recorded in tests before finalization changes.
- A successful data-less typed terminal result can use one exact terminal-designated schema-valid JSON result or one nonempty no-schema result.
- Aggregate assistant output is not promoted as the terminal result when it contains progress or multiple turns.
- Schema-bound recovery emits canonical structured output with no warning prefix and exit code 0.
- Only terminalization-specific missing data and internal yield turn-stop may clear; every independent provider/tool/runtime/budget/caller/signal/stale-yield failure remains authoritative.
- Empty/absent no-schema result and malformed, ambiguous, warning-prefixed, or schema-invalid schema-bound results remain failed with useful diagnostics.
- Explicit terminal data, incremental assembly, and explicit direct-null rejection remain unchanged.
- The exact reminder/yield-only regression is covered at executor integration level.
- `runEvalAgent` returns recovered success and still rejects genuine failures and post-run isolated apply failure; handle and URL behavior remains unchanged.
- Focused tests, package tests, and a behavioral smoke reproduction pass against upstream source.
- Changelog/docs reflect corrected behavior where required by upstream convention.
- No installed Homebrew files, Compound Engineering files, or unrelated bridge/URL surfaces are modified.
