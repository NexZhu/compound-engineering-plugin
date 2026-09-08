import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
setDefaultTimeout(15_000)

const MANIFEST_HELPER = path.join(process.cwd(), "skills/ce-code-review/scripts/cross-model-review-manifest.mjs")
const PEER_RUNNER = path.join(process.cwd(), "skills/ce-code-review/scripts/peer-job-runner.py")
const RECEIPT_HELPER = path.join(
  process.cwd(),
  "skills/ce-code-review/scripts/review-receipt.mjs",
)
const SHA_A = "a".repeat(40)
const SHA_B = "b".repeat(40)
const DIGEST = "c".repeat(64)

function peerCoverage(overrides: Record<string, unknown> = {}) {
  const core = {
    status: "complete",
    terminal_reason: null,
    base_sha: SHA_A,
    head_sha: SHA_B,
    branch: "feature/autonomous-review",
    full_change_digest: DIGEST,
    hard_budget_secs: 1200,
    route: "claude",
    target: "claude",
    harness: "claude",
    host_serving_family: "codex",
    serving_family: "claude",
    model_requested: "claude-opus-5",
    model_actual: "claude-opus-5-20260801",
    effort_requested: "high",
    effort_actual: "unverified",
    receipt_supported: true,
    producer_job_id: "job-123",
    independence_verified: true,
    manifest_accounting: { directly_investigated: ["src/a.ts", "src/b.ts"], insufficient_evidence: [] },
    ...overrides,
  }
  const completed = core.status === "complete" || core.manifest_accounting.directly_investigated.length > 0
  return {
    ...core,
    attempts: [{ reviewer: `adversarial-${core.target}`, outcome: completed ? "completed" : "failed", lifecycle: core.producer_job_id === null ? "no_job" : "started", ...core }],
    accepted_attempt: completed ? 1 : null,
    accepted_reviewer: completed ? `adversarial-${core.target}` : "adversarial-reviewer",
  }
}

function payload(overrides: Record<string, unknown> = {}) {
  return {
    status: "complete",
    verdict: "Ready to merge",
    scope: {
      base: SHA_A,
      branch: "feature/autonomous-review",
      head_sha: SHA_B,
      pr_url: null,
      files_changed: 2,
      changed_paths: ["src/a.ts", "src/b.ts"],
      full_change_digest: DIGEST,
    },
    intent: "Review the autonomous peer receipt.",
    intent_confidence: "explicit",
    reviewers: ["correctness", "adversarial-claude"],
    findings: [],
    actionable_findings: [],
    triage_groups: [],
    pre_existing_findings: [],
    requirements_completeness: null,
    learnings: [],
    agent_native_gaps: [],
    deployment_notes: [],
    residual_risks: [],
    testing_gaps: [],
    coverage: {
      cross_model: peerCoverage(),
    },
    artifact_path: "/tmp/review-run",
    run_id: "receipt-fixture",
    review_receipt: {
      base_sha: SHA_A,
      head_sha: SHA_B,
      branch: "feature/autonomous-review",
      full_change_digest: DIGEST,
      selected_reviewers: ["correctness-reviewer", "adversarial-claude"],
      required_reviewers: ["correctness-reviewer"],
      completed_reviewers: ["correctness-reviewer", "adversarial-claude"],
      failed_reviewers: [],
      terminal_status: "complete",
      cross_model: peerCoverage(),
    },
    ...overrides,
  }
}

function recordField(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${field} must be an object`)
  }
  return value as Record<string, unknown>
}

function run(value: unknown) {
  const result = Bun.spawnSync([process.execPath, RECEIPT_HELPER], {
    stdin: new TextEncoder().encode(JSON.stringify(value)),
    stdout: "pipe",
    stderr: "pipe",
  })
  return {
    status: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }
}

function runGrounded(value: Record<string, any>, peer?: Record<string, any>, progress?: Record<string, any>, ordered?: Array<{ peer?: Record<string, any>; progress?: Record<string, any>; runnerFailure?: boolean }>, blocked = false) {
  const root = mkdtempSync(path.join(tmpdir(), "grounded-review-receipt-"))
  const repo = path.join(root, "repo")
  const runDir = path.join(root, "run")
  mkdirSync(repo)
  mkdirSync(runDir)
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" })
    if (result.exitCode !== 0) throw new Error(result.stderr.toString())
    return result.stdout.toString().trim()
  }
  git("init", "-b", "main")
  git("config", "user.email", "test@example.com")
  git("config", "user.name", "Test")
  writeFileSync(path.join(repo, "src-a.ts"), "base\n")
  git("add", ".")
  git("commit", "-m", "base")
  const base = git("rev-parse", "HEAD")
  writeFileSync(path.join(repo, "src-a.ts"), "head\n")
  git("add", ".")
  git("commit", "-m", "head")
  const head = git("rev-parse", "HEAD")
  const manifestPath = path.join(runDir, "adversarial-review-manifest.json")
  const snapshotPath = path.join(runDir, "adversarial-review-snapshot")
  const diffPath = path.join(runDir, "adversarial-review.diff")
  const manifestInput = path.join(runDir, "manifest-input.json")
  writeFileSync(manifestInput, JSON.stringify({ version: 2, intent: "Review receipt fixture.", base_ref: base, capture_timeout_secs: 30 }))
  const prepared = Bun.spawnSync([process.execPath, MANIFEST_HELPER, "prepare", "--repo", repo, "--input", manifestInput, "--manifest-out", manifestPath, "--snapshot-out", snapshotPath, "--diff-out", diffPath], { stdout: "pipe", stderr: "pipe" })
  if (prepared.exitCode !== 0) throw new Error(prepared.stderr.toString())
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
  Object.assign(value.scope, { base, branch: "main", head_sha: head, changed_paths: ["src-a.ts"], files_changed: 1, full_change_digest: manifest.full_change_digest })
  Object.assign(value.review_receipt, { base_sha: base, branch: "main", head_sha: head, full_change_digest: manifest.full_change_digest })
  value.artifact_path = runDir
  const items = ordered ?? [{ peer, progress, runnerFailure: false }]
  const receiptAttempts = value.review_receipt.cross_model.attempts
  for (let index = 0; index < receiptAttempts.length; index += 1) {
    const attempt = receiptAttempts[index]
    const item = items[index] ?? {}
    const attemptDir = path.join(runDir, `adversarial-attempt-${index + 1}-${attempt.target}`)
    mkdirSync(attemptDir)
    const attemptInput = path.join(attemptDir, "input.json")
    const attemptPath = path.join(attemptDir, "manifest.json")
    writeFileSync(attemptInput, JSON.stringify({ route: attempt.route, hard_baseline_secs: 1200, route_receipt: { route: attempt.route, target: attempt.target, harness: attempt.harness, model_requested: attempt.model_requested, effort_requested: attempt.effort_requested, receipt_supported: attempt.receipt_supported } }))
    const attemptPrepared = Bun.spawnSync([process.execPath, MANIFEST_HELPER, "prepare-attempt", "--snapshot-manifest", manifestPath, "--input", attemptInput, "--attempt-out", attemptPath], { stdout: "pipe", stderr: "pipe" })
    if (attemptPrepared.exitCode !== 0) throw new Error(attemptPrepared.stderr.toString())
    if (attempt.outcome === "completed") attempt.manifest_accounting = { directly_investigated: ["src-a.ts"], insufficient_evidence: [] }
    const attemptMetadata = JSON.parse(readFileSync(attemptPath, "utf8"))
    Object.assign(attempt, { base_sha: base, head_sha: head, branch: "main", full_change_digest: manifest.full_change_digest, hard_budget_secs: attemptMetadata.hard_budget_secs })
    if (item.runnerFailure) {
      const python = process.platform === "win32" ? "python" : "python3"
      const jobsRoot = path.join(root, "jobs")
      const brokenWorker = path.join(root, "invalid-worker.exe")
      writeFileSync(brokenWorker, "not an executable image\n")
      chmodSync(brokenWorker, 0o755)
      const fields = Bun.spawnSync([process.execPath, MANIFEST_HELPER, "attempt-fields", "--attempt", attemptPath], { stdout: "pipe", stderr: "pipe" })
      expect(fields.exitCode, fields.stderr.toString()).toBe(0)
      const digest = fields.stdout.toString().trim().split(/\s+/)[1]
      const runner = (...args: string[]) => Bun.spawnSync([python, PEER_RUNNER, ...args], { stdout: "pipe", stderr: "pipe", env: { ...process.env, CE_PEER_JOBS_ROOT: jobsRoot } })
      const peerPath = path.join(attemptDir, "peer.json")
      const progressPath = path.join(attemptDir, "progress.json")
      const started = runner("start", "--skill", "ce-code-review", "--run-id", "receipt-fixture", "--label", "adversarial-1", "--input-digest", digest, "--result-path", peerPath, "--result-sidecar", progressPath, "--attest-result-job-id", "--", brokenWorker)
      expect(started.exitCode, started.stderr.toString()).toBe(0)
      const job = started.stdout.toString().trim()
      expect(job).not.toBe("")
      expect(runner("status", "--skill", "ce-code-review", job).stdout.toString().trim()).toBe("failed")
      expect(runner("result", "--skill", "ce-code-review", job, "--path", progressPath).exitCode).toBe(3)
      const collected = runner("result", "--skill", "ce-code-review", job, "--terminal")
      expect(collected.exitCode, collected.stderr.toString()).toBe(0)
      const terminalPath = path.join(attemptDir, "terminal-collected.json")
      writeFileSync(terminalPath, collected.stdout)
      expect(JSON.parse(collected.stdout.toString())).toMatchObject({ kind: "runner_terminal_failure", producer_job_id: job, input_digest: digest, state: "failed" })
      expect(JSON.parse(collected.stdout.toString()).reason).toContain("could not launch worker")
      expect(existsSync(peerPath)).toBe(false)
      expect(existsSync(progressPath)).toBe(false)
      const projected = Bun.spawnSync([process.execPath, MANIFEST_HELPER, "runner-failure", "--manifest", manifestPath, "--attempt", attemptPath, "--terminal", terminalPath, "--job-id", job], { stdout: "pipe", stderr: "pipe" })
      expect(projected.exitCode, projected.stderr.toString()).toBe(0)
      Object.assign(attempt, JSON.parse(projected.stdout.toString()))
      expect(runner("reap", "--skill", "ce-code-review", job).exitCode).toBe(0)
      rmSync(path.join(jobsRoot, "ce-code-review", "receipt-fixture", "jobs", job), { recursive: true })
    }
    if (attempt.lifecycle === "no_job") {
      const noJobPath = path.join(attemptDir, "no-job.json")
      const noJobWritten = Bun.spawnSync([process.execPath, MANIFEST_HELPER, "write-no-job", "--manifest", manifestPath, "--attempt", attemptPath, "--out", noJobPath], { stdout: "pipe", stderr: "pipe" })
      if (noJobWritten.exitCode !== 0) throw new Error(noJobWritten.stderr.toString())
      Object.assign(attempt, JSON.parse(readFileSync(noJobPath, "utf8")))
    }
    const artifact = item.peer ?? item.progress
    if (artifact) {
      Object.assign(artifact, { base_sha: base, head_sha: head, branch: "main", full_change_digest: manifest.full_change_digest, hard_budget_secs: attemptMetadata.hard_budget_secs, producer_job_id: attempt.producer_job_id })
      writeFileSync(path.join(attemptDir, item.peer ? "collected.json" : "progress-collected.json"), JSON.stringify(artifact))
    }
  }
  const finalAttempt = receiptAttempts.at(-1)
  const acceptedAttempt = value.review_receipt.cross_model.accepted_attempt
  const projectedAttempt = acceptedAttempt === null ? finalAttempt : receiptAttempts[acceptedAttempt - 1]
  for (const location of [value.review_receipt.cross_model, value.coverage.cross_model]) Object.assign(location, projectedAttempt, { attempts: receiptAttempts, accepted_attempt: acceptedAttempt, accepted_reviewer: value.review_receipt.cross_model.accepted_reviewer })
  let retainedJob: string | null = null
  if (blocked) {
    const number = receiptAttempts.length + 1
    const attemptDir = path.join(runDir, `adversarial-attempt-${number}-grok`)
    mkdirSync(attemptDir)
    const attemptPath = path.join(attemptDir, "manifest.json")
    const attemptInput = path.join(attemptDir, "input.json")
    writeFileSync(attemptInput, JSON.stringify({ route: "grok-cli", route_receipt: { route: "grok-cli", target: "grok", harness: "grok", model_requested: "grok-4", effort_requested: "high", receipt_supported: false } }))
    const preparedAttempt = Bun.spawnSync([process.execPath, MANIFEST_HELPER, "prepare-attempt", "--snapshot-manifest", manifestPath, "--input", attemptInput, "--attempt-out", attemptPath], { stdout: "pipe", stderr: "pipe" })
    expect(preparedAttempt.exitCode, preparedAttempt.stderr.toString()).toBe(0)
    const fields = Bun.spawnSync([process.execPath, MANIFEST_HELPER, "attempt-fields", "--attempt", attemptPath], { stdout: "pipe", stderr: "pipe" })
    expect(fields.exitCode, fields.stderr.toString()).toBe(0)
    const attemptDigest = fields.stdout.toString().trim().split(/\s+/)[1]
    const python = process.platform === "win32" ? "python" : "python3"
    const env = { ...process.env, CE_PEER_JOBS_ROOT: path.join(root, "jobs") }
    // Exercise real start reservation and recovery; inject only the unpublished detach failure.
    const launch = `import importlib.util, sys
spec = importlib.util.spec_from_file_location("runner", sys.argv[1])
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)
runner.detach_supervisor = lambda *args, **kwargs: False
sys.exit(runner.main(sys.argv[2:]))`
    const startArgs = ["start", "--skill", "ce-code-review", "--run-id", value.run_id, "--label", `adversarial-${number}`, "--input-digest", attemptDigest, "--result-path", path.join(attemptDir, "peer.json"), "--result-sidecar", path.join(attemptDir, "progress.json"), "--attest-result-job-id", "--", python, "-c", "pass"]
    const interrupted = Bun.spawnSync([python, "-c", launch, PEER_RUNNER, ...startArgs], { stdout: "pipe", stderr: "pipe", env })
    expect(interrupted.exitCode).toBe(1)
    const runner = (...args: string[]) => Bun.spawnSync([python, PEER_RUNNER, ...args], { stdout: "pipe", stderr: "pipe", env })
    const recovered = runner(...startArgs)
    expect(recovered.exitCode, recovered.stderr.toString()).toBe(0)
    retainedJob = recovered.stdout.toString().trim()
    const status = runner("status", "--json", "--evidence", "--skill", "ce-code-review", retainedJob)
    expect(status.exitCode, status.stderr.toString()).toBe(0)
    expect(JSON.parse(status.stdout.toString())[0].state).toBe("starting")
    expect(runner("reap", "--skill", "ce-code-review", retainedJob).exitCode).toBe(2)
    expect(runner("result", "--skill", "ce-code-review", retainedJob, "--terminal").exitCode).toBe(2)
    const statusPath = path.join(attemptDir, "status-collected.json")
    writeFileSync(statusPath, status.stdout)
    const projected = Bun.spawnSync([process.execPath, MANIFEST_HELPER, "runner-blocked", "--manifest", manifestPath, "--attempt", attemptPath, "--status", statusPath, "--job-id", retainedJob, "--run-id", value.run_id], { stdout: "pipe", stderr: "pipe" })
    expect(projected.exitCode, projected.stderr.toString()).toBe(0)
    const crossModel = { status: "blocked", terminal_reason: null, base_sha: base, head_sha: head, branch: "main", full_change_digest: manifest.full_change_digest, attempts: receiptAttempts, accepted_attempt: null, accepted_reviewer: null, unresolved_obligations: [JSON.parse(projected.stdout.toString())] }
    value.status = "degraded"
    value.verdict = "Not ready"
    value.reviewers = ["correctness"]
    Object.assign(value.review_receipt, { selected_reviewers: ["correctness-reviewer"], required_reviewers: ["correctness-reviewer"], completed_reviewers: ["correctness-reviewer"], failed_reviewers: [], terminal_status: "degraded", cross_model: crossModel })
    value.coverage.cross_model = crossModel
  }
  const input = path.join(runDir, "final-review-input.json")
  const output = path.join(runDir, "review.json")
  writeFileSync(input, JSON.stringify(value))
  return { result: Bun.spawnSync([process.execPath, RECEIPT_HELPER, "--input", input, "--output", output, "--repo", repo], { stdout: "pipe", stderr: "pipe" }), repo, input, manifestPath, snapshotPath, diffPath, retainedJob }
}

describe("ce-code-review cross-model receipt", () => {
  test("accepts matching complete peer identity and accounting", () => {
    const result = run(payload())
    expect(result.status, result.stderr).toBe(0)
  })

  test("rejects nested not_started before accessing absent accounting", () => {
    const review = payload()
    expect(run(review).status).toBe(0)
    const attempt = recordField(review.review_receipt.cross_model.attempts[0], "attempt")
    attempt.status = "not_started"
    attempt.terminal_reason = "malformed attempt"
    delete attempt.manifest_accounting
    const result = run(review)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("attempts[0].status must be complete or incomplete")
    expect(result.stderr).not.toContain("Cannot read properties")
  })

  test("acknowledged worker launch failure collects into a valid local fallback receipt", () => {
    const failed = peerCoverage({ status: "incomplete", terminal_reason: "runner_failed", serving_family: "unknown", model_actual: "unverified", effort_actual: "unverified", independence_verified: false, manifest_accounting: { directly_investigated: [], insufficient_evidence: [] } })
    const review = payload({
      reviewers: ["correctness", "adversarial"],
      coverage: { cross_model: failed },
      review_receipt: { ...payload().review_receipt, selected_reviewers: ["correctness-reviewer", "adversarial-reviewer"], required_reviewers: ["correctness-reviewer", "adversarial-reviewer"], completed_reviewers: ["correctness-reviewer", "adversarial-reviewer"], cross_model: failed },
    })
    const grounded = runGrounded(review, undefined, undefined, [{ runnerFailure: true }])
    expect(grounded.result.exitCode, grounded.result.stderr.toString()).toBe(0)
    const receipt = JSON.parse(grounded.result.stdout.toString())
    expect(receipt.review_receipt.cross_model).toMatchObject({ accepted_attempt: null, accepted_reviewer: "adversarial-reviewer", attempts: [{ lifecycle: "started", outcome: "failed", terminal_reason: "runner_failed", manifest_accounting: { directly_investigated: [], insufficient_evidence: [] } }] })
    const runDir = path.dirname(grounded.manifestPath)
    const terminalPath = path.join(runDir, "adversarial-attempt-1-claude", "terminal-collected.json")
    const terminal = JSON.parse(readFileSync(terminalPath, "utf8"))
    for (const [field, forged, expected] of [
      ["producer_job_id", "other-job", "persisted job identity"],
      ["input_digest", "0".repeat(64), "prepared attempt digest"],
      ["result_path", path.join(runDir, "elsewhere.json"), "bound attempt output paths"],
      ["state", "running", "terminal failure"],
    ]) {
      writeFileSync(terminalPath, JSON.stringify({ ...terminal, [field]: forged }))
      const rejected = Bun.spawnSync([process.execPath, RECEIPT_HELPER, "--input", grounded.input, "--output", path.join(runDir, "rejected.json"), "--repo", grounded.repo], { stdout: "pipe", stderr: "pipe" })
      expect(rejected.exitCode).toBe(1)
      expect(rejected.stderr.toString()).toContain(expected)
    }
    writeFileSync(terminalPath, JSON.stringify(terminal))
  })

  test("unpublished real start serializes retained obligation and blocks downstream dispatch", () => {
    for (const withHistory of [false, true]) {
      const failed = { ...peerCoverage({ status: "incomplete", terminal_reason: "no_job", producer_job_id: null, serving_family: "unknown", model_actual: "unverified", effort_actual: "unverified", independence_verified: false, manifest_accounting: { directly_investigated: [], insufficient_evidence: [] } }).attempts[0], outcome: "failed", lifecycle: "no_job" }
      const history = withHistory ? [failed] : []
      const crossModel = { ...failed, attempts: history, accepted_attempt: null, accepted_reviewer: "adversarial-reviewer" }
      const value = payload({ coverage: { cross_model: crossModel }, review_receipt: { ...payload().review_receipt, cross_model: crossModel } })
      const grounded = runGrounded(value, undefined, undefined, [], true)
      const runDir = path.dirname(grounded.input)
      try {
        expect(grounded.result.exitCode, grounded.result.stderr.toString()).toBe(0)
        const reviewPath = path.join(runDir, "review.json")
        expect(readFileSync(reviewPath, "utf8")).toBe(grounded.result.stdout.toString())
        const review = JSON.parse(grounded.result.stdout.toString())
        const obligation = review.review_receipt.cross_model.unresolved_obligations[0]
        expect(review.review_receipt.completed_reviewers).toEqual(["correctness-reviewer"])
        expect(review.review_receipt.cross_model.attempts).toHaveLength(history.length)
        expect(review.review_receipt.cross_model.accepted_reviewer).toBeNull()
        expect(existsSync(obligation.job_dir)).toBe(true)
        const expectedPath = path.join(runDir, "expected.json")
        writeFileSync(expectedPath, JSON.stringify({ branch: "main", base_sha: review.review_receipt.base_sha, head_sha: review.review_receipt.head_sha }))
        const loopHelper = path.join(process.cwd(), "skills/ce-code-review-loop/scripts/loop-state.mjs")
        const loop = (command: string, ...args: string[]) => {
          const result = Bun.spawnSync([process.execPath, loopHelper, command, "--repo", grounded.repo, ...args], { stdout: "pipe", stderr: "pipe" })
          expect(result.exitCode, result.stderr.toString()).toBe(0)
          return JSON.parse(result.stdout.toString())
        }
        for (const command of ["validate-review", "validate-final"]) expect(loop(command, "--expected", expectedPath, "--review", reviewPath)).toMatchObject({ status: "blocked_lifecycle", run_id: review.run_id, artifact_path: runDir, unresolved_obligations: [obligation] })
        for (const [name, data] of [["paths", ["src-a.ts"]], ["verification", { status: "planned", checks: ["fixture"] }], ["family", { family_id: "F1", root_invariant: "fixture", authority: "mechanical", finding_ids: [1] }]] as const) writeFileSync(path.join(runDir, `${name}.json`), JSON.stringify(data))
        expect(loop("cycle-authorize", "--state", path.join(runDir, "state.json"), "--paths-json", path.join(runDir, "paths.json"), "--verification-json", path.join(runDir, "verification.json"), "--family-json", path.join(runDir, "family.json"), "--review", reviewPath, "--base", review.review_receipt.base_sha, "--packet", path.join(runDir, "packet.json"))).toMatchObject({ status: "blocked_lifecycle", unresolved_obligations: [obligation] })
        expect(existsSync(path.join(runDir, "state.json"))).toBe(false)
        const statusPath = path.join(path.dirname(obligation.attempt_path), "status-collected.json")
        const originalStatus = JSON.parse(readFileSync(statusPath, "utf8"))
        const serialize = () => Bun.spawnSync([process.execPath, RECEIPT_HELPER, "--input", grounded.input, "--output", path.join(runDir, "tampered.json"), "--repo", grounded.repo], { stdout: "pipe", stderr: "pipe" })
        for (const [field, forged] of [["producer_job_id", "other-job"], ["run_id", "other-run"], ["input_digest", "0".repeat(64)], ["result_path", path.join(runDir, "elsewhere.json")], ["state", "failed"]]) {
          writeFileSync(statusPath, JSON.stringify([{ ...originalStatus[0], [field]: forged }]))
          expect(serialize().exitCode).toBe(1)
        }
        writeFileSync(statusPath, JSON.stringify(originalStatus))
        for (const corruption of ["acceptance", "missing-obligation", "attempt-order", "findings", "complete"]) {
          const tampered = structuredClone(review)
          if (corruption === "acceptance") tampered.review_receipt.cross_model.accepted_reviewer = "adversarial-reviewer"
          if (corruption === "missing-obligation") tampered.review_receipt.cross_model.unresolved_obligations = []
          if (corruption === "attempt-order") tampered.review_receipt.cross_model.unresolved_obligations[0].attempt_number += 1
          if (corruption === "findings") { tampered.findings = [{}]; tampered.actionable_findings = [{}] }
          if (corruption === "complete") { tampered.status = "complete"; tampered.review_receipt.terminal_status = "complete" }
          tampered.coverage.cross_model = tampered.review_receipt.cross_model
          writeFileSync(grounded.input, JSON.stringify(tampered))
          expect(serialize().exitCode).toBe(1)
          writeFileSync(reviewPath, JSON.stringify(tampered))
          expect(loop("validate-review", "--expected", expectedPath, "--review", reviewPath).status).toBe("malformed")
        }
        const failedReview = structuredClone(review)
        failedReview.status = "failed"
        failedReview.review_receipt.terminal_status = "failed"
        failedReview.review_receipt.completed_reviewers = []
        failedReview.review_receipt.failed_reviewers = [{ reviewer: "correctness-reviewer", required: true, reason: "local reviewer failed" }]
        writeFileSync(grounded.input, JSON.stringify(failedReview))
        expect(serialize().exitCode).toBe(0)
        writeFileSync(reviewPath, JSON.stringify(failedReview))
        expect(loop("validate-review", "--expected", expectedPath, "--review", reviewPath)).toMatchObject({ status: "blocked_lifecycle", terminal_status: "failed", unresolved_obligations: [obligation] })
        writeFileSync(grounded.input, JSON.stringify(review))
        // A terminal transition does not erase the still-uncollected recovery obligation.
        writeFileSync(path.join(obligation.job_dir, "status"), "failed\n", { mode: 0o600 })
        expect(serialize().exitCode).toBe(0)
        rmSync(obligation.job_dir, { recursive: true })
        expect(serialize().exitCode).toBe(1)
      } finally {
        rmSync(path.dirname(runDir), { recursive: true, force: true })
      }
    }
  }, 60_000)

  test("grounded serialization rejects a forged peer tuple without the trusted artifact", () => {
    const review = payload()
    const { result } = runGrounded(review)
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain("trusted peer artifact")
  })


  test("grounded serialization permits not-started remote review identity", () => {
    const review = payload({
      reviewers: ["correctness"],
      coverage: { cross_model: { status: "not_started", terminal_reason: "remote review" } },
      review_receipt: {
        ...payload().review_receipt,
        selected_reviewers: ["correctness-reviewer"],
        required_reviewers: ["correctness-reviewer"],
        completed_reviewers: ["correctness-reviewer"],
        failed_reviewers: [],
        cross_model: { status: "not_started", terminal_reason: "remote review" },
      },
    })
    review.scope.mode = "pr-remote"
    const root = mkdtempSync(path.join(tmpdir(), "remote-review-receipt-"))
    const repo = path.join(root, "repo")
    const runDir = path.join(root, "run")
    mkdirSync(repo)
    mkdirSync(runDir)
    const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" })
    git("init", "-b", "main")
    git("config", "user.email", "test@example.com")
    git("config", "user.name", "Test")
    writeFileSync(path.join(repo, "local.ts"), "local\n")
    git("add", ".")
    git("commit", "-m", "local")
    review.artifact_path = runDir
    const input = path.join(runDir, "final-review-input.json")
    const output = path.join(runDir, "review.json")
    writeFileSync(input, JSON.stringify(review))
    const result = Bun.spawnSync([process.execPath, RECEIPT_HELPER, "--input", input, "--output", output, "--repo", repo], { stdout: "pipe", stderr: "pipe" })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
  })

  test("grounded serialization rejects not-started local identity unrelated to the checkout", () => {
    const review = payload({
      reviewers: ["correctness"],
      coverage: { cross_model: { status: "not_started", terminal_reason: "disabled" } },
      review_receipt: {
        ...payload().review_receipt,
        selected_reviewers: ["correctness-reviewer"],
        required_reviewers: ["correctness-reviewer"],
        completed_reviewers: ["correctness-reviewer"],
        failed_reviewers: [],
        cross_model: { status: "not_started", terminal_reason: "disabled" },
      },
    })
    const root = mkdtempSync(path.join(tmpdir(), "local-review-receipt-"))
    const repo = path.join(root, "repo")
    const runDir = path.join(root, "run")
    mkdirSync(repo)
    mkdirSync(runDir)
    const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" })
    git("init", "-b", "main")
    git("config", "user.email", "test@example.com")
    git("config", "user.name", "Test")
    writeFileSync(path.join(repo, "local.ts"), "local\n")
    git("add", ".")
    git("commit", "-m", "local")
    review.artifact_path = runDir
    const input = path.join(runDir, "final-review-input.json")
    writeFileSync(input, JSON.stringify(review))
    const result = Bun.spawnSync([process.execPath, RECEIPT_HELPER, "--input", input, "--output", path.join(runDir, "review.json"), "--repo", repo], { stdout: "pipe", stderr: "pipe" })
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain("trusted repository evidence failed")
  })

  test("grounded serialization rejects same-path tracked edits after manifest capture", () => {
    const review = payload()
    const evidence = peerCoverage()
    const peer = {
      reviewer: "adversarial-claude", coverage_status: evidence.status,
      base_sha: evidence.base_sha, head_sha: evidence.head_sha, branch: evidence.branch,
      full_change_digest: evidence.full_change_digest, hard_budget_secs: evidence.hard_budget_secs,
      cross_model_route: evidence.route, cross_model_target: evidence.target, cross_model_harness: evidence.harness,
      host_serving_family: evidence.host_serving_family, serving_family: evidence.serving_family,
      model_requested: evidence.model_requested, model_actual: evidence.model_actual,
      effort_requested: evidence.effort_requested, effort_actual: evidence.effort_actual,
      producer_job_id: evidence.producer_job_id, receipt_supported: evidence.receipt_supported,
      independence_verified: evidence.independence_verified,
      manifest_accounting: { directly_investigated: ["src-a.ts"], insufficient_evidence: [] }, findings: [],
    }
    const grounded = runGrounded(review, peer)
    writeFileSync(path.join(grounded.repo, "src-a.ts"), "changed after capture\n")
    const result = Bun.spawnSync([process.execPath, RECEIPT_HELPER, "--input", grounded.input, "--output", path.join(path.dirname(grounded.input), "review-late.json"), "--repo", grounded.repo], { stdout: "pipe", stderr: "pipe" })
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain("tracked bytes")
  })

  test("grounded serialization rejects a trusted peer artifact that disagrees with the receipt", () => {
    const review = payload()
    const peer = {
      coverage_status: "complete",
      base_sha: review.review_receipt.base_sha,
      head_sha: review.review_receipt.head_sha,
      branch: review.review_receipt.branch,
      full_change_digest: review.review_receipt.full_change_digest,
      hard_budget_secs: 1200,
      cross_model_route: "claude",
      cross_model_target: "claude",
      cross_model_harness: "claude",
      host_serving_family: "codex",
      serving_family: "unknown",
      model_requested: "claude-opus-5",
      model_actual: "unverified",
      effort_requested: "high",
      effort_actual: "unverified",
      producer_job_id: "job-123",
      receipt_supported: true,
      independence_verified: false,
      manifest_accounting: { directly_investigated: ["src-a.ts"], insufficient_evidence: [] },
    }
    const { result } = runGrounded(review, peer)
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain("matching trusted peer artifact")
  })

  test("grounded serialization accepts a completed peer with matching trusted artifacts", () => {
    const review = payload()
    const evidence = peerCoverage()
    const peer = {
      reviewer: "adversarial-claude",
      coverage_status: evidence.status,
      base_sha: evidence.base_sha,
      head_sha: evidence.head_sha,
      branch: evidence.branch,
      full_change_digest: evidence.full_change_digest,
      hard_budget_secs: evidence.hard_budget_secs,
      cross_model_route: evidence.route,
      cross_model_target: evidence.target,
      cross_model_harness: evidence.harness,
      host_serving_family: evidence.host_serving_family,
      serving_family: evidence.serving_family,
      model_requested: evidence.model_requested,
      model_actual: evidence.model_actual,
      effort_requested: evidence.effort_requested,
      effort_actual: evidence.effort_actual,
      producer_job_id: evidence.producer_job_id,
      receipt_supported: evidence.receipt_supported,
      independence_verified: evidence.independence_verified,
      manifest_accounting: { directly_investigated: ["src-a.ts"], insufficient_evidence: [] },
    }
    const { result } = runGrounded(review, peer)
    expect(result.exitCode, result.stderr.toString()).toBe(0)
  })

  test("accepts failed first transport followed by a grounded successful peer", () => {
    const failed = { ...peerCoverage({ status: "incomplete", terminal_reason: "hard_timeout", producer_job_id: "job-1", serving_family: "unknown", model_actual: "unverified", independence_verified: false, manifest_accounting: { directly_investigated: [], insufficient_evidence: [] } }).attempts[0], outcome: "failed" }
    const succeeded = { ...peerCoverage({ route: "grok-cli", target: "grok", harness: "grok", producer_job_id: "job-2", serving_family: "grok", model_requested: "grok-4", model_actual: "grok-4" }).attempts[0], reviewer: "adversarial-grok", outcome: "completed" }
    const crossModel = { ...succeeded, attempts: [failed, succeeded], accepted_attempt: 2, accepted_reviewer: "adversarial-grok" }
    const review = payload({ reviewers: ["correctness", "adversarial-grok"], coverage: { cross_model: crossModel }, review_receipt: { ...payload().review_receipt, selected_reviewers: ["correctness-reviewer", "adversarial-grok"], completed_reviewers: ["correctness-reviewer", "adversarial-grok"], failed_reviewers: [], cross_model: crossModel } })
    const progress = { provider: "claude", route: "claude", terminal_reason: "hard_timeout", requested_model: failed.model_requested, effort_requested: failed.effort_requested, host_serving_family: failed.host_serving_family, serving_family: failed.serving_family, model_actual: failed.model_actual, effort_actual: failed.effort_actual, receipt_supported: failed.receipt_supported, independence_verified: failed.independence_verified }
    const peer = { reviewer: "adversarial-grok", coverage_status: "complete", cross_model_route: "grok-cli", cross_model_target: "grok", cross_model_harness: "grok", host_serving_family: succeeded.host_serving_family, serving_family: succeeded.serving_family, model_requested: succeeded.model_requested, model_actual: succeeded.model_actual, effort_requested: succeeded.effort_requested, effort_actual: succeeded.effort_actual, receipt_supported: succeeded.receipt_supported, independence_verified: succeeded.independence_verified, manifest_accounting: { directly_investigated: ["src-a.ts"], insufficient_evidence: [] }, findings: [] }
    const { result } = runGrounded(review, undefined, undefined, [{ progress }, { peer }])
    expect(result.exitCode, result.stderr.toString()).toBe(0)
  })
  test("accepts a no-job route before the grounded successful attempt", () => {
    const noJob = { ...peerCoverage({ status: "incomplete", terminal_reason: "no_job", producer_job_id: null, serving_family: "unknown", model_actual: "unverified", independence_verified: false, manifest_accounting: { directly_investigated: [], insufficient_evidence: [] } }).attempts[0], outcome: "failed", lifecycle: "no_job" }
    const succeeded = { ...peerCoverage({ route: "grok-cli", target: "grok", harness: "grok", producer_job_id: "job-2", serving_family: "grok", model_requested: "grok-4", model_actual: "grok-4" }).attempts[0], reviewer: "adversarial-grok", outcome: "completed" }
    const crossModel = { ...succeeded, attempts: [noJob, succeeded], accepted_attempt: 2, accepted_reviewer: "adversarial-grok" }
    const review = payload({ reviewers: ["correctness", "adversarial-grok"], coverage: { cross_model: crossModel }, review_receipt: { ...payload().review_receipt, selected_reviewers: ["correctness-reviewer", "adversarial-grok"], completed_reviewers: ["correctness-reviewer", "adversarial-grok"], failed_reviewers: [], cross_model: crossModel } })
    const peer = { reviewer: "adversarial-grok", coverage_status: "complete", cross_model_route: "grok-cli", cross_model_target: "grok", cross_model_harness: "grok", host_serving_family: succeeded.host_serving_family, serving_family: succeeded.serving_family, model_requested: succeeded.model_requested, model_actual: succeeded.model_actual, effort_requested: succeeded.effort_requested, effort_actual: succeeded.effort_actual, receipt_supported: succeeded.receipt_supported, independence_verified: succeeded.independence_verified, manifest_accounting: { directly_investigated: ["src-a.ts"], insufficient_evidence: [] }, findings: [] }
    const grounded = runGrounded(review, undefined, undefined, [{}, { peer }])
    expect(grounded.result.exitCode, grounded.result.stderr.toString()).toBe(0)
    const noJobPath = path.join(path.dirname(grounded.manifestPath), "adversarial-attempt-1-claude", "no-job.json")
    writeFileSync(noJobPath, JSON.stringify({ ...JSON.parse(readFileSync(noJobPath, "utf8")), model_requested: "tampered" }))
    const rejected = Bun.spawnSync([process.execPath, RECEIPT_HELPER, "--input", grounded.input, "--output", path.join(path.dirname(grounded.input), "review-tampered-no-job.json"), "--repo", grounded.repo], { stdout: "pipe", stderr: "pipe" })
    expect(rejected.exitCode).toBe(1)
    expect(rejected.stderr.toString()).toContain("trusted no-job artifact disagrees")
  }, 15_000)

  test("rejects a no-job attempt without its canonical artifact", () => {
    const noJob = { ...peerCoverage({ status: "incomplete", terminal_reason: "no_job", producer_job_id: null, serving_family: "unknown", model_actual: "unverified", independence_verified: false, manifest_accounting: { directly_investigated: [], insufficient_evidence: [] } }).attempts[0], outcome: "failed", lifecycle: "no_job" }
    const crossModel = { ...noJob, attempts: [noJob], accepted_attempt: null, accepted_reviewer: "adversarial-reviewer" }
    const review = payload({ reviewers: ["correctness", "adversarial"], coverage: { cross_model: crossModel }, review_receipt: { ...payload().review_receipt, selected_reviewers: ["correctness-reviewer", "adversarial-reviewer"], required_reviewers: ["correctness-reviewer", "adversarial-reviewer"], completed_reviewers: ["correctness-reviewer", "adversarial-reviewer"], failed_reviewers: [], cross_model: crossModel } })
    const grounded = runGrounded(review, undefined, undefined, [{}])
    const noJobPath = path.join(path.dirname(grounded.manifestPath), "adversarial-attempt-1-claude", "no-job.json")
    rmSync(noJobPath)
    const rejected = Bun.spawnSync([process.execPath, RECEIPT_HELPER, "--input", grounded.input, "--output", path.join(path.dirname(grounded.input), "review-missing-no-job.json"), "--repo", grounded.repo], { stdout: "pipe", stderr: "pipe" })
    expect(rejected.exitCode).toBe(1)
    expect(rejected.stderr.toString()).toContain("requires its canonical helper artifact")
  }, 10_000)

  test("accepts all grounded failed transports with only local adversarial selected", () => {
    const first = { ...peerCoverage({ status: "incomplete", terminal_reason: "hard_timeout", producer_job_id: "job-1", serving_family: "unknown", model_actual: "unverified", independence_verified: false, manifest_accounting: { directly_investigated: [], insufficient_evidence: [] } }).attempts[0], outcome: "failed" }
    const final = { ...peerCoverage({ status: "incomplete", terminal_reason: "quota_exhausted", route: "grok-cli", target: "grok", harness: "grok", producer_job_id: "job-2", serving_family: "unknown", model_requested: "grok-4", model_actual: "unverified", independence_verified: false, manifest_accounting: { directly_investigated: [], insufficient_evidence: [] } }).attempts[0], reviewer: "adversarial-grok", outcome: "failed" }
    const crossModel = { ...final, attempts: [first, final], accepted_attempt: null, accepted_reviewer: "adversarial-reviewer" }
    const review = payload({ reviewers: ["correctness", "adversarial"], coverage: { cross_model: crossModel }, review_receipt: { ...payload().review_receipt, selected_reviewers: ["correctness-reviewer", "adversarial-reviewer"], required_reviewers: ["correctness-reviewer", "adversarial-reviewer"], completed_reviewers: ["correctness-reviewer", "adversarial-reviewer"], failed_reviewers: [], cross_model: crossModel } })
    const progressFor = (attempt: Record<string, unknown>) => ({ provider: attempt.target, route: attempt.route, terminal_reason: attempt.terminal_reason, requested_model: attempt.model_requested, effort_requested: attempt.effort_requested, host_serving_family: attempt.host_serving_family, serving_family: attempt.serving_family, model_actual: attempt.model_actual, effort_actual: attempt.effort_actual, receipt_supported: attempt.receipt_supported, independence_verified: attempt.independence_verified })
    const { result } = runGrounded(review, undefined, undefined, [{ progress: progressFor(first) }, { progress: progressFor(final) }])
    expect(result.exitCode, result.stderr.toString()).toBe(0)
  })

  test("rejects an accepted attempt that does not identify the completed route", () => {
    const review = payload()
    review.review_receipt.cross_model.accepted_attempt = null
    review.coverage.cross_model.accepted_attempt = null
    const result = run(review)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("accepted_attempt")
  })

  test("rejects an unverified started job identity", () => {
    const review = payload()
    review.review_receipt.cross_model.producer_job_id = "unverified"
    review.review_receipt.cross_model.attempts[0].producer_job_id = "unverified"
    review.coverage.cross_model.producer_job_id = "unverified"
    review.coverage.cross_model.attempts[0].producer_job_id = "unverified"
    const result = run(review)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("runner-attested")
  })

  test("rejects lifecycle and job identity contradictions", () => {
    for (const attempt of [
      { ...peerCoverage().attempts[0], lifecycle: "no_job" },
      { ...peerCoverage().attempts[0], lifecycle: "started", producer_job_id: null },
    ]) {
      const crossModel = { ...attempt, attempts: [attempt], accepted_attempt: attempt.outcome === "completed" ? 1 : null, accepted_reviewer: attempt.outcome === "completed" ? attempt.reviewer : "adversarial-reviewer" }
      const review = payload({ coverage: { cross_model: crossModel }, review_receipt: { ...payload().review_receipt, cross_model: crossModel } })
      const result = run(review)
      expect(result.status).toBe(1)
      expect(result.stderr).toMatch(/lifecycle|job identity/)
    }
  })

  test("rejects target and harness identities that disagree with the route", () => {
    for (const mismatch of [{ target: "grok" }, { harness: "cursor-agent" }]) {
      const review = payload()
      Object.assign(review.review_receipt.cross_model, mismatch)
      Object.assign(review.review_receipt.cross_model.attempts[0], mismatch)
      Object.assign(review.coverage.cross_model, mismatch)
      Object.assign(review.coverage.cross_model.attempts[0], mismatch)
      const result = run(review)
      expect(result.status).toBe(1)
      expect(result.stderr).toContain("disagrees with route")
    }
  })

  test("grounded serialization rejects selected peer identity mismatching the target", () => {
    const review = payload()
    review.reviewers = ["correctness", "adversarial-grok"]
    review.review_receipt.selected_reviewers = ["correctness-reviewer", "adversarial-grok"]
    review.review_receipt.completed_reviewers = ["correctness-reviewer", "adversarial-grok"]
    const { result } = runGrounded(review)
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain("accepted cross-model reviewer")
  })


  test("grounded serialization rejects peer-attributed findings absent from the collected artifact", () => {
    const review = payload()
    review.findings = [{
      "#": 1,
      title: "Invented peer issue",
      severity: "P1",
      file: "src-a.ts",
      line: 1,
      confidence: 75,
      autofix_class: "gated_auto",
      owner: "downstream-resolver",
      requires_verification: true,
      pre_existing: false,
      suggested_fix: "Fix it.",
      first_evidence: "src-a.ts:1 -- head",
      why_it_matters: "It breaks.",
      evidence: ["src-a.ts:1 -- head"],
      reviewers: ["adversarial-claude"],
      independent_reviewers: ["adversarial-claude"],
    }]
    review.actionable_findings = structuredClone(review.findings)
    const evidence = peerCoverage()
    const peer = {
      reviewer: "adversarial-claude",
      coverage_status: evidence.status,
      base_sha: evidence.base_sha,
      producer_job_id: "job-123",
      branch: evidence.branch,
      full_change_digest: evidence.full_change_digest,
      hard_budget_secs: evidence.hard_budget_secs,
      cross_model_route: evidence.route,
      cross_model_target: evidence.target,
      cross_model_harness: evidence.harness,
      host_serving_family: evidence.host_serving_family,
      serving_family: evidence.serving_family,
      model_requested: evidence.model_requested,
      model_actual: evidence.model_actual,
      effort_requested: evidence.effort_requested,
      effort_actual: evidence.effort_actual,
      receipt_supported: evidence.receipt_supported,
      independence_verified: evidence.independence_verified,
      manifest_accounting: { directly_investigated: ["src-a.ts"], insufficient_evidence: [] },
      findings: [],
    }
    const { result } = runGrounded(review, peer)
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain("peer attribution is not present")
  })

  test("grounded serialization rejects findings attributed to incomplete reviewers", () => {
    const review = payload()
    review.findings = [{
      "#": 1,
      title: "Uncollected reviewer issue",
      severity: "P1",
      file: "src-a.ts",
      line: 1,
      confidence: 75,
      autofix_class: "gated_auto",
      owner: "downstream-resolver",
      requires_verification: true,
      pre_existing: false,
      suggested_fix: "Fix it.",
      first_evidence: "src-a.ts:1 -- head",
      why_it_matters: "It breaks.",
      evidence: ["src-a.ts:1 -- head"],
      reviewers: ["security"],
      independent_reviewers: ["security"],
    }]
    review.actionable_findings = structuredClone(review.findings)
    const evidence = peerCoverage()
    const peer = {
      reviewer: "adversarial-claude",
      coverage_status: evidence.status,
      base_sha: evidence.base_sha,
      producer_job_id: "job-123",
      branch: evidence.branch,
      full_change_digest: evidence.full_change_digest,
      hard_budget_secs: evidence.hard_budget_secs,
      cross_model_route: evidence.route,
      cross_model_target: evidence.target,
      cross_model_harness: evidence.harness,
      host_serving_family: evidence.host_serving_family,
      serving_family: evidence.serving_family,
      model_requested: evidence.model_requested,
      model_actual: evidence.model_actual,
      effort_requested: evidence.effort_requested,
      effort_actual: evidence.effort_actual,
      receipt_supported: evidence.receipt_supported,
      independence_verified: evidence.independence_verified,
      manifest_accounting: { directly_investigated: ["src-a.ts"], insufficient_evidence: [] },
      findings: [],
    }
    const { result } = runGrounded(review, peer)
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain("no completed canonical reviewer")
  })

  test("grounded serialization accepts a failed optional peer with matching progress evidence", () => {
    const incomplete = peerCoverage({
      status: "incomplete",
      terminal_reason: "hard_timeout",
      serving_family: "unknown",
      model_actual: "unverified",
      effort_actual: "unverified",
      independence_verified: false,
      manifest_accounting: { directly_investigated: [], insufficient_evidence: [] },
    })
    const review = payload({
      reviewers: ["correctness", "adversarial"],
      coverage: { cross_model: incomplete },
      review_receipt: {
        ...payload().review_receipt,
        selected_reviewers: ["correctness-reviewer", "adversarial-reviewer"],
        required_reviewers: ["correctness-reviewer", "adversarial-reviewer"],
        completed_reviewers: ["correctness-reviewer", "adversarial-reviewer"],
        failed_reviewers: [],
        cross_model: incomplete,
      },
    })
    const progress = {
      provider: "claude",
      route: "claude",
      producer_job_id: "job-123",
      terminal_reason: "hard_timeout",
      requested_model: incomplete.model_requested,
      effort_requested: incomplete.effort_requested,
      host_serving_family: incomplete.host_serving_family,
      serving_family: "unknown",
      model_actual: "unverified",
      effort_actual: "unverified",
      receipt_supported: true,
      independence_verified: false,
    }
    const { result } = runGrounded(review, undefined, progress)
    expect(result.exitCode, result.stderr.toString()).toBe(0)
  })

  test("grounded serialization rejects forged failed-peer identity claims", () => {
    const incomplete = peerCoverage({
      status: "incomplete",
      terminal_reason: "hard_timeout",
      serving_family: "unknown",
      model_actual: "unverified",
      effort_actual: "unverified",
      independence_verified: false,
      manifest_accounting: { directly_investigated: [], insufficient_evidence: [] },
    })
    const review = payload({
      reviewers: ["correctness", "adversarial"],
      coverage: { cross_model: incomplete },
      review_receipt: {
        ...payload().review_receipt,
        selected_reviewers: ["correctness-reviewer", "adversarial-reviewer"],
        required_reviewers: ["correctness-reviewer", "adversarial-reviewer"],
        completed_reviewers: ["correctness-reviewer", "adversarial-reviewer"],
        failed_reviewers: [],
        cross_model: incomplete,
      },
    })
    const progress = {
      route: "claude",
      provider: "claude",
      producer_job_id: "job-123",
      terminal_reason: "hard_timeout",
      requested_model: incomplete.model_requested,
      effort_requested: incomplete.effort_requested,
      host_serving_family: incomplete.host_serving_family,
      serving_family: "claude",
      model_actual: "claude-opus-forged",
      effort_actual: "high",
      receipt_supported: true,
      independence_verified: true,
    }
    const { result } = runGrounded(review, undefined, progress)
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain("trusted progress artifact disagrees")
  })

  test("rejects a symlinked receipt artifact directory", () => {
    const review = payload()
    const evidence = peerCoverage()
    const peer = { reviewer: "adversarial-claude", coverage_status: evidence.status, cross_model_route: evidence.route, cross_model_target: evidence.target, cross_model_harness: evidence.harness, host_serving_family: evidence.host_serving_family, serving_family: evidence.serving_family, model_requested: evidence.model_requested, model_actual: evidence.model_actual, effort_requested: evidence.effort_requested, effort_actual: evidence.effort_actual, receipt_supported: evidence.receipt_supported, independence_verified: evidence.independence_verified, manifest_accounting: { directly_investigated: ["src-a.ts"], insufficient_evidence: [] }, findings: [] }
    const grounded = runGrounded(review, peer)
    const realRunDir = path.dirname(grounded.manifestPath)
    const alias = `${realRunDir}-alias`
    symlinkSync(realRunDir, alias)
    const input = JSON.parse(readFileSync(grounded.input, "utf8"))
    input.artifact_path = alias
    writeFileSync(grounded.input, JSON.stringify(input))
    const result = Bun.spawnSync([process.execPath, RECEIPT_HELPER, "--input", grounded.input, "--output", path.join(realRunDir, "review-2.json"), "--repo", grounded.repo], { stdout: "pipe", stderr: "pipe" })
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain("artifact_path must not be a symlink")
  })

  test("grounded serialization rejects a manifest whose snapshot evidence was forged", () => {
    const review = payload()
    const evidence = peerCoverage()
    const peer = {
      reviewer: "adversarial-claude",
      coverage_status: evidence.status,
      base_sha: evidence.base_sha,
      head_sha: evidence.head_sha,
      branch: evidence.branch,
      full_change_digest: evidence.full_change_digest,
      hard_budget_secs: evidence.hard_budget_secs,
      cross_model_route: evidence.route,
      cross_model_target: evidence.target,
      cross_model_harness: evidence.harness,
      host_serving_family: evidence.host_serving_family,
      serving_family: evidence.serving_family,
      model_requested: evidence.model_requested,
      model_actual: evidence.model_actual,
      effort_requested: evidence.effort_requested,
      effort_actual: evidence.effort_actual,
      producer_job_id: evidence.producer_job_id,
      receipt_supported: evidence.receipt_supported,
      independence_verified: evidence.independence_verified,
      manifest_accounting: { directly_investigated: ["src-a.ts"], insufficient_evidence: [] },
    }
    const grounded = runGrounded(review, peer)
    writeFileSync(path.join(grounded.snapshotPath, "src-a.ts"), "forged\n")
    const output = path.join(path.dirname(grounded.manifestPath), "review-2.json")
    const result = Bun.spawnSync([process.execPath, RECEIPT_HELPER, "--input", grounded.input, "--output", output, "--repo", grounded.repo], { stdout: "pipe", stderr: "pipe" })
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain("trusted manifest validation failed")
  })

  test("rejects complete peer evidence whose immutable identity differs", () => {
    const review = payload()
    recordField(recordField(review.review_receipt, "review_receipt").cross_model, "cross_model").full_change_digest = "d".repeat(64)
    const result = run(review)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("immutable identity")
  })

  test("accepts recorded budget metadata without recomputing it", () => {
    const review = payload()
    recordField(recordField(review.review_receipt, "review_receipt").cross_model, "cross_model").hard_budget_secs = 2399
    recordField(recordField(review.review_receipt, "review_receipt").cross_model, "cross_model").attempts[0].hard_budget_secs = 2399
    recordField(recordField(review.coverage, "coverage").cross_model, "cross_model").hard_budget_secs = 2399
    recordField(recordField(review.coverage, "coverage").cross_model, "cross_model").attempts[0].hard_budget_secs = 2399
    const result = run(review)
    expect(result.status, result.stderr).toBe(0)
  })

  test("rejects independence claims that contradict serving families", () => {
    const review = payload()
    const contradictory = peerCoverage({ host_serving_family: "claude" })
    recordField(review.review_receipt, "review_receipt").cross_model = contradictory
    recordField(review.coverage, "coverage").cross_model = contradictory
    const result = run(review)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("independence_verified")
  })

  test("rejects receipt-backed independence when served identity is unverified", () => {
    const review = payload()
    const contradictory = peerCoverage({ model_actual: "unverified" })
    recordField(review.review_receipt, "review_receipt").cross_model = contradictory
    recordField(review.coverage, "coverage").cross_model = contradictory
    const result = run(review)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("served model identity")
  })

  test("rejects falsely complete accounting with insufficient evidence", () => {
    const review = payload()
    const incomplete = peerCoverage({
      manifest_accounting: {
        directly_investigated: ["src/a.ts"],
        insufficient_evidence: ["src/b.ts"],
      },
    })
    recordField(review.review_receipt, "review_receipt").cross_model = incomplete
    recordField(review.coverage, "coverage").cross_model = incomplete
    const result = run(review)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("complete cross-model coverage cannot contain insufficient evidence")
  })

  test("accepts incomplete optional peer evidence after required local fallback", () => {
    const incomplete = peerCoverage({
      status: "incomplete",
      terminal_reason: "hard_timeout",
      serving_family: "unknown",
      model_actual: "unverified",
      effort_actual: "unverified",
      independence_verified: false,
      manifest_accounting: {
        directly_investigated: [],
        insufficient_evidence: [],
      },
    })
    const review = payload({
      reviewers: ["correctness", "adversarial"],
      coverage: { cross_model: incomplete },
      review_receipt: {
        base_sha: SHA_A,
        head_sha: SHA_B,
        branch: "feature/autonomous-review",
        full_change_digest: DIGEST,
        selected_reviewers: ["correctness-reviewer", "adversarial-reviewer"],
        required_reviewers: ["correctness-reviewer", "adversarial-reviewer"],
        completed_reviewers: ["correctness-reviewer", "adversarial-reviewer"],
        failed_reviewers: [],
        terminal_status: "complete",
        cross_model: incomplete,
      },
    })
    const result = run(review)
    expect(result.status, result.stderr).toBe(0)
  })

  test("accepts incomplete terminal peer findings with explicit insufficient evidence", () => {
    const incomplete = peerCoverage({
      status: "incomplete",
      terminal_reason: "insufficient_evidence",
      manifest_accounting: {
        directly_investigated: ["src/a.ts"],
        insufficient_evidence: ["src/b.ts"],
      },
    })
    const review = payload({
      coverage: { cross_model: incomplete },
      review_receipt: {
        base_sha: SHA_A,
        head_sha: SHA_B,
        branch: "feature/autonomous-review",
        full_change_digest: DIGEST,
        selected_reviewers: ["correctness-reviewer", "adversarial-claude"],
        required_reviewers: ["correctness-reviewer"],
        completed_reviewers: ["correctness-reviewer", "adversarial-claude"],
        failed_reviewers: [],
        terminal_status: "complete",
        cross_model: incomplete,
      },
    })
    const result = run(review)
    expect(result.status, result.stderr).toBe(0)
  })

  test("accepts all-failed external history when the local fallback fails", () => {
    const incomplete = peerCoverage({ status: "incomplete", terminal_reason: "hard_timeout", serving_family: "unknown", model_actual: "unverified", effort_actual: "unverified", independence_verified: false, manifest_accounting: { directly_investigated: [], insufficient_evidence: [] } })
    const review = payload({
      status: "degraded",
      verdict: "Not ready",
      reviewers: ["correctness", "adversarial"],
      coverage: { cross_model: incomplete },
      review_receipt: {
        ...payload().review_receipt,
        selected_reviewers: ["correctness-reviewer", "adversarial-reviewer"],
        required_reviewers: ["correctness-reviewer", "adversarial-reviewer"],
        completed_reviewers: ["correctness-reviewer"],
        failed_reviewers: [{ reviewer: "adversarial-reviewer", reason: "dispatch failure", required: true }],
        terminal_status: "degraded",
        cross_model: incomplete,
      },
    })
    const result = run(review)
    expect(result.status, result.stderr).toBe(0)
  })

  test("accepts not-started coverage without invented peer identity", () => {
    const review = payload({
      reviewers: ["correctness"],
      coverage: { cross_model: { status: "not_started", terminal_reason: "disabled by checkout config" } },
      review_receipt: {
        base_sha: SHA_A,
        head_sha: SHA_B,
        branch: "feature/autonomous-review",
        full_change_digest: DIGEST,
        selected_reviewers: ["correctness-reviewer"],
        required_reviewers: ["correctness-reviewer"],
        completed_reviewers: ["correctness-reviewer"],
        failed_reviewers: [],
        terminal_status: "complete",
        cross_model: { status: "not_started", terminal_reason: "disabled by checkout config" },
      },
    })
    const result = run(review)
    expect(result.status, result.stderr).toBe(0)
  })

  test("rejects stale peer identity on not-started coverage", () => {
    const stale = { status: "not_started", terminal_reason: "disabled", route: "claude" }
    const review = payload({
      reviewers: ["correctness"],
      coverage: { cross_model: stale },
      review_receipt: {
        base_sha: SHA_A,
        head_sha: SHA_B,
        branch: "feature/autonomous-review",
        full_change_digest: DIGEST,
        selected_reviewers: ["correctness-reviewer"],
        required_reviewers: ["correctness-reviewer"],
        completed_reviewers: ["correctness-reviewer"],
        failed_reviewers: [],
        terminal_status: "complete",
        cross_model: stale,
      },
    })
    const result = run(review)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("stale peer evidence")
  })

  test("rejects completed accounting that does not match canonical changed paths", () => {
    const review = payload()
    const unrelated = peerCoverage({
      manifest_accounting: {
        directly_investigated: ["src/unrelated.ts", "src/other.ts"],
        insufficient_evidence: [],
      },
    })
    recordField(review.review_receipt, "review_receipt").cross_model = unrelated
    recordField(review.coverage, "coverage").cross_model = unrelated
    const result = run(review)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("every changed path")
  })

  test("rejects peer roster states that contradict cross-model coverage", () => {
    const review = payload()
    recordField(review.review_receipt, "review_receipt").cross_model = { status: "not_started", terminal_reason: "not selected" }
    recordField(review.coverage, "coverage").cross_model = { status: "not_started", terminal_reason: "not selected" }
    const result = run(review)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("cannot select a peer reviewer")
  })
})
