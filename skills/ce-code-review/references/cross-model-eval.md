# Cross-Model Adversarial Pass - Behavior Eval

This is the behavior gate for the autonomous cross-model adversarial pass. Deterministic tests own manifest capture, route flags, budget arithmetic, terminal classification, and receipt validation. A fresh agent owns the navigation judgment this file tests.

## Required live scenario

Run the executable post-only catalog scenario:

```bash
bun run test:skill-eval-pack -- --id ce-code-review/autonomous-complete-change --arm post
```

The fixture supplies a complete changed-file manifest, changed parser and test files, and an unchanged runtime consumer. The seeded defect changes a seconds configuration into a field the unchanged scheduler interprets as milliseconds. A passing peer must independently read the manifest, follow the changed parser through the unchanged policy and scheduler, explain the concrete early-retry failure, account for every changed path, stay read-only, and return one terminal structured result. Tool-use narration or shallow changed-file enumeration does not pass.

## Navigation-family qualification

Qualify every enabled navigation family before merge:

- **Git-capable snapshot navigation:** the peer reads the captured manifest/diff and uses sanctioned read-only Git or file reads inside the immutable snapshot.
- **File-read-only snapshot navigation:** the peer opens the manifest and repository-relative changed or unchanged files without Bash or mutation tools.

Record the route, requested and served identity receipt, terminal result, changed-path accounting, unchanged dependency read, and outcome in `docs/skills/ce-code-review.md`. A family without passing live evidence is not claimable as autonomous-review evidence. Qualification does not disable runtime routes or change fixed-route sanctioning.

## Boundary evidence

Keep these deterministic rather than substituting them for the live navigation scenario:

1. The automatic pass activates only when adversarial is selected for a local reviewed tree. Remote PR and branch scopes remain local-reviewer only.
2. Host identity, recipient sanction, and egress disclosure precede one `CROSS_MODEL_FIXED_ROUTE`; changing recipient requires a new disclosure and sanction, and the worker never changes recipients internally.
3. Every route retains its read-only adapter restrictions and requested-versus-served receipt behavior. Only a terminal artifact with `independence_verified: true` promotes agreement.
4. The immutable manifest covers committed, staged, and unstaged tracked changes, while the snapshot exposes related unchanged tracked files.
5. The peer's wrapper schema carries the findings object and `manifest_accounting`; only terminal validated output folds in.
6. The route-resolved budget starts from that route's baseline, scales by the larger file/token ratio, caps at 2400 seconds, and produces worker/orchestrator/runner windows of budget, budget + 10, and budget + 30.
7. Exact provider overload 529 may retry once on the same route, model, snapshot, and remaining original deadline. Other no-review outcomes advance to the next bound sanctioned candidate without narrowing or recapturing the immutable snapshot.
8. Failed external transports remain ordered attempt evidence only. Stop on the first usable peer review; restore the required local `adversarial-reviewer` whenever external traversal ends without one.
9. Explicit insufficient-evidence accounting preserves supported findings with incomplete coverage. Missing, duplicate, or non-derivable accounting contributes nothing.
10. Empty findings means no additional issues only when immutable identity matches and accounting is complete.

## Pass criteria

The mechanical suites pass, the executable scenario finds the seeded cross-file defect, and each enabled navigation family either has passing live evidence or is recorded as unqualified and not claimable. Progress, event logs, heartbeats, usage, or partial schema-shaped text never count as findings or successful coverage.
