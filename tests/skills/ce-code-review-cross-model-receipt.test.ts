import { describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
const MANIFEST_HELPER = path.join(process.cwd(), "skills/ce-code-review/scripts/cross-model-review-manifest.mjs")
const RECEIPT_HELPER = path.join(
  process.cwd(),
  "skills/ce-code-review/scripts/review-receipt.mjs",
)
const SHA_A = "a".repeat(40)
const SHA_B = "b".repeat(40)
const DIGEST = "c".repeat(64)

function peerCoverage(overrides: Record<string, unknown> = {}) {
  return {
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
    manifest_accounting: {
      directly_investigated: ["src/a.ts", "src/b.ts"],
      insufficient_evidence: [],
    },
    ...overrides,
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

function runGrounded(value: Record<string, any>, peer?: Record<string, any>, progress?: Record<string, any>) {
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
  writeFileSync(manifestInput, JSON.stringify({ version: 1, intent: "Review receipt fixture.", base_ref: base, route: "claude", hard_baseline_secs: 1200, capture_timeout_secs: 30 }))
  const prepared = Bun.spawnSync([process.execPath, MANIFEST_HELPER, "prepare", "--repo", repo, "--input", manifestInput, "--manifest-out", manifestPath, "--snapshot-out", snapshotPath, "--diff-out", diffPath], { stdout: "pipe", stderr: "pipe" })
  if (prepared.exitCode !== 0) throw new Error(prepared.stderr.toString())
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
  value.scope.base = base
  value.scope.branch = "main"
  value.scope.head_sha = head
  value.scope.changed_paths = ["src-a.ts"]
  value.scope.files_changed = 1
  value.scope.full_change_digest = manifest.full_change_digest
  value.review_receipt.base_sha = base
  value.review_receipt.branch = "main"
  value.review_receipt.head_sha = head
  value.review_receipt.full_change_digest = manifest.full_change_digest
  value.artifact_path = runDir
  for (const location of [value.review_receipt.cross_model, value.coverage.cross_model]) {
    location.base_sha = base
    location.head_sha = head
    location.branch = "main"
    location.full_change_digest = manifest.full_change_digest
    location.hard_budget_secs = manifest.hard_budget_secs
    if (location.status === "complete") location.manifest_accounting = { directly_investigated: ["src-a.ts"], insufficient_evidence: [] }
  }
  for (const artifact of [peer, progress].filter(Boolean)) {
    artifact.base_sha = base
    artifact.head_sha = head
    artifact.branch = "main"
    artifact.full_change_digest = manifest.full_change_digest
    if (peer) artifact.producer_job_id = "job-123"
    artifact.hard_budget_secs = manifest.hard_budget_secs
  }
  if (peer) writeFileSync(path.join(runDir, "adversarial-claude-collected.json"), JSON.stringify(peer))
  if (progress) writeFileSync(path.join(runDir, "adversarial-claude-progress-collected.json"), JSON.stringify(progress))
  const input = path.join(runDir, "final-review-input.json")
  const output = path.join(runDir, "review.json")
  writeFileSync(input, JSON.stringify(value))
  return { result: Bun.spawnSync([process.execPath, RECEIPT_HELPER, "--input", input, "--output", output, "--repo", repo], { stdout: "pipe", stderr: "pipe" }), repo, input, manifestPath, snapshotPath, diffPath }
}

describe("ce-code-review cross-model receipt", () => {
  test("accepts matching complete peer identity and accounting", () => {
    const result = run(payload())
    expect(result.status, result.stderr).toBe(0)
  })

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

  test("grounded serialization rejects selected peer identity mismatching the target", () => {
    const review = payload()
    review.reviewers = ["correctness", "adversarial-grok"]
    review.review_receipt.selected_reviewers = ["correctness-reviewer", "adversarial-grok"]
    review.review_receipt.completed_reviewers = ["correctness-reviewer", "adversarial-grok"]
    const { result } = runGrounded(review)
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain("selected peer identity")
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
      reviewers: ["correctness", "adversarial-claude", "adversarial"],
      coverage: { cross_model: incomplete },
      review_receipt: {
        ...payload().review_receipt,
        selected_reviewers: ["correctness-reviewer", "adversarial-claude", "adversarial-reviewer"],
        required_reviewers: ["correctness-reviewer", "adversarial-reviewer"],
        completed_reviewers: ["correctness-reviewer", "adversarial-reviewer"],
        failed_reviewers: [{ reviewer: "adversarial-claude", reason: "hard_timeout", required: false }],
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
      reviewers: ["correctness", "adversarial-claude", "adversarial"],
      coverage: { cross_model: incomplete },
      review_receipt: {
        ...payload().review_receipt,
        selected_reviewers: ["correctness-reviewer", "adversarial-claude", "adversarial-reviewer"],
        required_reviewers: ["correctness-reviewer", "adversarial-reviewer"],
        completed_reviewers: ["correctness-reviewer", "adversarial-reviewer"],
        failed_reviewers: [{ reviewer: "adversarial-claude", reason: "hard_timeout", required: false }],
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
    expect(result.stderr).toContain("cross-model full_change_digest")
  })

  test("accepts recorded budget metadata without recomputing it", () => {
    const review = payload()
    recordField(recordField(review.review_receipt, "review_receipt").cross_model, "cross_model").hard_budget_secs = 2399
    recordField(recordField(review.coverage, "coverage").cross_model, "cross_model").hard_budget_secs = 2399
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
      manifest_accounting: {
        directly_investigated: [],
        insufficient_evidence: [],
      },
    })
    const review = payload({
      reviewers: ["correctness", "adversarial-claude", "adversarial"],
      coverage: { cross_model: incomplete },
      review_receipt: {
        base_sha: SHA_A,
        head_sha: SHA_B,
        branch: "feature/autonomous-review",
        full_change_digest: DIGEST,
        selected_reviewers: ["correctness-reviewer", "adversarial-claude", "adversarial-reviewer"],
        required_reviewers: ["correctness-reviewer", "adversarial-reviewer"],
        completed_reviewers: ["correctness-reviewer", "adversarial-reviewer"],
        failed_reviewers: [{ reviewer: "adversarial-claude", reason: "hard_timeout", required: false }],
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
