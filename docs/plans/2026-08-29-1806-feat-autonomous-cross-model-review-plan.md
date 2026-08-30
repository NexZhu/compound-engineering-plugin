---
title: "feat: Make cross-model adversarial review autonomous over the complete change set"
date: 2026-08-29
artifact_contract: ce-unified-plan/v1
artifact_readiness: implementation-ready
execution: code
product_contract_source: ce-plan-bootstrap
plan_type: feat
supersedes: docs/plans/2026-08-12-cross-model-productive-timeout-scope-plan.md
---

# feat: Make cross-model adversarial review autonomous over the complete change set

## Goal Capsule

- **Objective:** Give developers a genuinely independent second-model adversarial review whose responsibility covers the complete tracked local change set, including related unchanged code the peer decides to inspect, without presenting orchestrator-selected samples as independent review.
- **Means:** Replace sampled path divisions with one immutable full-change review manifest and snapshot plus autonomous read-only repository navigation, manifest-bound survey accounting, and a bounded timeout that scales continuously with change size, while retaining the existing fixed route, identity receipt, terminal-only findings, and local fallback lifecycle (KTD1-KTD6).
- **Authority:** The session-settled Product Contract and Key Technical Decisions in this plan supersede the sampled-scope behavior recorded in `docs/plans/2026-08-12-cross-model-productive-timeout-scope-plan.md`. Existing route sanctioning, egress disclosure, read-only controls, model identity, findings schema, and optional-peer classification remain authoritative unless this plan explicitly changes them.
- **Execution profile:** Deep, cross-cutting change across skill prose, the cross-model worker, deterministic manifest/receipt helpers, route and pipeline tests, behavioral evaluation, and public documentation.
- **Stop conditions:** Stop if implementation would permit writes, web access, recipient switching after start, progress-to-finding reconstruction, a success claim without immutable review identity, or a narrowed external retry after timeout.
- **Tail ownership:** `ce-work` implements the units. Before merge, run focused mechanical suites, the full repository gates required for skill changes, and a fresh-agent behavior evaluation against the current on-disk skill.

---

## Product Contract

### Summary

When the adversarial cross-model gate fires, the different-model agent owns an adversarial review of the complete tracked local change set. The orchestrator provides immutable reviewed-state identity, a complete changed-file inventory, host-vetted constraints, and read-only repository access. The peer independently decides which changed and unchanged related files to inspect. It is not limited to orchestrator-selected divisions, path prefixes, exclusions, or a pre-filtered diff.

The peer budget scales continuously with the captured change size and remains bounded. A peer that does not return one terminal schema-valid result within its computed lifecycle is recorded as incomplete external coverage; the existing required local `adversarial-reviewer` fallback restores the lens. The host does not narrow the question or start a second external scope attempt.

### Problem Frame

The current large-diff path treats the second model as a bounded corroborator rather than an independent code-review agent. Stage 3d selects semantic divisions and authorized paths, `cross-model-scope.mjs` turns them into a scoped diff, the worker deletes the retained full diff in large mode, and the persona forbids inspection of unselected changed files. This makes the host model the gatekeeper for what the independent model can discover. A risk that the host does not select cannot be found by the peer, and unchanged callers or consumers outside the selected paths can be hidden even when they are necessary evidence.

The repository already has the harder primitives needed for the intended design: route-specific read-only agent CLIs, repository workspace access, fixed recipient/model resolution, detached supervision, terminal structured output, model identity receipts, and a local adversarial fallback. The missing contract is complete-change ownership plus immutable dirty-working-tree identity. `HEAD` alone is insufficient because standalone/local-aligned review includes staged and unstaged tracked changes.

### Key Decisions

- **The different-model adversarial agent owns the complete change set.** (session-settled: user-directed — chosen over orchestrator-selected bounded risk divisions: independent model judgment is valuable precisely because it may identify risks and dependencies the host did not select.) Governs R1-R4, R7-R8.
- **The peer navigates the repository autonomously under read-only controls.** (session-settled: user-directed — chosen over pushing the complete diff into one prompt or limiting the peer to a staged path subset: agent tools should let the reviewer inspect the diff and related files as needed.) Governs R3-R5.
- **Timeout budget scales continuously and remains bounded.** (session-settled: user-directed — chosen over one fixed budget for every change: larger complete-change reviews need more time, but the external pass must still have a hard ceiling.) The effective hard budget starts from the route's own existing baseline, scales by the larger of changed-file and estimated-diff-token ratios against the existing 200-file and 80,000-token thresholds, and caps at 2400 seconds. Timeout still means incomplete external coverage and never permits a narrower external retry. Governs R9-R12.

### Requirements

#### Complete-change responsibility

- R1. When the cross-model adversarial pass starts, its responsibility is the complete tracked change set between the resolved base and the captured local reviewed state.
- R2. The orchestrator must not select semantic divisions, authorized path prefixes, exclusions, representative files, or retry focus for the peer.
- R3. The peer must receive the complete changed-file inventory and access to the complete immutable reviewed diff without requiring the entire diff text in its initial prompt.
- R4. The peer may independently inspect any tracked repository file present in the immutable snapshot needed to verify the change, including unchanged definitions, callers, consumers, tests, generators, manifests, and configuration. Captured history is available only when the chosen snapshot model and sanctioned route expose it read-only.
- R5. "Complete review" means responsibility for surveying the complete change manifest and autonomously choosing evidence reads; it does not require mechanically reading every byte. A completed peer must return a manifest-accounting record that assigns every changed path exactly once to either direct investigation or a representative group. A representative group must name one concrete source or generator path from the same manifest, and every member must be mechanically derivable from it; members that are not derivable count as insufficient evidence. Insufficient-evidence paths remain explicit and prevent a complete-coverage claim.

#### Immutable reviewed state

- R6. Before the detached peer starts, the host must capture concrete `base_sha`, `head_sha`, branch identity, changed-file inventory, and one canonical `full_change_digest` over the exact reviewed tracked change representation, including committed, staged, and unstaged bytes plus relevant mode and symlink metadata.
- R7. The peer must review an immutable private snapshot of the captured tracked repository state, not whichever working-tree bytes exist later. Snapshot creation, navigation, or identity-validation failure must fail closed before publishing a completed peer artifact.
- R8. A completed normalized peer artifact and final `mode:agent` receipt must prove that the peer reviewed the same base, head, branch, and `full_change_digest` as the canonical review.

#### Bounded lifecycle and failure semantics

- R9. Preserve the fixed route, requested model/effort, same-family exclusion, egress disclosure, read-only posture, detached runner lifecycle, idle guards, and original in-worker exact-529 retry inside the same computed provider deadline. Compute the hard budget per resolved route as `min(2400, ceil(route_baseline_secs * max(1, changed_files / 200, estimated_diff_tokens / 80000)))`, where `route_baseline_secs` is that route's existing baseline (1200 for idle-guarded routes, the lower unguarded baseline for `grok-cli` because its buffered `--json-schema` output defeats idle detection). An explicitly set `CROSS_MODEL_HARD_SECS` replaces the route baseline before scaling, so existing fast-timeout fixtures keep working. `estimated_diff_tokens` uses one shared deterministic estimator over the captured full diff, defined once in the manifest helper and reused by every consumer.
- R10. Remove the host-owned productive-scope retry and every narrowed external retry artifact or environment variable. The worker, orchestrator deadline, runner supervisor, progress receipt, and exact-529 recovery must all derive from the single route-resolved computed hard budget recorded in the manifest, using the fixed nesting worker `= budget`, orchestrator `= budget + 10`, runner supervisor `= budget + 30`; no timeout class permits a second external review with reduced coverage.
- R11. Idle timeout, computed hard-budget timeout, external termination, snapshot-capture timeout, execution failure, authentication/quota failure, max-turn exhaustion, malformed output, or captured snapshot/manifest corruption or identity mismatch produce incomplete external coverage and no peer findings. Insufficient-evidence accounting entries also produce incomplete coverage, but do not suppress the findings a terminal identity-matching artifact already carries.
- R12. After any started peer produces no usable terminal result, retain it as selected optional failed evidence and restore the in-process `adversarial-reviewer` as selected required coverage before final synthesis.

#### Evidence and reporting

- R13. Only a terminal normalized schema-shaped `adversarial-<provider>.json` whose immutable identity matches may contribute findings, residual risks, testing gaps, or confidence promotion. Progress, event, heartbeat, usage, and partial schema-looking output remain non-finding evidence. An artifact whose accounting is structurally valid but reports insufficient evidence for some paths still contributes its findings while recording `coverage_status: incomplete` and those paths; missing, duplicate, or non-derivable accounting entries contribute nothing.
- R14. A successful empty `findings` array means the peer completed its adversarial review of the complete captured change set and found no additional issues only when immutable identity matches and manifest accounting covers every changed path exactly once with no insufficient-evidence entries; an incomplete run must never produce that claim.
- R15. Final Coverage and `review.json` must distinguish `complete`, `incomplete`, and `not_started` cross-model coverage, name the exact terminal reason when incomplete, and preserve requested-versus-served model identity and independence verification.
- R16. `review-receipt.mjs` and any `ce-code-review-loop` consumer must reject a completed cross-model identity whose base/head/branch/`full_change_digest` disagrees with the canonical review envelope.

#### Compatibility and cleanup

- R17. Preserve public configuration and route behavior for `cross_model_review_mode`, `cross_model_peer`, `cross_model_model`, `cross_model_effort`, `CROSS_MODEL_PEERS`, and fixed-route sanctioning.
- R18. Remove the obsolete sampled-scope implementation and prose cleanly: division schemas, authorized path transport, scope digests, sampled coverage language, retry scope lineage, and path-restricted persona instructions. Do not retain compatibility shims for internal artifacts that no public contract consumes.
- R19. Keep `pr-remote` and `branch-remote` external peer review outside this plan. Those modes continue using the in-process adversarial reviewer because the current peer route is tied to a local reviewed tree.
- R20. Behavioral evaluation must execute live fresh-agent routes and prove autonomous complete-manifest navigation, valid manifest accounting, size-scaled budget propagation, and honest incomplete coverage on timeout. Every adapter route also requires deterministic read-only and transport coverage; each enabled navigation family requires live qualification. Static prose assertions alone are insufficient for the agent behavior change.

### Acceptance Examples

- AE1. **Covers R1-R5.** Given unrelated tracked changes in two directories and an unchanged caller outside both directories, when the peer reviews the captured change set, then both changed paths are present in its manifest and it may read the unchanged caller without an orchestrator path expansion.
- AE2. **Covers R3, R5.** Given a diff above the current inline token or file threshold, when the peer starts, then the initial prompt remains bounded, the complete immutable diff remains available through the route's read-only context, and no sampled-division or authorized-path language appears.
- AE3. **Covers R6-R8.** Given staged and unstaged changes while `HEAD` remains constant, when the host captures the peer input, then `full_change_digest` changes with either byte set and the completed peer artifact binds to that value.
- AE4. **Covers R7-R8, R11.** Given the captured snapshot or manifest is mutated, corrupted, or no longer matches `full_change_digest`, when collection or normalization validates it, then no completed peer artifact folds in; Coverage reports snapshot identity failure/incomplete external coverage and local adversarial coverage is restored. Later edits to the live checkout do not invalidate the already captured review.
- AE5. **Covers R9-R12.** Given a captured change above the existing 200-file or 80,000-token threshold, when the peer starts, then its route-resolved hard budget increases with the larger normalized size ratio, never exceeds 2400 seconds, and the worker, orchestrator deadline, runner supervisor, progress receipt, and exact-529 recovery all derive from that one recorded value under the fixed nesting. If the peer reaches that cap, no narrowed external job starts and the required local adversarial reviewer runs.
- AE6. **Covers R9-R10.** Given an exact provider-overload 529 with time remaining, when the worker retries, then it uses the same route, model, immutable snapshot, and remaining portion of the original computed deadline.
- AE7. **Covers R13-R15.** Given partial logs containing plausible findings but no terminal structured result, when synthesis runs, then no peer findings or confidence promotion are produced.
- AE8. **Covers R5, R14-R16.** Given a completed peer response with `findings: []`, matching base/head/branch/`full_change_digest`, and manifest accounting that assigns every changed path exactly once without insufficient evidence, when `review.json` is serialized, then Coverage records complete cross-model review; missing paths, duplicate assignments, insufficient evidence, or identity mismatch make serialization or fold-in fail closed.
- AE9. **Covers R17-R20.** Given the shipped docs, contract tests, and fresh-agent eval, when a reader or agent uses `ce-code-review`, then the behavior is described and observed as an autonomous complete-change adversarial pass, not risk-sampled corroboration.

### Scope Boundaries

#### Included

- Local standalone, `base:`, and local-aligned cross-model adversarial review.
- Immutable tracked-change capture for committed, staged, and unstaged tracked content.
- Autonomous read-only repository navigation for the different-model reviewer.
- Cross-model worker, manifest/identity helper, fold-in, receipt validation, loop-consumer validation, route tests, behavioral eval, and public docs.

#### Deferred to Follow-Up Work

- Cross-model review of `pr-remote` and `branch-remote` scopes using immutable fetched refs or isolated worktrees.
- Multiple external peers or additional cross-model persona twins.
- Persisted/resumable peer sessions after hard timeout.
- Untracked-file review; current Stage 1 explicitly excludes unstaged untracked paths from review scope.

#### Outside This Product's Identity

- Making the cross-model peer a required reviewer when the route is unavailable.
- Allowing repository mutation, web access, provider switching after start, or findings reconstruction from progress logs.
- Turning the cross-model pass into a whole-panel generalist review; the peer remains the adversarial persona.

### Success Criteria

- Every started cross-model peer is responsible for the complete captured change set and can inspect related unchanged repository files read-only.
- No orchestrator-selected path restriction, sampled-division artifact, or narrowed timeout retry remains in the live code path or current product documentation.
- Completed peer output is bound to immutable reviewed-state evidence beyond `HEAD`, including dirty tracked bytes.
- Timeout and drift cannot yield an empty-success or complete-coverage claim; required local adversarial coverage is restored.
- Existing provider selection, read-only adapter safety, model identity receipts, exact-529 behavior, structured output, and reviewer roster semantics continue to pass focused and full validation.

### Sources / Research

- `skills/ce-code-review/references/cross-model-review.md` — current route, sampled scope, detached lifecycle, retry, fold-in, and trust-boundary owner.
- `skills/ce-code-review/scripts/cross-model-adversarial-review.sh` — current full-diff staging, scoped path filtering, read-only adapters, timeout classification, provider retry, normalization, and model receipt implementation.
- `skills/ce-code-review/scripts/cross-model-scope.mjs` — current division, exclusion, progress, and narrowed-retry contract to remove or replace.
- `skills/ce-code-review/references/personas/adversarial-reviewer.md` — current persona restriction against unselected changed files.
- `skills/ce-code-review/scripts/review-receipt.mjs` and `skills/ce-code-review-loop/scripts/loop-state.mjs` — current canonical review identity and downstream validation seams.
- `tests/skills/ce-code-review-cross-model-routes.test.ts`, `tests/pipeline-review-contract.test.ts`, and `tests/ce-code-review-loop-contract.test.ts` — direct route, receipt, and loop-consumer contracts.
- `docs/plans/2026-08-12-cross-model-productive-timeout-scope-plan.md` — superseded sampled-scope decision and the mechanics being removed.
- `docs/plans/2026-08-25-97dc420-dual-parent-merge-review-report.md` — latest integration history for peer identity, retry ownership, frozen roster, and fixture integrity.
- `docs/solutions/skill-design/cross-harness-cross-model-tool-invocation.md` — capability-over-tool and execute-to-prove guidance for agent behavior across harnesses.
- `docs/solutions/integration-issues/portable-structured-output-schemas-across-model-clis.md` — terminal provider success and schema validity are separate gates; only validated terminal output may publish.

---

## Planning Contract

### Key Technical Decisions

- KTD1. **Use one complete-review manifest, not semantic divisions.** (session-settled: user-directed — chosen over bounded risk sampling: the different model must make its own risk and navigation decisions.) The manifest records intent, concrete base/head/branch, complete changed-file inventory, canonical `full_change_digest`, the route-resolved computed hard budget, and capture/snapshot metadata. It contains no path allowlist, exclusions, failure questions, or representative divisions. Governs R1-R9, R18.
- KTD2. **Materialize an immutable private review snapshot before detachment.** Create a private read-only synthetic Git repository or equivalent metadata-preserving worktree covering the **complete tracked file set** at the captured state, with repository-relative layout, full diff/inventory artifacts, and the minimal Git metadata required for sanctioned read-only diff/history navigation. A peer read that resolves to a tracked path absent from the captured inventory is a fail-closed snapshot-integrity error, never a missing file. If a route cannot navigate that snapshot with its existing read tools, fail closed rather than falling back to the live mutable tree under a completed-coverage claim. Governs R6-R8, R11, R16.
- KTD3. **Let the peer own navigation within the snapshot.** The prompt gives complete-change responsibility and instructs the agent to begin from the manifest/diff, then inspect any changed or unchanged related files necessary for evidence. The host supplies host-vetted constraints separately but does not prescribe review paths. Governs R3-R5, R20.
- KTD4. **Keep one bounded external attempt with size-scaled time.** Remove productive-scope retry and scope lineage. Compute one route-resolved hard budget from the immutable manifest using R9's formula, cap it at 2400 seconds, and preserve only the worker-owned exact-529 same-route retry inside that original deadline because it retries provider capacity, not review scope. Every other no-result terminal state becomes incomplete coverage and local fallback. Governs R9-R13.
- KTD5. **Make coverage a validated receipt, not prose.** Normalize completed peer artifacts with base/head/branch/`full_change_digest`, the computed hard budget, `coverage_status: complete`, and manifest accounting that covers every changed path exactly once through direct investigation or one representative/source group. Progress artifacts carry the same immutable identity and budget with `coverage_status: incomplete` and terminal reason. Final receipt validation checks identity, budget, and accounting consistency and prevents synthesis from upgrading incomplete evidence. Governs R5, R8, R11-R16.
- KTD6. **Cleanly replace the scope helper.** Rename or replace `cross-model-scope.mjs` with a helper whose owning purpose is immutable full-review manifest/snapshot identity and progress serialization. Remove the obsolete internal environment/file contract rather than keeping aliases that imply path-bounded behavior. Governs R6-R8, R10, R18.

### High-Level Technical Design

#### Review lifecycle

```mermaid
flowchart TB
  A[Stage 3d selects adversarial peer] --> B[Capture immutable full tracked state]
  B --> C[Write full-review manifest and host constraints]
  C --> D[Start one detached fixed-route peer]
  D --> E[Local reviewer batch runs concurrently]
  E --> F{Peer terminal outcome}
  F -->|Validated result and matching identity| G[Publish complete peer artifact]
  F -->|Timeout failure drift or malformed output| H[Publish incomplete progress evidence]
  H --> I[Restore required local adversarial reviewer]
  G --> J[Fold terminal findings and receipts]
  I --> J
  J --> K[Validate review.json identity and roster]
```

#### Trust and data flow

```mermaid
flowchart TB
  W[Live checkout at capture time] --> S[Private immutable snapshot]
  W --> M[Manifest: base head branch inventory digest]
  C[Host-vetted constraints] --> P[Peer prompt]
  M --> P
  S --> R[Read-only peer tools]
  P --> R
  R --> T{Terminal schema-valid output}
  T -->|Yes| N[Normalize with immutable identity]
  T -->|No| X[Incomplete progress artifact]
  N --> F[Stage 5 fold-in]
  X --> L[Local adversarial fallback]
```

### Implementation Constraints

- Preserve skill self-containment: every runtime helper stays under `skills/ce-code-review/`; no sibling-skill imports.
- Preserve the trust split between host-vetted constraints and untrusted repository/diff content. The complete manifest and snapshot are evidence, not instructions.
- Keep the peer in an agent CLI with repository read capabilities. Do not replace autonomous review with a stateless completion over a serialized diff.
- Preserve adapter denials: no Edit/Write/Bash/Task/web/MCP for Claude/Grok routes, Codex read-only sandbox, and Cursor sandbox/no force/yolo.
- Keep the initial prompt bounded. It may carry intent, immutable identity, inventory summary, computed hard budget, and artifact locations; it must not inline an arbitrarily large diff merely to claim completeness.
- Do not claim that a terminal JSON response alone proves complete coverage. Completion also requires matching immutable identity and a machine-validated manifest-accounting envelope that assigns every changed path exactly once; representative groups must name their source/representative and members, and any insufficient evidence makes coverage incomplete.
- `peer-job-runner.py` remains the generic supervisor unless implementation proves a missing generic lifecycle primitive. Semantic review identity and coverage stay in the worker/helper layer.
- Remove current sampled-scope requirements from active docs and evals, but keep historical plans unchanged; this plan marks the earlier implementation plan as superseded.

### Sequencing

1. Define the new manifest, snapshot identity, coverage, and terminal-state contracts in prose and deterministic helper tests.
2. Cut the worker from path-filtered scope to full immutable snapshot access while preserving route and provider mechanics.
3. Run one live fresh-agent snapshot-navigation probe per enabled navigation family as U2's exit gate; block the remaining units until at least one family passes.
4. Remove narrowed retry orchestration and align fold-in, receipts, and loop consumers.
5. Rewrite direct route tests and behavior eval around autonomous full-change navigation and honest incomplete coverage.
6. Align public documentation and run the complete skill validation tail.

### Risks and Mitigations

- **Snapshot omits relevant repository context:** Build the snapshot as a private read-only synthetic Git repository or equivalent metadata-preserving worktree bound to the captured state, with repository-relative tracked content plus the minimal Git metadata needed for sanctioned read-only diff/history navigation. This keeps unchanged callers, modes, symlinks, and Codex Git reads available without exposing the live checkout as the reviewed state.
- **Snapshot cost on large repositories:** The snapshot always covers the complete tracked state at capture; control cost by cheaper materialization (Git object/index reuse such as a worktree or `checkout-index` against the captured tree), never by narrowing which tracked files exist. Capture runs under its own bounded deadline before the peer budget starts; exceeding it publishes `snapshot_capture_timeout` incomplete coverage and the required local fallback.
- **Route tool differences:** Codex can use Git-oriented reads inside the synthetic snapshot; Claude/Grok/Cursor may only have file search/read. The manifest and repository-relative snapshot must support both navigation families without creating different coverage promises. Verify each enabled navigation family through fresh-agent route qualification rather than trusting tool self-description.
- **Peer claims completion without surveying the manifest:** Require terminal manifest accounting with one disposition per changed path. Permit representative grouping only for outputs mechanically derivable from a named source or generator path in the same manifest, and require every represented member to be named and derivable; missing, duplicate, non-derivable, or insufficient-evidence entries prevent `coverage_status: complete`.
- **Dirty-tree drift:** Snapshot before start and validate the captured snapshot against `full_change_digest` at normalization/final receipt. Later live-checkout edits are irrelevant to that receipt; never bind a completed peer only to `HEAD`.
- **Receipt expansion breaks loop consumers:** Update `ce-code-review-loop` validation in the same change and preserve producer-owned optional/required reviewer semantics.
- **Deleting scope helper breaks broad fixtures:** Replace auto-scope test setup first, then remove every environment/file consumer in one clean cutover. Do not leave a compatibility path that can accidentally reactivate sampled behavior.
- **Historical documentation conflict:** Current public docs and active skill references must use the new contract; historical plans remain evidence and are linked as superseded, not rewritten.

---

## Implementation Units

### U1. Define the full-review manifest and immutable snapshot contract

- **Goal:** Establish the deterministic input and identity boundary before changing peer behavior.
- **Requirements:** R1-R8, R15-R18.
- **Dependencies:** None.
- **Files:** `skills/ce-code-review/scripts/cross-model-scope.mjs` (replace/rename), `skills/ce-code-review/references/cross-model-review.md`, `skills/ce-code-review/references/finish-review.md`, `skills/ce-code-review/scripts/review-receipt.mjs`, `tests/skills/ce-code-review-cross-model-routes.test.ts`, `tests/pipeline-review-contract.test.ts`.
- **Approach:**
  1. Replace the division-oriented schema with a versioned full-review manifest containing intent, base/head/branch identity, complete changed-file inventory, canonical `full_change_digest`, the shared `estimated_diff_tokens` estimate, the route-resolved computed hard budget, and capture/snapshot metadata.
  2. Add deterministic creation and validation of a private read-only synthetic Git repository or equivalent metadata-preserving worktree for the captured tracked state and manifest. Preserve modes, symlinks, and sanctioned read-only Git navigation; reject symlinked/unsafe artifact paths and mismatched bytes.
  3. Define the manifest-accounting envelope inside the structured-output contract the peer is constrained by: pass a wrapper schema whose required members are the existing findings object and a `manifest_accounting` object, since Claude and `grok-cli` emit only what their `--json-schema` payload describes. Keep host-side accounting validation separate from findings normalization: every changed path appears exactly once as directly investigated or as a derivable member of one named source/generator group, and insufficient-evidence paths remain explicit.
  4. Define completed and incomplete coverage metadata so normalization, progress, and `review.json` consume one identity, budget, and accounting vocabulary.
  5. Extend receipt validation to reject a completed peer whose base/head/branch/`full_change_digest` or manifest accounting disagrees with the canonical review scope. Record the route-resolved computed budget as metadata only; host-side budget consistency stays in U3's propagation tests so host arithmetic cannot discard real external coverage.
- **Patterns to follow:** Atomic private artifact writes in `skills/ce-code-review/scripts/review-receipt.mjs`; immutable endpoint validation in `skills/ce-code-review/scripts/pr-scope.mjs`; private run-directory lifecycle in `skills/ce-code-review/references/cross-model-review.md`.
- **Execution note:** Start with deterministic helper tests for dirty tracked bytes and identity mismatch before integrating provider routes.
- **Test Scenarios:**
  - A manifest includes every changed tracked path across committed, staged, and unstaged states, with stable sorted inventory and a concrete `full_change_digest`.
  - Changing staged or unstaged bytes while keeping `HEAD` unchanged changes `full_change_digest`.
  - A synthetic snapshot exposes unchanged related files, preserves executable mode and symlink semantics, and supports the sanctioned `git diff`, `git show`, and `git log` reads without consulting later live-checkout bytes.
  - Unsafe output paths, malformed SHAs, duplicate inventory paths, missing snapshot files, digest mismatches, missing accounting paths, duplicate accounting assignments, or non-derivable representative members fail before complete coverage can publish; an explicit insufficient-evidence entry yields incomplete coverage rather than a validation failure.
  - `review-receipt.mjs` rejects `coverage_status: complete` when peer and canonical base/head/branch/`full_change_digest` or manifest accounting differ, and accepts a completed peer whose recorded budget metadata differs from a later host recomputation.
- **Verification:** The manifest/snapshot helper and receipt contract tests pass with hermetic repositories containing dirty tracked states and symlink/mode fixtures.

### U2. Give every route autonomous read-only access to the complete captured change

- **Goal:** Replace scoped diff delivery with an agent-owned full-change review over the immutable snapshot.
- **Requirements:** R1-R5, R7, R9, R13-R15, R17-R18.
- **Dependencies:** U1.
- **Files:** `skills/ce-code-review/scripts/cross-model-adversarial-review.sh`, `skills/ce-code-review/references/personas/adversarial-reviewer.md`, `skills/ce-code-review/references/cross-model-review.md`, `skills/ce-code-review/SKILL.md`, `tests/skills/ce-code-review-cross-model-routes.test.ts`, `tests/review-skill-contract.test.ts`.
- **Approach:**
  1. Remove `CROSS_MODEL_SCOPE_FILE`, authorized path records, scoped diff generation, large-mode full-diff deletion, and prompt instructions that prohibit unscoped repository review.
  2. Give adapters the immutable snapshot as their review workspace or sanctioned read root, with the complete diff and manifest available without inlining them into a large prompt.
  3. Rewrite the persona's large-change guidance: inventory the complete change, prioritize reads autonomously, follow dependencies into unchanged code, collapse generated repetition through sources/tests, and return one terminal result.
  4. Normalize successful output with base/head/branch/`full_change_digest`, computed hard budget, manifest accounting, and `coverage_status: complete`; keep findings schema and apply-authority downgrade unchanged.
- **Patterns to follow:** Existing `adapter_argv` read-only controls and fixed route validation; nonce-delimited host constraints in `cross-model-adversarial-review.sh`; terminal outcome classification and schema extraction in the same worker.
- **Test Scenarios:**
  - Two unrelated changed files are both present in the peer-visible manifest/diff even when the inline threshold is forced to one token.
  - A fake peer can read an unchanged caller outside the changed-file inventory, while route argv still denies mutation and web/subagent capabilities.
  - Large changes keep the complete diff/snapshot accessible and the prompt contains no division, exclusion, authorized-path, or sampled-coverage language.
  - A successful empty peer result publishes one normalized artifact only when matching identity and complete manifest accounting validate.
  - All provider routes preserve fixed target/model/effort and requested-versus-served identity behavior.
- **Verification:** Route fixtures prove complete input visibility and autonomous context access on Codex-, Claude-, Grok-, and Cursor-family adapter shapes without live provider calls. **Exit gate:** at least one live fresh-agent probe per enabled navigation family reads the manifest, opens one unchanged dependency outside the changed-file inventory, and returns terminal JSON; U3 through U5 do not start until one family passes.

### U3. Remove scope-narrowing retry and make every no-result outcome honestly incomplete

- **Goal:** Keep the external review bounded without redefining its coverage after timeout, while giving larger captured changes proportionally more time.
- **Requirements:** R9-R15, R18.
- **Dependencies:** U1, U2.
- **Files:** `skills/ce-code-review/references/cross-model-review.md`, `skills/ce-code-review/references/dispatch-reviewers.md`, `skills/ce-code-review/SKILL.md`, `skills/ce-code-review/scripts/cross-model-adversarial-review.sh`, `tests/skills/ce-code-review-cross-model-routes.test.ts`, `tests/skills/cross-model-peer-budget.test.ts`, `tests/peer-job-runner-parity.test.ts`, `tests/pipeline-review-contract.test.ts`.
- **Approach:**
  1. Remove retry scope artifacts, parent/child scope validation, retry claim directories, `CROSS_MODEL_ATTEMPT_LABEL=retry`, and the second detached-job orchestration path.
  2. Compute the route-resolved hard budget once from the immutable manifest using R9's formula, then transport it explicitly: the Stage 3d dispatch prints `peer-deadline-secs` as `budget + 10`, passes `CE_PEER_HARD_SECS=$((budget + 30))` to `peer-job-runner.py` (whose explicit value already wins over its derived floor), and the worker reads the budget from the manifest instead of an ambient knob. Never recompute it from the later live checkout, and keep every shared copy of `peer-job-runner.py` byte-identical.
  3. Keep the worker's exact-529 same-route retry only when the provider terminal classification permits it and time remains inside the original computed deadline.
  4. Publish bounded incomplete progress evidence for idle timeout, computed hard timeout, external termination, snapshot-capture timeout, max-turn exhaustion, incomplete accounting, snapshot identity failure, malformed/unusable output, auth/quota, and execution failure.
  5. Restore the local adversarial reviewer after every started peer no-result outcome and preserve the optional-failed peer in the final roster.
- **Patterns to follow:** Current terminal-only publication, `bounded_failure_evidence`, did-not-run fallback, and producer-owned required reviewer classification.
- **Test Scenarios:**
  - Changes below both thresholds receive the route baseline; the budget is non-decreasing in both ratios and increases with the larger normalized size ratio once it exceeds 1; values above the ceiling receive exactly 2400 seconds; `grok-cli` scales from its own lower baseline.
  - The worker, orchestrator deadline (`budget + 10`), runner supervisor (`budget + 30`), progress sidecar, and exact-529 recovery all derive from one manifest-recorded route-resolved budget receipt.
  - A productive peer reaches its computed hard cap and starts no second external job.
  - Timeout progress records matching base/head/branch/`full_change_digest`, computed budget, `coverage_status: incomplete`, terminal reason, elapsed time, and `usable_review_output: false`.
  - Schema-looking partial logs or incomplete manifest accounting never fold into findings.
  - Exact 529 retries once on the identical route/model/snapshot inside the original computed deadline; timeout-shaped output never enters that branch.
  - After any peer no-result outcome, the final roster contains optional failed `adversarial-<provider>` plus required completed local `adversarial-reviewer` when fallback succeeds.
- **Verification:** Direct worker and pipeline tests prove monotonic capped budget calculation, one external scope attempt, bounded provider recovery, terminal-only fold-in, and correct reviewer receipt materialization.

### U4. Validate downstream coverage and loop convergence against the new identity

- **Goal:** Prevent automated consumers from treating incomplete or mismatched cross-model evidence as a completed canonical review.
- **Requirements:** R8, R12, R15-R16.
- **Dependencies:** U1-U3.
- **Files:** `skills/ce-code-review/references/finish-review.md`, `skills/ce-code-review/references/review-output-template.md`, `skills/ce-code-review/scripts/review-receipt.mjs`, `skills/ce-code-review-loop/references/loop-protocol.md`, `skills/ce-code-review-loop/scripts/loop-state.mjs`, `tests/pipeline-review-contract.test.ts`, `tests/ce-code-review-loop-contract.test.ts`.
- **Approach:**
  1. Define canonical cross-model coverage fields in `review.json`: status, terminal reason, base/head/branch/`full_change_digest`, recorded route-resolved budget metadata, manifest accounting, route/model receipt, and independence state.
  2. Require completed selected peer identities to carry matching complete coverage and accounting; require failed selected peers to carry incomplete evidence or an explicit no-artifact reason.
  3. Update loop validation so the producer's optional peer failure remains non-degrading after required local fallback, while mismatched identity, invalid accounting, or falsely complete peer evidence makes the review malformed. Recorded budget metadata is informational and never a rejection cause.
  4. Keep top-level `coverage` human-usable but validate the machine-critical peer evidence rather than leaving it as opaque prose-derived data.
- **Patterns to follow:** Exact reviewer partition validation in `review-receipt.mjs`; canonical envelope validation in `skills/ce-code-review-loop/scripts/loop-state.mjs`.
- **Test Scenarios:**
  - Completed peer coverage with mismatched identity or invalid manifest accounting is rejected by both producer serialization and loop validation, while differing recorded budget metadata alone is accepted.
  - Incomplete optional peer plus successful required local fallback leaves the canonical review `complete` and eligible for convergence.
  - An optional peer marked completed without complete manifest accounting is malformed.
  - A peer marked failed but omitted from the selected roster, or present without a terminal reason, is malformed.
  - Clean reviews without any started peer remain valid and use `not_started` coverage without inventing peer identity.
- **Verification:** Receipt and loop contract suites accept only internally consistent complete/incomplete/not-started peer states.

### U5. Rewrite documentation, evals, and regression guards around autonomous complete review

- **Goal:** Make the shipped behavior and its proof match the new product contract across models and harnesses.
- **Requirements:** R17-R20.
- **Dependencies:** U1-U4.
- **Files:** `docs/skills/ce-code-review.md`, `skills/ce-code-review/references/cross-model-eval.md`, `skills/ce-code-review/references/cross-model-review.md`, `skills/ce-code-review/references/personas/adversarial-reviewer.md`, `tests/skill-eval-cell/catalog.ts`, `tests/skill-eval-cell/fixtures/`, `tests/pipeline-review-contract.test.ts`, `tests/review-skill-contract.test.ts`, `tests/skills/ce-code-review-cross-model-routes.test.ts`.
- **Approach:**
  1. Replace risk-sampled and narrowed-retry documentation with complete tracked-change responsibility, autonomous related-file navigation, immutable identity, manifest accounting, size-scaled bounded timeout, and honest incomplete coverage.
  2. Remove test helpers that auto-generate sampled scopes and replace them with full manifest/snapshot fixtures. Preserve the explicit missing-input path so tests cannot accidentally hide absent contracts.
  3. Add an executable post-only `ce-code-review/autonomous-complete-change` scenario to `tests/skill-eval-cell/catalog.ts`, backed by a multi-area fixture under `tests/skill-eval-cell/fixtures/`. Seed an adversarial defect discoverable only by independently following a non-obvious cross-change or changed-to-unchanged relationship, and grade the actual finding/evidence rather than tool-use narration.
  4. Require at least one live fresh-agent route to complete that catalog scenario before merge, and qualify each materially distinct enabled navigation family live: Git-capable snapshot navigation and file-read-only snapshot navigation. Qualification is a merge-time release gate whose status is recorded in `docs/skills/ce-code-review.md` and the eval catalog; an unqualified family is not claimable as autonomous-review evidence. This plan adds no runtime route-availability enforcement, so R17's route behavior and fixed-route sanctioning stay unchanged.
  5. Keep separate boundary scenarios for timeout scaling and incomplete-coverage/fallback semantics; do not let them substitute for the successful autonomous-navigation scenario.
  6. Add a regression scan over current active skill/docs/tests so sampled-division runtime terms cannot silently survive the clean cutover; exclude historical plans from the ban.
- **Patterns to follow:** Hermetic two-commit dirty repositories in `tests/skills/ce-code-review-cross-model-routes.test.ts`; executable scenario and fixture contracts in `tests/skill-eval-cell/catalog.ts`; capability-over-tool verification from `docs/solutions/skill-design/cross-harness-cross-model-tool-invocation.md`.
- **Test Scenarios:**
  - Current public docs and active skill references contain no `risk-sampled corroboration`, authorized-path, division-cap, or narrowed-timeout-retry promises.
  - The `ce-code-review/autonomous-complete-change` catalog scenario runs through `test:skill-eval-pack`; a prose-only update to `cross-model-eval.md` cannot satisfy the gate.
  - A live fresh peer discovers the seeded non-obvious defect by autonomously connecting multiple manifest areas or following an unchanged dependency; a scripted shallow traversal does not pass.
  - Git-capable and file-read-only enabled navigation families each pass live qualification, or the unqualified family is recorded as not claimable as autonomous-review evidence.
  - Budget tests prove the route-resolved formula is non-decreasing in both ratios, capped at 2400 seconds, and consistently derived across worker/orchestrator/runner receipts; a cap expiry reports incomplete external coverage and local fallback.
- **Verification:** Mechanical contract tests pass, then `bun run test:skill-eval-pack -- --id ce-code-review/autonomous-complete-change --arm post` executes the seeded live scenario on each enabled navigation family. Unavailable or failed families are recorded as unqualified and are not claimable as autonomous-review evidence.

---

## Verification Contract

| Gate | Command or method | Proves |
|---|---|---|
| Worker route suite | `bun test tests/skills/ce-code-review-cross-model-routes.test.ts` | Immutable full-change capture, manifest accounting, complete peer visibility, monotonic capped timeout calculation, route safety, failure evidence, exact-529 recovery, and terminal-only publication. |
| Pipeline/receipt suite | `bun test tests/pipeline-review-contract.test.ts` | Active prose contracts, peer identity/budget/accounting validation, canonical reviewer roster, and removal of sampled/narrowed retry semantics. |
| Loop consumer suite | `bun test tests/ce-code-review-loop-contract.test.ts` | Review-loop validation accepts honest optional-peer failure with local fallback and rejects mismatched complete peer evidence. |
| Core review contract suite | `bun test tests/review-skill-contract.test.ts` | Stage 3d exclusivity, read-only route posture, fold-in provenance, and required-reference wiring remain intact. |
| Focused integration batch | Run the four focused suites together | No fixture, identity, budget, accounting, or producer/consumer drift across worker, receipt, loop, and skill contracts. |
| Behavioral skill eval | `bun run test:skill-eval-pack -- --id ce-code-review/autonomous-complete-change --arm post` | Each enabled navigation family has live evidence that a fresh peer connects the complete manifest to a seeded non-obvious defect, accounts for the manifest, stays read-only, and returns terminal structured output. |
| Release consistency | `bun run release:validate` | Skill inventory, docs metadata, and release-owned consistency remain synchronized. |
| Strict plugin schema | `bun run plugin:validate` | Marketplace and plugin manifests remain valid. |
| Full repository suite | `bun run test` | No converter, skill-convention, route, or downstream consumer regressions. |

The implementation should iterate with the focused suites, then run `bun run test` once after the behavior is stable. Behavioral prose changes must be evaluated from the current on-disk skill in a fresh agent; invoking the cached skill in the authoring session is not evidence.

---

## Definition of Done

- R1-R20 and AE1-AE9 are implemented without weakening read-only isolation, egress disclosure, provider identity, or terminal structured-output gates.
- The external adversarial reviewer receives a complete immutable tracked-change manifest/snapshot and may inspect any related tracked repository file read-only.
- No active runtime path constructs or enforces orchestrator-selected divisions, authorized paths, exclusions, sampled coverage, or narrowed scope retries.
- `HEAD`-stable staged/unstaged changes are distinguished by `full_change_digest`, and drift cannot publish completed peer evidence.
- The hard timeout starts from each route's own baseline, scales with captured file/token size, caps at 2400 seconds, and every layer derives from that one recorded budget under the fixed worker/orchestrator/runner nesting.
- A route-resolved budget timeout or other no-result outcome produces incomplete peer coverage and the required local adversarial fallback; no partial output becomes findings.
- A terminal identity-matching empty findings result means a completed full-change adversarial review only when manifest accounting validates with no insufficient-evidence entries; an honest insufficient-evidence report keeps its findings and records incomplete coverage.
- `review.json`, `review-receipt.mjs`, and `ce-code-review-loop` agree on complete, incomplete, and not-started peer states plus base/head/branch/`full_change_digest` and manifest accounting; recorded budget metadata never causes rejection.
- Public documentation and current behavioral eval describe and demonstrate autonomous complete-change review and route-resolved bounded timeout behavior.
- Focused suites, release validation, strict plugin validation, full repository tests, and the executable `ce-code-review/autonomous-complete-change` eval pass; every enabled navigation family is either live-qualified or recorded as unqualified and not claimable as autonomous-review evidence.
- Obsolete sampled-scope scripts, environment variables, artifacts, test fixtures, and prose are removed; abandoned compatibility code does not remain in the diff.
