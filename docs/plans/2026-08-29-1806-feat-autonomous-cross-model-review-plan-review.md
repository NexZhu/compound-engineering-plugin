<!-- ce-doc-review-artifact: v2 source-stem=ZG9jcy9wbGFucy8yMDI2LTA4LTI5LTE4MDYtZmVhdC1hdXRvbm9tb3VzLWNyb3NzLW1vZGVsLXJldmlldy1wbGFu -->
# Review of `2026-08-29-1806-feat-autonomous-cross-model-review-plan.md`

Source: `docs/plans/2026-08-29-1806-feat-autonomous-cross-model-review-plan.md`

<!-- ce-doc-review-cycle: 4ff03f264131c4ebb00efc667bffeb40854618f5840545b4d522b4b625b1d3cb payload=383ccc8020a8914de9e5e9fbac0c179d64531f74d62bf1f2bafc6a7e809bf91a -->
<!-- ce-doc-review-round: 1 -->
## Round 1 — 2026-08-29

### Summary

- Status: degraded
- Applied changes: 5
- Proposed fixes: 0
- Decisions: 0
- FYI observations: 0
- Coverage: 3 completed; feasibility-reviewer timed out without a usable return

### Applied changes

- **Goal Capsule and Product Contract:** Qualified complete-change claims as tracked-change claims, matching the explicit untracked-file deferral. (`coherence-reviewer`)
- **Immutable reviewed state:** Made the private snapshot mandatory and fail-closed instead of allowing a live-tree drift alternative. (`coherence-reviewer`)
- **Identity contract:** Standardized the machine identity field as `full_change_digest` across requirements, KTDs, units, acceptance examples, and downstream receipt validation. (`coherence-reviewer`)
- **Behavioral evaluation:** Required at least one executed live fresh-agent route before merge and made additional unavailable routes non-satisfying evidence. (`coherence-reviewer`, `adversarial-document-reviewer`)
- **Behavioral oracle:** Added a multi-area seeded defect that requires independent cross-change or changed-to-unchanged navigation, so shallow manifest enumeration cannot pass. (`adversarial-document-reviewer`)

### Residual concerns

- The implementation must select a Git object/index primitive that preserves dirty tracked bytes, repository-relative reads, modes, and symlink semantics within the fixed lifecycle; otherwise the plan's fail-closed path applies. (`scope-guardian-reviewer`)

### Deferred questions

- During U1, which existing Git object/index primitive will materialize the dirty tracked snapshot without introducing a second snapshot framework? (`scope-guardian-reviewer`)
- During U5, which additional supported routes are available for live evidence beyond the required one-route gate? (`scope-guardian-reviewer`)

### Coverage

- Completed: `coherence-reviewer`, `scope-guardian-reviewer`, `adversarial-document-reviewer`.
- Failed: `feasibility-reviewer` — timed out without a usable return.

<!-- ce-doc-review-cycle: 57c142ad680160f5346bcc8ab679d44e5bda7681dbae83284c4273f0ae3bffd0 payload=ad71766ef27f80367f3d7ac756b5d838cde9ff4007991e5aa94a14b90220340a -->
<!-- ce-doc-review-round: 2 -->
## Round 2 — 2026-08-29

### Summary

- Status: complete
- Applied changes: 6
- Proposed fixes: 0
- Decisions: 0
- FYI observations: 0
- Coverage: 5 completed; cross-model pass not run because host serving family was un-attestable

### Applied changes

- **Complete-change responsibility:** Limited autonomous inspection to tracked files in the captured snapshot; untracked review remains deferred. (`coherence-reviewer`)
- **Immutable reviewed state:** Corrected validation so later live-checkout edits do not invalidate an already captured immutable review; only captured snapshot/manifest corruption or identity mismatch does. (`coherence-reviewer`)
- **Snapshot architecture:** Required a private metadata-preserving synthetic Git repository or equivalent worktree so sanctioned read-only Git navigation remains available. (`feasibility-reviewer`)
- **Behavioral proof:** Connected the autonomous-navigation case to an executable `skill-eval-cell` catalog scenario and required live qualification for every enabled navigation capability family. (`feasibility-reviewer`)
- **Manifest survey evidence:** Required machine-validated accounting for every changed path, with representative/source grouping and insufficient-evidence states that fail complete coverage. (`adversarial-document-reviewer`; user approved)
- **Timeout policy:** Replaced the fixed budget with a continuous size-scaled formula: 1200-second baseline, larger of file-count/token ratios against 200 files/80,000 tokens, capped at 2400 seconds; all lifecycle receipts share the computed value. (`product-lens-reviewer`, `adversarial-document-reviewer`; user directed)

### Residual concerns

- Manifest accounting proves protocol coverage, not the depth or quality of reasoning for each path. (`adversarial-document-reviewer`)
- Snapshot creation time remains outside the peer deadline and must be measured separately; a capture failure remains fail-closed. (`product-lens-reviewer`)

### Deferred questions

- After launch, what incomplete-external-coverage rate should trigger revisiting the scaling coefficients or 2400-second ceiling? (`product-lens-reviewer`)

### Coverage

- Completed: `coherence-reviewer`, `feasibility-reviewer`, `product-lens-reviewer`, `scope-guardian-reviewer`, `adversarial-document-reviewer`.
- Cross-model pass: not run because the session serving family could not be attested under the automatic independence gate.

<!-- ce-doc-review-cycle: 9edae522d50b1b57fa6ce8bcc6eccdcb4774c9112558d9c2f0d949fe099e4fd2 payload=64ce96f0315c2dd31d8bb423f5def699f02aa831ea6d8581d61a360be3a13db3 -->
<!-- ce-doc-review-round: 3 -->
## Round 3 — 2026-08-29

### Summary

- Status: complete
- Applied changes: 15
- Proposed fixes: 0
- Decisions: 0
- FYI observations: 4
- Coverage: 5 completed; cross-model pass not run because host serving family was un-attestable

### Applied changes

- **Route-aware timeout baseline:** The scaling formula now applies to each route's own baseline, so `grok-cli` (buffered output, no idle guard) is not raised to the shared ceiling. (`feasibility-reviewer`, `adversarial-document-reviewer`)
- **Budget transport:** The manifest carries the route-resolved budget; dispatch prints `budget + 10`, passes explicit `CE_PEER_HARD_SECS = budget + 30`, and the worker reads the manifest instead of an ambient knob. Pinned budget and runner-parity suites were added to U3. (`feasibility-reviewer`)
- **Fast-timeout seam preserved:** An explicit `CROSS_MODEL_HARD_SECS` replaces the route baseline before scaling. (`feasibility-reviewer`)
- **Nesting language:** Replaced "identical across layers" with one recorded budget plus the fixed worker/orchestrator/runner nesting, protecting the worker's own timeout classification. (`coherence-reviewer`)
- **Accounting transport:** The accounting envelope now rides inside the peer's structured-output wrapper schema, since Claude and `grok-cli` emit only what their `--json-schema` payload describes. (`feasibility-reviewer`)
- **Snapshot completeness:** The snapshot always covers the complete tracked set; cost is controlled by cheaper materialization, and a read resolving outside the captured inventory is a fail-closed integrity error. (`coherence-reviewer`, `adversarial-document-reviewer`)
- **Representative grouping bounded:** Each group must name a concrete source or generator path with mechanically derivable members. (`adversarial-document-reviewer`, `product-lens-reviewer`)
- **Snapshot capture bounded:** Capture has its own deadline and a `snapshot_capture_timeout` terminal reason. (`adversarial-document-reviewer`)
- **Terminal-state taxonomy aligned** between requirements and the implementation unit. (`coherence-reviewer`)
- **Monotonicity scenario corrected** against the `max()` formula. (`coherence-reviewer`)
- **Reference hygiene:** `KTD1-KTD6`, one "navigation family" term, shared `estimated_diff_tokens` estimator, and budget/snapshot metadata in the manifest field list. (`coherence-reviewer`, `feasibility-reviewer`)

### Decisions settled by the user

- **Honest insufficient evidence keeps its findings:** A terminal identity-matching artifact that reports insufficient evidence for some paths still contributes findings while recording incomplete coverage. Missing, duplicate, or non-derivable accounting still contributes nothing. (`scope-guardian-reviewer`; user directed)
- **Navigation-family qualification is a merge-time release gate:** An unqualified family is not claimable as autonomous-review evidence, and this plan adds no runtime route-availability enforcement, preserving R17. (`coherence-reviewer`, `adversarial-document-reviewer`, `scope-guardian-reviewer`; user directed)
- **Live navigation probe becomes U2's exit gate:** Sequencing now blocks U3-U5 until at least one enabled navigation family passes a live snapshot-navigation probe. (`adversarial-document-reviewer`; user directed)
- **Computed budget removed from peer-completion rejection:** Budget is recorded metadata; consistency stays in host-side propagation tests so host arithmetic cannot discard real external coverage. (`scope-guardian-reviewer`; user directed)

### FYI observations

- Public docs should state that very large changes may routinely end as incomplete external coverage. (`product-lens-reviewer`)
- The budget scales on diff size, not navigation blast radius; a small core-interface change with many callers receives the baseline. (`product-lens-reviewer`)
- Nothing yet measures whether a below-threshold complete review finishes inside the baseline. (`adversarial-document-reviewer`)
- Timeout and fallback boundary coverage belongs to the mechanical suites, not the live eval tier. (`scope-guardian-reviewer`)

### Residual concerns

- Manifest accounting is structurally falsifiable but cannot prove review depth per path. (`scope-guardian-reviewer`, `adversarial-document-reviewer`)
- Snapshot materialization cost on large repositories has no measured baseline. (`adversarial-document-reviewer`, `product-lens-reviewer`)
- `pr-remote` and `branch-remote` remain on the in-process reviewer, so the complete-change guarantee covers a narrower slice of real reviews. (`adversarial-document-reviewer`)

### Deferred questions

- If no navigation family passes live qualification, does the change ship with the cross-model pass effectively unused, or does merge block? (`adversarial-document-reviewer`)
- Should unchanged-file fanout enter the budget formula once live navigation telemetry exists? (`product-lens-reviewer`)
- Should the human-facing Coverage surface report the directly-investigated versus represented path split? (`product-lens-reviewer`)

### Coverage

- Completed: `coherence-reviewer`, `feasibility-reviewer`, `product-lens-reviewer`, `scope-guardian-reviewer`, `adversarial-document-reviewer`.
- Cross-model pass: not run because the session serving family could not be attested under the automatic independence gate.
