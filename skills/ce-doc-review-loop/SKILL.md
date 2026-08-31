---
name: ce-doc-review-loop
description: Converge a document through bounded, evidence-gated review waves. Use for multi-contract documents, repeated review rounds that produce adjacent findings, or stale zero-finding evidence. Use `ce-doc-review` directly for a first review of a single-contract document unless findings reveal cross-contract impact.
argument-hint: "[mode:non-interactive] [max-work-units:N] <path/to/document.md>"
---

# Document Review Loop

Converge cross-cutting documents faster by preparing coverage once, remediating findings by contract family, and reserving whole-document review for stable evidence gates.

**Result:** the product document at a fingerprint whose fresh full-document `ce-doc-review` gate returns zero material findings and zero document-changing fixes, plus one convergence envelope. **Next consumer:** the user or the caller that requested the review. **Done:** the success envelope, or `Non-converged` with every envelope field populated, including the blocking reason.

**REQUIRED SUB-SKILL:** Invoke `ce-doc-review` through the host's normal skill-invocation mechanism for every review wave. Do not copy, paraphrase, or reimplement its persona selection, dispatch, synthesis, classifications, auto-fix rules, interaction model, or cross-model behavior.

## Input and Mode

- Require one readable document path. Missing path: ask in interactive mode; in non-interactive mode return the `Non-converged` envelope with `input: missing_document_path`, `loop_protocol: not_run`, and `ce-doc-review: not_run`.
- `mode:non-interactive` suppresses all loop-owned questions without lowering evidence or coverage standards. A decision that requires user judgment remains a blocker and produces `Non-converged`; non-interactive mode does not promise convergence for decision-bearing documents.
- Optional `max-work-units:N` sets a circuit breaker. Default: `16`. `N` must be an integer of 2 or greater, with no upper bound; invalid values fail clearly before Wave 0 and return the `Non-converged` envelope with `input: invalid_max_work_units`, `loop_protocol: not_run`, and `ce-doc-review: not_run`.
- Strip `max-work-units:N` and the caller's document path before invoking `ce-doc-review`; always pass `mode:non-interactive` plus the internal `artifact:none` flag and the disposable snapshot path. `artifact:none` is the canonical sub-skill's caller-owned-snapshot flag: every loop snapshot remains artifact-ineligible even when a configured snapshot base happens to sit under a repository's `<root>/plans/`.
- Review markdown documents only. For HTML or another format, return the `Non-converged` envelope with `input: unsupported_document_format`, `loop_protocol: not_run`, and `ce-doc-review: not_run`.
- Before Wave 0, ask once whether this invocation may hand a converged result to a **dedicated publishing workflow** for push or pull-request creation. This is the startup **publication authority** gate. Default to `local-only` when the user declines, the question cannot be asked, or `mode:non-interactive` is active without explicit publication authority in the original invocation. Record the answer for the invocation; never ask again at completion.

## Workflow

Resolve `references/loop-protocol.md` and `scripts/loop-state.mjs` relative to the directory containing this `SKILL.md`, then read and execute the protocol in order. Use the bundled helper only for labeled fingerprinting, atomic wave validation, fresh run initialization, physical-target resolution, and guarded same-directory commit. If the protocol or helper is unavailable, return `Non-converged` with the observed reason. Invoke canonical `ce-doc-review` through one protocol-qualified route: prefer a direct callable skill mechanism; otherwise use one host-native child or isolated runner that loads and invokes the discovered canonical skill. The runner is an invocation adapter, not a substitute. Never use a generic task, copied prompt, inline persona pass, or reconstructed review. If no route qualifies before dispatch, return `ce-doc-review: skill_unreachable`; if command parsing or slash/dollar invocation fails, return `ce-doc-review: invocation_adapter_error`. Once dispatch may have started, never retry or switch routes. Runtime, timeout, transport, truncation, framing, or actual-invocation mismatch is `ce-doc-review: invocation_execution_failure`. Slash or dollar syntax appears only in the copyable user handoff.

1. **Wave 0:** initialize a secure fresh run with the helper, freeze the raw Markdown bytes, and record the helper's SHA-256 plus resolved physical target identity (`realpath`, `dev`, and `ino`). Inventory normative statements and cross-references, classify the document as single-contract only when all items share one authority, lifecycle, and proof boundary, and otherwise classify it as multi-contract. Always prepare the Contract Matrix, mapping every normative statement, explicit requirement, contract, cross-reference, and proof obligation to a cell; unmapped items are blockers. Treat the canonical `ce-doc-review` caller receipt's selected in-process roster as the authoritative selection output; do not reconstruct or reimplement persona selection. For a multi-contract document, also prepare the Change-Impact Graph, stable vertical slices, and proof obligations. For a single-contract document, add those structures only when inventory or findings reveal cross-contract edges, adjacent transitions, runtime proof needs, or connected remediation.
2. **Pass 1:** materialize the frozen raw bytes in the helper-returned disposable snapshot directory, then execute the protocol's single-route canonical invocation: exactly `ce-doc-review mode:non-interactive artifact:none <snapshot-path>`. Define `reviewed_fingerprint` as SHA-256 of those frozen bytes and `result_fingerprint` as SHA-256 after canonical fixes. Require the producer-owned receipt fields, validate reviewer outcomes and fix attribution, derive the exact diff, then use one labeled helper operation to validate the product, snapshot, and both receipt fingerprints without relying on parallel-result order. A first mismatch is a validation anomaly; one fresh labeled recheck must reproduce it before classifying `concurrent_change` or `integrity_failure`, and the canonical review itself is never retried. Once a route may have dispatched, never retry or switch routes; a runtime, timeout, transport, or malformed-response failure is `invocation_execution_failure`.
3. **Pass 2:** group only findings whose quoted evidence and section/title identity still match the validated result snapshot; stale pre-fix findings must be revalidated before remediation. For each defect family, stage evidence-supported mechanical changes in the disposable snapshot directory, record the complete before/after diff, then run a fresh labeled `fingerprint` on the exact remediated snapshot. The first remediation commit uses the successful wave validation's product identity; after every successful loop-owned commit, run `resolve-target` and promote its new product fingerprint, realpath, device, and inode as the expectation for the next family. Never reuse the pre-remediation canonical result fingerprint for changed staged bytes or an earlier product identity after commit. A `concurrent_change` result is a failed cycle: delete staged bytes, preserve the product unchanged, and never retry from a stale expectation. Commit only after the staged result accounts for every byte change and preserves product behavior, scope, priority, and settled decisions. Any diff that changes one of those requires user resolution. Close the resulting Remediation Neighborhood and refresh all coverage artifacts at the new fingerprint.
4. **Subsequent waves:** use focused evidence checks to close affected slices and graph-connected neighbors, then invoke the canonical full-document `ce-doc-review` gate on a new disposable snapshot; the canonical sub-skill has no slice-scoped invocation contract, so never claim a partial invocation was a canonical wave.
5. **Final gate:** run the Final Convergence Gate in `references/loop-protocol.md`. It normally needs a fresh full-document disposable-snapshot review; a Pass 1 wave that applied no fixes already examined the final bytes and may serve as the gate itself. Any result fingerprint other than the unchanged final fingerprint starts a remediation cycle and requires another final review.

## Interaction Rules

- Observe and record `safe_auto` changes already applied by `ce-doc-review`; never apply them a second time.
- Interactive loop: use the platform's blocking-question capability for unresolved `gated_auto`, `manual`, or product decisions. If unavailable, present bounded numbered choices in chat and wait. If the runtime cannot pause for input, preserve the decision as a blocker and return `Non-converged`.
- Non-interactive loop: do not guess. Keep unresolved decisions as blockers and return `Non-converged`.
- A user may explicitly accept a bounded residual only when it names the affected contract or proof, impact boundary, owner, expiry or review trigger, and fail-closed behavior. Record it durably in the Contract Matrix and run ledger, bind it to the current fingerprint, and state which specific matrix cell, graph edge, or proof obligation it satisfies. Reviewers listed by the canonical receipt in `required_reviewers` must complete; failures, timeouts, malformed returns, and missing caller-receipt fields are non-waivable coverage blockers. Optional reviewers remain report-only unless `ce-doc-review` marks them required.
- This loop itself must **never push** and must **never create or update a pull request**. Without affirmative startup confirmation, finish local-only and report the product path and evidence. With affirmative startup confirmation, a successful convergence result may be handed to a dedicated publishing workflow; that workflow, not this loop, owns any push or PR action.

## Circuit Breaker

Do not optimize for a round number. The work-unit limit prevents an accidental infinite loop; it does not turn incomplete evidence into success. One work unit is either one global `ce-doc-review` wave or one defect-family remediation cycle. A wave or cycle discarded on validation mismatch still consumes its unit. Check the remaining budget before starting either unit. A final gate that completes successfully as the last permitted unit may emit the success envelope; exhaustion produces `Non-converged` only when no successful final gate has completed.

When `max-work-units` is exhausted without a successful final gate, stop and report:

```text
Non-converged
Document: <path or none-supplied>
Input: <valid, missing_document_path, invalid_max_work_units, or unsupported_document_format>
Final reviewed fingerprint: <fingerprint, unavailable when no hashing command could run, or not_reached when the run ended before any fingerprint was taken>
Completed work units: <N global waves + remediation cycles>
Open contract cells: <list>
Unreviewed remediation neighborhoods: <list>
Reviewer coverage gaps: <list>
loop_protocol: <available, unavailable + reason, or not_run>
ce-doc-review: <complete, degraded, failed, integrity_failure, skill_unreachable, invocation_adapter_error, invocation_execution_failure, or not_run>
Unresolved decisions: <list>
Next bounded wave: <slice + graph-connected neighbors + required ce-doc-review gate; the copyable ce-doc-review handoff when the skill is unreachable or the invocation adapter fails; or the corrected invocation when Input is not valid or loop_protocol is not available>
```

## Completion Output

On success:

```text
Review loop converged
Document: <path>
Review waves: <N>
Defect families remediated: <N>
Final snapshot: unchanged after review
Final ce-doc-review: zero material findings, zero document-changing fixes
Coverage: complete for applicable reviewers and proof obligations
Accepted residuals: <none or list>
```

On failure, use the `Non-converged` envelope. Never describe a timed-out reviewer, post-review edit, open matrix cell, or unresolved manual decision as convergence.

## Common Mistakes

| Mistake | Correct response |
|---|---|
| Keep running whole-document review after every small edit | Close the changed Remediation Neighborhood first |
| Treat one zero-finding pass as completion | Verify it reviewed the final unchanged snapshot with complete reviewer coverage |
| Copy `ce-doc-review` internals into this skill | Invoke the canonical sub-skill |
| Apply manual/security/product decisions automatically for speed | Ask interactively or remain non-converged |
| Treat `max-work-units` as a quality threshold | Use it only as a circuit breaker |
| Count fixes or declining severity as evidence | Close matrix cells, graph edges, proof obligations, and final-snapshot coverage |

## Red Flags

- “One more global review should be enough.”
- “The document changed only a little after the zero-finding pass.”
- “The failed reviewer probably would have agreed.”
- “The plan is detailed, so preparation is redundant.”
- “We hit the work-unit limit, so call it done.”

All mean: stop, inspect the contract coverage and snapshot validity, and return `Non-converged` unless the final gate actually passes.
