<!-- ce-doc-review-artifact: v2 source-stem=ZG9jcy9wbGFucy8yMDI2LTA5LTA4LTE3MjAtZml4LXJldmlldy1jb250cm9sbGVkLXZlcmlmaWNhdGlvbi1wbGFu -->
# Review of `2026-09-08-1720-fix-review-controlled-verification-plan.md`

Source: `docs/plans/2026-09-08-1720-fix-review-controlled-verification-plan.md`

<!-- ce-doc-review-cycle: ec3c62746f495b3fe560559ccf423e22816d5dcb0a276480c69b715aa83b0837 payload=e27a178ab77da32a54f2c0e0b3572a6ee58f34a79c448a9bae38f597359966f1 -->
<!-- ce-doc-review-round: 1 -->
## Round 1 — 2026-09-08

### Summary

- Status: complete
- Applied changes: 0
- Proposed fixes: 1
- Decisions: 0
- FYI observations: 0
- Coverage: coherence, feasibility, adversarial complete; cross-model not run: no installed attested-different route

### Proposed fixes

- Pending: Include the always-loaded review mutation boundary in U1 (feasibility, P2, confidence 100). Add skills/ce-code-review/SKILL.md to the affected files and preserve report-only remediation authority.

### Residual concerns

- Fresh-host behavior remains unproven until implementation verification.
- OMP authoring may mask weaker-host judgment differences; Claude/Codex checks or precise capability gaps remain required.

<!-- ce-doc-review-cycle: af2b8cfbad694770c639aba8fca94d3666f422b103d9810bdd9e208184a57e44 payload=f84240bc50de3e1a4388462c63b22eedd797788844491849ce8ce3215951f4ee -->
<!-- ce-doc-review-round: 2 -->
## Round 2 — 2026-09-08

### Summary

- Status: complete
- Applied changes: 0
- Proposed fixes: 0
- Decisions: 0
- FYI observations: 0
- Coverage: coherence, feasibility, adversarial complete; cross-model not run: no installed attested-different route

### Review evidence

The second full-document review returned zero findings from coherence, feasibility and adversarial on fingerprint e4fac1eb7445327748fb640068a78d17268fe168c6d3b1eb9eadc0f5745473ca. It verified the U1 scope correction.

### Author-directed revision

Before implementation, the author required every source-changing experiment to run in an independent accurate copy, without writable aliases into original files or shared Git state. The in-place exception was removed after that reviewed snapshot. This round does not establish convergence on the revised bytes; a new full-document review was dispatched.

<!-- ce-doc-review-cycle: bee6249653e234adf4b8ba5e26c228c2bdae890c303cd58cbd236774a466158a payload=03eb8933c425e9c43d96fba06b9314cbd94274679d41b021ca2f183181b2d5ea -->
<!-- ce-doc-review-round: 3 -->
## Round 3 — 2026-09-08

### Summary

- Status: complete
- Applied changes: 0
- Proposed fixes: 0
- Decisions: 0
- FYI observations: 0
- Coverage: coherence, feasibility, adversarial complete; cross-model not run: no installed attested-different route

### Final review

- Reviewed fingerprint: sha256:95b9a895012378fa0d68c5384cd8d5607f5c926e87aa91fe5c5b554bd36cc84f
- Result fingerprint: sha256:95b9a895012378fa0d68c5384cd8d5607f5c926e87aa91fe5c5b554bd36cc84f
- Required and completed reviewers: coherence, feasibility, adversarial.
- Findings: none. Document-changing fixes: 0.
- Final document unchanged after review.

### Verification boundary

Independent-copy fidelity and process cleanup remain implementation-stage behavioral checks, not properties proven by document review.

## Implementation Review — 2026-09-09

### Scope

- Reviewed the complete implementation from parent `16591ab6f1e9bce20f744606ab824a49a983b38a` to commit `e721832fe6af428d29538a30588a22ac27e01148`.
- Covered all ten changed paths: top-level skill instructions, ordinary reviewer and validator templates, conditional-helper and trivial-PR propagation, user documentation, contract tests, and plan traceability.
- Later working-tree changes were excluded. Codebase Memory was unavailable; review used the exact commit diff and committed source snapshot.

### Findings

- **Resolved P2 — FAQ concurrency wording.** The FAQ now distinguishes report-only authority from controlled verification and permits concurrency only when effects do not interfere. The independent accurate-copy requirement for source-changing experiments remains in the document's main verification boundary; this review did not add another restriction or modify the FAQ again.
- **Withdrawn P1 — ordinary verification writes.** The earlier review treated the absence of a private-scratch-only rule for every test/build write as a defect. That was too broad: the plan permits controlled temporary output when reviewed state and user data are preserved, and the committed boundary states that condition. No concrete unsafe execution path was demonstrated, so no additional restriction was applied.
- **Withdrawn P1 — execution receipts absent from the commit.** The plan requires behavioral verification and an honest evidence record, not that runtime receipts appear in the Git diff. Their absence from the commit does not establish an implementation defect. The proposed requirement to add all runtime scenarios to CI or commit their receipts was withdrawn.
- **No remaining actionable findings.** The report-only/apply boundary, remote-ref scope, peer sandbox restrictions, cleanup conditions, validator paths, conditional helpers, trivial-PR judgment, and plan requirements were checked.

### Verification coverage

- Previously observed focused contract test: `84 pass / 0 fail`. No tests were rerun for this documentation-only record.
- Earlier implementation records reported successful fresh Codex temporary-output verification and an independent-copy experiment, plus a deterministic state-preservation and process-cleanup smoke. These are historical evidence, not a claim that this full review independently reproduced those outcomes. Attempts to re-check the original receipts and their exact correspondence to the reviewed commit were blocked by the tool interface; that verification remains incomplete.
- Claude CLI was unavailable during implementation. A Codex restraint sample loaded stale installed skill content and was excluded. Fresh OMP restraint evidence was decision-only; deterministic smoke is not fresh-agent execution. Cross-host restraint, dirty-state copying, interrupted-process behavior, and remote-scope runtime coverage were not independently established by this full review.
- The commit changes the instruction contract and tests; it does not provide an isolation executor or workspace manager.

### Final result

Source-contract implementation review: **no actionable findings**. The confirmed FAQ inconsistency is already fixed. External behavioral evidence was not fully independently revalidated in this review, so this result does not recertify U2 or the entire Definition of Done. That limitation is review coverage, not an established implementation defect or a requirement to commit runtime receipts.
