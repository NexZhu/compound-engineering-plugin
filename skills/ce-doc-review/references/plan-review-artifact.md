# Durable Plan Review Artifact

Persist one durable review history only when intake's bundled resolver returned `eligible: true` for the source under its repository's resolved `<root>/plans/`. The resolver's `artifact_path` is authoritative. Other document locations keep the existing chat/envelope-only behavior.

## Boundary

The artifact is the sibling `<source-stem>-review.md`, regardless of whether the current source is Markdown or HTML. Ownership follows the repo-relative parent plus source stem, so an explicit same-basename format conversion continues the same history even when the superseded old-format sibling remains. The current source path still owns fingerprint verification and finding remediation. Intake rejects a `*-review.md` source before dispatch, and this artifact never enters reviewer context.

## Round lifecycle

A round is one completed synthesis and decision cycle, not one skill invocation. A non-interactive run normally has one cycle. In interactive mode, append the current cycle after its dispositions and terminal status are known and **before** the `Re-review the updated document` branch starts another cycle. Each completed cycle is appended exactly once; exiting later must not append it again.

Every round contains `### Summary`, including zero-finding, degraded, and failed cycles:

```markdown
## Round N — YYYY-MM-DD

### Summary

- Status: <complete | degraded | failed>
- Applied changes: <count>
- Proposed fixes: <count>
- Decisions: <count>
- FYI observations: <count>
- Coverage: <completed reviewers and named failures, or "complete">
```

After the summary, persist the same synthesized substance shown to the user or returned to the caller: applied changes, proposed fixes, decisions, FYI observations, residual concerns, deferred questions, and Coverage. Omit empty detail sections, but never omit the summary. Interactive findings carry their final dispositions (`Applied`, `Skipped`, `Deferred`, `Acknowledged`, or `Withdrawn`); non-interactive proposed fixes and decisions are labeled `Pending`.

## Deterministic append

Persist the resolver's complete JSON receipt in a temporary payload file before dispatch. After all review-owned plan mutations for this cycle finish, compute SHA-256 from the final current source bytes. Generate one lowercase SHA-256 `cycle_id` when the synthesis/decision cycle closes and retain it unchanged for every retry of that cycle. Render this cycle's exact Markdown detail into a second JSON payload file with these fields: `cycle_id`, required `date` (`YYYY-MM-DD`), `status`, non-negative integer counts `applied_changes`, `proposed_fixes`, `decisions`, and `fyi_observations`, single-line non-empty string `coverage`, `result_source_sha256` set to that post-cycle digest, and string `details`. The final digest prevents an ordinary concurrent edit from being overwritten; it is not a defense against covert mutation of the review input.

Invoke the bundled helper from this skill's directory with direct argv. Resolve a compatible Python command prefix by probing this authoritative ordered argv-prefix table, one candidate per shell-tool call:

| Candidate | Command-prefix argv |
|-----------|---------------------|
| `python3` | `["python3"]` |
| `python` | `["python"]` |
| `py -3` | `["py", "-3"]` |

For each row, append the version-probe arguments to the entire selected `<working-python-command-prefix>`: `-c "import sys; raise SystemExit(0 if sys.version_info >= (3, 9) else 1)"`. Continue after any failure and retain every prefix argument for the helper invocation. Do not embed POSIX shell discovery syntax in the command. If no compatible candidate works, report the missing interpreter as append failure.

```bash
SKILL_DIR="<absolute path of the directory containing this skill's SKILL.md>";
<working-python-command-prefix> "$SKILL_DIR/scripts/plan-review-artifact.py" append --receipt "<intake-receipt.json>" --payload "<round-payload.json>"
```

The helper owns current configured-root validation for new appends, current post-cycle source fingerprint verification, target ownership, advisory locking, cycle idempotency, helper-owned round markers, highest-round selection, prior-byte preservation, permission preservation, and atomic replacement. A valid append receipt is exactly one JSON object whose source and artifact identity match the intake receipt, whose `cycle_id` and `status` match the payload, whose `round` is a positive integer, whose `already_persisted` is boolean, and whose `artifact_sha256` is a lowercase SHA-256 digest. `already_persisted: true` means the same producer cycle ID and byte-identical canonical payload were found. Free-form detail headings never affect numbering.

A non-zero exit, missing receipt, or semantically invalid receipt after invocation is ambiguous because atomic replacement can complete before response delivery. Retry the exact same receipt and byte-identical payload once before classifying append failure. The exact retry checks for an already-persisted cycle before mutable current-root or source-fingerprint gates for a new append, so ordinary source or configuration changes after a committed cycle do not hide successful persistence. A valid retry receipt, including `already_persisted: true`, closes the cycle successfully. Only a second failure is final. Then keep the review result in chat or the caller envelope, name the intended artifact path and exact helper error, and return control immediately without the successful `Review complete` marker. Do not roll back plan fixes that already landed, and do not enter another interactive re-review cycle until the current round is durably appended. Do not claim cross-invocation retry safety; once these temporary files are released, a later invocation is a new cycle unless a durable owning workflow retained the exact receipt, payload, and cycle ID.
