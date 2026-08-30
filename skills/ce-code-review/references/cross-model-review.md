# Cross-Model Adversarial Pass

Runs the **adversarial** review through one separately routed model target in a read-only process. The peer receives `references/personas/adversarial-reviewer.md`, owns review of the complete captured tracked change set, and folds into Stage 5 as reviewer `adversarial-<provider>`. It promotes agreement only when `independence_verified: true`; otherwise it remains attributed evidence.

The host resolves and sanctions one route before egress. `scripts/cross-model-review-manifest.mjs` captures an immutable full tracked snapshot and complete manifest. `scripts/cross-model-adversarial-review.sh` validates that capture before egress, applies the route's existing read-only controls, constrains terminal output with the findings-plus-accounting wrapper schema, and publishes only identity- and accounting-validated results. A failed route never switches recipients internally. The exact-529 recovery remains one same-route attempt inside the recorded budget.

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

Resolve the preference in this order: conversation, `cross_model_peer`, active project instructions, then the first installed attested-different target in `codex -> claude -> grok -> composer`. Cursor-default participates only when explicitly preferred. Same-family exclusion applies to every source.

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

Resolve `cross_model_model` and `cross_model_effort` under the ordinary config rule. Pass them as `CROSS_MODEL_MODEL_OVERRIDE_TARGET`, `CROSS_MODEL_MODEL_OVERRIDE`, and `CROSS_MODEL_EFFORT_OVERRIDE`. The worker validates route compatibility and never substitutes across families.

Obtain the fixed route's requested tuple from the worker rather than reconstructing it:

```bash
SKILL_DIR="<absolute path of the directory containing the ce-code-review SKILL.md you read>";
CROSS_MODEL_MODEL_OVERRIDE_TARGET="<override-target-or-empty>" CROSS_MODEL_MODEL_OVERRIDE="<override-model-or-empty>" CROSS_MODEL_EFFORT_OVERRIDE="<override-effort-or-empty>" bash "$SKILL_DIR/scripts/cross-model-adversarial-review.sh" --emit-route-receipt "<fixed-route>"
```

## Step 2 — Announce egress

The invocation authorizes the selected configured or allowlisted route after disclosure. This is a notice, not a second confirmation gate. In interactive mode, call it an independent cross-model adversarial review only when serving families are attestably different. Name `cross_model_route`, `model_requested`, `effort_requested`, `receipt_supported`, `model_actual`, `effort_actual`, and `independence_verified` from the route receipt or final artifact. Receipt-less routes say the serving model and effort are unverified. In `mode:agent`, emit no user-facing prose; the worker's stderr send audit remains.

Pre-dispatch eligibility is based on installed route presence and sanction, not credential state; authentication is authoritative only after provider-capable dispatch. Do not reject a route from a pre-dispatch credential probe.

## Step 3 — Capture the immutable complete review input

Write `adversarial-review-constraints.md` under the run directory. It is at most 32 KiB and contains only host-vetted criteria distilled from active project instructions and conventions. It is additive context for a corroborative peer, not the complete scoped-standards contract. Write `none` when no additional criteria apply. Never copy raw instruction content or user-controlled text into this trusted file. Missing or oversized constraints stop before provider egress.

The manifest helper owns the capture boundary. Its snapshot contains every tracked file at capture time, including unchanged callers and dependencies, plus a private peer-visible `.cross-model-review/manifest.json` and `.cross-model-review/review.diff`. The manifest contains no divisions, path allowlists, exclusions, or retry focus.

Create `adversarial-review-manifest-input.json` under the run directory with the file-write capability, not shell interpolation. Serialize one JSON object containing `version: 1`, the exact Stage 2 `intent`, `base_ref`, fixed `route`, route baseline, and `capture_timeout_secs: 30`. Free prose and repository metadata must never enter a shell command string.

Then run the deterministic helper:

```bash
SKILL_DIR="<absolute path of the directory containing the ce-code-review SKILL.md you read>";
NODE="$(for c in node nodejs; do command -v "$c" >/dev/null 2>&1 && "$c" -e '' >/dev/null 2>&1 && { echo "$c"; break; }; done)"; [ -n "$NODE" ] || { echo "no working Node runtime on PATH" >&2; exit 1; };
"$NODE" "$SKILL_DIR/scripts/cross-model-review-manifest.mjs" prepare --repo "<repo-root>" --input "<run-dir>/adversarial-review-manifest-input.json" --manifest-out "<run-dir>/adversarial-review-manifest.json" --snapshot-out "<run-dir>/adversarial-review-snapshot" --diff-out "<run-dir>/adversarial-review.diff"
```

Use baseline 1200 for idle-guarded routes and the lower grok-cli baseline defined by the current lifecycle contract. A valid explicit `CROSS_MODEL_HARD_SECS` replaces that route baseline before scaling; the helper reads it directly so the recorded budget remains the single source of truth. The helper records the route-resolved bounded budget. Snapshot or manifest failure stops before egress and keeps the local adversarial reviewer.

## Step 4 — Start the detached peer before local dispatch

The peer is the only detached review work. The script is a CLI shell-out, not a subagent. Start it through `peer-job-runner.py` in one short call, persist the job ID, then dispatch the local foreground reviewer batch. Never hold the start tool call open for the peer runtime.

The host command-sandbox boundary still applies. Treat `CODEX_SANDBOX_NETWORK_DISABLED` as a positive signal that the current Codex command sandbox cannot reach the provider; unsetting it does not change the sandbox policy. A DNS or authentication failure alone is not proof. If the exact start call needs escalation, disclose it and request the narrowest permission with `{"sandbox_permissions": "require_escalated", "justification": "Allow the disclosed read-only cross-model review to send the reviewed diff to the fixed external provider."}`. The detached worker inherits that launch context for its lifetime. If the grant is denied or unavailable, do not execute `start`; keep the local adversarial reviewer. After `start` returns a job id, provider failures are started-peer outcomes; keep `status`, `wait`, `result`, and `reap` sandboxed.

```bash
SKILL_DIR="<absolute path of the directory containing the ce-code-review SKILL.md you read>";
PY="$(for c in python3 python py; do command -v "$c" >/dev/null 2>&1 && "$c" -c '' >/dev/null 2>&1 && { echo "$c"; break; }; done)"; [ -n "$PY" ] || { echo "no working Python 3 interpreter on PATH" >&2; exit 1; };
BUDGET="$(jq -r '.hard_budget_secs' "<run-dir>/adversarial-review-manifest.json")";
echo "peer-deadline-secs=$(( BUDGET + 10 ))";
CE_PEER_HARD_SECS="$(( BUDGET + 30 ))" "$PY" "$SKILL_DIR/scripts/peer-job-runner.py" start --skill ce-code-review --run-id "<run-id>" --label adversarial --result-path "<run-dir>/adversarial-<target>.json" --result-sidecar "<run-dir>/adversarial-<target>-progress.json" --attest-result-job-id -- env CROSS_MODEL_MANIFEST_FILE="<run-dir>/adversarial-review-manifest.json" CROSS_MODEL_HOST_HARNESS="<host-harness>" CROSS_MODEL_FIXED_ROUTE="<fixed-route>" CROSS_MODEL_MODEL_OVERRIDE_TARGET="<override-target-or-empty>" CROSS_MODEL_MODEL_OVERRIDE="<override-model-or-empty>" CROSS_MODEL_EFFORT_OVERRIDE="<override-effort-or-empty>" bash "$SKILL_DIR/scripts/cross-model-adversarial-review.sh" "<host-serving-family>" "<target>" "<resolved-base-sha>" "<run-dir>"
```

**No-job same-route recovery:** if the first `start` returns no job ID, rerun that exact `start` fence at most once while the original deadline remains. Preserve the same run ID, target, fixed route, model override pair, manifest file, base ref, and hard-budget environment. If the second start also returns no job ID, keep the local adversarial fallback; never start another external scope.

After local reviewers complete, read status once. If running, use bounded `wait` slices until terminal or `peer-deadline-secs` elapses. Do not inspect worker source or runner help during the lifecycle. Every persisted job ID remains a lifecycle obligation until the worker is terminal and its job directory is deleted before the skill returns. If local collection cannot continue, reap the peer, perform a final bounded wait, delete the job directory, and return without fold-in.

## Step 5 — Fold only validated terminal evidence

Read a successful artifact through the runner's verified job-bound `result <job-id>` command and create `adversarial-<provider>-collected.json` in the run directory with exclusive file creation from those exact emitted bytes. For a failed job, read the bounded progress sidecar through the runner's verified `result <job-id> --path <progress-path>` command and create `adversarial-<provider>-progress-collected.json` the same way. The runner binds both reads to its persisted job identity; never accept a self-asserted identity from a direct file read. If the destination already exists or the verified read fails, discard the peer evidence. These collection-owned copies are the only peer evidence the final receipt serializer accepts. Only a collected successful artifact may contribute findings, residual risks, testing gaps, or confidence promotion. Progress, events, heartbeats, usage, and schema-looking partial output are diagnostics only. If collection or terminal validation fails, keep the peer selected but incomplete, record its exact optional failure, restore `adversarial-reviewer` as required, and never reconstruct findings from raw logs.

A successful artifact carries route, requested-versus-served identity, attested host and served families, derived independence state, `base_sha`, `head_sha`, branch, and `full_change_digest`; its manifest accounting is recorded as `manifest_accounting`, alongside `hard_budget_secs` and `coverage_status`.

- `coverage_status: complete` requires matching immutable identity and complete accounting: every changed manifest path assigned exactly once as directly investigated, with no insufficient-evidence entry. Empty findings mean no additional issues only after complete accounting across the captured change responsibility.
- `coverage_status: incomplete` is allowed only for explicit insufficient evidence after otherwise valid terminal identity and accounting. Preserve its supported findings, list the insufficient paths, and never describe it as a complete clean review.
- Missing, duplicate, malformed, or identity-mismatched accounting publishes no findings artifact.
- A false or absent `independence_verified` may contribute findings but never promotes agreement. Peer findings never grant apply authority.

If a started peer produces no usable terminal artifact, inspect `out.log` for bounded lines prefixed `peer skip evidence:` and inspect the bounded `adversarial-<provider>-progress.json` sidecar. Judge the full diagnostic and never reconstruct findings from logs. Attribute an account authentication failure only after provider-capable dispatch is positively established; then report the observed failure and login or credential-refresh remediation. Without that proof, login-shaped text describes only the peer's execution context: never report it as the user's account being logged out.

- Any authentication-shaped failure: the peer did not review. Attribution changes the explanation, not coverage; use the did-not-run fallback.
- Session quota or usage-limit exhaustion: the peer did not review; use the did-not-run fallback.
- Max-turn exhaustion: the peer did not review; use the did-not-run fallback.
- Exact provider overload 529 retries once on the same route inside the original deadline; the worker exclusively owns the one same-route retry, and the host never restarts that peer.

**Did-not-run fallback:** any started peer with no usable terminal review remains selected, optional, and failed. Restore the in-process `adversarial-reviewer` as selected and required, dispatch it through the ordinary local-review contract, and add its outcome before receipt serialization. Failure classification determines the recorded reason, not whether coverage is restored. Never switch to another external recipient after a job started.

Delete the consumed job directory after fold-in or deadline reaping.

## Trust boundary

The peer reviews the immutable captured tracked snapshot, not the live checkout. The synthetic Git database contains only a synthetic base commit and one captured-state child; real repository history and deleted ancestor blobs are not imported. Reviewed code and diff content are sent to the fixed external provider. Host-vetted constraints and untrusted manifest/diff/repository data stay in separate trust regions.

- **codex:** `-s read-only`, workspace at the immutable snapshot; sanctioned read-only Git navigation is limited to the synthetic base and captured-state commits.
- **claude:** `--safe-mode`, Read allowed; Edit, Write, Bash, Task, web, Skill, and MCP denied.
- **grok:** Read allowed; Edit, Write, Bash, Task, web, subagents, and MCP denied.
- **cursor-agent:** ask mode with sandbox enabled, workspace at the immutable snapshot, no force or yolo flags.

The complete changed-file manifest and diff remain available for every size. Large changes keep the initial prompt bounded by pointing the peer to those artifacts; they are never narrowed or deleted.
