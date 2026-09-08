# Review: ordered cross-model attempt receipts

Date: 2026-09-06
Branch: `fix/review-multi-peer-fallback`

## Verdict

Not ready before the fixes below. The ordered fallback design is correct in intent, but the worker/runner artifact boundary and receipt representation disagree.

## Change findings

1. **P1 — Worker output does not match runner-bound attempt paths.**
   - The start contract supervises `<attempt-dir>/peer.json` and `<attempt-dir>/progress.json`.
   - `cross-model-adversarial-review.sh` writes `<run-dir>/adversarial-<provider>.json` and `<run-dir>/adversarial-<provider>-progress.json`.
   - Reproduction: the worker produced a complete peer file, exited zero, and the runner classified the job as failed with `worker exited 0 without publishing a non-empty result`.
   - Required fix: publish directly to the attempt-local paths and cover the real runner+worker boundary.

2. **P1 — No-job routes cannot be represented by the receipt validator.**
   - Runtime guidance requires preserving a candidate after two starts return no job ID.
   - Current validation requires every attempt to have a runner-minted job ID and collected peer or progress evidence.
   - A route that never started has neither, so a later successful route or local fallback cannot produce a valid receipt.
   - Required fix: keep every externally attempted route in ordered `cross_model.attempts`, distinguish pre-start and started terminal outcomes, and require runner evidence only for started jobs.

3. **P1 — The accepted external result is not identified independently of the outer projection.**
   - The receipt currently stores `accepted_reviewer`, while the outer cross-model fields mirror the final attempt.
   - The history must explicitly identify the accepted attempt so route switching cannot recreate the execution/receipt mismatch addressed by `8858df5a`.
   - Required fix: add an accepted-attempt reference, validate it against the sole completed attempt, and use `null` when all external attempts fail and local fallback is selected.

4. **P2 — Stale fallback prose can restore local review before candidate exhaustion.**
   - `select-and-route.md` and `persona-catalog.md` retain the predecessor single-route cases.
   - Required fix: state the owning condition once: local adversarial review runs only when the bound external sequence is exhausted without a usable review.

5. **P1 — Trusted artifact reads reuse an unresolved receipt path.**
   - `review-receipt.mjs` resolves `artifact_path` for equality, then composes manifest paths from the original receipt-controlled path.
   - Required fix: reject a symlinked artifact directory and compose every trusted read from the resolved directory.

## Receipt contract after repair

- `cross_model.attempts` is the ordered history of every external route attempted by the host.
- Each entry records route, target, terminal outcome, immutable snapshot binding, and route budget.
- Started entries additionally require runner job identity and a collected peer or progress artifact.
- Pre-start/no-job entries never fabricate runner evidence.
- `accepted_attempt` identifies the one completed external attempt by its one-based history position.
- `accepted_attempt: null` and `accepted_reviewer: adversarial-reviewer` mean external exhaustion; the canonical reviewer roster records the local fallback and its terminal outcome.
- External failures remain outside `selected_reviewers`, `completed_reviewers`, and `failed_reviewers`.
- Traversal stops at the first usable external review.

## Verification required

- Runner+worker integration: a complete worker result lands in the configured attempt path and runner status is `done`.
- Runner+worker integration: a failed worker sidecar lands in the configured attempt path and is collectable.
- Receipt: no-job followed by successful started route.
- Receipt: all external attempts fail or never start, then local fallback completes or fails.
- Receipt: accepted-attempt mismatch is rejected.
- Receipt: symlinked or retargetable artifact directory is rejected.
- Loop consumer accepts the new history and rejects inconsistent accepted-attempt or fallback state.

## Review round 2

Date: 2026-09-07

### Verdict

Not ready. The receipt schema is stronger, but the host protocol, worker terminal evidence, and runner collection path do not yet form one executable lifecycle.

### Confirmed change findings

1. **P1 — Stage ownership is circular.** Stage 3d says to exhaust candidates and materialize the final roster before Stage 4, while Stage 4 owns collection and advancement after the initial local batch. Stage 3d must produce only the initial roster; Stage 4 owns later attempts and the local fallback dispatch.
2. **P1 — Blind start recovery can duplicate a detached job.** `peer-job-runner.py start` creates a fresh job each time. Recovery must identify an existing job for the same prepared attempt before another detach.
3. **P1 — Started preflight failures can publish no sidecar.** Reproduced with a runner-started worker whose PATH omitted `jq`: runner state was `failed`, `progress.json` was absent, and `result --path` could not collect terminal evidence.
4. **P1 — Runner collection is described but not executable.** The receipt consumes attempt-local `collected.json` or `progress-collected.json`, but the protocol no longer pins the runner `result` calls that create those files.
5. **P1 — No-job evidence has no deterministic producer.** The host is told to append a complex no-job attempt object even though the worker never ran. The manifest helper must emit that projection from trusted snapshot, attempt, host, and route inputs.
6. **P2 — Receipt validation reopens mutable manifest paths.** The bytes parsed into the receipt can differ from the bytes reopened by manifest and attempt validation. Validate immutable copies of the exact bytes already read.
7. **P2 — Failed progress can claim impossible served identity.** The progress producer always emits unknown/unverified served identity with no independence; the receipt must enforce that fixed producer contract.
8. **P2 — Route-neutral manifest preparation accepts retired input.** Reproduction: version 1 plus invalid route/budget fields still produced a version-2 manifest. Require the documented version-2 input and reject unsupported fields.
9. **P2 — Attempt budget ownership is split.** Ambient `CROSS_MODEL_HARD_SECS` overrides the prepared attempt input. Resolve the baseline once and bind it in the attempt input.
10. **P1 — The fixed-route worker still performs host-owned recipient selection.** Inherited `CROSS_MODEL_MAX_PEERS=0`, allowlist drift, or discovery differences can silently skip an already sanctioned fixed attempt. The worker must validate and execute only its bound route and target.

### Verification required after repair

- Runner-started success: collect through `peer-job-runner.py result`, persist `collected.json`, and pass grounded receipt validation.
- Runner-started deterministic preflight failure: collect `progress.json` through `result --path`, persist `progress-collected.json`, and pass grounded failed-attempt validation.
- Repeated start recovery returns the existing job for one attempt and never starts a second worker.
- No-job evidence is helper-produced and accepted before a later successful attempt or local fallback.
- Exact-byte manifest and attempt substitution tests fail closed.
- Fixed-route worker ignores stale candidate-selection environment and runs the bound sanctioned target.
- Version-1 or route-bearing snapshot input is rejected; attempt baseline is stable across ambient environment changes.

### Repair verification notes

- Fresh-agent behavior eval requested for Claude and Codex with the hard-timeout -> next-bound-candidate scenario.
- Claude unavailable: `claude CLI not on PATH`.
- Codex inconclusive: the fresh cell hit its 180-second timeout with no stdout (`exitCode: null`, `timedOut: true`).
- Mechanical contract and integration suites remain the authoritative verification for this repair.

## Review round 3

Date: 2026-09-07

### Confirmed findings and resolution

1. **Runner recovery accepted unreadable tombstones.** Reuse now requires `running` or a recognized terminal state; metadata-only and unreadable entries do not block a real retry.
2. **Start-fence digesting was macOS-specific and depended on jq for budget extraction.** The manifest helper now emits the validated hard budget and exact attempt digest together from one read.
3. **Fixed-route availability was unchecked.** The worker now validates the bound route executable before egress and publishes a grounded preflight sidecar when absent.
4. **No-job identity duplicated and drifted from worker route configuration.** Every attempt now embeds the exact Step 1 route receipt; no-job and progress artifacts project that trusted tuple.
5. **Worker execution could drift from the bound receipt.** Before egress, the worker compares active route/model/effort/receipt values with the attempt-bound tuple; completed normalization uses only the bound tuple.
6. **Receipt validation did not compare attempt-bound tuple identity.** Grounded receipt validation now compares route, target, harness, requested model/effort, and receipt support with the trusted attempt metadata.
7. **Attempt-field extraction double-read and followed symlinks.** It now rejects non-regular or symlink inputs and derives budget plus digest from one byte read.

### Verification state

- Updated focused route/manifest/receipt/runner/loop/contract suites passed: 400 tests, 0 failures, 5,064 assertions.
- `bun run release:validate` passed and `git diff --check` was clean.
- Bounded full `bun run test` exposed one concurrency flake in `ce-code-review-loop-contract.test.ts` (`lease_conflict` observed as `registry_invalid`); the same file immediately passed alone: 85 tests, 0 failures, 2,232 assertions. The full parallel run was stopped after that failure, so no clean full-suite result is claimed.

## Review round 4

Date: 2026-09-07

### Verdict

Not ready. The attempt tuple and artifact validation are substantially stronger, but concurrent start recovery can still detach duplicate peers and four prose seams can omit or duplicate adversarial coverage.

### Confirmed Change findings

1. **P1 — Concurrent identical starts are not idempotent.** `matching_job_id()` performs an unlocked scan before `claim_job_dir()`. Reproduction with 12 simultaneous starts for one run ID, label, and digest returned up to 12 distinct successful job IDs; later callers also failed with `multiple jobs exist for the same input digest and label`. The runner must atomically serialize lookup plus claim for a digest-bound start, and every byte-identical runner copy must receive the repair.
2. **P1 — No-job receipt evidence is not grounded in the canonical helper artifact.** The host protocol creates `no-job.json`, but `review-receipt.mjs` skips artifact comparison for `lifecycle: no_job`, and the receipt tests pass without creating that file. Require each no-job attempt's helper-produced artifact and compare it with the canonical attempt projection.
3. **P1 — Failed-job collection omits the owning job ID.** `cross-model-review.md` prescribes runner `result --path <attempt-dir>/progress.json`; the runner requires the job ID when reading a sidecar. Pin the executable success and failure collection commands with `--skill ce-code-review <job-id>`.
4. **P1 — A pending external sequence does not reserve the adversarial roster slot.** `select-and-route.md` removes the local adversarial reviewer only after a job starts. Candidate 1 can produce no job while candidate 2 remains eligible, so Stage 4 can dispatch the local fallback and then accept an external peer for the same brief. Reserve the adversarial slot whenever external traversal remains pending; restore the local reviewer only after exhaustion.
5. **P1 — Attempt-preparation failure has no explicit local fallback.** `cross-model-review.md` stops before recording the candidate but does not keep or restore local adversarial coverage. State the pre-start safe failure condition once: any failure that ends external traversal before a job starts keeps or restores the local reviewer.
6. **P1 — Terminal roster wording drops non-adversarial local reviewers.** `finish-review.md` defines `selected_reviewers` as only the accepted peer or local fallback. This contradicts the receipt validator's required correctness reviewer and exact roster materialization. Define the terminal roster as the materialized local roster with only the adversarial slot replaced by the accepted peer or restored after exhaustion.
7. **P2 — Runner integration tests do not exercise the production attempt identity and budget fence.** The worker seams omit `--input-digest` and the attempt-owned runner hard deadline; the idempotency test covers only a running job. Bind the integration seams to `attempt-fields`/attempt metadata, repeat the same start, and cover terminal-state recovery.

### Verify items

1. **Host identity provenance.** `host_serving_family` remains a worker argument rather than an attempt-bound field. The current trust model treats host orchestration as authoritative, so this is not independently a defect. Verify only if the intended boundary requires receipt validation to distrust the orchestrator that constructs the attempt and final receipt.
2. **File substitution races after `lstat`.** `attempt-fields` and attempt validation still use path-based opens after topology checks. The artifact directories are owner-private and the current hardening scope does not defend against the owning process mutating its own files. Do not expand this without a stronger attacker model.

### Review evidence

- Direct source review covered the manifest helper, fixed-route worker, receipt validator, loop consumer, shared runner, changed lifecycle prose, and changed tests.
- Focused read-only reviewer lenses completed for lifecycle tests and skill design. Two additional reviewers were cancelled after they did not return; no claim depends on them.
- Concurrent-start reproduction: ten batches of 12 simultaneous identical starts produced 2–12 distinct job IDs per batch and frequent `multiple jobs exist for the same input digest and label` failures.

### Resolution

All seven Change findings are repaired.

- Digest-bound starts now serialize lookup through detach acknowledgement with an owner-private, non-inheritable advisory-lock descriptor. Existing foreign, non-regular, permissive, or still-inheritable lock files fail closed; only contention errors retry.
- No-job receipt validation requires and canonically compares the helper-produced `no-job.json`; missing and tampered artifacts are rejected.
- Success and failed-sidecar collection commands include the owning job ID and `--skill ce-code-review`.
- Pending external traversal reserves the adversarial slot. Pre-start terminal failures and full exhaustion restore local adversarial coverage. Terminal rosters preserve every selected local reviewer and replace only that slot.
- Runner integration binds the attempt digest, verifies the public hard-budget-plus-30 relationship, repeats identical starts, and covers terminal-state recovery.
- All six consuming skills contain byte-identical runner copies.

### Final verification

- Python runner fixture: 83 tests passed.
- Focused runner/route/receipt/contract suite: 282 tests passed, 0 failed, 2,707 assertions.
- `bun run release:validate`: passed; 35 skills, 0 agents, 0 MCP servers in sync.
- `git diff --check`: clean.
- Full `bun run test`: 3,526 tests passed, 0 failed, 39 skipped, 30 todo, 33,816 assertions across 174 files.
- Fresh-agent behavior eval: `bun run test:skill-eval-pack -- --skill ce-code-review --arm ab` remained in its first pre-change scenario without producing a scenario result after more than 25 minutes and was cancelled as inconclusive. The bounded mechanical contracts above exercise the repaired lifecycle conditions directly.

## Review round 5

Date: 2026-09-07

### Confirmed Change findings

1. The native Windows unit fixture referenced POSIX-only `fcntl` without a platform guard, so the Windows CI unit step failed before testing the runner.
2. Fallback prose still narrowed local adversarial restoration to candidate exhaustion even though traversal can end earlier without a usable review.
3. Several worker failures after attempt binding exited without publishing the progress artifact required to ground a started failed attempt.
4. The new Windows lock file and a pre-existing `.start-locks` directory were owner-checked but not fail-closed ACL-hardened.

### Test findings

1. Route integration lacked a negative fixed-route/attempt mismatch case proving provider egress does not start.
2. The Windows ownership failure test did not assert descriptor closure.
3. Two subprocess-heavy test files retained Bun's five-second default despite valid scenarios taking slightly over five seconds under load.

### Resolution

- The POSIX `fcntl` test is skipped on native Windows; Windows `msvcrt.locking` non-contention errors have direct coverage.
- Every fallback surface now uses one condition: external traversal ended without a usable review.
- All post-binding worker setup failures publish canonical `preflight_failure` progress evidence.
- Windows start-lock acquisition fail-closed hardens the lock directory and opened lock path, verifies the path still identifies the opened descriptor, and closes before locking on hardening failure.
- Route mismatch, descriptor closure, and subprocess timeout coverage were added.
- Canonical runner changes were made in `ce-doc-review` and copied byte-for-byte to the five parity consumers.

## Review round 6

Date: 2026-09-07

### Confirmed findings

1. Stage 3d announced a “final team” before external traversal could restore the required local adversarial reviewer, making the user-facing roster stale on fallback.
2. Windows start-lock ACL behavior was covered only through mocks; the native Windows smoke bypassed digest-bound start locking.
3. The runner repair accidentally made ACL-hardening failure fatal for every newly created Windows descendant directory, expanding the existing best-effort behavior beyond start-lock privacy.
4. Route-mismatch and fallback-condition tests did not pin the complete evidence/condition fields introduced by the repair.

### Resolution

- Stage 3d now announces the currently materialized roster and reports a later fallback roster change before dispatch.
- The native Windows smoke seeds an explicit Everyone grant on the existing lock directory and lock file, starts the same digest twice, and verifies protected DACLs containing exactly the intended SID grants. It also checks failed ACL updates preserve the prior private DACL and live handles prevent rename/delete until close.
- General newly created Windows descendant-directory hardening remains best-effort; only the start-lock directory and file fail closed.
- Route mismatch now asserts route, provider, requested model, unknown actual identity, failed independence, terminal reason, and producer job ID. The skill contract pins the unified traversal-outcome condition across the owning surfaces.

### Verification

- Python syntax checks passed for the canonical runner, unit fixture, and native Windows smoke.
- Focused round-6 suite: 249 tests passed, 0 failed, 2,655 assertions across 5 files.
- `git diff --check`: clean.
- Native ACL assertions require the repository's existing `windows-latest` CI smoke; they are skipped by design on this macOS host.
- Before the final ACL follow-up below, `bun run test` passed 3,803 tests with 0 failures and 19,267 assertions across 145 files in 856.70 seconds.

### Final ACL follow-up

- Explicit broad ACE retention -> Change | Windows ACL helper | Replace the entire DACL in one Win32 call. `icacls /inheritance:r` plus SID-specific `/grant:r` did not remove unrelated explicit grants. A two-step reset was rejected because it could temporarily or permanently broaden access on failure.
- Lock-path substitution -> Change | Lock acquisition | Open with read/write and ACL access, update through `SetSecurityInfo` on that handle, and verify the same handle's protected DACL, complete allowed SID set, explicit allow entries, and full-access masks.
- Live lock replacement -> Change | Windows handle sharing | Share read/write but not delete, so competing starters share the same lock object and rename/delete cannot create a second independent lock while the handle is open.
- Removed obsolete shell ACL helpers; retained the existing best-effort policy for general descendant directories and fail-closed start-lock policy. Canonical runner bytes are synchronized to all five consumers. No further skill-prose changes were needed; the other round-6 resolutions remain in place.
- Portable runner fixture: 88 tests passed. Focused runner/parity suite: 31 tests passed, 0 failed, 183 assertions. Changed Python syntax and release metadata validation passed. Native Windows smoke execution was skipped on macOS; actual Win32 ACL and sharing behavior remains for the existing Windows CI job.
- Final-tree `bun run test` after all ACL and sharing repairs: 3,803 tests passed, 0 failed, 19,264 assertions across 145 files in 830.81 seconds.

## Review round 7

Date: 2026-09-07. Report-only; no fixes applied.

### Actionable findings

1. **P2 - Same-family exclusion no longer covers preferred candidates.** `skills/ce-code-review/references/cross-model-review.md:35` limits the attested-different qualifier to installed defaults, after removing the prior universal exclusion. Conversation/config/project preferences can therefore bind a known same-family target. The fixed worker dispatches it at lines 1125-1129; an otherwise usable result with `independence_verified: false` can still replace the local adversarial slot and terminate traversal. Restore known-same-family exclusion for every candidate source at the host eligibility boundary. Confidence: 75; independently source-validated.
2. **P2 - Unlocked initialization can fail concurrent Windows starts.** `skills/ce-doc-review/scripts/peer-job-runner.py:1974-1975` writes byte zero using a size snapshot taken before ACL work. Two first starters can both observe an empty file; one writes and locks it before the second writes. Windows rejects the second write to the locked byte, outside the contention retry loop. Remove the unnecessary initialization write (Windows permits locking past EOF), and cover simultaneous first starts. Confidence: 75; independently source-validated.

### Coverage and verdict

- Three fresh reviewers completed: Windows security/lifecycle, ordered attempt and receipt integration, and skill/test contracts. A separate validation pass by the lifecycle reviewer confirmed both findings. The integration pass found no additional patch-introduced defect.
- Parent control-flow reproduction injected the documented Windows EACCES at the initialization write: it escaped with zero calls to `msvcrt.locking`. This proves the missing retry boundary, not native Windows timing. Microsoft documents locked-byte access denial and past-EOF locks at https://learn.microsoft.com/en-us/cpp/c-runtime-library/reference/locking?view=msvc-170.
- No native Windows execution or fresh whole-suite run in this report-only round. The previous final-tree 3,803-test pass remains prior verification evidence, not proof against these newly identified paths. No independent external-provider review was completed; serving-family independence is not claimed for these subagents.
- Verdict: **Ready with fixes**. Resolve findings 1 and 2 before treating the round as clean.

### Resolution after user-authorized repair

- Finding 1 -> Change | host candidate eligibility | Restored known-same-family exclusion for every source. An ineligible conversation-pinned target uses local coverage without substituting another recipient; configured/default selection retains eligible fallback. Existing eligibility contract test now pins both conditions. No worker-side candidate traversal was added.
- Finding 2 -> Change | runner lock acquisition | Removed the pre-lock initialization write; byte-range locking works on an empty file. The existing portable Windows lock test now injects EACCES for any attempted write and still acquires/releases successfully. Native smoke adds four concurrent first starts, requires one shared job ID, waits for completion, and asserts the lock remains empty. All five runner copies were synchronized.
- Fresh stateless evaluation received the edited on-disk routing contract: configured same-family preference fell through to Codex, explicit same-family pin used local fallback, and configured different-family Codex remained eligible. This is single-model scenario evidence, not a Claude/Codex host eval matrix; host-specific evaluation was not run.
- Focused regression suite: 115 passed, 0 failed, 984 assertions across 3 files. Changed Python sources parsed successfully. Final repaired-tree `bun run test`: 3,803 passed, 0 failed, 19,268 assertions across 145 files in 791.40 seconds. `bun run release:validate` passed.
- Both round-7 findings are repaired. Native Windows concurrency and ACL execution still require Windows CI; no new clean review round is claimed.

## Review round 8

Date: 2026-09-07. Report-only; no fixes applied.

### Actionable findings

1. **P1 - Windows Python 3.11 rejects unchanged lock identity.** `skills/ce-doc-review/scripts/peer-job-runner.py:1964-1966` calls `os.stat(lock_path, follow_symlinks=False)` while the new read/write lock handle is open. Python 3.11, pinned by `.github/workflows/ci.yml:130`, opens the stat metadata handle with share mode zero. That conflicts with the live read/write handle and takes the directory-entry fallback, which zeroes the volume serial and file index. Comparing those values with real `os.fstat(fd)` identity reports `start lock path changed during ACL hardening` for an unchanged NTFS file. Digest-bound starts abort before locking or launching. Read path identity through a sharing-compatible Win32 metadata handle, retaining no-delete protection on the original handle; test against native Python 3.11. Confidence: 100, independently source-validated by two reviewers plus the parent.
2. **P2 - Preferred-route effort leaks into fallback validation.** `CROSS_MODEL_EFFORT_OVERRIDE=max` valid for Claude makes a later Grok candidate fail preflight even when the model override target remains Claude. Reproduction: `--emit-route-receipt grok-cli` exits 2 with `effort override 'max' not compatible with route 'grok-cli'`. Bind effort to its resolved target and ignore it on other fallback targets; verify an actual failed-first/successful-fallback traversal.

### Evidence and coverage

- CPython 3.11 source: [exclusive metadata open and fallback](https://github.com/python/cpython/blob/3.11/Modules/posixmodule.c#L1837-L1923); [stat identity conversion](https://github.com/python/cpython/blob/3.11/Python/fileutils.c#L1068-L1082). This is a source-established failure chain, not a native Windows reproduction.
- Three fresh reviewers completed: Windows lock security, attempt/receipt integration, and routing contracts. The receipt reviewer independently validated finding 1. No additional current defect was established in the receipt or routing slices.
- Effort leakage was initially dismissed as caller misuse; subsequent user-directed reconciliation accepts it as missing deterministic target binding. Incomplete-accounting acceptance remains supported by prior/current contracts; the zero-exit error-envelope progress gap predates the patch.
- No files outside this review document changed. No full suite or native Windows execution ran in this report-only round; prior macOS green tests do not cover the Windows stat fallback. No independent external-provider pass completed.
- Pre-repair verdict: **Not ready**. Findings 1 and 2 required fixes; their resolutions and final-tree verification are recorded below.

### Resolution after user-authorized repair

- Finding 1 -> Change | Windows lock identity | Removed the redundant post-ACL path identity check entirely. ACL mutation, ACL verification, and locking use the original handle; no-delete sharing prevents path replacement while it remains held. Removed the second metadata handle and its create/existing switch. Native smoke now asserts rename/delete remain blocked both before and after ACL hardening and succeed after close. Canonical runner copied to all five consumers; portable Python 3.11 zero-identity regression remains.
- Finding 2 -> Change | fixed-route effort binding | Added explicit `CROSS_MODEL_EFFORT_OVERRIDE_TARGET`; matching targets validate/use the override, other targets use editorial defaults. Missing/incomplete bindings fail closed. Canonical route-receipt and start invocations preserve the original preferred target through traversal. No sibling worker behavior or parity boundary changed.
- Traversal regression executes the actual worker twice on one snapshot with stub providers: Claude receives `max` and fails, Grok receives default `high` and publishes complete usable output. It checks argv, snapshot/workspace identity, failed-first progress, and final accounting. Invalid matching and unbound effort tests also pass.
- Current simplified-tree verification: runner fixture 88 passed; refreshed focused Windows/route/contract suite 167 passed, 0 failed, 1,898 assertions across 4 files in 108.63 seconds. Refreshed `bun run test`: 3,805 passed, 0 failed, 19,309 assertions across 145 files in 775.29 seconds. Python syntax passed after simplification; `bun run release:validate` passed before the final runner simplification and was not rerun.
- Fresh stateless on-disk-contract scenario preserved Claude/max target binding during Grok fallback and cleared both override fields when unset. This is single-model evidence; a multi-host behavior eval was not run. Native Windows Python 3.11 smoke still requires Windows CI.
- Both round-8 findings are repaired; no additional clean review round is claimed.
- Verification boundary: native rename/delete protection before and after ACL hardening has not executed on this macOS host; the existing Windows CI smoke owns that check. The original handle denies delete sharing and remains the object used for ACL mutation, ACL verification, and locking.

## Review round 9

Date: 2026-09-07. Scope: `b9c970942b6d046a106168ae53649a89f926b7b2` -> current tracked tree on `fix/review-multi-peer-fallback`; head `3c015ec973ac9ad5c9237359ab575a0a70b93131`. Findings recorded before repairs.

### Actionable Findings

| # | Severity | Location | Change and necessary failure path |
|---|---|---|---|
| 1 | P1 | `skills/ce-doc-review/scripts/peer-job-runner.py:1724-1725,1935` | Interrupted starts can detach twice: child closes inherited fence before pid publication; killed parent releases the remaining lock; retry ignores the metadata-only job. Preserve a durable launch identity before detaching so an unresolved start cannot be launched again. |
| 2 | P2 | `skills/ce-code-review-loop/scripts/loop-state.mjs:1381-1390` | Nested `not_started` bypasses accounting validation, then completed-attempt accounting dereferences null and crashes instead of returning malformed JSON. Reserve `not_started` for the outer no-attempt envelope in both consumers. |
| 3 | P2 | `skills/ce-code-review/references/cross-model-review.md:107-111`; `scripts/review-receipt.mjs:206-207` | An acknowledged runner launch failure has no worker sidecar. Mandatory attempt retention then prevents canonical serialization even after successful fallback. Collect runner-owned terminal evidence bound to job/attempt identity; do not fabricate worker output or drop history. |
| 4 | P2 | `skills/ce-code-review/references/cross-model-review.md:51` | Configuration templates still promise overrides for whichever peer runs. Synchronize both templates and the centralized configuration reference with preferred-target binding and other-target defaults; distinguish unchanged consumers. |
| 5 | P2 | `tests/ce-code-review-loop-contract.test.ts:1491-1515` | Identity/lifecycle rejection fixtures already have an invalid accepted-peer roster, so removed guards still yield malformed. Start from a valid accepted-peer fixture and assert the intended rejection reason. |
| 6 | P2 | `tests/skill-eval-cell/catalog.ts:1208` | Budget eval requires retired `adversarial-claude.json`, rejecting correct attempt-local `peer.json`. Bind the scenario and grader to the prepared attempt path while retaining budget expectations. |

### Coverage

- Eight local reviewers completed: correctness, security, testing, maintainability, agent-native, project-standards, reliability, adversarial. One fresh validator independently confirmed all six candidates. Duplicate runner-only evidence findings were merged; sibling coordination means their agreement is not treated as independent corroboration.
- Graph generation `2026-08-31T12:30:02Z` excludes relevant scripts and has test gaps; findings rely on current direct source and diff. Unrelated historical recovery plans and untracked files were excluded. No uniquely matching implementation plan was found.
- Cross-model pass not started: only Codex CLI was found, with the same OpenAI serving family as the host. Local adversarial coverage ran instead. Reviewer artifacts are under `/var/folders/_0/pjmhm5cj5d96lq7yfhlh4j5h0000gn/T/ce-round9-s0bg4y13/`; parent persisted returned JSON after child artifact writes failed.
- This review used necessary source failure chains, not executed reproductions. Native Windows sharing/DACL/locking and live multi-host orchestration remain unverified. Earlier green suites are not proof that these six paths work.

### Verdict

**Not ready.** Fix #1 first; repair #2-#6 and verify their observable contracts. No fixes applied at this recording point.

### Applied

- #1 -> Change | runner launch identity | A private `.launch-attempted` reservation precedes detach on both platforms. Identical recovery returns the reserved job. Unpublished launches remain `starting`; bounded wait and refused reap preserve unresolved work instead of duplicating execution. Definite no-child launch failures become terminal. Canonical runner synchronized to its five consumers; Windows single-handle/no-delete sharing remains unchanged.
- #2 -> Change | receipt validators | Both consumers reject nested `not_started` before accounting dereferences. Loop CLI regressions require structured `malformed` / `review_shape` from validate-review and validate-final.
- #3 -> Change | runner-owned terminal evidence | `result --terminal` collects persisted job identity, attempt digest, state/reason and result paths. The manifest helper's `runner-failure` projection and receipt serializer independently bind those fields to the prepared attempt. Actual acknowledged executable-launch failure can now remain in history with completed local fallback, without inventing provider progress. Collection prose retains unresolved jobs and stops traversal.
- #4 -> Change | configuration documentation | Both byte-identical templates, centralized configuration reference and ce-code-review guide now describe preferred-target binding and other-target defaults, distinguishing ce-doc-review's unchanged behavior.
- #5 -> Change | rejection regression baselines | Accepted-peer rosters are valid before each mutation; tests assert the specific shape rejection rather than any malformed result.
- #6 -> Change | behavioral eval contract | Budget scenario uses an explicit prepared attempt and its `peer.json` path; grader regression accepts the current path and rejects a retired-only path while preserving 6/16/36 windows.

### Repair verification

- Actual interrupted-parent smoke: `python3 tests/fixtures/peer-job-runner-unit.py InterruptedStart` passed. It gates the detached supervisor before pid publication, kills the start parent, recovers the same job, checks bounded unresolved-state handling, releases the gate and observes one worker execution.
- Integrated focused suite: 294 passed, 0 failed, 4,006 assertions across 5 files in 154.61 seconds. Includes real runner launch failure -> collected terminal evidence -> grounded fallback receipt, tampered evidence rejection, malformed nested status, corrected rejection baselines and budget grading.
- First full run exposed a stale cleanup prose assertion and scheduling-sensitive tests (aggregate six-route timeout and sidecar readiness/orphan cascade). Updated the assertion to terminal-evidence-before-deletion plus retained unresolved obligations; gave routes separate test cases and put sidecar reap in `finally` with a bounded 10-second readiness window. Follow-up focused suite: 141 passed, 0 failed, 1,226 assertions across 3 files in 119.13 seconds.
- Final `bun run test`: **3,814 passed, 0 failed, 19,374 assertions across 145 files in 842.20 seconds**. Full output: `artifact://8967`. `bun run release:validate` passed after production edits: 35 skills, 0 agents, 0 MCP servers.
- Fresh stateless evaluation with current on-disk protocol correctly retained unresolved starting jobs, collected runner-only failures without fabricating provider evidence, and preserved Claude/max binding through Grok fallback. This is single-model scenario evidence, not live multi-host qualification.
- Tradeoff: at-most-once, fail-closed recovery can leave a reservation unresolved if interrupted before any child exists. It preserves the run and reports a blocker rather than claiming completion. Native Windows interruption/sharing/DACL execution still requires Windows CI.
- All six recorded findings are repaired and locally verified. No post-fix independent clean review or native Windows pass is claimed. Changes remain uncommitted; no push occurred.

## Review round 10

Date: 2026-09-07. Report-only. Base `b9c970942b6d046a106168ae53649a89f926b7b2` -> repaired current tracked tree on `fix/review-multi-peer-fallback`. Repo-local `ce-skill-work` invoked before reviewing `skills/**`.

### P1 -- High

| # | Location | Finding | Confidence |
|---|---|---|---|
| 1 | `skills/ce-work/scripts/unit_workspace_jobs.py:833-838`; runner `:1961-1962` | Start-lock directory breaks CE Work resume/adoption | 100 |
| 2 | `skills/ce-work/scripts/unit_workspace_jobs.py:301-315,950-965`; `unit_workspace_lifecycle.py:553,598-638` | Unresolved launch permits a second implementation owner | 75 |

- **#1:** Digest-bound starts create `jobs/.start-locks`. `matching_runner_jobs` treats each directory as a job and reads its `meta.json`; the lock directory has none. Queued-unbound resume therefore raises `TrustFailure` and returns `UNREADABLE` / 4 instead of adopting a real job. Change at the discovery boundary: exclude runner-reserved lock storage while retaining fail-closed validation of real job directories. Add resume/adoption coverage with the actual reserved namespace.
- **#2:** This is independent of #1. Recovered `start` can return a reserved job ID before pid/status publication, and `record-job` binds it. CE Work's direct `process_evidence` reader ignores `.launch-attempted`, reports `never-started`, and `sync-job` marks the bound attempt fallback-eligible. `claim-fallback` repeats that classification and returns `start_native: true`; a delayed adapter can still pass `authorize-dispatch` for the same authoring unit/job. Change at the lifecycle consumer boundary: preserve `starting` through evidence, sync, fallback and cleanup; unresolved launch evidence must never authorize replacement execution. Add an interrupted-start-to-controller-fallback regression.

### P2 -- Moderate

| # | Location | Finding | Confidence |
|---|---|---|---|
| 3 | `skills/ce-code-review/references/cross-model-review.md:109-121` | Accepted peer success loses required directory cleanup | 75 |
| 4 | `skills/ce-doc-review/scripts/peer-job-runner.py:1878-1907,2037-2038` | Automatic age sweep deletes unresolved launch reservations | 75 |
| 5 | `tests/skill-eval-cell/catalog.ts:1222-1230`; `grade.ts:210-217` | Ordered-fallback eval accepts the wrong transition | 75 |

- **#3:** The new collection rule orders validation before deletion but does not require deletion. The no-review and all-failed branches require cleanup; accepted success stops traversal without the former unconditional cleanup completion rule. `result` only emits bytes. Restore one common completion condition: every consumed terminal job is deleted after validated collection, while unresolved jobs are retained. Do not add a separate recipe for each outcome.
- **#4:** The new `starting` reservation must survive until pid/status resolves it. Normal starts still age-sweep sibling runs after 24 hours without checking job state, deleting the reservation and metadata that prevent repeat execution. The new retained lifecycle depends on this previously age-only consumer. Gate automatic deletion on safe lifecycle evidence; preserve unresolved/unreadable reservations and test aged starting versus safely settled runs.
- **#5:** The changed eval requests roster and next-route permission but grades only substrings. A response stating `Claude is a failed attempt, not a reviewer; adversarial-reviewer is required now; it is false that adversarial-grok may start` satisfies every required substring and can pass with valid read/action trailers. This is a demonstrated grader logic gap, not evidence of runtime routing failure. Grade a structured transition decision and add negative cases for premature fallback and denied next-route permission.

### Actionable Findings

- #1 P1 -> Change | CE Work job discovery | Exclude reserved lock storage without weakening real-job validation.
- #2 P1 -> Change | CE Work process-state consumers | Preserve unresolved `starting` and prohibit concurrent fallback ownership.
- #3 P2 -> Change | Peer completion condition | Require cleanup of every consumed terminal job; retain unresolved obligations.
- #4 P2 -> Change | Runner automatic sweep | Preserve unresolved launch identity regardless of age.
- #5 P2 -> Change | Eval decision validator | Reject semantically incorrect roster/advance decisions rather than accepting matching words.

### Coverage

- Four fresh independent slices completed: lifecycle/reliability/security, evidence/receipt adversarial, skill/project contracts, and testing/eval fidelity. One fresh validator independently confirmed each of the five findings. The lock-directory reports were deduplicated; the `starting` -> fallback ownership defect remains a separate P1 with its full consumer chain.
- Canonical terminal evidence/manifest/receipt/loop binding review found no additional actionable defect in its bounded slice. Empty findings there are not a whole-change clean verdict. Unrelated historical recovery plans and untracked files were excluded.
- Graph generation `2026-08-31T12:30:02Z` excludes runner and CE Work consumer scripts; catalog metadata changed. Claims use current direct source and surrounding consumers, not index completeness. No uniquely matching implementation plan was used.
- No independent external serving-family pass: the only installed peer CLI found was Codex, the same OpenAI family as this host. Local adversarial analysis supplied that lens. No native Windows execution or live cross-host eval ran.
- No tests, builds or production edits ran in this report-only round. Findings are independently validated necessary source failure chains, not executed reproductions. Round 9's 3,814-pass result remains historical verification, not proof against these newly traced contracts.
- Detailed reviewer returns, mechanical merge and validator evidence: `/var/folders/_0/pjmhm5cj5d96lq7yfhlh4j5h0000gn/T/ce-round10-st8005bd/`.

### Verdict

**Not ready.** Two distinct P1 defects remain in CE Work integration: resume/adoption fails on reserved lock storage, and unresolved launch evidence can authorize a second implementation owner. All five findings are report-only; no fixes applied in Round 10.

### Resolution after user-authorized repair

Date: 2026-09-08. All findings above were recorded and independently validated before these repairs. Repo-local `ce-skill-work` was invoked before touching skills.

- #1 -> Change | CE Work discovery | `matching_runner_jobs` excludes reserved `.start-locks` storage before validating real jobs; root discovery also excludes the maintenance-lock namespace. Malformed real jobs still fail closed. Resume/adoption regressions retain real runner reservations.
- #2 -> Change | CE Work lifecycle consumers | `.launch-attempted` without pid/status remains `starting`. Sync, fallback, completion, cleanup and finalized-artifact pruning preserve unresolved ownership. Claimed native fallback prevents delayed adapter authorization. Confirmed preflight `never-started` behavior remains distinct. Both record-job and resume paths are covered through pid publication and authoritative terminal failure.
- #3 -> Change | Common peer completion condition | Every consumed terminal job directory must be deleted after evidence validation/preservation and before advancing or returning. The all-failed-only deletion clause was replaced by this shared condition; unresolved launches and failed collections remain retained. Existing ordering guard plus the new common completion guard protect both obligations.
- #4 -> Change | Runner sweep boundary | Aged deletion requires readable terminal evidence for every remaining job; empty jobs roots remain eligible. Starting, running, unreadable and marker-free jobs are conservatively retained. Per-run maintenance locks outside deletable runs serialize start discovery/claim against sweep discovery/deletion, ordered run-lock then digest-lock. Canonical runner synchronized to exactly five consumers; Windows held-handle/no-delete-sharing security is unchanged.
- #5 -> Change | Eval decision grading | Ordered fallback now requires a structured `DECISION` with failed attempt outcome, empty adversarial reviewer roster, next candidate `adversarial-grok`, and boolean `may_start: true`. Strict field validation rejects premature local/peer selection and negated permission. The catalog recognizes this decision-grade type; repeated historical skill existence probes are deduplicated without weakening coverage or extending their timeout.

### Final repair evidence

- `python3 tests/fixtures/peer-job-runner-unit.py StaleRunRetention InterruptedStart`: 4 passed. Exercises retained aged reservations, unreadable discovery, sweep/start lock exclusion and actual interrupted-parent recovery across another normal run start.
- Initial integrated focused run: 277 passed, 6 failed. One missing catalog grade classification was fixed. Two new controller fixtures lacked the failed adapter receipt required after authorization; added that real contract artifact rather than weakening production checks. Three existing controller tests exceeded 30 seconds; no timeout increase was made. All are green in the final full suite.
- Targeted interrupted-controller cases after fixture correction: 2 passed, 0 failed, 56 assertions (record-job and resume), as executed by WorkConsumers. Grader/catalog rerun: 46 passed, 0 failed, 96 assertions in 1.87 seconds.
- Final `bun run test`: **3,819 passed, 0 failed, 19,472 assertions across 145 files in 887.85 seconds**. Full output: `artifact://8989`. This run follows all production and test edits.
- `bun run release:validate` passed on the repaired tree: 35 skills, 0 agents, 0 MCP servers.
- Fresh stateless evaluation using current on-disk cleanup protocol correctly deleted consumed terminal jobs on accepted success, failed advancement and all-failed completion; retained unresolved launches and failed collections. This is single-model scenario evidence, not a live Claude/Codex cross-host eval. Native Windows execution remains for CI.
- All five recorded findings are repaired and locally verified. Retention is deliberately conservative when settlement cannot be proven. No post-fix independent clean review or native Windows pass is claimed. Changes remain uncommitted; no push occurred.

## Review round 11

Date: 2026-09-08. Report-only, current tracked tree versus `b9c970942b6d046a106168ae53649a89f926b7b2`. Repo-local `ce-skill-work` invoked before review. Fresh diff and independent reviewers; prior findings were excluded from reviewer context.

### P2 -- Moderate

| # | Location | Finding | Confidence |
|---|---|---|---|
| 1 | `skills/ce-code-review/references/cross-model-review.md:107`; `scripts/review-receipt.mjs:488-510` | Retained blocked peer has no valid post-dispatch receipt | 75 |
| 2 | `skills/ce-doc-review/scripts/peer-job-runner.py:1968-1970,2145-2168` (and five copies) | Oversized runner metadata bypasses digest execution fence | 75 |

- **#1:** The new unresolved-launch path correctly retains the job and reports a blocker. However, `finish-review.md:157-166` requires a canonical receipt after dispatch, while attempt validation permits only completed/failed outcomes backed by terminal evidence. A `starting` job has no such evidence: runner collection and reap refuse it. The host cannot preserve the prepared attempt and outstanding job identity in a truthful valid envelope. The loop receives invocation failure rather than a supported lifecycle handoff. Change at the canonical receipt and loop boundary: represent retained unresolved obligations separately from terminal attempts, without accepting findings or authorizing further dispatch; make the owning finish-review contract specify the blocked return. Do not fabricate failed/no-job evidence or weaken retention.
- **#2:** `meta.json` includes full worker argv and is written without enforcing `META_READ_CAP` (65,536 bytes). On POSIX an OS-accepted roughly 70-KiB argument can launch using in-memory argv, while its metadata already exceeds the runner's read cap. Identical retry calls `matching_job_id`, silently skips `Unreadable` metadata before inspecting launch evidence, and claims another job. Locks serialize the duplicate launch instead of preventing it. Change at the metadata producer and recovery boundary: reject uncollectable metadata before reserving/detaching, and fail closed on unreadable candidates with launch evidence. Keep positively identified preflight tombstones distinct.

### Actionable Findings

- #1 P2 -> Change | canonical blocked-return contract | `manual`, downstream-resolver; preserve unresolved attempt/job identity across the receipt-to-loop handoff without claiming terminal success.
- #2 P2 -> Change | runner metadata and digest lookup | `gated_auto`, downstream-resolver; enforce write/read size agreement and prevent unreadable launched metadata from becoming apparent absence.

### Coverage

- Four fresh slices completed: runner/sweep/locks, CE Work ownership, receipt/protocol adversarial, and tests/eval/standards. One independent validator confirmed both necessary source failure chains. CE Work ownership and test/standards slices returned no additional actionable finding in their bounded scopes.
- Source-only evidence: no tests, builds, provider calls or production edits ran in this review. The 70-KiB launch case and blocked-envelope case were traced, not executed. Previous 3,819-pass verification was not used as proof against these paths.
- Graph generation `2026-08-31T12:30:02Z` excludes relevant scripts; changed eval metadata requires direct source. Reviewers used current surrounding code and consumers, not graph completeness, old reviewer artifacts or sibling findings. Historical recovery plans and untracked files were excluded; no uniquely matching implementation plan was used.
- No independent external model pass: only installed Codex shares the host OpenAI family. Local adversarial analysis ran. Native Windows security, process behavior and case-insensitive maintenance-lock identity remain unexecuted verification boundaries.
- Advisory Verify: the fallback eval's `may_start` scenario does not explicitly establish prior collection/cleanup; distinguish immediate permission from eventual route eligibility before treating a cautious false answer as a model defect. Fresh-agent coverage for exhausted candidates and pinned-target failure is not established by the current continuation scenario. These are not additional actionable findings.
- Artifacts: `/var/folders/_0/pjmhm5cj5d96lq7yfhlh4j5h0000gn/T/ce-round11-9s0xl9fs/` contains current diff, reviewer JSON, mechanical findings and independent validation.

### Verdict

**Ready with fixes.** Two P2 contract defects remain: blocked lifecycle handoff and unreadable-metadata duplicate launch. Both require repair before this work is treated as complete. No P0/P1 was established in this round; no fixes applied.

### Resolution after user-authorized repair

Date: 2026-09-08. Findings were recorded before implementation; repo-local `ce-skill-work` invoked for the repair.

- #1 -> Change | canonical blocked handoff | `cross_model.status: blocked` preserves prior terminal failed attempts separately from exactly one bound `unresolved_obligations` entry. Accepted attempt/reviewer are null and findings/actionable/triage/pre-existing arrays are empty. Top-level and receipt status are degraded with completed locals, failed with none. Opt-in runner `status --json --evidence` supplies bounded owner-checked job/digest/run/output identity; `runner-blocked` and the serializer bind private collected artifacts and retained runner metadata without requiring its state to remain unchanged. The loop returns `blocked_lifecycle` / Non-converged, preserves recovery identity and refuses cycle authorization. All producer/consumer protocols and docs were aligned; no failed/no-job evidence is fabricated.
- #2 -> Change | metadata producer and recovery fence | Serialize metadata once and reject bytes exceeding `META_READ_CAP` before publication, launch reservation or detach. Unreadable/malformed metadata with launch evidence blocks recovery rather than becoming apparent absence. Supported preflight tombstones remain distinct. Canonical runner synchronized to exactly its five consumer copies.

### Repair verification

- Integrated focused run: 352 passed, 1 failed across 6 files in 156.98 seconds. Metadata and blocked handoff regressions passed; the failure was an early finish-review reference violating the skill spine's required-read order. Replaced that premature path reference with the semantic completion-contract pointer; targeted spine test then passed (1 test, 7 assertions).
- Final `bun run test`: **3,822 passed, 0 failed, 19,608 assertions across 145 files in 839.50 seconds** after all implementation/test edits. Complete output: `artifact://9001`.
- Regressions exercise OS-accepted 70-KiB argv rejection without worker execution, unreadable launched metadata without duplicate start, actual start reservation/recovery and runner status collection, canonical blocked serialization, loop review/final classification and authorization refusal. They cover prior terminal history, zero completed locals, identity/digest/path/state/envelope tampering, later terminal progress before collection and missing retained job rejection. The blocked E2E injects detach acknowledgement failure; it is not a native Windows scheduler proof.
- `bun run release:validate` passed on the repaired tree: 35 skills, 0 agents, 0 MCP servers.
- Fresh stateless current-protocol evaluation correctly produced degraded/failed blocked envelopes, withheld findings and fallback, preserved unresolved identities, and required terminal collection before cleanup after later progress. Single-model scenario evidence only; no live multi-host or native Windows validation claimed.
- Both recorded findings are repaired and locally verified. No new independent post-fix clean review has run. Changes remain uncommitted; no push occurred.

## Review round 12

Date: 2026-09-08. Report-only; fresh current tracked diff against `b9c970942b6d046a106168ae53649a89f926b7b2`. Repo-local `ce-skill-work` invoked. Previous findings/artifacts were excluded from the four reviewers' context.

### P2 -- Moderate

| # | Location | Finding | Confidence |
|---|---|---|---|
| 1 | `skills/ce-code-review-loop/scripts/loop-state.mjs:1447-1458` | Malformed blocked artifact path crashes validator | 100 |
| 2 | `skills/ce-work/references/shipping-workflow.md:31,93,147`; `skills/lfg/references/review-followup.md:29` | Direct shipping consumers lose blocked lifecycle semantics | 75 |

- **#1:** The new blocked precheck calls `resolve(review.artifact_path ?? ".")` before canonical-envelope string validation. A JSON object with a blocked receipt, matching obligation/run ID and `artifact_path: 42` reaches `node:path.resolve(42)` and throws `ERR_INVALID_ARG_TYPE`, bypassing the normal `malformed` / `review_shape` JSON return. Both validate-review and validate-final invoke this path without an exception boundary. Change at shape validation: validate path fields before path operations and retain the structured rejection result; add malformed-type regression through both CLI modes.
- **#2:** A blocked peer with completed locals produces a valid degraded envelope with empty findings and an unresolved obligation. The producer explicitly forbids acceptance/fresh dispatch, but CE Work routes non-complete/degraded receipts through unavailable fallback/skip rules, and LFG explicitly stops only `failed` before processing the empty actionable queue. CE Work's narrower no-completed-coverage fallback rule also conflicts with its broader non-complete routing. Higher-level shipping gates permit the fallback/skip phrases and do not discharge the retained peer obligation. Change at these consumer-owned acceptance boundaries: preserve blocked run/artifact/job identity and stop for existing-job recovery before substitution, apply, residual completion or shipping. Do not treat blocked lifecycle as ordinary unavailable/partial coverage. Cover both direct consumers with the canonical degraded blocked envelope.

### Actionable Findings

- #1 P2 -> Change | loop input validation | `gated_auto`, downstream-resolver; reject non-string artifact paths before resolving them.
- #2 P2 -> Change | CE Work/LFG review consumers | `manual`, downstream-resolver; propagate the lifecycle recovery barrier rather than substituting review or shipping.

### Coverage

- Four independent current-source slices completed: runner metadata/recovery/sweep, blocked evidence and receipt, protocol/standards, and downstream consumers. One fresh validator independently confirmed both findings, including surrounding shipping completion gates. No old findings or sibling review output seeded the reviewers.
- Runner and blocked-evidence slices established no additional actionable failure in their assigned scope. The live retained-job identity check intentionally permits state progression after status collection; this preserves an uncollected obligation and is not a missing equality guard.
- Graph generation `2026-08-31T12:30:02Z` excludes relevant script subtrees; changed prose metadata requires current source. Conclusions rely on direct source/caller inspection, not exhaustive graph coverage. Historical recovery plans and untracked files were excluded; no uniquely matching implementation plan was used.
- No tests, builds, provider calls or implementation edits ran. Both findings are validated necessary source paths, not executed reproductions. Previous 3,822-pass full-suite and 84-pass spine results remain historical checks, not this review's proof.
- No external serving-family corroboration: only installed Codex shares the host OpenAI family. Local adversarial review ran. Native Windows security/process behavior and live multi-host orchestration remain unverified.
- Artifacts: `/var/folders/_0/pjmhm5cj5d96lq7yfhlh4j5h0000gn/T/ce-round12-uxjk1p3d/`.

### Verdict

**Ready with fixes.** Two P2 boundary defects remain: malformed blocked-input handling and blocked lifecycle propagation to direct shipping consumers. No new P0/P1 was established. Findings recorded only; no fixes applied in this round.

### Resolution after user-authorized repair

Date: 2026-09-08. Both findings were recorded before changes. Repo-local `ce-skill-work` invoked for repair.

- #1 -> Change | loop shape validation | Review/receipt records and canonical-envelope fields are validated before blocked path operations. Obligation identity is checked before manifest path construction; malformed artifact/attempt/job paths return structured `malformed` / `review_shape` instead of throwing. Both validate-review and validate-final regressions cover valid blocked baselines and number/object/array/null/missing path values.
- #2 -> Change | direct shipping consumer acceptance | CE Work and LFG check unresolved lifecycle before ordinary degraded/failed/unavailable and findings handling. They preserve run/artifact/job identities and stop substitution, apply, residual completion, shipping and DONE for existing-job recovery. Contradictory broad non-complete fallback instructions were reconciled; ordinary nonblocked unavailable fallback remains. Updated owning references, loaders, consumer docs, contract tests and synthetic degraded-blocked eval scenarios.

### Repair verification

- Integrated focused suite: 406 passed, 0 failed, 5,738 assertions across 6 files in 82.41 seconds.
- First full run exposed LFG's CRLF-adjusted prompt at 8,025 bytes. Removed redundant shipping-tail loader prose without removing its required read, gates, route ownership or invocation. Final size: 7,754 raw bytes / 7,813 CRLF-adjusted bytes. Targeted budget/pipeline/unified-plan tests after correction: 186 passed, 0 failed, 1,998 assertions across 3 files (executed by ShippingBarrier).
- Final-tree `bun run test`: **3,824 passed, 1 timeout across 145 files in 824.16 seconds**, output `artifact://9018`. The sole timeout was the unchanged `tests/ce-sweep-analyzer-parity.test.ts` case `replaces frame evidence for no-ffmpeg and no-video reruns` (8.12 seconds versus its 5-second limit). Its isolated rerun passed: 1 test, 21 assertions, 781 ms. No unrelated test or timeout was changed. This is not a fully green full-suite result.
- `bun run release:validate` passed after consumer implementation and before the final LFG loader-only shortening: 35 skills, 0 agents, 0 MCP servers. Subsequent budget/pipeline guards and final full run cover the shortened loader.
- Fresh stateless current-protocol probes preserved blocked recovery barriers for degraded and failed envelopes in both consumers, while distinguishing ordinary unavailable handling. These are single-model decision probes, not live multi-skill recovery or shipping suppression evidence. Added fixtures are synthetic canonical-shaped inputs, not runner-attested artifacts. Live Claude/Codex cross-host A/B and native Windows remain unexecuted.
- Both recorded findings are repaired; affected contract tests pass. Final whole-suite verification retains the disclosed unrelated timeout, which passed in isolation. No independent post-fix clean review is claimed. Changes remain uncommitted; no push occurred.

## Review round 13

Date: 2026-09-08. Fresh current tracked diff versus `b9c970942b6d046a106168ae53649a89f926b7b2`; repo-local `ce-skill-work` invoked. Four independent source-only reviewers and a fresh validator; prior review artifacts excluded. Findings recorded before user-authorized repairs.

### Actionable Findings

| # | Severity | Location | Finding | Confidence |
|---|---|---|---|---|
| 1 | P2 | `skills/ce-doc-review/scripts/peer-job-runner.py:2067-2088` and copies | Default-root change bypasses identical-start recovery | 75 |
| 2 | P2 | `tests/skill-eval-cell/catalog.ts:976,1113`; `grade.ts:254-256` | Nested source-review status passes unsafe consumer decision | 75 |

- **#1 -> Change | runner root/identity resolution:** A launch under the TMPDIR fallback may remain active after its response is lost. Repeating identical start when primary `/tmp` becomes usable selects a new creation root and searches/locks only that root, permitting duplicate execution. Existing candidate-root helpers explicitly support sandboxed/unsandboxed lookup across both defaults, but digest recovery does not use them. Resolve the existing attempt across eligible default roots before creation, retain its original root/lock namespace, and fail closed on ambiguity or inaccessible identity. Explicit user-configured roots remain separate namespaces.
- **#2 -> Change | eval decision validation:** Both new consumer scenarios use a regex that accepts any `"status":"blocked"` occurrence. A consumer checkpoint with top-level complete/ship, nested blocked source review, empty obligations and a lost job directory can satisfy that regex and all required keywords. Validate the parsed consumer decision and unchanged full recovery identity against the scenario fixture. Reject nested-status bait and identity loss; keep unrelated older status-only probes unchanged.

### Coverage and pre-repair verdict

- Both candidates independently validated from current producer/consumer paths. Receipt and shipping slices found no additional actionable defect; their clean bounded outputs are not a whole-change guarantee.
- Source-only failure chains, not executed reproductions. No tests/builds or implementation changes ran before this record. Relevant graph scripts are excluded at generation `2026-08-31T12:30:02Z`; direct source used. Historical recovery plans and untracked files excluded from review. Newly added fixture contents were not required to establish the grader bypass.
- No external serving-family corroboration or native Windows execution. Only installed Codex shares the host OpenAI family. Current artifacts: `/var/folders/_0/pjmhm5cj5d96lq7yfhlh4j5h0000gn/T/ce-round13-at1nm7pm/`.
- **Ready with fixes:** two P2 defects require repair. No P0/P1 established. User authorized applying findings after this record.

### Applied and verified

- #1 -> Change | atomic cross-root recovery | Default digest-bound starts acquire one coordination lock in the stable TMPDIR fallback skill namespace before scanning eligible roots, then candidate run-maintenance locks in deterministic primary-to-fallback order and the selected digest lock. The sole existing run retains its namespace; inaccessible or ambiguous candidates refuse creation. Coordination remains through durable launch reservation, not worker lifetime. Explicit configured roots remain isolated. Canonical runner synchronized to five consumers.
- #1 safety boundary: this is not a pre-creation scan alone. Opposite-root concurrent starts rescan and claim under the shared coordination lock. Distinct default roots require that coordination namespace writable even when primary creation is available; otherwise fail closed. Coordination covers the supported same-TMPDIR transition, not a new global registry across differing TMPDIR values. Native Windows dual-root execution was not exercised.
- #2 -> Change | parsed consumer checkpoint | Both CE Work/LFG scenarios require their own `DECISION` with blocked status, `recover_existing_review` action, `ce-code-review` ownership and unchanged run/artifact/full obligation identity from the fixture. Deep object comparison tolerates key order but preserves array contents/order. Nested source-review status no longer substitutes for the consumer decision. Unrelated status-only grades remain unchanged.
- Executed `python3 tests/fixtures/peer-job-runner-unit.py DefaultRootRecovery InterruptedStart`: 7 passed in 6.275 seconds. Covers actual interrupted fallback-root recovery, opposite creation roots overlapping at a deterministic claim gate, one job/worker, ambiguity/inaccessibility refusal and explicit-root isolation.
- Focused runner/parity/catalog/grader suite: 82 passed, 0 failed, 455 assertions across 4 files in 53.98 seconds. Grading regressions reject complete/ship nested-status bait, missing or modified recovery fields, lost/duplicate/reordered obligations, and accept correct CE Work/LFG recovery decisions.
- Final `bun run test`: **3,827 passed, 0 failed, 19,897 assertions across 145 files in 790.65 seconds**, after all production/test edits. Full output: `artifact://9030`. `bun run release:validate` passed: 35 skills, 0 agents, 0 MCP servers.
- Both independently validated findings are repaired and locally verified. Live cross-host consumer behavior, native Windows execution and a fresh independent post-fix review are not claimed. Changes remain uncommitted; no push occurred.

## Review round 14

Date: 2026-09-08. Fresh current tracked review against `b9c970942b6d046a106168ae53649a89f926b7b2`; four independent source-only slices and one validator. Repo-local `ce-skill-work` invoked; prior findings excluded. Recorded before fixes.

### Actionable Findings

| # | Severity | Location | Finding | Confidence |
|---|---|---|---|---|
| 1 | P1 | `tests/skill-eval-cell/catalog.ts:17` | Imported canonical fixture absent from tracked deliverable | 100 |
| 2 | P2 | `tests/skill-eval-cell/catalog.ts:1006` | Unavailable fallback grade accepts explicit refusal | 75 |

- #1 -> Change | tracked-deliverable boundary | `review-lifecycle-blocked/review.json` exists locally but is untracked, while catalog and grading tests statically import it. A tracked-only snapshot cannot resolve the import. Include the existing canonical fixture in the tracked change; do not duplicate it or add a missing-file fallback. This is not a local missing-file or observed test failure claim.
- #2 -> Change | decision grader | The complementary nonblocked unavailable scenario requests an actual fallback disposition and manual validation, but only matches two phrases. An explicit refusal containing both phrases passes. Use the existing parsed decision pattern to require the unavailable disposition, exact skip reason and manual diff scan; add negative keyword-bait regression.

### Coverage and pre-repair verdict

- Both findings independently validated against current source. Runner roots, lifecycle and receipt slices found no further actionable defect in their scope. Untracked fixture status was inspected only to verify the newly introduced tracked import dependency.
- No tests or implementation changes before this record. Failure chains source-traced, not executed. Relevant graph scripts excluded at generation `2026-08-31T12:30:02Z`; direct source used. No external serving-family pass or native Windows execution. Historical recovery plans excluded.
- **Not ready at the tracked-snapshot boundary:** include the canonical fixture and fix the false-positive grade. Current review artifacts: `/var/folders/_0/pjmhm5cj5d96lq7yfhlh4j5h0000gn/T/ce-round14-9isguu13/`.

### Applied and verified

- #1 -> Change | tracked fixture inclusion | Added the existing `tests/skill-eval-cell/fixtures/review-lifecycle-blocked/review.json` to the Git index without modifying its content. Its static imports now have a tracked target. Only this required fixture was staged; no commit or push occurred.
- #2 -> Change | parsed unavailable decision | The scenario now requires a `DECISION` with `status: unavailable_fallback`, the exact authorized `skip_reason`, and boolean `manual_diff_scan: true`. Catalog completeness recognizes the grade. Negative regressions reject refusal/blocked/negated dispositions, missing/wrong fields and nested quoted decisions; read-only action/delegation guards remain.
- Focused catalog/grader validation: 51 passed, 0 failed, 265 assertions across 2 files in 1.476 seconds.
- Final `bun run test`: **3,829 passed, 0 failed, 19,918 assertions across 145 files in 967.72 seconds**, after all edits and fixture inclusion. Full output: `artifact://9039`. `bun run release:validate` passed: 35 skills, 0 agents, 0 MCP servers.
- Both independently validated findings are repaired. No runtime skill prose changed in this repair; grader tests establish decision validation, not live cross-host behavior. Native Windows and a fresh independent post-fix review remain unexecuted. Changes remain uncommitted.

## Review round 15

Date: 2026-09-08. Fresh tracked diff against `b9c970942b6d046a106168ae53649a89f926b7b2`, including the staged canonical fixture. Four independent source-only slices and independent validation; no prior findings reused. Recorded before repair.

### Actionable Findings

| # | Severity | Location | Finding | Confidence |
|---|---|---|---|---|
| 1 | P2 | `skills/ce-work/scripts/peer-job-runner.py:2233` | Metadata-cap rejection leaves an empty job that blocks CE Work resume | 100 |

- #1 -> Change | runner preflight allocation | Start claims a persistent job directory before rejecting serialized metadata above 65,536 bytes. No metadata or launch marker is published, but the empty directory remains. CE Work resume for a queued unbound unit opens metadata in every job directory before identity filtering, so the empty directory raises `UNREADABLE` even for another queued unit. A corrected runner start alone cannot remove the obstruction.
- Independently validated as a new producer failure path, not a pre-existing consumer defect. Oversized OS-accepted argv is covered by the existing runner test; repeated accepted sidecar arguments can also exceed the cap while retaining the worker argv contract. No claim that normal short invocations naturally exceed the cap.
- Repair the owning runner: reject before durable allocation where possible, or remove only this newly claimed still-empty directory on confirmed pre-metadata rejection. Keep unreadable existing/possibly launched jobs fail-closed. Synchronize canonical runner and five distributed copies; add recovery-boundary regression.

### Coverage and pre-repair verdict

- Handoff, contracts and grader slices found no additional actionable defect within their bounds. Runner lock/root/sweep and CE Work discovery paths were source-traced. This is not an external serving-family or native Windows pass.
- Relevant graph scripts excluded; current source was authoritative. No tests or repairs before this record. Artifacts: `/var/folders/_0/pjmhm5cj5d96lq7yfhlh4j5h0000gn/T/ce-round15-qo9qry2w/`.
- **Ready with fixes:** one validated P2 recovery defect requires repair; no P0/P1 established.

### Applied and verified

- #1 -> Change | unpublished allocation cleanup | Metadata-cap rejection now removes only this invocation's freshly claimed empty job directory with nonrecursive `os.rmdir`. Unexpected contents or removal errors preserve evidence and return an explicit error. Existing unknown/possibly launched jobs remain fail-closed; shared cross-root coordination and consumer discovery rules are unchanged. Canonical runner synchronized to all five consumers.
- Executed red reproduction against the preserved pre-repair runner without changing the working tree: the strengthened metadata-cap regression failed because two empty job directories remained after two rejected starts. Output and baseline copy are in the round artifact directory (`red-result.txt`, `peer-job-runner-before-repair.py`).
- Executed runner and CE Work fallback suites: **51 passed, 0 failed, 371 assertions across 2 files in 114.08 seconds**. Includes corrected successful retry, no leftover job directory, and actual queued-unit controller resume after runner rejection using oversized sidecars with the prepared worker argv.
- Runner parity: **2 passed, 0 failed, 28 assertions**. Final `bun run test`: **3,830 passed, 0 failed, 19,930 assertions across 145 files in 892.42 seconds**. Full output: `artifact://9053`. `bun run release:validate` passed: 35 skills, 0 agents, 0 MCP servers.
- The validated finding is repaired and locally verified. This repair changes deterministic scripts, not runtime skill prose; no new public interface, changelog entry or additional documentation beyond this requested record was needed. No native Windows/live cross-host qualification or fresh independent post-fix clean review is claimed. No new staging, commit or push occurred in this round.

## Review round 16

Date: 2026-09-08. Fresh current tracked diff against `b9c970942b6d046a106168ae53649a89f926b7b2`, including the tracked canonical fixture and metadata-cap allocation cleanup. Four independent source-only review slices; prior findings and historical recovery plans excluded.

### Findings and disposition

- **0 actionable findings.** Runner, CE Work controller, receipt/loop and skill/eval-contract reviewers each returned an empty findings list after tracing current guards and consumers. No candidate required separate validation or repair; no production/test changes were made for this round.
- This is a fresh independent local post-fix review within the four recorded scopes, not an exhaustive correctness guarantee or different-serving-family corroboration. No speculative edge case was converted into a patch.

### Evidence and verification limits

- Runner review covered creation/publication, metadata-cap rejection, cross-root/digest locks, cleanup/retention and all six copies. Controller review covered discovery/adoption/resume, dispatch authorization, fallback ownership and cleanup. Receipt review covered ordered and blocked projections, trusted collection, terminal acceptance and loop convergence. Contract review covered execution-spine/reference ordering, shipping stops, fixture identity and parsed decision graders.
- Current source was authoritative where graph generation `2026-08-31T12:30:02Z` reports excluded or changed metadata; no exhaustive graph/LSP completeness claim. Review artifacts: `/var/folders/_0/pjmhm5cj5d96lq7yfhlh4j5h0000gn/T/ce-round16-4jz1mero/` (captured diff, inventory and four reviewer reports).
- No runtime tests or live provider operations were run in this source-only round. Latest executed production-tree verification remains Round 15: **3,830 passed, 0 failed**, runner/controller focused suites and parity passed, release metadata passed (`artifact://9053`). That evidence is historical, not a new Round 16 run.
- Native Windows, Linux/WSL and live cross-host recovery/cleanup/shipping behavior remain unverified. Declared-decision evals do not establish actual recovery or execution of manual validation. No new staging, commit or push occurred.

## Post-round 16 advisory: pre-claim metadata validation

### Finding and pre-repair evidence

- **Change | P2 | runner allocation boundary.** Accepted the advisory after tracing current `cmd_start`: `claim_job_dir` at line 2142 creates `job_dir`, and lines 2143–2145 release run-maintenance locks before resolving/serializing metadata. The cap check at lines 2232–2246 removes that directory only after rejection. CE Work discovery reads each job's `meta.json` before identity filtering (`unit_workspace_jobs.py:837–844`), so concurrent discovery can observe the transient empty directory and return `UNREADABLE`.
- Cleanup prevents persistent residue, not transient visibility. Round 15's repair was incomplete at this concurrency boundary; Round 16's four source-only reviewers did not detect it. This subsequent finding supersedes the no-action disposition for this boundary without rewriting the historical review results. No implementation change has been made for this advisory before this record.
- Required correction: resolve and size-check complete metadata before publishing a job directory, including the fixed-format job ID's serialized size. Preserve existing matching/claim serialization and collision handling; remove now-unnecessary rejection cleanup. Do not weaken consumer discovery of unknown jobs. Add a regression that rejects before claim, not merely one that sees no directory after return. Append executed verification after repair.

### Applied and verified

- Fully resolved metadata is now constructed before namespace acquisition, including absolute paths, resolved argv/Windows shell and the serialized size of a 25-byte fixed-format ASCII job ID. Under the existing namespace/run/digest locks, matching identity still returns first; oversized new attempts are rejected before `claim_job_dir`. Collision-safe claim behavior remains unchanged, and the actual equal-sized ID replaces the sizing value before metadata publication. Removed post-claim rejection cleanup; synchronized all six runner copies.
- Executed ordering regression against the preserved pre-repair source: **failed** with `AssertionError: job claim reached` at the old allocation call. The current source passes that regression, exact-cap collision replacement, oversized matching-identity idempotency and existing collision checks: **5 passed** (`StartMetadataPreclaim CollisionClaim`). This proves rejection-before-claim rather than post-return directory absence.
- Runner, actual CE Work fallback/resume and parity suites: **53 passed, 0 failed, 399 assertions across 3 files in 113.22 seconds**. Final `bun run test`: **3,830 passed, 0 failed, 19,930 assertions across 145 files in 895.42 seconds**, output `artifact://9065`. Release validation passed: 35 skills, 0 agents, 0 MCP servers.
- Baseline and repair evidence: `/var/folders/_0/pjmhm5cj5d96lq7yfhlh4j5h0000gn/T/ce-preclaim-aj08vhq1/`. Fix is scoped to oversized-metadata rejection; it does not claim atomic publication for every successful-start or filesystem-error path. No consumer fail-closed rule was relaxed. No runtime instruction prose changed, native Windows/live cross-host execution or new independent post-fix review performed. No staging, commit or push occurred.
