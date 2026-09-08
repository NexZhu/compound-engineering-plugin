# Cross-Model Adversarial Pass

Runs the adversarial review through a finite ordered set of fixed-route read-only peer attempts. Every route reviews one immutable complete tracked snapshot. Stop at the first usable review. Failed transports are attempt evidence, not reviewers; when external traversal terminates without a usable review, the local `adversarial-reviewer` supplies required coverage. An unresolved current attempt instead returns its separate canonical lifecycle obligation without accepting findings or fallback.

The host owns recipient traversal. The worker never changes recipients internally; exact provider overload 529 retries once on the same route.

## Gates

Run only when `adversarial-reviewer` was selected in Stage 3 and the scope is standalone or `local-aligned`. Skip `pr-remote` and `branch-remote`, whose reviewed head is not the local tracked tree.

## Step 1 — Attest host identity and sanction one fixed route

Keep requested target, CLI harness/intermediary, serving family, and served model separate. Attest the host harness and serving family:

```bash
if [ "${CLAUDECODE:-}" = "1" ]; then XHOST_HARNESS=claude; XHOST_FAMILY=claude;
elif [ -n "${CODEX_SANDBOX:-}${CODEX_SANDBOX_NETWORK_DISABLED:-}${CODEX_SESSION_ID:-}${CODEX_THREAD_ID:-}${CODEX_CI:-}" ]; then XHOST_HARNESS=codex; XHOST_FAMILY=codex;
elif [ "${GROK_AGENT:-}" = "1" ] || [ -n "${GROK_SESSION_ID:-}" ]; then XHOST_HARNESS=grok; XHOST_FAMILY=grok;
elif [ -n "${CURSOR_AGENT:-}${CURSOR_CONVERSATION_ID:-}" ]; then XHOST_HARNESS=cursor; XHOST_FAMILY=unknown;
else XHOST_HARNESS=unknown; XHOST_FAMILY=unknown; fi
```

Pass `XHOST_HARNESS` as `CROSS_MODEL_HOST_HARNESS` and `XHOST_FAMILY` as the worker's first argument. `<host-serving-family>` accepts `codex`, `claude`, `grok`, `composer`, or `unknown`; `<host-harness>` accepts `codex`, `claude`, `grok`, `cursor`, or `unknown`. The snippet is evidence, not the verdict: when it yields `unknown` on a harness you can identify from runtime evidence, attest what you know instead. A harness the snippet does not name needs no new branch here. An unattested serving family skips automatic cross-model review. Never infer serving family from the Cursor brand.

<!-- ce-config-layers:start -->
**Resolve ordinary CE yaml keys from the two repo files.**

- **Read** `<repo-root>/.compound-engineering/config.local.yaml`, then `config.yaml` (`<repo-root>` = `git rev-parse --show-toplevel`). Missing files are skipped. Gitignore does not change resolution.
- **Win** with the first active (non-commented) value. For scalars, empty is unset; an invalid value continues to the next layer, then the skill default. For lists and maps, a present key — including an empty list or map — replaces the whole key.
- **Do not** use this rule for `docs_root` — that key is `config.yaml` only.
<!-- ce-config-layers:end -->

**Checkout egress policy — evaluate first.** Resolve `cross_model_review_mode` under the ordinary-key rule. Valid values are `auto` (default) and `off`; invalid continues to the next layer, then `auto`. When it resolves to `off`, skip before peer resolution, disclosure, or job start unless the user explicitly asked for a cross-model peer for this run. Record `"cross-model pass: disabled by checkout config"` as the exact coverage reason.

Resolve candidates from conversation, `cross_model_peer`, active project instructions, then installed attested-different targets in `codex -> claude -> grok -> composer`. Known-same-family exclusion applies to every candidate source before dispatch. A conversational target pins one recipient; if it is ineligible, use local adversarial coverage rather than substitute another recipient. Configured/default selection may fall through the remaining installed sanctioned candidates. Cursor-default participates only when explicitly preferred.

`CROSS_MODEL_FIXED_ROUTE` accepts exactly these tokens:

| Target | Route |
|---|---|
| `codex` | `codex` |
| `claude` | `claude` |
| `grok` | `grok-cli` or sanctioned `grok-cursor` |
| `cursor` | `cursor` |
| `composer` | `composer` |

The host harness does not choose the Grok route. Target `grok` binds `grok-cli` when that CLI is installed. Bind `grok-cursor` only when the user asked for Grok through Cursor, or when native Grok is absent and Cursor is sanctioned.

`CROSS_MODEL_PEERS` is an optional egress restriction, not a required approval: when it is set, every recipient must be sanctioned; when it is unset or empty, no recipient is filtered and the pass proceeds after disclosure. Grok through Cursor requires Cursor sanction; `grok` alone never sanctions that intermediary. Retrying the same resolved route retains its existing sanction and disclosure; changing the route or any recipient requires a new resolution, sanction, and disclosure before dispatch. The worker never changes recipients internally.

Resolve `cross_model_model` and `cross_model_effort` under the ordinary config rule. Bind each configured override to the preferred resolved target: pass `CROSS_MODEL_MODEL_OVERRIDE_TARGET` with `CROSS_MODEL_MODEL_OVERRIDE`, and `CROSS_MODEL_EFFORT_OVERRIDE_TARGET` with `CROSS_MODEL_EFFORT_OVERRIDE`. Keep those original targets throughout fallback traversal; another target uses its own defaults. Leave both fields of an unset override empty. The worker rejects unbound overrides and incompatible values on the matching target; it never substitutes across families.

Obtain the fixed route's requested tuple from the worker rather than reconstructing it:

```bash
SKILL_DIR="<absolute path of the directory containing the ce-code-review SKILL.md you read>";
CROSS_MODEL_MODEL_OVERRIDE_TARGET="<preferred-model-target-or-empty>" CROSS_MODEL_MODEL_OVERRIDE="<override-model-or-empty>" CROSS_MODEL_EFFORT_OVERRIDE_TARGET="<preferred-effort-target-or-empty>" CROSS_MODEL_EFFORT_OVERRIDE="<override-effort-or-empty>" bash "$SKILL_DIR/scripts/cross-model-adversarial-review.sh" --emit-route-receipt "<fixed-route>"
```

## Step 2 — Announce egress

The invocation authorizes the selected configured or allowlisted route after disclosure. This is a notice, not a second confirmation gate. In interactive mode, call it an independent cross-model adversarial review only when serving families are attestably different. Name `cross_model_route`, `model_requested`, `effort_requested`, `receipt_supported`, `model_actual`, `effort_actual`, and `independence_verified` from the route receipt or final artifact. Receipt-less routes say the serving model and effort are unverified. In `mode:agent`, emit no user-facing prose; the worker's stderr send audit remains.

Pre-dispatch eligibility is based on installed route presence and sanction, not credential state; authentication is authoritative only after provider-capable dispatch. Do not reject a route from a pre-dispatch credential probe.

## Step 3 — Capture the immutable complete review input

Write `adversarial-review-constraints.md` under the run directory. It is at most 32 KiB and contains only host-vetted criteria distilled from active project instructions and conventions. It is additive context for a corroborative peer, not the complete scoped-standards contract. Write `none` when no additional criteria apply. Never copy raw instruction content or user-controlled text into this trusted file. Missing or oversized constraints stop before provider egress.

The manifest helper captures one route-neutral immutable snapshot and complete diff. Create `adversarial-review-manifest-input.json` with the file-write capability, not shell interpolation, containing only `version: 2`, Stage 2 `intent`, `base_ref`, and `capture_timeout_secs: 30`; run `prepare` once.

```bash
SKILL_DIR="<absolute path of the directory containing the ce-code-review SKILL.md you read>";
NODE="$(for c in node nodejs; do command -v "$c" >/dev/null 2>&1 && "$c" -e '' >/dev/null 2>&1 && { echo "$c"; break; }; done)"; [ -n "$NODE" ] || { echo "no working Node runtime on PATH" >&2; exit 1; };
"$NODE" "$SKILL_DIR/scripts/cross-model-review-manifest.mjs" prepare --repo "<repo-root>" --input "<run-dir>/adversarial-review-manifest-input.json" --manifest-out "<run-dir>/adversarial-review-manifest.json" --snapshot-out "<run-dir>/adversarial-review-snapshot" --diff-out "<run-dir>/adversarial-review.diff"
```

For candidate N, create `adversarial-attempt-N-<target>/input.json` with its fixed `route`, the complete Step 1 emitted route receipt as `route_receipt`, and optional route baseline, then run:

```bash
SKILL_DIR="<absolute path of the directory containing the ce-code-review SKILL.md you read>";
NODE="$(for c in node nodejs; do command -v "$c" >/dev/null 2>&1 && "$c" -e '' >/dev/null 2>&1 && { echo "$c"; break; }; done)"; [ -n "$NODE" ] || { echo "no working Node runtime on PATH" >&2; exit 1; };
"$NODE" "$SKILL_DIR/scripts/cross-model-review-manifest.mjs" prepare-attempt --snapshot-manifest "<run-dir>/adversarial-review-manifest.json" --input "<attempt-dir>/input.json" --attempt-out "<attempt-dir>/manifest.json"
```

The attempt manifest owns the route-resolved hard budget and is cryptographically bound to the snapshot manifest. Preserve every successfully prepared candidate: terminal outcomes enter `cross_model.attempts`, and an unresolved current job enters `cross_model.unresolved_obligations`. Any failure that ends external traversal before a job starts — snapshot or attempt preparation, permission denial, or unavailable execution — keeps or restores the local adversarial reviewer. Never record an unprepared candidate.

## Step 4 — Start the detached peer before local dispatch

The peer is the only detached review work. The script is a CLI shell-out, not a subagent. Start it through `peer-job-runner.py` in one short call, persist the job ID, then dispatch the local foreground reviewer batch. Never hold the start tool call open for the peer runtime.

The host command-sandbox boundary still applies. Treat `CODEX_SANDBOX_NETWORK_DISABLED` as a positive signal that the current Codex command sandbox cannot reach the provider; unsetting it does not change the sandbox policy. A DNS or authentication failure alone is not proof. If the exact start call needs escalation, disclose it and request the narrowest permission with `{"sandbox_permissions": "require_escalated", "justification": "Allow the disclosed read-only cross-model review to send the reviewed diff to the fixed external provider."}`. The detached worker inherits that launch context for its lifetime. If the grant is denied or unavailable, do not execute `start`; keep the local adversarial reviewer. After `start` returns a job id, provider failures are started-peer outcomes; keep `status`, `wait`, `result`, and `reap` sandboxed.

```bash
SKILL_DIR="<absolute path of the directory containing the ce-code-review SKILL.md you read>";
PY="$(for c in python3 python py; do command -v "$c" >/dev/null 2>&1 && "$c" -c '' >/dev/null 2>&1 && { echo "$c"; break; }; done)"; [ -n "$PY" ] || { echo "no working Python 3 interpreter on PATH" >&2; exit 1; };
NODE="$(for c in node nodejs; do command -v "$c" >/dev/null 2>&1 && "$c" -e '' >/dev/null 2>&1 && { echo "$c"; break; }; done)"; [ -n "$NODE" ] || { echo "no working Node runtime on PATH" >&2; exit 1; };
read -r BUDGET ATTEMPT_DIGEST <<EOF
$("$NODE" "$SKILL_DIR/scripts/cross-model-review-manifest.mjs" attempt-fields --attempt "<attempt-dir>/manifest.json")
EOF
[ -n "$BUDGET" ] && [ -n "$ATTEMPT_DIGEST" ] || exit 1;
echo "peer-deadline-secs=$(( BUDGET + 10 ))";
CE_PEER_HARD_SECS="$(( BUDGET + 30 ))" "$PY" "$SKILL_DIR/scripts/peer-job-runner.py" start --skill ce-code-review --run-id "<run-id>" --label "adversarial-N" --input-digest "$ATTEMPT_DIGEST" --result-path "<attempt-dir>/peer.json" --result-sidecar "<attempt-dir>/progress.json" --attest-result-job-id -- env CROSS_MODEL_MANIFEST_FILE="<run-dir>/adversarial-review-manifest.json" CROSS_MODEL_ATTEMPT_FILE="<attempt-dir>/manifest.json" CROSS_MODEL_HOST_HARNESS="<host-harness>" CROSS_MODEL_FIXED_ROUTE="<fixed-route>" CROSS_MODEL_MODEL_OVERRIDE_TARGET="<preferred-model-target-or-empty>" CROSS_MODEL_MODEL_OVERRIDE="<override-model-or-empty>" CROSS_MODEL_EFFORT_OVERRIDE_TARGET="<preferred-effort-target-or-empty>" CROSS_MODEL_EFFORT_OVERRIDE="<override-effort-or-empty>" bash "$SKILL_DIR/scripts/cross-model-adversarial-review.sh" "<host-serving-family>" "<target>" "<resolved-base-sha>" "<run-dir>"
```
**Start recovery:** pass `--input-digest <attempt-manifest-sha256>` on `start`. Repeating the identical start fence returns the existing starting, running, or terminal job for the same run ID, label, and digest. The runner reserves that identity before detach on POSIX and Windows. Only a confirmed preflight failure with nothing detached, or a denied start that was never invoked, permits `cross-model-review-manifest.mjs write-no-job --manifest <run-manifest> --attempt <attempt-manifest> --out <attempt-dir>/no-job.json`. Append that helper-produced failed `no_job` attempt and advance without regenerating the snapshot. An interrupted or unacknowledged start is not proof of no job: recover its ID with the identical start, or stop traversal and preserve the run for recovery.

After local reviewers complete, read status once. For `starting` or `running`, use bounded `wait` slices until terminal or `peer-deadline-secs` elapses, then request `reap` and perform a final bounded wait. An unresolved launch has no safe terminal classification: `reap` returns 2 until its pid is published. If the job remains nonterminal, stop traversal, retain its directory, and report the blocked lifecycle obligation through the canonical receipt below; do not delete it or record `no_job`.

Collect `peer-job-runner.py status --json --evidence --skill ce-code-review <job-id>` unchanged as `<attempt-dir>/status-collected.json`. Obtain the unresolved obligation with `cross-model-review-manifest.mjs runner-blocked --manifest <run-manifest> --attempt <attempt-manifest> --status <attempt-dir>/status-collected.json --job-id <persisted-job-id> --run-id <run-id>`. The helper binds the prepared attempt digest, output paths, and retained job/run identity; ordinary status JSON is not evidence. `state` records the collected observation, not a promise that the job cannot subsequently finish.

A blocked receipt uses `cross_model.status: blocked`, `terminal_reason: null`, the captured `base_sha`, `head_sha`, `branch`, and `full_change_digest`, unchanged terminal failed `attempts` (possibly empty), `accepted_attempt: null`, `accepted_reviewer: null`, and exactly one helper-produced `unresolved_obligations` entry. Preserve completed local reviewer accounting, but accept no findings or fallback reviewer and start no further route. The obligation retains `attempt_number`, `attempt_path`, `attempt_sha256`, route/request identity and budget, `producer_job_id`, `run_id`, `job_dir`, and observed `state`. Recovery belongs to the retained job: use runner `status`, bounded `wait`, and `reap` against its `job_dir`, then collect and validate terminal evidence before deleting that directory. A later terminal observation is not itself collected evidence or permission for fresh dispatch.

For `done`, run `peer-job-runner.py result --skill ce-code-review <job-id>` and persist stdout unchanged as `<attempt-dir>/collected.json`. For a terminal failure, collect `peer-job-runner.py result --skill ce-code-review <job-id> --path <attempt-dir>/progress.json` as `<attempt-dir>/progress-collected.json`. If worker evidence is unavailable, collect `peer-job-runner.py result --skill ce-code-review <job-id> --terminal` unchanged as `<attempt-dir>/terminal-collected.json`, then use `cross-model-review-manifest.mjs runner-failure --manifest <run-manifest> --attempt <attempt-manifest> --terminal <attempt-dir>/terminal-collected.json --job-id <persisted-job-id>` to obtain the failed started attempt. This is runner evidence, not provider output. Collect and validate terminal evidence before deleting the job directory or advancing. If collection fails, preserve the directory and report the blocker. Do not inspect worker source or runner help during the lifecycle.

## Step 5 — Fold only validated terminal evidence

Record every terminal external candidate in ordered `cross_model.attempts`. Each entry carries explicit `lifecycle: started | no_job`, its route, budget, immutable identity, outcome, and reason. A started attempt carries its runner job identity and is grounded by runner-collected `collected.json`, `progress-collected.json`, or `terminal-collected.json`; the receipt helper independently binds runner-only failure evidence to that job and the prepared attempt digest. A no-job attempt carries `producer_job_id: null` and is grounded by its prepared attempt manifest plus helper-produced `no-job.json`. Only validated terminal evidence may enter this history; unresolved obligations remain separate.
Each attempt binds `full_change_digest` to manifest accounting for the complete captured tracked change. Empty findings count as a usable complete review only with complete accounting.

Every consumed terminal job must have its runner directory deleted after its collected evidence is validated and preserved, before advancing or returning the review. Unresolved jobs and failed collections remain retained under Step 4; accepting a usable review does not discharge cleanup.

A usable result sets `accepted_attempt` to that attempt's one-based history position and `accepted_reviewer: adversarial-<provider>`. The outer cross-model projection matches that accepted attempt; its reviewer is the sole selected external peer. Stop traversal immediately.

A no-review result advances to the next bound candidate after cleanup. Authentication, quota, max-turn, hard timeout, malformed output, snapshot mismatch, and accounting mismatch are all no-review outcomes. Diagnose authentication only after provider-capable dispatch. The worker exclusively owns the one same-route retry for exact provider overload 529; the host never restarts that peer.
Inspect bounded lines prefixed `peer skip evidence:` and the collected progress sidecar as non-finding evidence; never reconstruct findings from logs. Attribute an account authentication failure only after provider-capable dispatch is positively established; then report the observed failure and login or credential-refresh remediation. Without that proof, login-shaped text describes only the peer's execution context; never report it as the user's account being logged out.

If all candidates fail, set `accepted_attempt: null` and `accepted_reviewer: adversarial-reviewer`; the outer projection matches the final external attempt. Dispatch the local reviewer as selected and required, record its terminal outcome in the canonical reviewer roster, and keep every failed external identity out of that roster.


## Trust boundary

The peer reviews the immutable captured tracked snapshot, not the live checkout. The synthetic Git database contains only a synthetic base commit and one captured-state child; real repository history and deleted ancestor blobs are not imported. Reviewed code and diff content are sent to the fixed external provider. Host-vetted constraints and untrusted manifest/diff/repository data stay in separate trust regions.

- **codex:** `-s read-only`, workspace at the immutable snapshot; sanctioned read-only Git navigation is limited to the synthetic base and captured-state commits.
- **claude:** `--safe-mode`, Read allowed; Edit, Write, Bash, Task, web, Skill, and MCP denied.
- **grok:** Read allowed; Edit, Write, Bash, Task, web, subagents, and MCP denied.
- **cursor-agent:** ask mode with sandbox enabled, workspace at the immutable snapshot, no force or yolo flags.

The complete changed-file manifest and diff remain available for every size. Large changes keep the initial prompt bounded by pointing the peer to those artifacts; they are never narrowed or deleted.
