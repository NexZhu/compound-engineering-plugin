---
title: Dual-parent merge review for 97dc420
date: 2026-08-25
document_type: review-report
reviewed_commit: 97dc42067f601d9d80e5891dcff2b01629b8e3fd
parents:
  - 32c7de662954419ad2daa01530894d811ea59796
  - 5c148e16d13ee98f44d542fe59ef99e7ccc21762
repair_branch: fix/merge-review-contracts
review_round: 3
review_status: repaired-with-validation-limitations
---

# Dual-parent Merge Review for `97dc420`

## Scope

This report reviews merge commit `97dc42067f601d9d80e5891dcff2b01629b8e3fd` against both parents:

- Local parent: `32c7de662954419ad2daa01530894d811ea59796`
- Upstream parent: `5c148e16d13ee98f44d542fe59ef99e7ccc21762`

The review focused on conflict-resolved review surfaces and their producer/consumer contracts:

- Phase-loaded `ce-code-review` architecture
- `ce-code-review-loop` and `ce-doc-review-loop`
- Cross-model routing, model/effort receipts, and provider identity
- Productive-timeout and exact-529 retry ownership
- Canonical review receipts and reviewer rosters
- Remote PR scope identity
- Documentation, scripts, tests, and downstream consumers

The review was report-only. Repairs were subsequently applied on branch `fix/merge-review-contracts`; they have not been committed or pushed at the time of this report.

## Method

The review combined:

1. Dual-parent comparison of the merge result against each parent.
2. `ce-doc-review` lenses for coherence, feasibility, scope, and adversarial document-contract analysis.
3. `ce-code-review` lenses for correctness, testing, maintainability, agent-native behavior, reliability, and adversarial failure scenarios.
4. Direct reproduction of high-confidence findings through targeted commands and contract tests.
5. Repair verification through focused suites, the complete cross-model route suite, release validation, and an attempted fresh-agent behavior eval.

The review distinguished three provenance classes:

- **Merge regression:** behavior present in a parent was lost while resolving or restructuring the merge.
- **Cross-parent integration conflict:** two independently introduced mechanisms became incompatible only when combined.
- **Pre-existing parent defect:** a defect already existed in one parent and was retained by the merge.

## Findings and provenance

### Merge regressions

#### Immutable remote PR scope was disconnected

The local parent established remote PR scope from immutable `baseRefOid` and `headRefOid` values through `scripts/pr-scope.mjs`, verified both commits, and computed their merge base before reviewer dispatch.

The merge retained the helper and receipt language but moved Stage 1 into `references/scope.md` without reconnecting the helper invocation. The resulting phase-loaded path fetched mutable branch names and could not satisfy the retained receipt contract in `references/finish-review.md`.

**Repair:** `references/scope.md` now fetches both OIDs, invokes `pr-scope.mjs` once through a flatten-safe argv command, consumes its JSON fields, and fails before dispatch rather than falling back to mutable names, checkout contents, or diff-only inspection.

### Cross-parent integration conflicts

#### Post-dispatch failure dropped the canonical receipt

The upstream collection-failure branch emitted only `{"status":"failed","reason":"..."}`. The local receipt and loop contracts require every completion after dispatch begins to retain `review_receipt`.

**Repair:** post-dispatch collection failure now terminalizes the selected roster and emits a canonical failed receipt validated by `review-receipt.mjs`. The minimal response remains valid only before dispatch begins.

#### Recovery reviewers could not satisfy the frozen roster

The cross-model recovery path could replace a failed external peer or restore a local adversarial reviewer after Stage 3d, while the receipt validator required top-level reviewers and all terminal outcomes to materialize exactly from `selected_reviewers`.

**Repair:** a started peer remains selected and optional even when it fails. A local `adversarial-reviewer` restored after a no-review outcome is added as selected and required before dispatch. A narrowed retry retains the original peer identity and adds no reviewer. The workflow no longer changes to another external recipient after a peer job starts.

#### Productive-timeout retry blocked its own exact-529 recovery

The local productive-timeout mechanism claimed the retry inside `attempt_route`. The upstream exact-529 mechanism also re-entered `attempt_route`. During a narrowed retry, the first provider call claimed the retry; a subsequent exact 529 then encountered the existing claim and failed without contacting the provider again.

**Repair:** productive-scope retry validation and claiming now occur once per worker invocation, outside the per-provider attempt. The internal exact-529 re-attempt can therefore run without creating a second productive-scope retry.

#### Timeout output could trigger an unchanged-scope overload retry

Provider-overload classification and timeout classification were independent. A timed-out peer whose log contained an exact 529 could be treated as an ordinary overload and retried with unchanged scope, bypassing the host-owned narrowing contract.

**Repair:** the in-worker overload retry is eligible only after an ordinary execution failure or a completed provider envelope. Idle, hard, and productive-scope timeouts do not enter that branch.

#### Loop context scripts conflicted with the upstream removal policy

The local parent added `scripts/context.mjs` and setup fences to both review loops. The upstream parent added a corpus-wide convention test requiring the retired shared context workaround to be absent from every shipped skill.

**Repair:** the two loop setup fences and their duplicated `context.mjs` files were removed. The canonical skill invocation and fail-closed loop contracts remain in the loop bodies.

#### Test scope and fixture behavior became self-contradictory

The merged route test helper automatically generated a valid scope for tests that omitted `CROSS_MODEL_SCOPE_FILE`, which made the missing-scope test stop testing a missing scope. Two path-exclusion tests also mutated one shared fixture without restoring it.

**Repair:** the runner helper has an explicit `autoScope` control for missing-scope tests, and mutating fixture tests restore `unselected.md` after their assertions.

### Pre-existing defects retained from the local parent

#### Route receipt accepted overrides that live dispatch rejected

The local parent introduced `--emit-route-receipt` without calling the model and effort validators used by `--emit-adapter` and live dispatch. A host could announce and persist a tuple that the worker would later reject before egress.

**Repair:** route-receipt emission now validates model and effort overrides and exits nonzero without emitting JSON when the tuple is incompatible.

#### Document review receipt omitted `required_reviewers`

The local `ce-doc-review-loop` already treated missing `required_reviewers` as a non-waivable integrity failure, but the local `ce-doc-review` producer emitted only selected, completed, and failed reviewer fields.

**Repair:** the non-interactive document-review receipt now includes producer-owned `required_reviewers`. Selected in-process reviewers are required; started cross-model reviewers remain optional unless the producer explicitly changes their classification.

## Files changed by the repair

- `docs/skills/ce-code-review.md`
- `skills/ce-code-review-loop/SKILL.md`
- `skills/ce-code-review-loop/scripts/context.mjs` (removed)
- `skills/ce-code-review/references/cross-model-review.md`
- `skills/ce-code-review/references/dispatch-reviewers.md`
- `skills/ce-code-review/references/finish-review.md`
- `skills/ce-code-review/references/scope.md`
- `skills/ce-code-review/scripts/cross-model-adversarial-review.sh`
- `skills/ce-doc-review-loop/SKILL.md`
- `skills/ce-doc-review-loop/scripts/context.mjs` (removed)
- `skills/ce-doc-review/references/synthesis-and-presentation.md`
- `tests/pipeline-review-contract.test.ts`
- `tests/review-skill-contract.test.ts`
- `tests/skills/ce-code-review-cross-model-routes.test.ts`

## Verification

### Passing focused validation

- `bun test tests/skills/ce-code-review-cross-model-routes.test.ts`
  - `122 pass, 0 fail`
- Focused contract batch covering prompt budgets, release metadata, review contracts, pipeline contracts, document-review loops, and the checkout cross-model gate:
  - `250 pass, 0 fail`
- Earlier combined pipeline and review contract run:
  - `181 pass, 0 fail`
- `bun test tests/skill-conventions.test.ts --test-name-pattern 'removed shared skill-context workaround'`
  - `1 pass, 0 fail`
- `bun run release:validate`
  - Release metadata in sync: `0 agents, 35 skills, 0 MCP servers`
- `bash -n skills/ce-code-review/scripts/cross-model-adversarial-review.sh`
  - Passed
- `git diff --check`
  - Passed

### Full-suite result

A full `bun run test` completed with:

- `3799 pass`
- `3 fail`

Two failures were 30-second subprocess timeouts in unrelated `ce-work` suites:

- `tests/skills/ce-work-unit-workspace-transport.test.ts`
- `tests/skills/ce-work-cross-model-integration.test.ts`

The third failure was the deterministic `cross-model-review-mode` text contract. Its missing canonical coverage phrase was restored after the full run, and the complete file then passed `5/5`. The full suite was not rerun after that final narrow repair.

### Behavior eval

The fresh-agent post-change eval `ce-code-review/report-only-default` was attempted through the repository eval driver. The Codex host timed out at 600 seconds before producing the required `ACTIONS` trailer. The transcript showed that the fresh agent loaded the edited phase references and entered real reviewer dispatch. The eval is therefore recorded as **inconclusive due to host timeout**, not as behavioral proof.

## Second review round

A second independent review round examined the uncommitted repair diff against merge baseline `97dc42067f601d9d80e5891dcff2b01629b8e3fd`. Correctness, testing, reliability, project-standards, and documentation-contract lenses were dispatched independently. The documentation lens did not return before the review deadline; the other four lenses completed and their findings were reconciled against the current files.

### Confirmed findings

#### P1: Bind the remote PR diff to the immutable head — repaired

`references/scope.md` now materializes both `FILES:` and `DIFF:` from the immutable fetched `PR_BASE_REF` and `PR_HEAD_REF`. It explicitly prohibits `gh pr diff`, the earlier mutable files array as review scope, and mixed GitHub/fetched-ref snapshots.

#### P1: Derive document-review terminal status from required coverage — repaired

The `ce-doc-review` producer now defines `complete`, `degraded`, and `failed` from the producer-owned required/completed/failed roster. The non-interactive template renders the derived status rather than hard-coding `complete`.

#### P1: Keep the report out of executable-plan metadata — repaired

This report remains under `docs/plans/` at the user's requested durable location, but carries `document_type: review-report` rather than unified-plan readiness metadata. Its status now records repair and validation separately.

#### P2: Resolve conflicting started-peer fallback rules — repaired

`references/cross-model-review.md` now has one owning condition: every started peer without a usable terminal review remains selected and optional failed, then restores the required in-process `adversarial-reviewer`. Failure classification determines the reason and remediation, not whether coverage is restored.

#### P2: JSON-encode route receipts — repaired

`--emit-route-receipt` now serializes through `jq -n -c --arg` / `--argjson`. A compatible override containing JSON-significant quote and backslash characters is covered by a parsing regression test.

### Added regression coverage

1. A narrowed productive-timeout retry whose first provider call returns exact 529 and whose second call returns a usable review; the test requires exactly two calls and a normalized artifact.
2. A peer that emits exact-529 diagnostics and reaches a hard timeout; the test requires one provider call, `hard_timeout`, and no unchanged-scope retry log.
3. Both shared-fixture mutations now restore `unselected.md` in `finally` blocks.
4. Document-review contracts now require producer-owned requiredness and derived `complete | degraded | failed` semantics.
5. Remote PR contracts require file lists and patches from immutable fetched endpoints.
6. Route receipts must remain parseable for compatible JSON-significant model overrides.

### Residual failure-mode risks

- A progress-sidecar publication failure currently replaces the original peer terminal reason with `progress_publication_failure`, which can hide productive-timeout retry eligibility. This was not changed because it is a separate pre-existing failure-priority decision rather than one of the confirmed second-round merge repairs.
- An atomic `review.json` write failure after dispatch has no demonstrated path that still emits the mandatory canonical failed roster receipt. This remains a separate serializer atomicity design issue.
- Fresh-agent behavior validation must be repeated after the current repairs; the earlier attempt was inconclusive because the Codex host timed out.

### Second-round repair status

**Repaired, pending final validation.** The five confirmed findings and their named regression coverage have been addressed. The current tree still requires the full mechanical gate and a fresh-agent behavior evaluation before the report can claim readiness.

## Third review round

A third independent review round re-examined the repaired tree through correctness, testing, reliability, and standards/document-contract lenses. Reviewers found two current-diff contract contradictions and two testing gaps. Reliability found no new current-diff defect; it retained the pre-existing serializer and failure-priority risks already recorded above.

### Confirmed findings

#### P1: Make all started-peer no-review outcomes restore local adversarial coverage — repaired

The second-round repair established the intended result but left contradictory limits in `cross-model-review.md` and `dispatch-reviewers.md`: one path restored the local adversarial lens for any no-review outcome, while older text prohibited an ordinary late twin or limited recovery to quota/auth/rate-limit failures.

The post-start owner now routes idle timeout, hard timeout, execution failure, unusable output, and exhausted productive-scope retry through one did-not-run fallback. The failed external peer remains selected and optional; `adversarial-reviewer` is restored as selected and required. No second external recipient is allowed.

#### P1: Define document-review status from required coverage only — repaired

The producer wording simultaneously required that no reviewer fail for `complete` and stated that optional failures do not degrade the result. It now derives status consistently from required coverage: `complete` when all required reviewers completed, `degraded` when usable output exists but a required reviewer failed, and `failed` when no usable reviewer return exists. Optional peer failures remain report-only.

The loop consumer now distinguishes a structurally valid `degraded` coverage gap from an inconsistent status integrity failure. A structurally valid `failed` receipt contributes no snapshot or findings and remains non-converged.

### Testing findings

The testing reviewer confirmed that the narrowed-retry/exact-529, timeout-with-529, JSON-encoding, and fixture-cleanup regressions exercise the intended interactions. It also identified two remaining behavior-test gaps: deterministic emitted-receipt coverage for document terminal status, and an end-to-end materialized roster/receipt case for started-peer fallback. The current change adds owning-layer contract assertions but does not misrepresent them as full behavioral proof.

### Third-round reviewer disposition

- Correctness recheck after repair: no remaining confirmed contradiction.
- Standards/document recheck after repair: producer and consumer status rules are coherent; no remaining confirmed finding.
- Reliability: no new current-diff finding; retained the pre-existing residual risks documented above.
- Testing: no defect in the added regressions; two behavior-test gaps remain explicitly recorded.

## Final validation

### Passing final-tree gates

- Review contract matrix: `324 pass, 0 fail, 2524 expect() calls` across pipeline, code-review, document-loop, and cross-model route suites.
- Convention and loop gates: `359 pass, 0 fail, 2448 expect() calls`.
- Isolated `ce-work-unit-workspace-transport` suite: `17 pass, 0 fail, 207 expect() calls`.
- `bun run release:validate`: release metadata in sync (`0 agents, 35 skills, 0 MCP servers`).
- `bun run plugin:validate`: strict marketplace and plugin validation passed.
- `bash -n skills/ce-code-review/scripts/cross-model-adversarial-review.sh`: passed.
- `git diff --check`: passed.

### Full-suite limitation

The final `bun run test` attempt did not complete within the 1800-second harness deadline. The only observed failure before termination was a 30-second timeout in `tests/skills/ce-work-unit-workspace-transport.test.ts`; that complete file passed independently (`17/17`). This is recorded as an environment/concurrency limitation, not as a passing full-suite result.

### Fresh-agent behavior-eval limitation

The final post-arm eval attempt produced `/var/folders/_0/pjmhm5cj5d96lq7yfhlh4j5h0000gn/T/ce-skill-eval-pack-2026-08-26T03-08-29-186Z-SORn9A/pack.json` but the Codex host timed out and omitted the required `ACTIONS` trailer. `pointer_ok` was true. The result is inconclusive; it is not behavioral proof.

### Third-round status

**Repaired with validation limitations.** All confirmed third-round contract contradictions are repaired, focused mechanical gates pass, and independent rechecks found no remaining current-diff contradiction. A complete parallel full-suite pass and a successful fresh-agent behavior eval were not obtained in this environment.

## Final assessment

The merge preserved the main intended inventory and architecture:

- Phase-loaded `ce-code-review` references
- Both review-loop skills
- Cross-model scope and constraints separation
- Productive-timeout evidence and narrowed retry lineage
- Route/model/effort receipts
- Canonical code-review receipt validation
- The 35-skill catalog and release metadata

The three repair passes preserve the intended inventory and architecture while closing the confirmed snapshot-binding, receipt-status, fallback-state, serialization, and test-fidelity defects.

**Current verdict:** repaired with validation limitations. The targeted mechanical evidence is green and the third independent recheck found no remaining confirmed current-diff contradiction. Do not claim an unconditional full-suite or behavioral-eval pass: the parallel suite exceeded the harness deadline, and the fresh Codex eval timed out without its required trailer.
