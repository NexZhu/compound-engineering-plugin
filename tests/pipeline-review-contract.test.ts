import { chmod, lstat, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile, mkdir } from "fs/promises"
import { spawn, spawnSync } from "child_process"
import os from "os"
import path from "path"
import { describe, expect, test, setDefaultTimeout } from "bun:test"
import { parseReviewTransitionContract } from "./helpers/interactive-review-outcome"
setDefaultTimeout(30_000)

async function readRepoFile(relativePath: string): Promise<string> {
  return readFile(path.join(process.cwd(), relativePath), "utf8")
}

function parsePythonCommandPrefixTable(content: string): Array<{ candidate: string; argv: string[] }> {
  const tableRows = content.split("\n").filter((line) => /^\| `/.test(line))
  const rows = tableRows.map((line) => {
    const match = line.match(/^\| `([^`]+)` \| `(\[[^`]+\])` \|$/)
    if (!match) throw new Error(`malformed Python command prefix row: ${line}`)
    const argv = JSON.parse(match[2])
    if (!Array.isArray(argv) || argv.length === 0 || argv.some((part) => typeof part !== "string" || part.length === 0)) {
      throw new Error(`malformed Python command prefix row: ${line}`)
    }
    return { candidate: match[1], argv }
  })
  if (new Set(rows.map(({ candidate }) => candidate)).size !== rows.length) {
    throw new Error("duplicate Python command prefix row")
  }
  return rows
}

const PLAN_REVIEW_ARTIFACT_SCRIPT = path.join(
  process.cwd(),
  "skills/ce-doc-review/scripts/plan-review-artifact.py",
)
const PYTHON_CANDIDATES = [
  { command: "python3", prefixArgs: [] as string[] },
  { command: "python", prefixArgs: [] as string[] },
  { command: "py", prefixArgs: ["-3"] },
]
const PYTHON = PYTHON_CANDIDATES.find(({ command, prefixArgs }) =>
  spawnSync(command, [...prefixArgs, "-c", "import sys; raise SystemExit(0 if sys.version_info >= (3, 9) else 1)"], { encoding: "utf8" }).status === 0
)
if (!PYTHON) throw new Error("no compatible Python 3.9+ interpreter on PATH")

function runPlanReviewArtifact(
  cwd: string,
  args: string[],
  env?: Record<string, string>,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(PYTHON!.command, [...PYTHON!.prefixArgs, PLAN_REVIEW_ARTIFACT_SCRIPT, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

async function writePlanReviewReceipt(
  repo: string,
  source: string,
  name = "intake-receipt.json",
): Promise<{ path: string; receipt: Record<string, unknown> }> {
  const resolved = runPlanReviewArtifact(repo, ["resolve", "--source", source])
  expect(resolved.status, resolved.stderr).toBe(0)
  const receipt = JSON.parse(resolved.stdout)
  const receiptPath = path.join(repo, name)
  await writeFile(receiptPath, JSON.stringify(receipt))
  return { path: receiptPath, receipt }
}

function expectAppendReceipt(
  stdout: string,
  expected: { status: "complete" | "degraded" | "failed"; cycleId: string; round: number; alreadyPersisted: boolean },
  artifactBytes: Buffer,
): void {
  const receipt = JSON.parse(stdout)
  expect(receipt).toMatchObject({
    status: expected.status,
    cycle_id: expected.cycleId,
    round: expected.round,
    already_persisted: expected.alreadyPersisted,
  })
  expect(receipt.artifact_sha256).toBe(Bun.CryptoHasher.hash("sha256", artifactBytes, "hex"))
}

function git(cwd: string, args: string[]): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" })
  if (result.status !== 0) throw new Error(result.stderr)
}

function sliceSection(content: string, startAnchor: string, endAnchor: string): string {
  const start = content.indexOf(startAnchor)
  expect(start, `start anchor not found: ${startAnchor}`).toBeGreaterThanOrEqual(0)
  const end = content.indexOf(endAnchor, start + startAnchor.length)
  expect(end, `end anchor not found: ${endAnchor}`).toBeGreaterThan(start)
  return content.slice(start, end)
}

async function readCeWorkImplementationContract(): Promise<string> {
  const skill = await readRepoFile("skills/ce-work/SKILL.md")
  const implementationLoop = await readRepoFile("skills/ce-work/references/implementation-loop.md").catch(() => "")
  const returnToCaller = await readRepoFile("skills/ce-work/references/return-to-caller.md").catch(() => "")
  return `${skill}\n${implementationLoop}\n${returnToCaller}`
}

describe("ce-work review contract", () => {
  test("requires code review before shipping", async () => {
    const content = await readRepoFile("skills/ce-work/SKILL.md")
    // Review content extracted to references/shipping-workflow.md
    const shipping = await readRepoFile("skills/ce-work/references/shipping-workflow.md")

    // SKILL.md should not contain extracted content
    expect(content).not.toContain("3. **Code Review**")
    expect(content).not.toContain("Consider Code Review")
    expect(content).not.toContain("Code Review** (Optional)")

    // Phase 3 has a conditional Simplify step at position 2 (ce-simplify-code, gated on >=30 LOC)
    // and code review at position 3.
    expect(shipping).toContain("2. **Simplify**")
    expect(shipping).toContain("ce-simplify-code")
    expect(shipping).toContain("3. **Code Review**")

    // Single portable path: ce-code-review self-sizes (lite vs full roster).
    // The former Tier 1 (harness-native /review) / Tier 2 (escalation) split is gone,
    // along with harness-specific review detection.
    expect(shipping).toContain("ce-code-review")
    expect(shipping).toContain("as the single path")
    expect(shipping).not.toContain("**Tier 1 -- harness-native review")
    expect(shipping).not.toContain("(escalation only)")
    // Skip only for a purely mechanical diff; everything else is reviewed
    expect(shipping).toContain("mechanical diff")
    // The one escalation signal ce-code-review cannot infer is passed explicitly
    expect(shipping).toContain("depth:full")
    // Autonomous Residual Gate branch keeps unattended pipelines unblocked
    expect(shipping).toContain("Non-interactive / autonomous")
    // Two-step review -> fix, consumed by followup
    expect(shipping).toContain("review-findings-followup.md")
    expect(shipping).toMatch(/review is not fix|3a\. Review|3b\. Apply/i)
    expect(shipping).toContain("mode:agent")

    // Quality checklist requires receipt or exact skip phrase (completion gate)
    expect(shipping).toContain("Code review completion gate")
    expect(shipping).toContain("Ship-handoff gate")
  })

  // Hosts such as Grok register a bundled skill named `review`. Headings like
  // "invoke review" and slash examples like `/review` caused sibling-path reads of
  // this plugin's skills/review/SKILL.md, which does not exist.
  test("orchestration names ce-code-review, not a host skill named review", async () => {
    const lfg = await readRepoFile("skills/lfg/SKILL.md")
    const followup = await readRepoFile("skills/lfg/references/review-followup.md")
    const shipping = await readRepoFile("skills/ce-work/references/shipping-workflow.md")
    const findings = await readRepoFile(
      "skills/ce-work/references/review-findings-followup.md",
    )

    expect(followup).toContain("## Step 4 — invoke `ce-code-review`")
    expect(followup).not.toContain("invoke review")
    expect(followup).toContain("host catalog's listed path")
    expect(followup).toContain("skills/review/SKILL.md")
    expect(findings).toContain("invoke `ce-code-review` only for cold callers")
    expect(findings).not.toContain("invoke review only")
    expect(shipping).toContain("A host catalog entry named `review` is not this step")
    expect(shipping).not.toMatch(/`\/review`/)
    expect(shipping).toContain("use that entry's listed path")
    expect(lfg).toContain("available-skills list")
  })

  // Issue #1351: prose-only review mandate was silently skipped. The always-loaded
  // body owns the completion predicate; the required shipping owner owns receipt and
  // fallback mechanics, including the exact phrases and mechanical exclusions.
  test("standalone shipping has an always-loaded code-review completion gate", async () => {
    const content = await readRepoFile("skills/ce-work/SKILL.md")
    const shipping = await readRepoFile("skills/ce-work/references/shipping-workflow.md")

    // Always-loaded body owns the gate (not only the lazy reference)
    expect(content).toContain("Code-review completion gate")
    expect(content).toContain("not done")
    expect(content).toContain("must not call a commit or shipping skill")
    expect(content).toContain("actual completed `ce-code-review` receipt")
    expect(content).toContain("exact authorized skip states")
    expect(content).toContain("Never substitute")
    expect(content).toContain("mental self-review")
    expect(content).toContain("does not apply in Return-to-Caller Mode")

    // Reference mirrors gate + ship-handoff bind + mechanical exclusions
    expect(shipping).toContain("Completion gate (standalone shipping)")
    expect(shipping).toContain("Ship-handoff gate")
    expect(shipping).toContain('do not push "and review later."')
    expect(shipping).toContain("applying external or prior review findings")
    expect(shipping).toContain("status: complete")
    expect(shipping).toContain("Code review: skipped (mechanical diff)")
    expect(shipping).toContain("Code review: skipped (ce-code-review unavailable)")
    expect(shipping).toContain("Code review: harness-native fallback")
    expect(shipping).toContain("multi-file mechanical-only")
    expect(shipping).toContain("Never substitute")
  })

  // A canonical degraded review can have completed local coverage and empty findings
  // while a detached peer remains unresolved. Status-only fallback loses that job.
  test("direct review consumers gate unresolved lifecycle before status and findings", async () => {
    const work = await readRepoFile("skills/ce-work/SKILL.md")
    const shipping = await readRepoFile("skills/ce-work/references/shipping-workflow.md")
    const findings = await readRepoFile("skills/ce-work/references/review-findings-followup.md")
    const lfg = await readRepoFile("skills/lfg/SKILL.md")
    const followup = await readRepoFile("skills/lfg/references/review-followup.md")

    for (const owner of [findings, lfg]) {
      expect(owner).toContain("cross_model.status: blocked")
      expect(owner).toContain("non-empty `unresolved_obligations`")
      expect(owner).toMatch(/before (interpreting review|ordinary) status/i)
      expect(owner).toMatch(/`degraded` or `failed`/)
    }
    for (const recovery of [findings, followup]) {
      for (const field of ["review_receipt.cross_model", "coverage.cross_model", "run_id", "artifact_path", "unresolved_obligations", "producer_job_id", "job_dir", "review.json"]) {
        expect(recovery).toContain(field)
      }
      expect(recovery).toMatch(/Retain all run artifacts and job directories/)
      expect(recovery).toMatch(/recovery back to `ce-code-review` for that existing job through its owning lifecycle protocol/)
    }
    expect(work).toContain("An unresolved review lifecycle blocks both paths")
    expect(shipping).toContain("First load `references/review-findings-followup.md` and apply its Review lifecycle gate")
    expect(shipping).toContain("Unavailable fallback is eligible only after the Review lifecycle gate clears")
    expect(shipping).toContain("no completed coverage")
    expect(shipping).not.toContain("route those through the unavailable path below")
    expect(shipping).not.toContain("(or returns non-complete)")
    expect(findings).toContain("then evaluate the Review lifecycle gate before consuming its output")
    expect(findings).toContain("Only after the Review lifecycle gate clears")
    expect(followup).toContain("Apply step 4's lifecycle gate first")
    expect(lfg).toContain("no fallback, fresh review, apply, residual completion, shipping, or DONE may bypass this stop")
  })

  test("delegates commit and PR to dedicated skills", async () => {
    const content = await readRepoFile("skills/ce-work/SKILL.md")
    // Commit/PR delegation content extracted to references/shipping-workflow.md
    const shipping = await readRepoFile("skills/ce-work/references/shipping-workflow.md")

    expect(shipping).toContain("`ce-commit-push-pr` skill")
    expect(shipping).toContain("`ce-commit` skill")
    expect(shipping).toContain("`branding:on`")
    expect(shipping).not.toContain("attribution badges")
    expect(shipping).not.toContain("Compound Engineered badge with accurate model and harness")

    // Should not contain inline PR templates or attribution placeholders
    expect(content).not.toContain("gh pr create")
    expect(content).not.toContain("[HARNESS_URL]")
  })

  test("includes per-task testing deliberation in execution loop", async () => {
    const content = await readCeWorkImplementationContract()

    // Testing deliberation exists in the execution loop
    expect(content).toContain("Assess testing coverage")

    // Deliberation is between "Run tests after changes" and "Mark task as completed"
    const runTestsIdx = content.indexOf("Run tests after changes")
    const assessIdx = content.indexOf("Assess testing coverage")
    const markDoneIdx = content.indexOf("Mark task as completed")
    expect(runTestsIdx).toBeLessThan(assessIdx)
    expect(assessIdx).toBeLessThan(markDoneIdx)
  })

  test("quality checklist says 'Testing addressed' not 'Tests pass'", async () => {
    const content = await readRepoFile("skills/ce-work/SKILL.md")
    // Quality checklist extracted to references/shipping-workflow.md
    const shipping = await readRepoFile("skills/ce-work/references/shipping-workflow.md")

    // New language present in reference file
    expect(shipping).toContain("Testing addressed")

    // Old language fully removed from both
    expect(content).not.toContain("Tests pass (run project's test command)")
    expect(content).not.toContain("- All tests pass")
    expect(shipping).not.toContain("Tests pass (run project's test command)")
  })

  test("SKILL.md stub points to shipping-workflow reference", async () => {
    const content = await readRepoFile("skills/ce-work/SKILL.md")

    // Stub references the shipping-workflow file
    expect(content).toContain("`references/shipping-workflow.md`")

    // Extracted content is not in SKILL.md
    expect(content).not.toContain("3. **Code Review**")
    expect(content).not.toContain("## Quality Checklist")
    expect(content).not.toContain("## Code Review Tiers")
  })

  test("ce:work remains the stable non-delegating surface", async () => {
    const content = await readRepoFile("skills/ce-work/SKILL.md")

    expect(content).not.toContain("## Argument Parsing")
    expect(content).not.toContain("## Codex Delegation Mode")
    expect(content).not.toContain("delegate:codex")
  })
})

describe("ce-plan stays neutral on delegation", () => {
  test("removes delegation-specific execution posture guidance", async () => {
    const content = await readRepoFile("skills/ce-plan/SKILL.md")

    // Old tag removed from execution posture signals
    expect(content).not.toContain("add `Execution target: external-delegate`")

    // Old tag removed from execution note examples
    expect(content).not.toContain("Execution note: Execution target: external-delegate")

    // Planner stays neutral instead of teaching beta-only invocation
    expect(content).not.toContain("delegate:codex")
  })
})

describe("ce-brainstorm review contract", () => {
  test("exposes document review as an opt-in handoff option", async () => {
    const content = await readRepoFile("skills/ce-brainstorm/SKILL.md")
    const handoff = await readRepoFile("skills/ce-brainstorm/references/handoff.md")

    // Document review is no longer a forced Phase 3.5 step. Users opt in from the Phase 4 menu.
    expect(content).not.toContain("Phase 3.5")

    // Phase 3 and Phase 4 are extracted to references for token optimization.
    // Phase 3 now points at brainstorm-sections.md (content contract) plus a
    // format-rendering ref; Phase 4 points at handoff.md.
    expect(content).toContain("`references/brainstorm-sections.md`")
    expect(content).toContain("`references/handoff.md`")

    // Phase 4 menu exposes a requirements-critique option as a first-class option and routes to ce-doc-review
    expect(handoff).toContain("**Pressure-test the requirements**")
    expect(handoff).toContain("Invoke the `ce-doc-review` skill")

    // Subsequent-round residual findings are surfaced as a prose nudge, not a separate menu option
    expect(handoff).toContain("Post-review nudge")
    expect(handoff).not.toContain("**Review and refine**")
  })
})

describe("ce-plan testing contract", () => {
  test("flags blank test scenarios on feature-bearing units as incomplete", async () => {
    // Phase 5.1's review checklist moved into the reference ce-plan's body names
    // as a required read before the plan is written (#1412 restructure).
    const content = await readRepoFile("skills/ce-plan/references/final-review.md")

    // Phase 5.1 review checklist addresses blank test scenarios
    expect(content).toContain("blank or missing test scenarios")
    expect(content).toContain("Test expectation: none")

    // Template comment mentions the annotation convention
    expect(content).toContain("Test expectation: none -- [reason]")
  })

  test("keeps execution direction natural-language instead of enum-based", async () => {
    // The core principle and the per-unit Execution note field moved into the
    // references ce-plan's body names as required reads (#1412 restructure);
    // the rule is pinned across both so it cannot be dropped in either.
    const content =
      (await readRepoFile("skills/ce-plan/references/intake.md")) +
      (await readRepoFile("skills/ce-plan/references/research.md")) +
      (await readRepoFile("skills/ce-plan/references/structure.md"))

    expect(content).toContain("natural-language signal")
    expect(content).toContain("Do not encode it as a finite enum")
    expect(content).toContain("Do not treat this as an enum")
  })
})

describe("ce-work testing evidence contract", () => {
  test("requires evidence strategy before behavior changes and evidence in return-to-caller", async () => {
    const content = await readCeWorkImplementationContract()

    expect(content).toContain("Choose the evidence strategy for this task before changing behavior")
    expect(content).toContain("default to test-first or characterization-first")
    expect(content).toContain("Do not add a duplicate regression test")
    expect(content).toContain("verification_evidence")
    expect(content).toContain("existing_tests_inspected")
    expect(content).toContain("Return `status: complete` only when behavior-bearing work has verification evidence")
  })
})

describe("verification_evidence seam parity (ce-work <-> lfg)", () => {
  // The lfg step-2 gate consumes ce-work's `verification_evidence` return field.
  // The two SKILL.md files are edited independently, so the existing prose-presence
  // tests each guard only one side and would both stay green if a field name or a
  // named evidence fact drifted on just one end. These tests scope assertions to the
  // *owning* section and cross-check that both ends name the same facts, so a rename
  // or drop that isn't mirrored across the seam fails.

  // Each fact the return contract carries, with the surface form each end uses:
  // ce-work documents backtick field tokens; lfg's gate names them in prose.
  const EVIDENCE_FACTS: Array<{ fact: string; ceWork: string; lfg: string }> = [
    { fact: "field name", ceWork: "verification_evidence", lfg: "verification_evidence" },
    { fact: "behavior-change signal", ceWork: "behavior_changed", lfg: "behavior_change: true" },
    { fact: "existing tests inspected", ceWork: "existing_tests_inspected", lfg: "existing tests inspected" },
    { fact: "tests added/changed", ceWork: "tests_added_or_changed", lfg: "tests added/changed" },
    { fact: "red/characterization evidence", ceWork: "red failure or characterization", lfg: "red failure or characterization" },
    { fact: "verification run", ceWork: "verification commands/results", lfg: "verification run" },
    { fact: "deliberate exception", ceWork: "exception reason", lfg: "deliberate test exception" },
  ]

  test("ce-work return contract owns the verification_evidence field and gates completion on it", async () => {
    const returnBlock = await readRepoFile("skills/ce-work/references/return-to-caller.md")

    for (const { fact, ceWork } of EVIDENCE_FACTS) {
      expect(returnBlock, `ce-work return contract must document ${fact} ("${ceWork}")`).toContain(ceWork)
    }

    // Completion is gated on evidence-or-exception, and the idempotency backfill path exists.
    expect(returnBlock).toContain(
      "Return `status: complete` only when behavior-bearing work has verification evidence"
    )
    expect(returnBlock).toContain("complete the evidence, and return without reimplementing")
  })

  test("lfg step-2 gate names every evidence fact ce-work documents", async () => {
    // The gate's field-level contract lives in the reference lfg's step 2 names as a
    // required read before accepting a return; the body keeps the stop classes.
    const gate = await readRepoFile("skills/lfg/references/work-return.md")

    for (const { fact, lfg: phrase } of EVIDENCE_FACTS) {
      expect(gate, `lfg gate must require ${fact} ("${phrase}")`).toContain(phrase)
    }

    // The field is always present; behavior-changing work makes its contents non-empty and specific.
    expect(gate).toContain("When `behavior_change: true`, `verification_evidence` must name")
    expect(gate).toContain("Do NOT decide the test strategy inside LFG")
  })

  test("lfg retries ce-work exactly once for evidence, then blocks rather than ships", async () => {
    const gate = await readRepoFile("skills/lfg/references/work-return.md")

    // One-shot recovery on the same plan and engine binding, with the returned durable run id.
    expect(gate).toContain("invoke `ce-work` one more time in recovery mode")
    expect(gate).toContain("same `implementation_engine:<compact-json>` carrier")
    expect(gate).toContain("implementation_run:<safe-id>")
    expect(gate).toContain("Do not prompt the user and do not alter the plan path or engine carrier")
    expect(gate).toContain("When `actual_route` is `native` and `run_id` is `null`")
    expect(gate).toContain("repeat the original ce-work invocation once without an `implementation_run:` carrier")
    expect(gate).toContain("A non-native return without a safe run id remains blocked")
    // Second still-missing return stops blocked instead of continuing to ship.
    expect(gate).toContain("stop as blocked and report the missing fields")
    expect(gate).toContain("instead of continuing to simplify/review/ship")
  })
})

describe("missing-owner blocked seam parity (ce-plan/ce-work -> lfg)", () => {
  test("every ce-plan owner blocker is structured and artifact presence suppresses retry", async () => {
    const [cePlan, planBrief, lfg] = await Promise.all([
      readRepoFile("skills/ce-plan/SKILL.md"),
      readRepoFile("skills/lfg/references/plan-brief.md"),
      readRepoFile("skills/lfg/SKILL.md"),
    ])
    const cePlanEnvelope = sliceSection(
      cePlan,
      "In pipeline mode, every required-owner failure returns",
      "### Phase 0: Output, Resume, and Scope",
    )
    const lfgEnvelope = sliceSection(
      planBrief,
      "An explicit `status: blocked` return is terminal",
      "Read the plan metadata before continuing",
    )
    for (const field of ["`status: blocked`", "`phase`", "`blocker`", "`recovery_path`"]) {
      expect(cePlanEnvelope).toContain(field)
      expect(lfgEnvelope).toContain(field)
    }
    expect(cePlanEnvelope).toContain("include `artifact_path`")
    expect(lfgEnvelope).toContain("`artifact_path`")
    // 2026-08-21 eval (P9): a host that reads every phase owner at kernel load never re-reads the terminal owner,
    // so the late-owner blocked path was unreachable on Claude; the kernel must say an early read does not count.
    expect(cePlan).toContain("a read made before that phase does not satisfy it")
    expect(cePlan).toContain("a terminal owner is read again at its step even when already in context")
    expect(lfg).toContain("Blocked status outranks an existing artifact")
    expect(lfg).toContain("Only absence of both a blocker and a plan file")
    // 2026-08-21 eval: a stale plan already under <root>/plans/ satisfied the gate once; the gate keys on the reported path.
    expect(lfg).toContain("a plan file `ce-plan` reported writing this run")
    expect(planBrief).toContain("the path `ce-plan` reported writing this run")
  })

  test("lfg decides a require-route fallback from the return, consistent with ce-work's producer contract", async () => {
    // 2026-08-21 eval: ce-work (cross-model-execution.md) discloses and continues natively under `require`; the consumer
    // used to say ce-work "must not fall back", which no return could satisfy. The stop is now keyed on the return fields.
    const [workReturn, crossModel] = await Promise.all([
      readRepoFile("skills/lfg/references/work-return.md"),
      readRepoFile("skills/ce-work/references/cross-model-execution.md"),
    ])
    expect(crossModel).toContain("continue on the current harness and session model")
    expect(workReturn).toContain("`implementation_engine_binding.mode` is `require` and whose `actual_route` differs from `requested_route` stops the pipeline as blocked")
    expect(workReturn).not.toContain("must not prompt, fall back, or start native work")
  })

  test("the reduced ce-work blocker matches the authoritative field inventory", async () => {
    const [ceWork, workReturn] = await Promise.all([
      readRepoFile("skills/ce-work/SKILL.md"),
      readRepoFile("skills/lfg/references/work-return.md"),
    ])
    const ceWorkSection = sliceSection(
      ceWork,
      "If that required read fails after planning or implementation created state",
      "Do not erase partial state",
    )
    const lfgSection = sliceSection(
      workReturn,
      "## Missing-owner blocked return",
      "## What each route outcome means",
    )
    const required = ["status: blocked", "plan_path", "run_id", "changed_state", "blockers", "recovery_path"]
    for (const field of required) {
      expect(ceWorkSection).toContain(field)
      expect(lfgSection).toContain(field)
    }
    expect(lfgSection).toContain("valid terminal blocker")
    expect(lfgSection).toContain("complete-return field inventory below does not apply")
  })
})

describe("cross-model execution receipt seam parity (ce-work <-> lfg)", () => {
  const COMPLETE_RETURN_FIELDS = [
    "status",
    "plan_path",
    "changed_files",
    "u_ids_attempted",
    "u_ids_completed",
    "verification_results",
    "verification_evidence",
    "implementation_engine_binding",
    "requested_route",
    "actual_route",
    "requested_model",
    "actual_model",
    "fallback_reason",
    "run_id",
    "source_kind",
    "source_digest",
    "unit_receipts",
    "plan_checkpoint",
    "blockers",
    "recovery_path",
    "settled_decision_conflicts",
    "behavior_change",
    "standalone_shipping_skipped",
  ]

  test("one full inventory pins every ce-work producer field and lfg consumer gate", async () => {
    const returned = await readRepoFile("skills/ce-work/references/return-to-caller.md")
    const workReturn = await readRepoFile("skills/lfg/references/work-return.md")
    const gate = sliceSection(
      workReturn,
      "## What `status: complete` must carry",
      "## Verification evidence",
    )

    for (const field of COMPLETE_RETURN_FIELDS) {
      const fieldToken = new RegExp("`" + field + "(?:`|:)")
      expect(returned, `ce-work must return ${field}`).toMatch(fieldToken)
      expect(gate, `lfg must require ${field} on every complete return`).toMatch(fieldToken)
    }
  })

  test("lfg fails closed for unknown or malformed work returns", async () => {
    const lfg = await readRepoFile("skills/lfg/SKILL.md")
    const gate = sliceSection(
      lfg,
      "2. **Read `references/work-return.md` first**",
      "3. **Read `references/review-followup.md` now**",
    )

    expect(gate).toContain("Only a valid `status: complete` may advance")
    expect(gate).toContain("every other status")
    expect(gate).toContain("malformed return")
    expect(gate).toContain("stops the pipeline")
  })

  test("lfg keeps the binding out of plan and review inputs", async () => {
    // Carrier grammar and sanitization live in the reference lfg's routing section
    // names as a required read before step 1.
    const carrier = await readRepoFile("skills/lfg/references/stage-routing.md")
    expect(carrier).toContain("Remove every routing directive")
    expect(carrier).toContain("Never pass")
    expect(carrier).toContain("`ce-plan`")
    expect(carrier).toContain("`ce-code-review`")
    expect(carrier).toContain("feature content")
  })
})

describe("ce-debug regression test selection", () => {
  // Added by #1054 to stop agents defaulting to a brand-new test file. The four homes are
  // the mechanic of Phase 3's test-first step, and `references/fix.md` is a required read
  // before any file is edited, so they are pinned across the corpus rather than verbatim
  // in the always-loaded body. What must decide from the window without a read is the
  // condition -- start from the tests that exist -- plus the confirmed-defect precondition
  // that keeps the divergent case out; those two stay pinned in the body.
  test("inspects and updates existing tests instead of always adding new tests", async () => {
    const body = await readRepoFile("skills/ce-debug/SKILL.md")
    const fix = await readRepoFile("skills/ce-debug/references/fix.md")
    const corpus = [body, fix].join("\n")

    expect(body).toMatch(/start from the tests that exist rather than from a new file/i)
    expect(body).toMatch(/confirmed defect/i)
    expect(corpus).toContain("inspect existing tests before adding coverage")
    expect(corpus).toContain("update an existing test when it owns the contract")
    expect(corpus).toContain("strengthen an over-mocked test")
    expect(corpus).toContain("add a new minimal isolated test only when no existing test is the right home")
  })

  // Observed drift: agents fired the Phase 2 fix-choice question on "root cause
  // confirmed" alone, so the user chose Fix / Diagnosis-only from a modal stem with
  // none of the causal chain on screen. Prose order alone did not hold it; the gate
  // must stay stated as a blocking precondition next to the question.
  test("gates the fix-choice question on the findings block being presented first", async () => {
    const content = await readRepoFile("skills/ce-debug/SKILL.md")

    expect(content).toContain("Same-turn presentation before the gate")
    expect(content).toMatch(
      /do not open the fix-choice question until that findings block has been written in full/i,
    )
    // The gate must be anchored at the question site, not stated only in an early section.
    const gateIdx = content.indexOf("Same-turn presentation before the gate")
    const askIdx = content.indexOf("Then ask (per **Blocking questions**)")
    expect(gateIdx).toBeGreaterThan(-1)
    expect(askIdx).toBeGreaterThan(gateIdx)
  })

  // Regression guard for the failure class in
  // docs/solutions/skill-design/post-menu-routing-belongs-inline.md (issue #714):
  // Phase 4's per-case actions are always reached once a fix lands, so they must live
  // in the always-loaded SKILL.md body. A reference-only copy lets an agent that skipped
  // the load stop at the summary, or ship without `branding:on`.
  test("keeps Phase 4 per-case handoff routing inline, not reference-only", async () => {
    const content = await readRepoFile("skills/ce-debug/SKILL.md")
    const routing = content.slice(content.indexOf("#### Routing"))

    expect(content).toContain("#### Routing")
    // Every case names its action, and the action is a skill invocation, not advice
    // to the user to type a command.
    expect(routing).toContain("via the platform's skill-invocation primitive")
    expect(routing).toContain("`ce-commit-push-pr` skill with `branding:on`")
    expect(routing).toMatch(/invoke the `ce-commit` skill/i)
    expect(routing).toContain("Stop here")
    expect(routing).toContain("`ce-compound`")

    // Opening a PR is the default, not a question. The old three-option permission
    // menu returning here is the regression this pins.
    expect(routing).toMatch(/do not ask whether to open a pr/i)
    expect(routing).not.toMatch(/commit the fix \(`ce-commit`\)/i)

    // ...but "no question" is not "always push". `ce-commit-push-pr` pushes the whole
    // branch and PRs every commit on it, so a branch carrying the user's unrelated work
    // must commit locally instead. Pin the goal and the refusal, not case labels: three
    // separate holes shipped here because routes were written as a flat case list and
    // each new state matched one case while skipping another's handling.
    expect(routing).toMatch(/anything the user did not offer up/i)
    expect(routing).toMatch(/push nothing/i)
    // The two questions must stay independent — collapsing them back into one flat list
    // is what let "no remote" match a route that skipped commit scoping entirely.
    expect(routing).toMatch(/the fix-owned files and nothing else/i)
    expect(routing).toMatch(/holds on every route, remote or not/i)
    // ...and question 1 must stay a constraint. When it also told the agent to invoke
    // `ce-commit`, the shipping path committed twice (once there, once inside
    // `ce-commit-push-pr`) and a non-repo tried to commit before reaching its stop.
    expect(routing).toMatch(/never an action of its own/i)
    expect(routing).toMatch(/exactly one of these runs/i)
    // The ship gate turns on whether the branch's other commits are already under
    // review, not on whether they were pushed. Gating on "commits since base" refuses
    // the route to a branch with an open PR (the fix never reaches it); gating on
    // "unpushed" lets backup-pushed WIP be swept into a first PR spanning it.
    expect(routing).toMatch(/updates that PR rather than opening a second one/i)
    // Pin the knowledge the agent cannot derive, NOT the git commands that answer it.
    // Six revisions of this gate each prescribed a range or ref, and five were wrong for
    // some git configuration (no upstream, local ahead of remote, no tracking config).
    // The intent was never what reviewers found wrong, so the commands are gone and
    // these pins guard the facts that make the check non-obvious.
    expect(routing).toMatch(/whole branch/i)
    expect(routing).toMatch(/not already \*\*offered\*\*/i)
    expect(routing).toMatch(/compare against the remote rather than a local ref/i)
    expect(routing).toMatch(/PR-capable/i)
    // Failing to establish it must fall to the local route, never to shipping anyway.
    expect(routing).toMatch(/take the local route instead/i)
    // Declining the entangled commit must terminate, not fall through to question 2 and
    // commit the very file the user chose to leave alone.
    expect(routing).toMatch(/only the first answer continues/i)
    // The entangled state is the one place a blocking question survives — no safe
    // default exists once a fix-owned file already held the user's edits.
    expect(routing).toMatch(/Ask \(per \*\*Blocking questions\*\*\)/)

    // The reference load must still be demanded, and must not be improvisable from the
    // inline routing: it has to name what only it carries and what skipping it costs.
    const stub = content.slice(
      content.indexOf("If Phase 3 ran, read"),
      content.indexOf("#### Routing"),
    )
    expect(stub).toContain("`references/post-fix-handoff.md`")
    expect(stub).toMatch(/none of that appears in this body/i)
    expect(stub).toMatch(/skipping the read/i)
  })

  // The reported failure was a skill proposing a Linear ticket for a bug the user had
  // already handed it as a Sentry issue. The rule that prevents it spans Phase 0, Phase
  // 1.4, and the handoff reference, so pin the load-bearing clause in each.
  test("links an existing issue of record instead of creating a second one", async () => {
    const content = await readRepoFile("skills/ce-debug/SKILL.md")
    const handoff = await readRepoFile("skills/ce-debug/references/post-fix-handoff.md")

    // Phase 0 records whatever the user supplied, tracker or error monitor alike.
    expect(content).toMatch(/issue of record/i)
    expect(content).toMatch(/Sentry/)
    // The no-reference input (stack trace, failing test) has no record and needs none —
    // without this, "never open a second record" still permits opening a first.
    expect(content).toMatch(/no issue of record/i)
    // Phase 1.4 reads prior work; it cannot become the bug's home.
    expect(content).toMatch(/never establishes a new home for the bug/i)
    // Linking an existing ticket stays allowed; only creating one is forbidden.
    expect(handoff).toMatch(/never open a new record/i)
  })
})

describe("ce-plan review contract", () => {
  test("requires document review after confidence check", async () => {
    // Document review instructions extracted to references/plan-handoff.md
    const content = await readRepoFile("skills/ce-plan/references/plan-handoff.md")

    // Phase 5.3.8 runs document-review before final checks (5.3.9)
    expect(content).toContain("## 5.3.8 Document Review")
    expect(content).toContain("`ce-doc-review` skill")

    // Document review must come before final checks so auto-applied edits are validated
    const docReviewIdx = content.indexOf("5.3.8 Document Review")
    const finalChecksIdx = content.indexOf("5.3.9 Final Checks")
    expect(docReviewIdx).toBeLessThan(finalChecksIdx)
  })

  test("SKILL.md stub points to plan-handoff reference", async () => {
    const content = await readRepoFile("skills/ce-plan/SKILL.md")

    // Stub references the handoff file and marks document review as mandatory
    expect(content).toContain("`references/plan-handoff.md`")
    expect(content).toContain("Document review is mandatory")
  })

  test("uses non-interactive mode by default and in pipeline context", async () => {
    const content = await readRepoFile("skills/ce-plan/references/plan-handoff.md")
    const skillStub = await readRepoFile("skills/ce-plan/SKILL.md")

    // Default at Phase 5.3.8 is `mode:non-interactive` so users opt into deeper interactive review
    // explicitly from the post-generation menu rather than being forced through it.
    expect(content).toContain(
      "Invoke the `ce-doc-review` skill with arguments `mode:non-interactive <plan-path>`",
    )
    expect(content).toContain("ce-doc-review` with `mode:non-interactive`")
    expect(content).toContain(
      "They invoke `ce-doc-review` with `mode:non-interactive` and the plan path",
    )
    expect(skillStub).toMatch(/the default is non-interactive \(`mode:non-interactive`\)/i)
    expect(content).not.toContain("skip document-review and return control")

    // The interactive walkthrough is opt-in via the post-generation menu, not automatic
    expect(content).toContain("Decide on the review's open items")
  })

  test("handoff options expose deeper-review opt-in alongside ce-work", async () => {
    const content = await readRepoFile("skills/ce-plan/references/plan-handoff.md")

    // Both executors are offered; ce-work is always the recommended default (it is the
    // correctly-layered entry point that reaches goal/workflow engines itself), while goal
    // mode is the opt-in preference for driving the work through the harness's goal loop.
    expect(content).toContain("**Start `ce-work`** - Build and ship the plan in this session")
    expect(content).toContain("**Run it as a `/goal`**")
    expect(content).toMatch(/`ce-work` \(option 1\) always carries \*\(recommended\)\*/i)
    expect(content).toContain("Codex `create_goal` in the available tool list")

    // Deeper review is a first-class menu fixture so users can engage with surfaced findings
    // without relying on free-form prompting; routed through ce-doc-review without non-interactive mode.
    expect(content).toContain("**Decide on the review's open items**")
    expect(content).toContain("`ce-doc-review`")
    expect(content).toContain("without** `mode:non-interactive`")

    // Deeper-review menu fixture is hidden when no actionable findings remain so the menu
    // collapses back to a 4-option AskUserQuestion-friendly shape on Claude Code. FYI-only
    // state also hides the option since ce-doc-review's walkthrough is gated to actionable
    // findings (anchor 75/100, gated_auto/manual) and FYIs (anchor 50) bypass it.
    expect(content).toContain("Hide `Decide on the review's open items` (option 3) when no actionable findings remain")
    expect(content).toContain("proposed_fixes_count + decisions_count > 0")

    // Summary line above the menu surfaces autofix counts and remaining-bucket counts
    expect(content).toContain("Summary line above the menu")

    // No conditional ordering based on plan depth (review already ran)
    expect(content).not.toContain("**Options when ce-doc-review is recommended:**")
    expect(content).not.toContain("**Options for Standard or Lightweight plans:**")
  })
})

describe("ce-doc-review contract", () => {
  test("findings-schema autofix_class enum uses ce-code-review-aligned tier names", async () => {
    const schema = JSON.parse(
      await readRepoFile("skills/ce-doc-review/references/findings-schema.json")
    )
    const enumValues = schema.properties.findings.items.properties.autofix_class.enum

    // Three-tier system aligned with ce-code-review's first three tier names
    expect(enumValues).toEqual(["safe_auto", "gated_auto", "manual"])

    // No advisory tier — advisory-style findings surface as an FYI subsection at presentation layer
    expect(enumValues).not.toContain("advisory")

    // Old tier names must be gone after the rename
    expect(enumValues).not.toContain("auto")
    expect(enumValues).not.toContain("present")
  })

  test("findings schema enforces discrete confidence anchors", async () => {
    const schema = JSON.parse(
      await readRepoFile("skills/ce-doc-review/references/findings-schema.json")
    )
    const confidence = schema.properties.findings.items.properties.confidence

    // Anchored integer enum, not continuous float
    expect(confidence.type).toBe("integer")
    expect(confidence.enum).toEqual([0, 25, 50, 75, 100])

    // No stale continuous-range properties
    expect(confidence.minimum).toBeUndefined()
    expect(confidence.maximum).toBeUndefined()

    // Rubric text embedded in the description so persona agents see it
    expect(confidence.description).toContain("Absolutely certain")
    expect(confidence.description).toContain("Highly confident")
    expect(confidence.description).toContain("Moderately confident")
    expect(confidence.description).toContain("double-checked")
    expect(confidence.description).toContain("evidence directly confirms")
  })

  test("subagent template embeds anchor rubric and bans float confidence", async () => {
    const template = await readRepoFile(
      "skills/ce-doc-review/references/subagent-template.md"
    )

    // Rubric section embedded verbatim in the persona-facing template
    expect(template).toContain("Confidence rubric")
    expect(template).toContain("`0`")
    expect(template).toContain("`25`")
    expect(template).toContain("`50`")
    expect(template).toContain("`75`")
    expect(template).toContain("`100`")

    // Example finding uses anchor, not float
    expect(template).toContain('"confidence": 100')
    expect(template).not.toMatch(/"confidence":\s*0\.\d+/)

    // Advisory observations route to anchor 50, not to a 0.40-0.59 band
    expect(template).toContain("`confidence: 50`")
    expect(template).not.toContain("0.40–0.59 LOW/Advisory band")
    expect(template).not.toContain("0.40-0.59 LOW/Advisory band")
  })

  test("subagent template carries framing guidance and strawman rule", async () => {
    const template = await readRepoFile(
      "skills/ce-doc-review/references/subagent-template.md"
    )

    // Framing guidance block present
    expect(template).toContain("observable consequence")
    expect(template).toContain("2-4 sentences")

    // Strawman-aware classification rule
    expect(template).toContain("Strawman-aware classification rule")
    expect(template).toContain("is NOT a real alternative")

    // Strawman safeguard on safe_auto
    expect(template).toContain("Strawman safeguard")

    // Persona exclusion of Open Questions section (prevents round-2 feedback loop)
    expect(template).toContain("Exclude prior-round deferred entries")
    expect(template).toContain("Deferred / Open Questions")

    // Decision primer slot and rules
    expect(template).toContain("{decision_primer}")
    expect(template).toContain("<decision-primer-rules>")
  })

  test("synthesis pipeline routes three tiers with anchor-based gating and FYI subsection", async () => {
    const synthesis = await readRepoFile(
      "skills/ce-doc-review/references/synthesis-and-presentation.md"
    )

    // Anchor-based confidence gate
    expect(synthesis).toContain("Anchor-Based")
    expect(synthesis).toMatch(/`0`\s*\|/)
    expect(synthesis).toMatch(/`25`\s*\|/)
    expect(synthesis).toMatch(/`50`\s*\|/)
    expect(synthesis).toMatch(/`75`\s*\|/)
    expect(synthesis).toMatch(/`100`\s*\|/)

    // Anchor 50 routes to FYI, anchors 75/100 enter actionable tier
    expect(synthesis).toContain("FYI subsection")

    // Three-tier routing table present (autofix_class)
    expect(synthesis).toContain("`safe_auto`")
    expect(synthesis).toContain("`gated_auto`")
    expect(synthesis).toContain("`manual`")

    // Cross-persona agreement promotion (replaces +0.10 boost)
    expect(synthesis).toContain("Cross-Persona Agreement Promotion")
    expect(synthesis).toContain("one anchor step")
    expect(synthesis).toContain("`independence_verified` is `true`")
    // Pins the rule, not the mechanism that carried it: an unverified peer stays
    // attributed evidence and cannot promote. The twin *fingerprint* exception it
    // used to name was deleted with 3.3's string matching.
    expect(synthesis).toContain("cannot trigger anchor promotion")
    expect(synthesis).toContain("Cursor default/Auto")

    // R29 and R30 round-2 rules
    expect(synthesis).toContain("R29 Rejected-Finding Suppression")
    expect(synthesis).toContain("R30 Fix-Landed Matching Predicate")
  })

  test("non-interactive envelope surfaces new tiers distinctly", async () => {
    const synthesis = await readRepoFile(
      "skills/ce-doc-review/references/synthesis-and-presentation.md"
    )

    // Bucket headers for the new tiers appear in the non-interactive envelope template.
    // User-facing vocabulary: fixes / Proposed fixes / Decisions / FYI observations
    // maps to the safe_auto / gated_auto / manual / FYI internal enum values.
    expect(synthesis).toContain("Applied N fixes")
    expect(synthesis).toContain("Proposed fixes")
    expect(synthesis).toContain("Decisions")
    expect(synthesis).toContain("FYI observations")
    expect(synthesis).toContain("Caller receipt:")
    expect(synthesis).toContain("reviewed_fingerprint: sha256:")
    expect(synthesis).toContain("result_fingerprint: sha256:")
    expect(synthesis).toContain("selected_reviewers:")
    expect(synthesis).toContain("required_reviewers:")

    expect(synthesis).toContain("When `terminal_status == failed`")
    expect(synthesis).toContain("do not enter Phase 4 Apply, presentation, routing, or the unified Ready completion report")
    expect(synthesis).toContain("Stop without `Review complete` or progression")
    expect(synthesis).toContain("completed_reviewers:")
    expect(synthesis).toContain("failed_reviewers:")
    expect(synthesis).toContain("document_changing_fixes:")
    expect(synthesis).toContain("terminal_status: <complete | degraded | failed>")
    expect(synthesis).toContain("Every Phase-2-selected local persona remains in `selected_reviewers` and `required_reviewers`")

    expect(synthesis).toContain("`complete` means every required reviewer completed")
    expect(synthesis).toContain("selected optional failures do not affect terminal status")
    expect(synthesis).toContain("`degraded` means at least one usable reviewer return exists but a required reviewer failed")
    expect(synthesis).toContain("`failed` means no reviewer produced a usable return")
    expect(synthesis).toContain("terminal_status: <complete | degraded | failed>")
    const crossModel = await readRepoFile("skills/ce-doc-review/references/cross-model-review.md")
    expect(synthesis).toContain("Every started reviewer has exactly one terminal outcome")
    expect(synthesis).toContain("A gated optional peer route that never started is not selected")
    expect(crossModel).toContain("Started without a usable artifact")
    expect(crossModel).toContain("job recorded `done` whose output cannot be folded in")
    expect(synthesis).toContain("failed, timed_out, died_without_result, malformed, or unparseable status")

    // Terminal signal preserved for programmatic callers
    expect(synthesis).toContain("Review complete")
  })

  test("plan review artifact helper resolves configured roots and rejects review inputs", async () => {
    const repo = await mkdtemp(path.join(os.tmpdir(), "ce-doc-review-artifact-resolve-"))
    try {
      git(repo, ["init", "-q"])
      await mkdir(path.join(repo, ".compound-engineering"), { recursive: true })
      await writeFile(
        path.join(repo, ".compound-engineering", "config.yaml"),
        "docs_root: \"project-docs\" # artifact directory\n",
      )
      await mkdir(path.join(repo, "project-docs", "plans"), { recursive: true })
      const markdown = path.join(repo, "project-docs", "plans", "checkout-plan.md")
      const html = path.join(repo, "project-docs", "plans", "checkout-plan.html")
      const outside = path.join(repo, "notes.md")
      const unrelated = path.join(repo, "README.md")
      const review = path.join(repo, "project-docs", "plans", "other-review.md")
      await writeFile(markdown, "# Plan\n")
      await writeFile(html, "<h1>Plan</h1>\n")
      await writeFile(outside, "# Notes\n")
      await writeFile(unrelated, "# Readme\n")
      await writeFile(review, "# Review\n")

      const markdownResult = runPlanReviewArtifact(repo, ["resolve", "--source", markdown])
      expect(markdownResult.status, markdownResult.stderr).toBe(0)
      const markdownReceipt = JSON.parse(markdownResult.stdout)
      expect(markdownReceipt).toMatchObject({
        eligible: true,
        docs_root: "project-docs",
      })
      expect(path.basename(markdownReceipt.artifact_path)).toBe("checkout-plan-review.md")
      expect(path.basename(markdownReceipt.plans_dir)).toBe("plans")
      expect(path.basename(path.dirname(markdownReceipt.plans_dir))).toBe("project-docs")

      const htmlResult = runPlanReviewArtifact(repo, ["resolve", "--source", html])
      expect(JSON.parse(htmlResult.stdout).artifact_path).toBe(markdownReceipt.artifact_path)

      const outsideResult = runPlanReviewArtifact(repo, ["resolve", "--source", outside])
      expect(outsideResult.status, outsideResult.stderr).toBe(0)
      expect(JSON.parse(outsideResult.stdout)).toMatchObject({ eligible: false, artifact_path: null })

      const reviewResult = runPlanReviewArtifact(repo, ["resolve", "--source", review])
      expect(reviewResult.status).toBe(2)
      expect(reviewResult.stderr).toContain("review artifact cannot be reviewed as a plan source")

      const legacyReview = path.join(repo, "docs", "plans", "legacy-review.md")
      await mkdir(path.dirname(legacyReview), { recursive: true })
      await writeFile(legacyReview, "# Legacy Review\n")
      const legacyReviewResult = runPlanReviewArtifact(repo, ["resolve", "--source", legacyReview])
      expect(legacyReviewResult.status).toBe(2)
      expect(legacyReviewResult.stderr).toContain("review artifact cannot be reviewed as a plan source")

      const uppercaseReview = path.join(repo, "project-docs", "plans", "uppercase-review.MD")
      await writeFile(uppercaseReview, "# Review\n")
      const uppercaseReviewResult = runPlanReviewArtifact(repo, ["resolve", "--source", uppercaseReview])
      expect(uppercaseReviewResult.status).toBe(2)
      expect(uppercaseReviewResult.stderr).toContain("review artifact cannot be reviewed as a plan source")

      for (const invalidRoot of ["../outside", "a/b/../c"]) {
        await writeFile(
          path.join(repo, ".compound-engineering", "config.yaml"),
          `docs_root: ${invalidRoot}\n`,
        )
        const unrelatedResult = runPlanReviewArtifact(repo, ["resolve", "--source", unrelated])
        expect(unrelatedResult.status, unrelatedResult.stderr).toBe(0)
        expect(JSON.parse(unrelatedResult.stdout)).toMatchObject({
          eligible: false,
          reason: "source cannot qualify as an artifact-root plan",
        })

        const invalidPlanResult = runPlanReviewArtifact(repo, ["resolve", "--source", markdown])
        expect(invalidPlanResult.status).toBe(2)
        expect(invalidPlanResult.stderr).toContain("invalid docs_root value")
      }

      if (process.platform !== "win32") {
        await writeFile(path.join(repo, ".compound-engineering", "config.yaml"), "docs_root: project-docs\n")
        const unreadableArtifact = String(markdownReceipt.artifact_path)
        await writeFile(unreadableArtifact, "unreadable review\n")
        await chmod(unreadableArtifact, 0o000)
        try {
          const unreadableResult = runPlanReviewArtifact(repo, ["resolve", "--source", markdown])
          expect(unreadableResult.status).toBe(2)
          expect(unreadableResult.stderr).toContain("plan review artifact operation failed")
          expect(unreadableResult.stderr).not.toContain("Traceback")
        } finally {
          await chmod(unreadableArtifact, 0o600)
        }
      }
    } finally {
      await rm(repo, { recursive: true, force: true })
    }
  })

  test("plan review artifact helper appends every completed cycle with summaries", async () => {
    const repo = await mkdtemp(path.join(os.tmpdir(), "ce-doc-review-artifact-append-"))
    try {
      git(repo, ["init", "-q"])
      const plans = path.join(repo, "docs", "plans")
      await mkdir(plans, { recursive: true })
      const source = path.join(plans, "auth-plan.md")
      const artifact = path.join(plans, "auth-plan-review.md")
      const payloadOne = path.join(repo, "round-one.json")
      const payloadTwo = path.join(repo, "round-two.json")
      await writeFile(source, "# Plan\n", { mode: 0o600 })
      const { path: receiptPath, receipt } = await writePlanReviewReceipt(repo, source)
      const resultSha256 = Bun.CryptoHasher.hash("sha256", await readFile(source), "hex")
      await writeFile(payloadOne, JSON.stringify({
        cycle_id: "1".repeat(64),
        date: "2026-08-25",
        status: "degraded",
        applied_changes: 1,
        proposed_fixes: 2,
        decisions: 1,
        fyi_observations: 0,
        coverage: "coherence complete; feasibility failed",
        result_source_sha256: resultSha256,
        details: "\n### Proposed fixes\n\n- Pending: add rollback evidence\n\n## Round 20 — quoted payload heading\n",
      }))
      await writeFile(payloadTwo, JSON.stringify({
        cycle_id: "2".repeat(64),
        date: "2026-08-26",
        status: "failed",
        applied_changes: 0,
        proposed_fixes: 0,
        decisions: 0,
        fyi_observations: 0,
        coverage: "no usable reviewer return",
        result_source_sha256: resultSha256,
        details: "",
      }))

      const first = runPlanReviewArtifact(repo, ["append", "--receipt", receiptPath, "--payload", payloadOne])
      expect(first.status, first.stderr).toBe(0)
      const firstBytes = await readFile(artifact)
      expectAppendReceipt(first.stdout, { status: "degraded", cycleId: "1".repeat(64), round: 1, alreadyPersisted: false }, firstBytes)
      const firstText = firstBytes.toString("utf8")
      expect(firstText).toContain("<!-- ce-doc-review-artifact: v2 source-stem=")
      expect(firstText).toContain("<!-- ce-doc-review-cycle:")
      expect(firstText).toContain("## Round 1 — 2026-08-25")
      expect(firstText).toContain("### Summary")
      if (process.platform !== "win32") {
        expect((await stat(artifact)).mode & 0o777).toBe(0o600)
      }

      const retry = runPlanReviewArtifact(repo, ["append", "--receipt", receiptPath, "--payload", payloadOne])
      expect(retry.status, retry.stderr).toBe(0)
      expectAppendReceipt(retry.stdout, { status: "degraded", cycleId: "1".repeat(64), round: 1, alreadyPersisted: true }, firstBytes)
      expect(await readFile(artifact)).toEqual(firstBytes)

      const second = runPlanReviewArtifact(repo, ["append", "--receipt", receiptPath, "--payload", payloadTwo])
      expect(second.status, second.stderr).toBe(0)
      const finalBytes = await readFile(artifact)
      expectAppendReceipt(second.stdout, { status: "failed", cycleId: "2".repeat(64), round: 2, alreadyPersisted: false }, finalBytes)
      const finalText = finalBytes.toString("utf8")
      expect(finalBytes.subarray(0, firstBytes.length)).toEqual(firstBytes)
      expect(finalText).toContain("## Round 2 — 2026-08-26")
      expect(finalText).toContain("- Status: failed")
      expect((finalText.match(/### Summary/g) ?? []).length).toBe(2)
      expect(finalText).toContain("\n### Proposed fixes")

      const crlfArtifact = firstText.replace(/\n/g, "\r\n")
      await writeFile(artifact, crlfArtifact, "utf8")
      const third = runPlanReviewArtifact(repo, ["append", "--receipt", receiptPath, "--payload", payloadTwo])
      expect(third.status, third.stderr).toBe(0)
      expect(JSON.parse(third.stdout).round).toBe(2)
      const crlfFinal = await readFile(artifact)
      expect(crlfFinal.subarray(0, Buffer.byteLength(crlfArtifact)).equals(Buffer.from(crlfArtifact))).toBe(true)
      const missingDatePayload = JSON.parse(await readFile(payloadOne, "utf8"))
      delete missingDatePayload.date
      missingDatePayload.cycle_id = "7".repeat(64)
      await writeFile(payloadOne, JSON.stringify(missingDatePayload))
      const missingDate = runPlanReviewArtifact(repo, ["append", "--receipt", receiptPath, "--payload", payloadOne])
      expect(missingDate.status).toBe(2)
      expect(missingDate.stderr).toContain("date must be YYYY-MM-DD")
      expect(await readFile(artifact).then((bytes) => bytes.equals(crlfFinal))).toBe(true)
      const impossibleDatePayload = JSON.parse(await readFile(payloadTwo, "utf8"))
      impossibleDatePayload.cycle_id = "9".repeat(64)
      impossibleDatePayload.date = "2026-02-31"
      await writeFile(payloadTwo, JSON.stringify(impossibleDatePayload))
      const impossibleDate = runPlanReviewArtifact(repo, ["append", "--receipt", receiptPath, "--payload", payloadTwo])
      expect(impossibleDate.status).toBe(2)
      expect(impossibleDate.stderr).toContain("date must be a real calendar date")
      expect(await readFile(artifact).then((bytes) => bytes.equals(crlfFinal))).toBe(true)

      expect(finalText).toContain("## Round 20 — quoted payload heading")
    } finally {
      await rm(repo, { recursive: true, force: true })
    }
  })

  test("plan review artifact helper rejects incomplete eligible receipts", async () => {
    const repo = await mkdtemp(path.join(os.tmpdir(), "ce-doc-review-receipt-shape-"))
    try {
      git(repo, ["init", "-q"])
      const plans = path.join(repo, "docs", "plans")
      await mkdir(plans, { recursive: true })
      const source = path.join(plans, "receipt-plan.md")
      const payload = path.join(repo, "round.json")
      await writeFile(source, "# Plan\n")
      const { receipt } = await writePlanReviewReceipt(repo, source)
      await writeFile(payload, JSON.stringify({
        cycle_id: "6".repeat(64), date: "2026-08-25", status: "complete",
        applied_changes: 0, proposed_fixes: 0, decisions: 0, fyi_observations: 0,
        coverage: "complete",
        result_source_sha256: Bun.CryptoHasher.hash("sha256", await readFile(source), "hex"),
        details: "",
      }))

      for (const field of ["docs_root", "plans_dir"]) {
        const invalidReceipt = { ...receipt }
        delete invalidReceipt[field]
        const invalidPath = path.join(repo, `missing-${field}.json`)
        await writeFile(invalidPath, JSON.stringify(invalidReceipt))
        const result = runPlanReviewArtifact(repo, ["append", "--receipt", invalidPath, "--payload", payload])
        expect(result.status).toBe(2)
        expect(result.stderr).toContain(`${field} must be a non-empty string`)
        expect(await lstat(String(receipt.artifact_path)).then(() => true, () => false)).toBe(false)
      }

      for (const [field, value] of [["docs_root", "other-docs"], ["plans_dir", path.join(repo, "other-docs", "plans")]] as const) {
        const invalidReceipt = { ...receipt, [field]: value }
        const invalidPath = path.join(repo, `mismatch-${field}.json`)
        await writeFile(invalidPath, JSON.stringify(invalidReceipt))
        const result = runPlanReviewArtifact(repo, ["append", "--receipt", invalidPath, "--payload", payload])
        expect(result.status).toBe(2)
        expect(result.stderr).toContain("plans_dir does not match docs_root")
        expect(await lstat(String(receipt.artifact_path)).then(() => true, () => false)).toBe(false)
      }

      const invalidUtf8Receipt = path.join(repo, "invalid-utf8-receipt.json")
      await writeFile(invalidUtf8Receipt, Buffer.from([0xff, 0xfe]))
      const invalidReceiptResult = runPlanReviewArtifact(repo, ["append", "--receipt", invalidUtf8Receipt, "--payload", payload])
      expect(invalidReceiptResult.status).toBe(2)
      expect(invalidReceiptResult.stderr).toContain("invalid plan review intake receipt")
      expect(invalidReceiptResult.stderr).not.toContain("Traceback")

      const invalidUtf8Payload = path.join(repo, "invalid-utf8-payload.json")
      await writeFile(invalidUtf8Payload, Buffer.from([0xff, 0xfe]))
      const validReceiptPath = path.join(repo, "valid-receipt.json")
      await writeFile(validReceiptPath, JSON.stringify(receipt))
      const invalidPayloadResult = runPlanReviewArtifact(repo, ["append", "--receipt", validReceiptPath, "--payload", invalidUtf8Payload])
      expect(invalidPayloadResult.status).toBe(2)
      expect(invalidPayloadResult.stderr).toContain("invalid review round payload")
      expect(invalidPayloadResult.stderr).not.toContain("Traceback")
      expect(await lstat(String(receipt.artifact_path)).then(() => true, () => false)).toBe(false)

      const surrogatePayload = path.join(repo, "surrogate-payload.json")
      await writeFile(surrogatePayload, `{"cycle_id":"${"b".repeat(64)}","date":"2026-08-25","status":"complete","applied_changes":0,"proposed_fixes":0,"decisions":0,"fyi_observations":0,"coverage":"complete","result_source_sha256":"${Bun.CryptoHasher.hash("sha256", await readFile(source), "hex")}","details":"\\ud800"}`)
      const surrogateResult = runPlanReviewArtifact(repo, ["append", "--receipt", validReceiptPath, "--payload", surrogatePayload])
      expect(surrogateResult.status).toBe(2)
      expect(surrogateResult.stderr).toContain("unpaired Unicode surrogate")
      expect(surrogateResult.stderr).not.toContain("Traceback")
      expect(await lstat(String(receipt.artifact_path)).then(() => true, () => false)).toBe(false)

      const hugeRoundArtifact = String(receipt.artifact_path)
      const ownedHeader = `<!-- ce-doc-review-artifact: v2 source-stem=${Buffer.from("docs/plans/receipt-plan").toString("base64url")} -->\n# Review of \`receipt-plan.md\`\n\nSource: \`docs/plans/receipt-plan.md\`\n\n`
      const hugeRoundBytes = Buffer.from(`${ownedHeader}<!-- ce-doc-review-round: ${"9".repeat(5000)} -->\n`)
      await writeFile(hugeRoundArtifact, hugeRoundBytes)
      const hugeRoundResult = runPlanReviewArtifact(repo, ["append", "--receipt", validReceiptPath, "--payload", payload])
      expect(hugeRoundResult.status).toBe(2)
      expect(hugeRoundResult.stderr).toContain("round marker is too large")
      expect(hugeRoundResult.stderr).not.toContain("Traceback")
      expect((await readFile(hugeRoundArtifact)).equals(hugeRoundBytes)).toBe(true)
    } finally {
      await rm(repo, { recursive: true, force: true })
    }
  })

  test("plan review artifact helper continues one history across same-stem format conversion", async () => {
    const repo = await mkdtemp(path.join(os.tmpdir(), "ce-doc-review-format-conversion-"))
    try {
      git(repo, ["init", "-q"])
      const plans = path.join(repo, "docs", "plans")
      await mkdir(plans, { recursive: true })
      const html = path.join(plans, "converted-plan.html")
      const markdown = path.join(plans, "converted-plan.md")
      const firstPayload = path.join(repo, "html-round.json")
      const secondPayload = path.join(repo, "markdown-round.json")
      const thirdPayload = path.join(repo, "markdown-round-three.json")
      await writeFile(html, "<h1>Plan</h1>\n")
      const { path: htmlReceipt } = await writePlanReviewReceipt(repo, html, "html-receipt.json")
      await writeFile(firstPayload, JSON.stringify({
        cycle_id: "4".repeat(64), date: "2026-08-25", status: "complete",
        applied_changes: 0, proposed_fixes: 0, decisions: 0, fyi_observations: 0,
        coverage: "html complete",
        result_source_sha256: Bun.CryptoHasher.hash("sha256", await readFile(html), "hex"),
        details: "",
      }))
      const first = runPlanReviewArtifact(repo, ["append", "--receipt", htmlReceipt, "--payload", firstPayload])
      expect(first.status, first.stderr).toBe(0)

      await writeFile(markdown, "# Converted plan\n")
      const markdownResolved = runPlanReviewArtifact(repo, ["resolve", "--source", markdown])
      expect(markdownResolved.status, markdownResolved.stderr).toBe(0)
      const markdownReceipt = path.join(repo, "markdown-receipt.json")
      await writeFile(markdownReceipt, markdownResolved.stdout)
      await writeFile(secondPayload, JSON.stringify({
        cycle_id: "5".repeat(64), date: "2026-08-26", status: "complete",
        applied_changes: 0, proposed_fixes: 0, decisions: 0, fyi_observations: 0,
        coverage: "markdown complete",
        result_source_sha256: Bun.CryptoHasher.hash("sha256", await readFile(markdown), "hex"),
        details: "",
      }))
      await writeFile(thirdPayload, JSON.stringify({
        cycle_id: "6".repeat(64), date: "2026-08-27", status: "complete",
        applied_changes: 0, proposed_fixes: 0, decisions: 0, fyi_observations: 0,
        coverage: "markdown round three",
        result_source_sha256: Bun.CryptoHasher.hash("sha256", await readFile(markdown), "hex"),
        details: "",
      }))
      const second = runPlanReviewArtifact(repo, ["append", "--receipt", markdownReceipt, "--payload", secondPayload])
      expect(second.status, second.stderr).toBe(0)
      expect(JSON.parse(second.stdout).round).toBe(2)
      const history = await readFile(path.join(plans, "converted-plan-review.md"), "utf8")
      expect(history).toContain("source-stem=")
      expect(history).toContain("<!-- ce-doc-review-round: 1 -->\n## Round 1 — 2026-08-25")
      expect(history).toContain("<!-- ce-doc-review-round: 2 -->\n## Round 2 — 2026-08-26")
      const third = runPlanReviewArtifact(repo, ["append", "--receipt", markdownReceipt, "--payload", thirdPayload])
      expect(third.status, third.stderr).toBe(0)
      expect(JSON.parse(third.stdout).round).toBe(3)
      const thirdHistory = await readFile(path.join(plans, "converted-plan-review.md"), "utf8")
      expect(thirdHistory).toContain("<!-- ce-doc-review-round: 3 -->\n## Round 3 — 2026-08-27")
      expect(await readFile(html, "utf8")).toBe("<h1>Plan</h1>\n")

      const currentHistory = history
      for (const [sourceExtension, targetExtension, ownership] of [
        [".html", ".md", "v1"],
        [".md", ".html", "v1"],
        [".html", ".md", "legacy-header"],
        [".md", ".html", "legacy-header"],
      ] as const) {
        const sourcePath = path.join(plans, `legacy-${ownership}${sourceExtension.toUpperCase()}`)
        const targetPath = path.join(plans, `legacy-${ownership}${targetExtension.toUpperCase()}`)
        const artifactPath = path.join(plans, `legacy-${ownership}-review.md`)
        await writeFile(sourcePath, sourceExtension === ".html" ? "<h1>Legacy</h1>\n" : "# Legacy\n")
        const { path: sourceReceipt, receipt: sourceReceiptBody } = await writePlanReviewReceipt(repo, sourcePath, `${ownership}-${sourceExtension}-receipt.json`)
        const sourceRelative = String(sourceReceiptBody.source_relative)
        const initialHistory = ownership === "v1"
          ? `<!-- ce-doc-review-artifact: v1 source=${Buffer.from(sourceRelative).toString("base64url")} -->\n# Review of \`${path.basename(sourcePath)}\`\n\nSource: \`${sourceRelative}\`\n\n<!-- ce-doc-review-round: 1 -->\n## Round 1 — 2026-08-25\n\n### Summary\n\n- Status: complete\n- Applied changes: 0\n- Proposed fixes: 0\n- Decisions: 0\n- FYI observations: 0\n- Coverage: legacy\n`
          : `# Review of \`${path.basename(sourcePath)}\`\n\nSource: \`${sourceRelative}\`\n\n<!-- ce-doc-review-round: 1 -->\n## Round 1 — 2026-08-25\n\n### Summary\n\n- Status: complete\n- Applied changes: 0\n- Proposed fixes: 0\n- Decisions: 0\n- FYI observations: 0\n- Coverage: legacy\n`
        await writeFile(artifactPath, initialHistory)
        await writeFile(targetPath, targetExtension === ".html" ? "<h1>Converted</h1>\n" : "# Converted\n")
        const targetResolved = runPlanReviewArtifact(repo, ["resolve", "--source", targetPath])
        expect(targetResolved.status, targetResolved.stderr).toBe(0)
        const targetReceipt = path.join(repo, `${ownership}-${targetExtension}-receipt.json`)
        await writeFile(targetReceipt, targetResolved.stdout)
        const nextPayload = path.join(repo, `${ownership}-${targetExtension}-round.json`)
        await writeFile(nextPayload, JSON.stringify({
          cycle_id: Bun.CryptoHasher.hash("sha256", `${ownership}:${sourceExtension}:${targetExtension}`, "hex"),
          date: "2026-08-26", status: "complete",
          applied_changes: 0, proposed_fixes: 0, decisions: 0, fyi_observations: 0,
          coverage: "converted",
          result_source_sha256: Bun.CryptoHasher.hash("sha256", await readFile(targetPath), "hex"),
          details: "",
        }))
        const appended = runPlanReviewArtifact(repo, ["append", "--receipt", targetReceipt, "--payload", nextPayload])
        expect(appended.status, appended.stderr).toBe(0)
        expect(JSON.parse(appended.stdout).round).toBe(2)
        const appendedHistory = await readFile(artifactPath, "utf8")
        expect(appendedHistory.startsWith(initialHistory)).toBe(true)
        expect((appendedHistory.match(/<!-- ce-doc-review-round: 2 -->\n## Round 2 — 2026-08-26/g) ?? []).length).toBe(1)
        expect(await realpath(String(JSON.parse(targetResolved.stdout).artifact_path))).toBe(await realpath(artifactPath))
      }

      expect(currentHistory).toContain("## Round 2 — 2026-08-26")
    } finally {
      await rm(repo, { recursive: true, force: true })
    }
  })


  test("plan review artifact helper binds append to intake and post-cycle bytes", async () => {
    const repo = await mkdtemp(path.join(os.tmpdir(), "ce-doc-review-artifact-integrity-"))
    try {
      git(repo, ["init", "-q"])
      const plans = path.join(repo, "docs", "plans")
      await mkdir(plans, { recursive: true })
      const source = path.join(plans, "payments-plan.md")
      const artifact = path.join(plans, "payments-plan-review.md")
      const payload = path.join(repo, "round.json")
      await writeFile(source, "# Original\n", { mode: 0o600 })
      const { path: receiptPath, receipt } = await writePlanReviewReceipt(repo, source)
      const basePayload = {
        cycle_id: "3".repeat(64),
        date: "2026-08-25",
        status: "complete",
        applied_changes: 0,
        proposed_fixes: 0,
        decisions: 0,
        fyi_observations: 0,
        coverage: "complete",
        result_source_sha256: Bun.CryptoHasher.hash("sha256", await readFile(source), "hex"),
        details: "",
      }

      await writeFile(artifact, "# Existing unrelated review\n")
      await writeFile(payload, JSON.stringify(basePayload))
      const collision = runPlanReviewArtifact(repo, ["append", "--receipt", receiptPath, "--payload", payload])
      expect(collision.status).toBe(2)
      expect(collision.stderr).toContain("collides with a file not owned by this plan source")
      expect(await readFile(artifact, "utf8")).toBe("# Existing unrelated review\n")

      await rm(artifact)
      await writeFile(source, "# Review-owned fix\n")
      const postFixSha256 = Bun.CryptoHasher.hash("sha256", await readFile(source), "hex")
      await writeFile(payload, JSON.stringify({ ...basePayload, result_source_sha256: postFixSha256 }))
      const postFix = runPlanReviewArtifact(repo, ["append", "--receipt", receiptPath, "--payload", payload])
      expect(postFix.status, postFix.stderr).toBe(0)
      await mkdir(path.join(repo, ".compound-engineering"), { recursive: true })
      await writeFile(path.join(repo, ".compound-engineering", "config.yaml"), "docs_root: other-docs\n")
      await writeFile(source, "# Ordinary edit after committed cycle\n")
      const lostReceiptRetry = runPlanReviewArtifact(repo, ["append", "--receipt", receiptPath, "--payload", payload])
      expect(lostReceiptRetry.status, lostReceiptRetry.stderr).toBe(0)
      expect(JSON.parse(lostReceiptRetry.stdout)).toMatchObject({ round: 1, already_persisted: true })
      await writeFile(payload, JSON.stringify({ ...basePayload, cycle_id: "8".repeat(64), result_source_sha256: postFixSha256 }))
      const staleRootNewCycle = runPlanReviewArtifact(repo, ["append", "--receipt", receiptPath, "--payload", payload])
      expect(staleRootNewCycle.status).toBe(2)
      expect(staleRootNewCycle.stderr).toContain("outside the current configured plans directory")
      await rm(path.join(repo, ".compound-engineering", "config.yaml"))


      await writeFile(source, "# Concurrent change\n")
      await writeFile(payload, JSON.stringify({
        ...basePayload,
        cycle_id: "8".repeat(64),
        date: "2026-08-26",
        result_source_sha256: postFixSha256,
      }))
      const stale = runPlanReviewArtifact(repo, ["append", "--receipt", receiptPath, "--payload", payload])
      expect(stale.status).toBe(2)
      expect(stale.stderr).toContain("plan source changed after review cycle")
      const currentSha256 = Bun.CryptoHasher.hash("sha256", await readFile(source), "hex")
      await writeFile(payload, JSON.stringify({
        ...basePayload,
        cycle_id: "a".repeat(64),
        date: "2026-08-27",
        result_source_sha256: currentSha256,
        coverage: "complete\n\n### Forged section",
      }))
      const multiline = runPlanReviewArtifact(repo, ["append", "--receipt", receiptPath, "--payload", payload])
      expect(multiline.status).toBe(2)
      expect(multiline.stderr).toContain("coverage must be one logical line")


      await writeFile(payload, JSON.stringify({
        ...basePayload,
        cycle_id: "3".repeat(64),
        status: "degraded",
        result_source_sha256: currentSha256,
      }))
      const mismatchedRetry = runPlanReviewArtifact(repo, ["append", "--receipt", receiptPath, "--payload", payload])
      expect(mismatchedRetry.status).toBe(2)
      expect(mismatchedRetry.stderr).toContain("reused with a different payload")

      if (process.platform !== "win32") {
        await chmod(source, 0o400)
        const artifactMode = (await stat(artifact)).mode & 0o777
        await writeFile(payload, JSON.stringify({
          ...basePayload,
          cycle_id: "e".repeat(64),
          date: "2026-08-28",
          result_source_sha256: currentSha256,
        }))
        const modePreserved = runPlanReviewArtifact(repo, ["append", "--receipt", receiptPath, "--payload", payload])
        expect(modePreserved.status, modePreserved.stderr).toBe(0)
        expect((await stat(artifact)).mode & 0o777).toBe(artifactMode)
      }

    } finally {
      await rm(repo, { recursive: true, force: true })
    }
  })


  test("plan review artifact helper ignores stale lock files and rejects held locks", async () => {
    const repo = await mkdtemp(path.join(os.tmpdir(), "ce-doc-review-artifact-lock-"))
    try {
      git(repo, ["init", "-q"])
      const plans = path.join(repo, "docs", "plans")
      await mkdir(plans, { recursive: true })
      const source = path.join(plans, "concurrent-plan.md")
      const payload = path.join(repo, "round.json")
      const lock = path.join(plans, ".concurrent-plan-review.md.lock")
      await writeFile(source, "# Plan\n")
      const { path: receiptPath, receipt } = await writePlanReviewReceipt(repo, source)
      await writeFile(payload, JSON.stringify({
        cycle_id: "6".repeat(64),
        date: "2026-08-25",
        status: "complete",
        applied_changes: 0,
        proposed_fixes: 0,
        decisions: 0,
        fyi_observations: 0,
        coverage: "complete",
        result_source_sha256: Bun.CryptoHasher.hash("sha256", await readFile(source), "hex"),
        details: "",
      }))

      await writeFile(lock, "stale but unlocked\n")
      const staleLock = runPlanReviewArtifact(repo, ["append", "--receipt", receiptPath, "--payload", payload])
      const beforeHeld = await readFile(String(receipt.artifact_path))
      expect(staleLock.status, staleLock.stderr).toBe(0)

      const lockerCode = [
        "import os, sys, time",
        "fd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o600)",
        process.platform === "win32" ? "import msvcrt" : "import fcntl",
        process.platform === "win32" ? "os.write(fd, b'\\0') if os.fstat(fd).st_size == 0 else None" : "fcntl.flock(fd, fcntl.LOCK_EX)",
        process.platform === "win32" ? "os.lseek(fd, 0, os.SEEK_SET)" : "pass",
        process.platform === "win32" ? "msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)" : "pass",
        "print('locked', flush=True)",
        "time.sleep(60)",
      ].join("; ")
      const locker = spawn(PYTHON!.command, [...PYTHON!.prefixArgs, "-c", lockerCode, lock], { stdio: ["ignore", "pipe", "pipe"] })
      try {
        const ready = Promise.withResolvers<void>()
        let lockerStderr = ""
        locker.stderr.on("data", (chunk) => { lockerStderr += String(chunk) })
        locker.stdout.once("data", () => ready.resolve())
        locker.once("error", ready.reject)
        locker.once("exit", (code) => ready.reject(new Error(`locker exited before readiness (${code}): ${lockerStderr}`)))
        await ready.promise
        await writeFile(payload, JSON.stringify({
          ...JSON.parse(await readFile(payload, "utf8")),
          cycle_id: "c".repeat(64),
          date: "2026-08-26",
        }))
        const held = runPlanReviewArtifact(repo, ["append", "--receipt", receiptPath, "--payload", payload])
        expect(held.status).toBe(2)
        expect((await readFile(String(receipt.artifact_path))).equals(beforeHeld)).toBe(true)
        expect(held.stderr).toContain("locked by another writer")
      } finally {
        if (locker.exitCode === null) {
          const exited = Promise.withResolvers<void>()
          locker.once("exit", () => exited.resolve())
          locker.kill("SIGTERM")
          await exited.promise
        }
      }

      const afterRelease = runPlanReviewArtifact(repo, ["append", "--receipt", receiptPath, "--payload", payload])

      const lockFailureRepo = await mkdtemp(path.join(os.tmpdir(), "ce-doc-review-lock-open-"))
      try {
        git(lockFailureRepo, ["init", "-q"])
        const lockFailurePlans = path.join(lockFailureRepo, "docs", "plans")
        await mkdir(lockFailurePlans, { recursive: true })
        const lockFailureSource = path.join(lockFailurePlans, "blocked-plan.md")
        const lockFailurePayload = path.join(lockFailureRepo, "round.json")
        await writeFile(lockFailureSource, "# Plan\n")
        const { path: lockFailureReceipt } = await writePlanReviewReceipt(lockFailureRepo, lockFailureSource)
        await writeFile(lockFailurePayload, JSON.stringify({
          cycle_id: "d".repeat(64), date: "2026-08-25", status: "complete",
          applied_changes: 0, proposed_fixes: 0, decisions: 0, fyi_observations: 0,
          coverage: "complete",
          result_source_sha256: Bun.CryptoHasher.hash("sha256", await readFile(lockFailureSource), "hex"),
          details: "",
        }))
        await mkdir(path.join(lockFailurePlans, ".blocked-plan-review.md.lock"))
        const lockOpenFailure = runPlanReviewArtifact(lockFailureRepo, ["append", "--receipt", lockFailureReceipt, "--payload", lockFailurePayload])
        expect(lockOpenFailure.status).toBe(2)
        expect(lockOpenFailure.stderr).toContain("review artifact append failed")
        expect(lockOpenFailure.stderr).not.toContain("Traceback")
      } finally {
        await rm(lockFailureRepo, { recursive: true, force: true })
      }
      expect(afterRelease.status, afterRelease.stderr).toBe(0)
    } finally {
      await rm(repo, { recursive: true, force: true })
    }
  })

  test("plan review artifact references preserve complete Python command prefixes", async () => {
    const references = await Promise.all([
      readRepoFile("skills/ce-doc-review/references/document-intake.md"),
      readRepoFile("skills/ce-doc-review/references/plan-review-artifact.md"),
    ])
    const expected = [
      { candidate: "python3", argv: ["python3"] },
      { candidate: "python", argv: ["python"] },
      { candidate: "py -3", argv: ["py", "-3"] },
    ]

    for (const reference of references) {
      expect(parsePythonCommandPrefixTable(reference)).toEqual(expected)
      expect(reference).toContain("append the version-probe arguments to the entire selected `<working-python-command-prefix>`")
      expect(reference).toMatch(/^<working-python-command-prefix> "\$SKILL_DIR\/scripts\/plan-review-artifact\.py" (?:resolve|append) /m)
    }

    expect(() => parsePythonCommandPrefixTable(`${references[0]}\n| \`python3\` | \`[\"python3\"]\` |`)).toThrow("duplicate")
    expect(parsePythonCommandPrefixTable(references[0].replace('| `py -3` | `["py", "-3"]` |', ""))).not.toEqual(expected)
    expect(() => parsePythonCommandPrefixTable(references[0].replace('["py", "-3"]', '"py"'))).toThrow()
  })

  test("plan review artifact references pin semantic receipt fields", async () => {
    const intake = await readRepoFile("skills/ce-doc-review/references/document-intake.md")
    const artifact = await readRepoFile("skills/ce-doc-review/references/plan-review-artifact.md")

    for (const field of ["source_path", "source_relative", "repo_root", "docs_root", "plans_dir", "artifact_path"]) {
      expect(intake).toContain(`\`${field}\``)
    }
    expect(intake).toContain("`eligible: true`")
    expect(intake).toContain("`eligible: false`")
    expect(intake).toContain("non-empty reason and no artifact path")

    for (const field of ["source and artifact identity", "`cycle_id` and `status`", "positive integer", "`already_persisted` is boolean", "lowercase SHA-256 digest"]) {
      expect(artifact).toContain(field)
    }
  })

  test("plan review artifact contract closes each cycle before re-review", async () => {
    const skill = await readRepoFile("skills/ce-doc-review/SKILL.md")
    const intake = await readRepoFile("skills/ce-doc-review/references/document-intake.md")
    const artifact = await readRepoFile("skills/ce-doc-review/references/plan-review-artifact.md")
    const synthesis = await readRepoFile(
      "skills/ce-doc-review/references/synthesis-and-presentation.md"
    )
    const walkthrough = await readRepoFile("skills/ce-doc-review/references/walkthrough.md")

    expect(skill).toContain("resolved `<root>/plans/`")
    expect(skill).toContain("exactly one terminal outcome")
    expect(skill).toContain("grouped confirmation, decision interaction, presentation-only FYI")
    expect(intake).toContain("Durable-artifact preflight — before dispatch")
    expect(intake).toContain("without requiring Python")
    expect(intake).toContain("review histories are outputs, never source content")
    expect(intake).toContain("`py -3`")
    expect(intake).toContain("sys.version_info >= (3, 9)")
    expect(artifact).toContain("before** the `Re-review the updated document` branch")
    expect(artifact).toContain("post-cycle digest")
    expect(artifact).toContain("--receipt \"<intake-receipt.json>\"")
    expect(artifact).toContain("`already_persisted: true`")
    expect(artifact).toContain("lowercase SHA-256 `cycle_id`")
    expect(artifact).toContain("ambiguous because atomic replacement can complete before response delivery")
    expect(intake).toContain("exactly one parseable JSON object")
    expect(intake).toContain("semantically invalid receipt is a pre-dispatch intake failure")
    expect(artifact).toContain("whose `cycle_id` and `status` match the payload")
    expect(artifact).toContain("before mutable current-root or source-fingerprint gates")
    expect(artifact).toContain("Retry the exact same receipt and byte-identical payload once")
    expect(artifact).toContain("Do not claim cross-invocation retry safety")
    expect(intake).toContain("exact internal `artifact:none` token")
    expect(intake).toContain("before reading")
    expect(synthesis).toContain("markerless `failed` receipt")
    expect(synthesis).toContain("Before any interactive completion report or Phase 5 question")
    expect(synthesis).toContain("emits no successful `Review complete` marker")
    expect(synthesis).toContain("without `Review status`, a Ready verdict")
    expect(synthesis).toContain("After successful append, emit the unified completion report")
    expect(synthesis).toContain("Stop without `Review complete` or progression")
    expect(synthesis).toContain("Do not proceed to another review cycle")
    expect(walkthrough).toContain("Review status: <complete | degraded>")
    expect(walkthrough).toContain("qualify the verdict as not fully verified rather than `Ready`")
    const phaseFive = synthesis.slice(synthesis.indexOf("## Phase 5: Next Action"))
    const mutationGate = phaseFive.indexOf("require that no review-owned mutation failure remains unresolved")
    const appendGate = phaseFive.indexOf("complete the current cycle's durable append")
    const successReport = phaseFive.indexOf("After successful append, emit the unified completion report")
    const terminalQuestion = phaseFive.indexOf("**Stem:** `What next?`")
    expect(mutationGate).toBeGreaterThanOrEqual(0)
    expect(appendGate).toBeGreaterThan(mutationGate)
    expect(successReport).toBeGreaterThan(appendGate)
    expect(terminalQuestion).toBeGreaterThan(successReport)
    expect(walkthrough).toContain("an unresolved review-owned mutation failure never reaches the report")
    expect(synthesis).toContain("return without durable append or a successful terminal envelope")

    const nonInteractiveStart = synthesis.indexOf("**Non-interactive mode:** Do not use interactive question tools")
    const nonInteractiveEnd = synthesis.indexOf("**Interactive mode:**", nonInteractiveStart)
    const nonInteractive = synthesis.slice(nonInteractiveStart, nonInteractiveEnd)
    const nonInteractiveFailure = nonInteractive.indexOf("return without durable append or a successful terminal envelope")
    const nonInteractiveAppend = nonInteractive.indexOf("append that exact cycle")
    const nonInteractiveEnvelope = nonInteractive.indexOf("Document review complete (non-interactive mode).")
    const nonInteractiveMarker = nonInteractive.lastIndexOf("Review complete")
    expect(nonInteractiveFailure).toBeGreaterThanOrEqual(0)
    expect(nonInteractiveAppend).toBeGreaterThan(nonInteractiveFailure)
    expect(nonInteractiveEnvelope).toBeGreaterThan(nonInteractiveAppend)
    expect(nonInteractiveMarker).toBeGreaterThan(nonInteractiveEnvelope)
    expect(phaseFive).toContain("terminal_action: proceed")
    expect(phaseFive).toContain("terminal_action: exit")
    expect(phaseFive.indexOf("terminal_action: proceed")).toBeLessThan(phaseFive.indexOf("terminal_action: exit"))
    expect(phaseFive).toContain("returns no terminal marker yet")
  })

  test("document review preserves the author-owned review boundary", async () => {
    const [skill, docs, securityLens, template, synthesis] = await Promise.all([
      readRepoFile("skills/ce-doc-review/SKILL.md"),
      readRepoFile("docs/skills/ce-doc-review.md"),
      readRepoFile("skills/ce-doc-review/references/personas/security-lens-reviewer.md"),
      readRepoFile("skills/ce-doc-review/references/subagent-template.md"),
      readRepoFile("skills/ce-doc-review/references/synthesis-and-presentation.md"),
    ])
    expect(skill).toContain("Author-owned review boundary")
    expect(skill).toContain("explicit author decision")
    expect(skill).toContain("must not remove, weaken, or reinterpret it")
    expect(docs).toContain("Author decision: review the proposal, not covert mutation of the review")
    expect(docs).toContain("must not remove, weaken, broaden, or reinterpret it")
    expect(securityLens).toContain("someone secretly changing the reviewed file between review phases")
    expect(securityLens).toContain("technical proposal described by the document")
    expect(template).toContain("Secret mutation of the review input or review workflow")
    expect(template).toContain("does not suppress security flaws in the system the document proposes")
    expect(synthesis).toContain("integrity of the review mechanism itself")
    expect(synthesis).toContain("Continue to surface security flaws in the technical proposal")
  })

  test("document review retains evidence-distinct primer entries and markerless failures", async () => {
    const [primer, modes] = await Promise.all([
      readRepoFile("skills/ce-doc-review/references/decision-primer.md"),
      readRepoFile("skills/ce-doc-review/references/modes.md"),
    ])
    expect(primer).toContain("normalized section/title plus evidence overlap")
    expect(primer).toContain("materially different evidence remain separate entries")
    expect(primer).toContain("After a complete subsequent synthesis")
    expect(primer).toContain("retain it across degraded or failed coverage")
    expect(modes).toContain("after a `complete` or `degraded` envelope")
    expect(modes).toContain("markerless failure shape")
    expect(modes).toContain("Only `terminal_status == failed` or artifact-persistence failure")
    expect(modes).toContain("optional reviewer failure may remain `complete`")
  })

  test("terminal question is mutation-free and readiness-aware", async () => {
    const [synthesis, walkthrough] = await Promise.all([
      readRepoFile("skills/ce-doc-review/references/synthesis-and-presentation.md"),
      readRepoFile("skills/ce-doc-review/references/walkthrough.md"),
    ])

    expect(synthesis).toContain("A. Proceed to <next stage>")
    expect(synthesis).toContain("B. Re-review the updated document")
    expect(synthesis).toContain("C. Exit without further action")
    expect(synthesis).toContain("No option applies or reapplies a document edit")
    expect(synthesis).not.toContain("Apply decisions and proceed to <next stage>")
    expect(synthesis).not.toContain("Apply decisions and re-review")

    expect(synthesis).toContain("requirements-only unified plan")
    expect(synthesis).toContain("implementation-ready unified plan")
    expect(synthesis).toContain("ce-work")
    expect(synthesis).toContain("landed in the **current cycle**")
    expect(synthesis).toContain("Earlier-cycle or merely session-wide fixes do not qualify")
    const reReviewTransition = synthesis.slice(synthesis.indexOf("`Re-review the updated document` returns no terminal marker yet"), synthesis.indexOf("Only that later cycle's eventual Proceed or Exit"))
    const materializePrimer = reReviewTransition.indexOf("Before clearing anything, materialize or merge")
    const firstPrimer = reReviewTransition.indexOf("creates the first primer on the Round 1 -> Round 2 transition")
    const clearCycle = reReviewTransition.indexOf("clear the prior cycle's findings, dispositions")
    const redispatch = reReviewTransition.indexOf("before dispatching the next cycle")
    expect(materializePrimer).toBeGreaterThanOrEqual(0)
    expect(firstPrimer).toBeGreaterThan(materializePrimer)
    expect(clearCycle).toBeGreaterThan(firstPrimer)
    expect(redispatch).toBeGreaterThan(clearCycle)
    expect(reReviewTransition).toContain("cycle ID, payload, append receipt")
    const withdrawalStart = walkthrough.indexOf("**An Apply-triggered withdrawal never carries forward as rejected-class.**")
    const withdrawalEnd = walkthrough.indexOf("\n---", withdrawalStart)
    const withdrawalRecovery = walkthrough.slice(withdrawalStart, withdrawalEnd)
    const removeApplied = withdrawalRecovery.indexOf("remove each successfully landed entry from the Apply set")
    const removeWithdrawn = withdrawalRecovery.indexOf("remove each dependent item from Withdrawn")
    const restoreOriginalOrder = withdrawalRecovery.indexOf("restore it to the remaining-findings queue in original severity/document order")
    const resetCursor = withdrawalRecovery.indexOf("set the current position to the first restored finding")
    const recomputePosition = withdrawalRecovery.indexOf("recompute subsequent positions/counts from that rebuilt queue")
    const reroute = withdrawalRecovery.indexOf("return to per-finding routing before completion")
    const retainPending = withdrawalRecovery.indexOf("Retain only unresolved or newly chosen Apply entries")
    const blockCompletion = withdrawalRecovery.indexOf("cannot append, report completion, or offer Phase 5")
    const failureAttribution = withdrawalRecovery.indexOf("failure section names the reverted withdrawal and the failed Apply")
    expect(removeApplied).toBeGreaterThanOrEqual(0)
    expect(removeWithdrawn).toBeGreaterThan(removeApplied)
    expect(restoreOriginalOrder).toBeGreaterThan(removeWithdrawn)
    expect(resetCursor).toBeGreaterThan(restoreOriginalOrder)
    expect(recomputePosition).toBeGreaterThan(resetCursor)
    expect(reroute).toBeGreaterThan(recomputePosition)
    expect(retainPending).toBeGreaterThan(reroute)
    expect(blockCompletion).toBeGreaterThan(retainPending)
    expect(failureAttribution).toBeGreaterThan(blockCompletion)
    const stateSection = walkthrough.slice(walkthrough.indexOf("## State"), walkthrough.indexOf("## End-of-walk-through execution"))
    expect(stateSection).toContain("Before end-of-walk-through execution begins")
    expect(stateSection).toContain("every successful edit is an external side effect")
    expect(stateSection).toContain("stop the interrupted cycle without appending or claiming completion")
    expect(stateSection.indexOf("Before end-of-walk-through execution begins")).toBeLessThan(stateSection.indexOf("Once the execution pass begins"))
    expect(stateSection.indexOf("Once the execution pass begins")).toBeLessThan(stateSection.indexOf("fresh review of the current document bytes"))
  })
  test("checked-in durable review ledger has complete summaries", async () => {
    const ledger = await readRepoFile("docs/plans/ce-doc-review-durable-plan-artifacts-review.md")
    const markerMatches = [...ledger.matchAll(/^<!-- ce-doc-review-round: (\d+) -->\n## Round (\d+) — /gm)]
    const roundMarkers = markerMatches.map((match) => Number(match[1]))
    expect(roundMarkers).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24])
    expect(markerMatches.every((match) => match[1] === match[2])).toBe(true)
    const rounds = markerMatches.map((match, index) =>
      ledger.slice(match.index, markerMatches[index + 1]?.index ?? ledger.length),
    )
    const categories = [
      ["Applied changes", "Applied changes", /^- Applied:/gm],
      ["Proposed fixes", "Proposed fixes", /^- (?:Pending|Proposed):/gm],
      ["Decisions", "Decisions", /^- (?:Pending|Decision):/gm],
      ["FYI observations", "FYI observations", /^- /gm],
    ] as const

    for (const round of rounds) {
      expect(round).toContain("### Summary")
      const summaryStart = round.indexOf("### Summary")
      const summaryEnd = round.indexOf("\n### ", summaryStart + "### Summary".length)
      const summary = summaryEnd === -1 ? round.slice(summaryStart) : round.slice(summaryStart, summaryEnd)
      expect(summary.match(/^- Status: (complete|degraded|failed)$/m)?.[1]).toBeTruthy()
      expect(summary.match(/^- Coverage: (.+)$/m)?.[1]?.trim()).toBeTruthy()

      for (const [label, heading, bulletPattern] of categories) {
        const countMatch = summary.match(new RegExp(`^- ${label}: (\\d+)$`, "m"))
        expect(countMatch, `missing ${label} count in ${round.slice(0, 80)}`).not.toBeNull()
        const count = Number(countMatch?.[1])
        const section = round.match(new RegExp(`### ${heading}\\n\\n([\\s\\S]*?)(?=\\n### |$)`))?.[1] ?? ""
        const bullets = (section.match(bulletPattern) ?? []).length
        expect(bullets, `${label} count mismatch in ${round.slice(0, 80)}`).toBe(count)
      }
    }
  })

  test("document review callers branch on terminal outcomes", async () => {
    const [planHandoff, brainstormHandoff, loopProtocol] = await Promise.all([
      readRepoFile("skills/ce-plan/references/plan-handoff.md"),
      readRepoFile("skills/ce-brainstorm/references/handoff.md"),
      readRepoFile("skills/ce-doc-review-loop/references/loop-protocol.md"),
    ])
    for (const caller of [planHandoff, brainstormHandoff]) {
      expect(caller).toContain("markerless `failed` receipt")
      expect(caller).toContain("artifact-persistence failure")
      expect(caller).toContain("started invocation")
      expect(caller).toContain("without a parseable terminal receipt")
    }
    expect(planHandoff).toContain("pre-dispatch intake failure")
    expect(planHandoff).toContain("without treating document review as complete or proceeding to Final Checks")
    expect(planHandoff).toContain("Otherwise re-render this menu with refreshed counts only after a parseable `complete` or `degraded` result")
    expect(planHandoff).toContain("stop the handoff without re-rendering the menu")
    expect(brainstormHandoff).toContain("pre-dispatch intake failure")
    expect(brainstormHandoff).toContain("If the host cannot invoke it")
    expect(brainstormHandoff).toContain("pressure test did not run")
    const [planDocs, brainstormDocs] = await Promise.all([
      readRepoFile("docs/skills/ce-plan.md"),
      readRepoFile("docs/skills/ce-brainstorm.md"),
    ])
    expect(planDocs).toContain("started invocation that returns no parseable terminal receipt")
    expect(planDocs).toContain("never reopens execution options after persistence failure")
    expect(brainstormDocs).toContain("started invocation without a parseable terminal receipt")
    expect(brainstormDocs).toContain("review-history persistence failure takes precedence and stops the handoff")
    expect(brainstormHandoff).toContain("stop this handoff without re-rendering Phase 4")
    expect(brainstormHandoff).toContain("must be durably appended before progression")
    expect(loopProtocol).toContain("For `complete` and `degraded`")
    expect(loopProtocol).toContain("For `failed`, require the markerless parseable failed receipt")
    const brainstormPersistence = brainstormHandoff.indexOf("classify artifact-persistence failure first")
    const brainstormFailed = brainstormHandoff.indexOf("successfully persisted markerless `failed` receipt")
    expect(brainstormPersistence).toBeGreaterThanOrEqual(0)
    expect(brainstormFailed).toBeGreaterThan(brainstormPersistence)
    const planPersistence = planHandoff.indexOf("classify artifact-persistence failure first")
    const planFailed = planHandoff.indexOf("successfully persisted markerless failed result")
    expect(planPersistence).toBeGreaterThanOrEqual(0)
    expect(planFailed).toBeGreaterThan(planPersistence)
    expect(brainstormDocs).toContain("review-history persistence failure takes precedence")
    expect(brainstormHandoff).toContain("`terminal_action: proceed`")
    expect(brainstormHandoff).toContain("`terminal_action: exit`")
    expect(brainstormHandoff.indexOf("`terminal_action: proceed`")).toBeLessThan(brainstormHandoff.indexOf("`terminal_action: exit`"))
    expect(planHandoff).toContain("`terminal_action: proceed`")
    expect(planHandoff).toContain("`terminal_action: exit`")
  })

  test("shipped document-review callers declare distinct transition contracts", async () => {
    const [brainstorm, plan, loop] = await Promise.all([
      readRepoFile("skills/ce-brainstorm/references/handoff.md"),
      readRepoFile("skills/ce-plan/references/plan-handoff.md"),
      readRepoFile("skills/ce-doc-review-loop/references/loop-protocol.md"),
    ])

    expect(Object.fromEntries(parseReviewTransitionContract(brainstorm, "brainstorm_interactive"))).toEqual({
      cannot_start: "return_to_menu",
      persistence_failed: "stop",
      complete_proceed: "re_render",
      degraded_proceed: "re_render",
      complete_exit: "stop",
      degraded_exit: "stop",
      review_failed_persisted: "return_to_menu",
      malformed_started: "return_to_menu",
    })
    expect(Object.fromEntries(parseReviewTransitionContract(plan, "plan_interactive"))).toEqual({
      cannot_start: "return_to_menu",
      persistence_failed: "stop",
      complete_proceed: "re_render",
      degraded_proceed: "re_render",
      complete_exit: "stop",
      degraded_exit: "stop",
      review_failed_persisted: "return_to_menu",
      malformed_started: "return_to_menu",
    })
    expect(Object.fromEntries(parseReviewTransitionContract(plan, "plan_noninteractive"))).toEqual({
      cannot_start: "synthetic_skip",
      complete: "continue_final_checks",
      degraded: "continue_final_checks",
      intake_failed: "stop",
      review_failed_persisted: "stop",
      persistence_failed: "stop",
      invocation_failed: "stop",
      mutation_failed: "stop",
      malformed_started: "stop",
    })
    expect(Object.fromEntries(parseReviewTransitionContract(loop, "loop_noninteractive"))).toEqual({
      cannot_start: "non_converged",
      invocation_failed: "non_converged",
      malformed_started: "non_converged",
      review_failed_persisted: "non_converged",
      complete: "continue_review_loop",
      degraded: "continue_review_loop",
    })
  })

  // Split by load-time: the question-tool rules and the dispatch backpressure
  // contract must fire from the always-loaded window, while the payload table
  // (decision primer included) lives in the reference the body mandates before
  // dispatch.
  test("SKILL.md has Interactive mode rules with AskUserQuestion pre-load", async () => {
    const content = await readRepoFile(
      "skills/ce-doc-review/SKILL.md"
    )

    // Interactive mode rules section at top: the body must route into the mode
    // reference before anything else and must keep the never-narrate rule; the
    // per-harness tool names and the fallback trigger live in that reference,
    // which is read before any question can fire.
    expect(content).toContain("## Interactive mode rules")
    expect(content).toContain("`references/modes.md`")
    expect(content).toMatch(/fires the tool or falls back loudly/)
    expect(content).toContain("bounded parallelism")
    // The body keeps the condition that a capacity rejection is backpressure;
    // the queueing mechanics live in the dispatch reference read at that step.
    expect(content).toMatch(/backpressure, not reviewer failure/)

    // References loaded lazily via backtick paths for walk-through and bulk-preview
    expect(content).toContain("`references/walkthrough.md`")
    expect(content).toContain("`references/bulk-preview.md`")
  })

  test("the dispatch reference carries the payload table and decision primer", async () => {
    const dispatch = await readRepoFile("skills/ce-doc-review/references/dispatch.md")
    const modes = await readRepoFile("skills/ce-doc-review/references/modes.md")
    const skill = await readRepoFile("skills/ce-doc-review/SKILL.md")

    expect(skill).toContain("`references/dispatch.md`")
    expect(dispatch).toContain("{decision_primer}")
    expect(dispatch).toContain("<prior-decisions>")
    expect(dispatch).toContain("validated upstream premise")
    expect(dispatch).toContain("greenfield")
    expect(dispatch).toContain("design receives all user-facing planning")
    expect(dispatch).toContain("security receives all security-relevant implementation units")

    // Question-tool discovery matches the current list by capability (issue #1522);
    // Claude's ToolSearch select:AskUserQuestion is not the portable path.
    expect(modes).toContain("already in the current tool list")
    expect(modes).toContain("never call a user-facing question tool")
    expect(modes).not.toContain("select:AskUserQuestion")
    expect(modes).toContain("numbered-list fallback")
    expect(dispatch).toContain("active-subagent limit")
    expect(dispatch).toContain("spawn errors as backpressure, not reviewer failure")
    expect(dispatch).toContain("queue the remainder")
  })

  test("document review personas consume semantic provenance", async () => {
    const paths = [
      "skills/ce-doc-review/references/personas/product-lens-reviewer.md",
      "skills/ce-doc-review/references/personas/adversarial-document-reviewer.md",
      "skills/ce-doc-review/references/personas/scope-guardian-reviewer.md",
      "skills/ce-doc-review/references/personas/design-lens-reviewer.md",
      "skills/ce-doc-review/references/personas/security-lens-reviewer.md",
    ]
    for (const pathName of paths) {
      const persona = await readRepoFile(pathName)
      expect(persona, pathName).toContain("product_contract_source:ce-brainstorm")
      expect(persona, pathName).toContain("product_contract_source:ce-plan-bootstrap")
      expect(persona, pathName).toContain("validated upstream premise")
    }
    const primer = await readRepoFile("skills/ce-doc-review/references/decision-primer.md")
    const synthesis = await readRepoFile("skills/ce-doc-review/references/synthesis-and-presentation.md")
    expect(primer).toContain("in `references/dispatch.md`")
    expect(synthesis).not.toContain("see Unit 7")
    expect(synthesis).not.toContain("Unit 7 multi-round memory")
  })

  // Reproduced on Codex (gpt-5.6-sol), 4/4 runs: a plan whose only storage-related
  // content was an internal schema migration activated security-lens, justified as
  // "changes data-store entries ... with deployment-ordering risks". The bare
  // "data handling" trigger matches every plan. security-lens is one of the
  // conditional judgment trio, so a false positive also fires the cross-model peer
  // pass — the over-activation costs real peer spend, not just an extra reviewer.
  test("security-lens is bounded to sensitive data, not any data handling", async () => {
    // Activation now lives in the reference the body mandates before selection.
    const content = await readRepoFile("skills/ce-doc-review/references/persona-selection.md")
    const line = content
      .split("\n")
      .find((l) => l.startsWith("**security-lens**"))
    expect(line, "ce-doc-review must define a security-lens activation line").toBeDefined()

    expect(line).toMatch(/sensitive/i)
    // The negative case is what keeps storage churn from tripping the lens.
    expect(line).toMatch(/schema migration/i)
    expect(line).toMatch(/deployment-ordering risk is a feasibility concern/i)
    // A bare "data handling," enumeration is the unbounded form this replaced.
    expect(line).not.toMatch(/(^|[;,] )data handling,/i)
  })

  // product-lens activated on "solution selection where alternatives plausibly exist",
  // which holds for nearly any fix, so a judgment persona (and, through the trio gate,
  // the cross-model pass) ran on routine bootstrap plans. The leg is now one condition:
  // an unsettled product position; a mechanism choice is not one.
  test("product-lens activates on an unsettled product position, not on plausible alternatives", async () => {
    const content = await readRepoFile("skills/ce-doc-review/references/persona-selection.md")
    const block = sliceSection(content, "**product-lens**", "**design-lens**")
    expect(block).toMatch(/product position/)
    expect(block).toMatch(/no upstream Product Contract settled|origin did not already settle/)
    expect(block).toMatch(/choice among mechanisms .* is an implementation decision, not a product position/)
    expect(block).not.toMatch(/alternatives plausibly exist/)
    expect(block).toMatch(/\*Strategic weight\*/)
  })

  test("keeps security document review on the parent capability tier", async () => {
    const content = await readRepoFile("skills/ce-doc-review/references/dispatch.md")
    const modelTierSection = content.slice(content.indexOf("Model tiering lives here"))
    const securityTierLine = modelTierSection
      .split("\n")
      .find((line) => line.includes("security-lens-reviewer"))

    expect(securityTierLine).toContain("inherit the parent model")
    expect(securityTierLine).not.toContain("mid-tier")
  })

  test("walkthrough and bulk-preview reference files exist with required mechanics", async () => {
    const walkthrough = await readRepoFile(
      "skills/ce-doc-review/references/walkthrough.md"
    )
    const bulkPreview = await readRepoFile(
      "skills/ce-doc-review/references/bulk-preview.md"
    )

    // Routing question distinguishing words present (front-loaded per AGENTS.md Interactive Question Tool Design)
    expect(walkthrough).toContain("Review each finding one by one")
    expect(walkthrough).toContain("Auto-resolve with best judgment")
    expect(walkthrough).toContain("Append findings to the doc's Open Questions section")
    expect(walkthrough).toContain("Report only")

    // Four per-finding options
    expect(walkthrough).toContain("Apply the proposed fix")
    expect(walkthrough).toContain("Defer — append to the doc's Open Questions section")
    expect(walkthrough).toContain("Skip — don't apply, don't append")
    expect(walkthrough).toContain("Auto-resolve with best judgment on the rest")

    // Recommended marker mandatory
    expect(walkthrough).toContain("(recommended)")

    // No advisory variant (advisory is a presentation-layer concept, not a walkthrough option)
    expect(walkthrough).not.toContain("Acknowledge — mark as reviewed")

    // No tracker-detection machinery (ce-doc-review has no external tracker)
    expect(walkthrough).not.toContain("named_sink_available")
    expect(walkthrough).not.toContain("any_sink_available")
    expect(walkthrough).not.toContain("[TRACKER]")

    // Bulk preview has Proceed/Cancel options and the four bucket labels
    expect(bulkPreview).toContain("Proceed")
    expect(bulkPreview).toContain("Cancel")
    expect(bulkPreview).toContain("Applying (N):")
    expect(bulkPreview).toContain("Appending to Open Questions (N):")
    expect(bulkPreview).toContain("Skipping (N):")

    // The preview and question are two ordered user-facing events. The
    // portable contract names the capability, then matches a tool already in
    // the current list — not a closed per-host catalog (issue #1522).
    const previewEvent = bulkPreview.indexOf("Preview event")
    const questionCapability = bulkPreview.indexOf(
      "agent-callable blocking-question capability"
    )
    const listMatch = bulkPreview.indexOf("already in the current tool list")
    expect(previewEvent).toBeGreaterThan(-1)
    expect(questionCapability).toBeGreaterThan(previewEvent)
    expect(listMatch).toBeGreaterThan(questionCapability)
    expect(bulkPreview).not.toContain("select:AskUserQuestion")
    expect(bulkPreview).toContain("user-visible assistant text")
    expect(bulkPreview).toMatch(/(?:thinking|reasoning).*does not count/)
    expect(bulkPreview).toContain("do not invoke the blocking-question capability")

    // No Acknowledge bucket in bulk preview either
    expect(bulkPreview).not.toContain("Acknowledging (N):")
  })

  test("open-questions-defer reference implements append mechanic with failure path", async () => {
    const defer = await readRepoFile(
      "skills/ce-doc-review/references/open-questions-defer.md"
    )

    // Append mechanic steps
    expect(defer).toContain("## Deferred / Open Questions")
    expect(defer).toContain("From YYYY-MM-DD review")
    expect(defer).toContain("regardless of heading syntax")

    // Entry format includes required fields but excludes suggested_fix and evidence
    expect(defer).toContain("{title}")
    expect(defer).toContain("{severity}")
    expect(defer).toContain("{reviewer}")
    expect(defer).toContain("{confidence}")
    expect(defer).toContain("{why_it_matters}")

    // Failure-path sub-question with three options
    expect(defer).toContain("Retry")
    expect(defer).toContain("Record the deferral in the completion report only")
    expect(defer).toContain("Convert this finding to Skip")
    expect(defer).toContain("Record-only is available only when the user explicitly chooses option B")
    expect(defer).toContain("return control without closing or durably appending the cycle")
    expect(defer).toContain("A later invocation reviews the current document bytes afresh")
    expect(defer).not.toContain("default to option B")

    // No tracker-detection logic (this is the in-doc defer path, not tracker-defer)
    expect(defer).not.toContain("named_sink_available")
    expect(defer).not.toContain("[TRACKER]")
  })
})

describe("ce-compound frontmatter schema expansion contract", () => {
  test("problem_type enum includes the four new knowledge-track values", async () => {
    const schema = await readRepoFile(
      "skills/ce-compound/references/schema.yaml"
    )

    // Four new knowledge-track values present in the enum
    expect(schema).toContain("architecture_pattern")
    expect(schema).toContain("design_pattern")
    expect(schema).toContain("tooling_decision")
    expect(schema).toContain("convention")

    // best_practice remains valid as fallback
    expect(schema).toContain("best_practice")
  })

  test("ce-compound-refresh schema stays in sync with canonical ce-compound schema", async () => {
    const canonical = await readRepoFile(
      "skills/ce-compound/references/schema.yaml"
    )
    const refresh = await readRepoFile(
      "skills/ce-compound-refresh/references/schema.yaml"
    )

    // Duplicate schemas must be identical (kept in sync intentionally per AGENTS.md)
    expect(refresh).toEqual(canonical)
  })

  test("yaml-schema.md documents category mappings for the four new values", async () => {
    const mapping = await readRepoFile(
      "skills/ce-compound/references/yaml-schema.md"
    )

    expect(mapping).toContain("architecture_pattern` -> `<root>/solutions/architecture-patterns/")
    expect(mapping).toContain("design_pattern` -> `<root>/solutions/design-patterns/")
    expect(mapping).toContain("tooling_decision` -> `<root>/solutions/tooling-decisions/")
    expect(mapping).toContain("convention` -> `<root>/solutions/conventions/")
  })
})

describe("ce-compound vocabulary is corpus-first, not Rails-specific (issue #1264)", () => {
  const RAILS_VALUES = [
    "rails_model",
    "rails_controller",
    "rails_view",
    "frontend_stimulus",
    "hotwire_turbo",
    "email_processing",
    "brief_system",
    "missing_association",
    "missing_include",
    "thread_violation",
    "rails_version",
  ]

  test("schema.yaml no longer defines origin-repo Rails vocabulary", async () => {
    const schema = await readRepoFile("skills/ce-compound/references/schema.yaml")
    for (const value of RAILS_VALUES) {
      // list items and field keys are definitions; the backward-compat comment may still name them
      expect(schema).not.toMatch(new RegExp(`^\\s+- ${value}$`, "m"))
      expect(schema).not.toMatch(new RegExp(`^\\s+${value}:`, "m"))
    }
  })

  test("yaml-schema.md no longer defines origin-repo Rails vocabulary", async () => {
    const mapping = await readRepoFile("skills/ce-compound/references/yaml-schema.md")
    for (const value of RAILS_VALUES) {
      // definitions are field bullets and "One of ..." value lists; the backward-compat note may still name them
      expect(mapping).not.toContain("**" + value + "**")
      expect(mapping).not.toMatch(new RegExp("One of[^\\n]*`" + value + "`"))
    }
  })

  test("schema.yaml treats component and root_cause as open vocabulary with suggested defaults", async () => {
    const schema = await readRepoFile("skills/ce-compound/references/schema.yaml")
    // problem_type stays a closed enum because it drives track selection
    expect(schema).toMatch(/problem_type:\n\s+type: enum/)
    // component / root_cause are strings with suggestions, not closed enums
    expect(schema).toMatch(/component:\n\s+type: string\n\s+suggested_values:/)
    expect(schema).toMatch(/root_cause:\n\s+type: string\n\s+suggested_values:/)
    // the corpus-first rule is a validation rule, not a comment
    expect(schema).toMatch(/validation_rules:[\s\S]*existing docs/)
  })

  test("the classifier samples existing docs before falling back to schema defaults", async () => {
    // Both classification paths moved into the references the body names at
    // their step; the corpus-first rule is asserted where each one now lives.
    const research = await readRepoFile("skills/ce-compound/references/research.md")
    const contextAnalyzer = sliceSection(research, "#### 1. **Context Analyzer**", "#### 2. **Solution Extractor**")
    expect(contextAnalyzer).toMatch(/existing docs .*<root>\/solutions\//)
    expect(contextAnalyzer).toMatch(/directory/)
    // lightweight mode classifies inline and must carry the same rule
    const lightweight = await readRepoFile("skills/ce-compound/references/lightweight.md")
    expect(lightweight).toMatch(/existing docs/)
  })

  test("ce-compound-refresh replace flow keeps the old learning's component/root_cause", async () => {
    const flows = await readRepoFile("skills/ce-compound-refresh/references/per-action-flows.md")
    const replaceFlow = sliceSection(flows, "## Replace Flow", "3. **Validate parser-safety")
    expect(replaceFlow).toMatch(/corpus-first rule in `references\/yaml-schema\.md`/)
    expect(replaceFlow).toMatch(/counting the old learning as one of the corpus's docs/)
  })

  test("yaml-schema.md category mapping defers to an existing directory taxonomy", async () => {
    const mapping = await readRepoFile("skills/ce-compound/references/yaml-schema.md")
    const section = sliceSection(mapping, "## Category Mapping", "## Validation Rules")
    expect(section).toMatch(/existing director/)
  })
})

describe("ce-compound Phase 1 artifact contract", () => {
  // Regression guard for issue #956: Phase 1 subagents that returned long-form
  // prose only as their inline Agent response failed silently when the harness
  // collapsed the return to an executive summary. The fix mirrors ce-code-review's
  // proven /tmp run-artifact pattern: subagents write full output to disk and the
  // orchestrator Reads it back with the inline return as a fallback.
  // Phase 1 and Phase 2 moved into references/research.md and references/assembly.md;
  // the #956 artifact contract is asserted in the files that now own it.
  test("generates a run id and run dir before dispatching Phase 1 subagents", async () => {
    const content = await readRepoFile("skills/ce-compound/references/research.md")

    // A run identifier scopes the per-subagent artifact files
    expect(content).toContain("RUN_ID")
    // Run dir under the validated owner-private scratch namespace
    expect(content).toContain('SCRATCH_ROOT="/tmp/compound-engineering-$(id -u)"')
    expect(content).toContain('RUN_DIR="$SCRATCH_ROOT/ce-compound/$RUN_ID"')
    expect(content).toContain('(umask 077; mkdir -p "$RUN_DIR")')
  })

  test("Phase 1 subagents write full output to the run-artifact path", async () => {
    const content = await readRepoFile("skills/ce-compound/references/research.md")

    const phase1 = content.slice(content.indexOf("### Phase 1: Research"))

    // Subagents are instructed to write their full structured output to the run dir
    expect(phase1).toContain("{run_dir}")
    // ...and return a compact confirmation containing the artifact path
    expect(phase1.toLowerCase()).toContain("artifact path")
    // Inline return is required whenever the write did not succeed (not only when
    // {run_id} is missing) so Phase 2's fallback always has content to read.
    expect(phase1.toLowerCase()).toContain("write did not succeed")
    expect(phase1.toLowerCase()).toContain("the write itself failed")
  })

  test("Phase 2 assembly reads artifacts with inline-return fallback", async () => {
    const content = await readRepoFile("skills/ce-compound/references/assembly.md")

    const phase2 = content.slice(
      content.indexOf("### Phase 2: Assembly & Write"),
      content.indexOf("### Phase 2.4: Vocabulary Capture"),
    )

    // Orchestrator reads the per-subagent artifact files
    expect(phase2).toContain("{run_dir}")
    // Inline return is the documented fallback when the artifact is absent
    expect(phase2.toLowerCase()).toContain("fall back")
  })

  test("no longer imposes an absolute no-write rule on Phase 1 subagents", async () => {
    const content = (await readRepoFile("skills/ce-compound/SKILL.md")) +
      (await readRepoFile("skills/ce-compound/references/research.md"))

    // The brittle absolute prohibition is gone — only product-file writes are reserved
    // to the orchestrator; scratch artifacts under /tmp are now expected.
    expect(content).not.toContain(
      "They must NOT use Write, Edit, or create any files.",
    )
    expect(content).not.toContain(
      "Subagents return text data; orchestrator writes one final file",
    )
  })
})

describe("concept-teaching seam parity (ce-commit-push-pr <-> lfg)", () => {
  // lfg echoes the `New concepts:` trailer ce-commit-push-pr prints after the PR URL.
  // The two SKILL.md files are edited independently, so these assertions cross-check
  // that both ends name the same trailer format and that the callsite hardcodes the
  // non-interactive mode (a drift on either end fails here, not in production runs).
  test("lfg hardcodes mode:pipeline at the callsite and echoes the trailer", async () => {
    const skill = await readRepoFile("skills/ce-commit-push-pr/references/apply-and-handoff.md")
    const lfg = await readRepoFile("skills/lfg/SKILL.md")

    // Both ends name the same trailer format (ce-commit-push-pr prints it from the
    // apply reference its Step 5 mandates).
    expect(skill).toContain("New concepts:")
    // The trailer is consumed in the shipping tail lfg's step 8 reads first.
    expect(await readRepoFile("skills/lfg/references/shipping-tail.md")).toContain("New concepts:")

    // The callsite passes the mode explicitly rather than relying on defaults
    expect(lfg).toContain("invoke the `ce-commit-push-pr` skill with `mode:pipeline branding:on`")

    // The pre-DONE report names the concept and renders each user-runnable handoff
    // for the active host rather than hardcoding one harness's syntax. That report
    // moved into the reference lfg's step 10 names as a required read before it
    // prints anything, so the rendering contract is asserted there.
    const closeOut = await readRepoFile("skills/lfg/references/shipping-tail.md")
    expect(closeOut).toContain("New concept introduced:")
    expect(closeOut).toContain("run <rendered ce-explain invocation> to go deeper")
    expect(closeOut).toContain("run <rendered ce-babysit-pr invocation> to watch it through review to merge")
    for (const target of ["ce-explain <name>", "ce-babysit-pr <pr-url>"]) {
      expect(closeOut).toContain(`$${target}`)
      expect(closeOut).toContain(`/${target}`)
    }
    expect(closeOut).toMatch(/default to `\/ce-explain <name>`[\s\S]{0,360}Codex[\s\S]{0,220}output one form only/i)

    // The callee documents the mode the caller passes
    expect(skill).toContain("mode:pipeline")
  })
})

describe("explicit Compound Engineering branding provenance", () => {
  test("CE-owned shipping callers pass branding:on", async () => {
    const shipping = await readRepoFile("skills/ce-work/references/shipping-workflow.md")
    const lfg = await readRepoFile("skills/lfg/SKILL.md")
    const debug = await readRepoFile("skills/ce-debug/SKILL.md")
    const debugHandoff = await readRepoFile("skills/ce-debug/references/post-fix-handoff.md")

    expect(shipping).toContain("Load the `ce-commit-push-pr` skill with `branding:on`")
    expect(lfg).toContain("ce-commit-push-pr` skill with `mode:pipeline branding:on`")
    // The shipping invocation must stay in the always-loaded body, not the reference —
    // see the Phase 4 routing test below.
    expect(debug).toContain("invoke the `ce-commit-push-pr` skill with `branding:on`.")
    expect(debug).not.toContain("`/ce-commit-push-pr branding:on`")
    expect(debugHandoff).not.toContain("`/ce-commit-push-pr branding:on`")
  })
})

describe("learnings-researcher local prompt domain-agnostic contract", () => {
  test("local prompt frames as domain-agnostic not bug-focused", async () => {
    const agent = await readRepoFile(
      "skills/ce-plan/references/agents/learnings-researcher.md"
    )

    // Domain-agnostic identity framing
    expect(agent).toContain("domain-agnostic institutional knowledge researcher")

    // Multiple learning shapes named as first-class
    expect(agent).toContain("Architecture patterns")
    expect(agent).toContain("Design patterns")
    expect(agent).toContain("Tooling decisions")
    expect(agent).toContain("Conventions")

    // Structured <work-context> input accepted
    expect(agent).toContain("<work-context>")
    expect(agent).toContain("Activity:")
    expect(agent).toContain("Concepts:")
    expect(agent).toContain("Decisions:")
    expect(agent).toContain("Domains:")

    // Dynamic subdirectory probe replaces hardcoded category table
    expect(agent).toContain("Probe")
    expect(agent).toContain("discover which subdirectories actually exist")

    // Critical-patterns.md read is conditional, not assumed
    expect(agent).toMatch(/critical-patterns.md.*exists/i)

    // Integration Points list no longer includes ce-doc-review (agent is ce-plan-owned)
    const integration = agent.substring(agent.indexOf("Integration Points"))
    expect(integration).not.toContain("ce-doc-review")
  })
})

type ReceiptHelperResult = {
  status: number
  stdout: string
  stderr: string
}

const RECEIPT_HELPER = path.join(
  process.cwd(),
  "skills/ce-code-review/scripts/review-receipt.mjs",
)
const SHA40_A = "a".repeat(40)
const SHA40_B = "b".repeat(40)
const DIGEST64 = "c".repeat(64)

function receiptCrossModel(status = "not_started"): Record<string, unknown> {
  if (status === "not_started") return { status, terminal_reason: "not selected" }
  const core = {
    status,
    terminal_reason: status === "complete" ? null : "hard_timeout",
    base_sha: SHA40_A,
    head_sha: SHA40_B,
    branch: "feature/receipt",
    full_change_digest: DIGEST64,
    hard_budget_secs: 1200,
    route: "claude",
    target: "claude",
    harness: "claude",
    host_serving_family: "codex",
    serving_family: status === "complete" ? "claude" : "unknown",
    model_requested: "claude-opus-5",
    model_actual: status === "complete" ? "claude-opus-5-20260801" : "unverified",
    effort_requested: "high",
    effort_actual: "unverified",
    receipt_supported: true,
    producer_job_id: "job-123",
    independence_verified: status === "complete",
    manifest_accounting: { directly_investigated: ["src/review.ts"], insufficient_evidence: [] },
  }
  const failed = status !== "complete"
  return { ...core, attempts: [{ reviewer: "adversarial-claude", outcome: failed ? "failed" : "completed", lifecycle: "started", ...core }], accepted_attempt: failed ? null : 1, accepted_reviewer: failed ? "adversarial-reviewer" : "adversarial-claude" }
}

function receiptFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const receiptDefaults = {
    base_sha: SHA40_A,
    head_sha: SHA40_B,
    branch: "feature/receipt",
    selected_reviewers: ["correctness-reviewer"],
    required_reviewers: ["correctness-reviewer"],
    completed_reviewers: ["correctness-reviewer"],
    failed_reviewers: [],
    terminal_status: "complete",
    full_change_digest: DIGEST64,
    cross_model: receiptCrossModel(),
  }
  const receipt = {
    ...receiptDefaults,
    ...((overrides.review_receipt as Record<string, unknown> | undefined) ?? {}),
  }
  const { review_receipt: _receiptOverride, reviewers, scope: scopeOverride, ...topLevelOverrides } = overrides
  const selected = receipt.selected_reviewers as string[]

  return {
    status: "complete",
    verdict: "Ready to merge",
    scope: {
      base: "pr:123",
      branch: "feature/receipt",
      head_sha: SHA40_B,
      pr_url: "https://github.com/example/repo/pull/123",
      files_changed: 2,
      changed_paths: ["src/review.ts", "tests/review.test.ts"],
      full_change_digest: DIGEST64,
      ...((scopeOverride as Record<string, unknown> | undefined) ?? {}),
    },
    intent: "Harden review receipt evidence.",
    intent_confidence: "explicit",
    reviewers: reviewers ?? selected.map((identity) => identity === "correctness-reviewer" ? "correctness" : identity),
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
    coverage: { cross_model: receiptCrossModel() },
    artifact_path: "/tmp/review-run",
    run_id: "receipt-fixture",
    ...topLevelOverrides,
    review_receipt: receipt,
  }
}

function canonicalReceipt(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalReceipt)
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, canonicalReceipt((value as Record<string, unknown>)[key])]),
    )
  }
  return value
}

function runReceiptHelper(payload: unknown): ReceiptHelperResult {
  const proc = Bun.spawnSync([process.execPath, RECEIPT_HELPER], {
    stdin: new TextEncoder().encode(JSON.stringify(payload)),
    stdout: "pipe",
    stderr: "pipe",
  })
  return {
    status: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  }
}

function receiptFinding(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    "#": 1,
    title: "Actionable defect",
    severity: "P1",
    file: "src/review.ts",
    line: 12,
    confidence: 100,
    autofix_class: "gated_auto",
    owner: "downstream-resolver",
    requires_verification: true,
    pre_existing: false,
    suggested_fix: "Correct the defect.",
    first_evidence: "src/review.ts:12 -- broken()",
    why_it_matters: "The defect affects runtime behavior.",
    evidence: ["src/review.ts:12 -- broken()"],
    reviewers: ["correctness"],
    independent_reviewers: ["correctness"],
    ...overrides,
  }
}

function runReceiptHelperArgs(args: string[]): ReceiptHelperResult {
  const proc = Bun.spawnSync([process.execPath, RECEIPT_HELPER, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  })
  return {
    status: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  }
}

function gitCommand(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  })
  const stderr = proc.stderr.toString()
  expect(proc.exitCode, stderr).toBe(0)
  return proc.stdout.toString().trim()
}

async function commitFile(repo: string, file: string, contents: string, message: string): Promise<string> {
  await writeFile(path.join(repo, file), contents)
  gitCommand(repo, "add", file)
  gitCommand(repo, "commit", "-m", message)
  return gitCommand(repo, "rev-parse", "HEAD")
}

describe("ce-code-review receipt helper", () => {
  test("emits one canonical JSON line for complete coverage", () => {
    const payload = receiptFixture()
    const result = runReceiptHelper(payload)

    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout.endsWith("\n")).toBe(true)
    expect(result.stdout.trim().split("\n")).toHaveLength(1)
    expect(JSON.parse(result.stdout)).toEqual(payload)
    expect(result.stdout).toBe(`${JSON.stringify(canonicalReceipt(payload))}\n`)
  })

  test("atomically writes the exact emitted canonical bytes with argv input and output", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "review-receipt-io-"))
    const input = path.join(root, "input.json")
    const output = path.join(root, "review.json")
    const payload = receiptFixture()

    try {
      await writeFile(input, JSON.stringify(payload))
      const result = runReceiptHelperArgs(["--input", input, "--output", output])

      expect(result.status, result.stderr).toBe(0)
      const outputBytes = await readFile(output)
      expect(outputBytes.equals(Buffer.from(result.stdout))).toBe(true)
      expect(result.stdout).toBe(`${JSON.stringify(canonicalReceipt(payload))}\n`)
      expect((await stat(output)).mode & 0o777).toBe(0o600)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("rejects symlink input paths", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "review-receipt-input-link-"))
    const source = path.join(root, "source.json")
    const input = path.join(root, "input.json")
    const output = path.join(root, "review.json")

    try {
      await writeFile(source, JSON.stringify(receiptFixture()))
      await symlink(source, input)
      const result = runReceiptHelperArgs(["--input", input, "--output", output])

      expect(result.status).not.toBe(0)
      expect(result.stderr).toMatch(/input[\s\S]*symlink/i)
      expect(await lstat(output).catch(() => null)).toBeNull()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("rejects symlink output paths without changing their targets", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "review-receipt-output-link-"))
    const input = path.join(root, "input.json")
    const target = path.join(root, "target.json")
    const output = path.join(root, "review.json")

    try {
      await writeFile(input, JSON.stringify(receiptFixture()))
      await writeFile(target, "unchanged\n")
      await symlink(target, output)
      const result = runReceiptHelperArgs(["--input", input, "--output", output])

      expect(result.status).not.toBe(0)
      expect(result.stderr).toMatch(/output[\s\S]*symlink/i)
      expect(await readFile(target, "utf8")).toBe("unchanged\n")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("keeps complete status when only an optional peer failed", () => {
    const incomplete = receiptCrossModel("incomplete")
    incomplete.manifest_accounting = { directly_investigated: [], insufficient_evidence: [] }
    incomplete.attempts[0].manifest_accounting = incomplete.manifest_accounting
    const payload = receiptFixture({
      reviewers: ["correctness", "adversarial"],
      coverage: { cross_model: incomplete },
      review_receipt: {
        base_sha: SHA40_A,
        head_sha: SHA40_B,
        branch: "feature/receipt",
        selected_reviewers: ["correctness-reviewer", "adversarial-reviewer"],
        required_reviewers: ["correctness-reviewer", "adversarial-reviewer"],
        completed_reviewers: ["correctness-reviewer", "adversarial-reviewer"],
        failed_reviewers: [],
        terminal_status: "complete",
        cross_model: incomplete,
      },
    })
    const result = runReceiptHelper(payload)

    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual(payload)
  })

  test("rejects a selected optional reviewer without a terminal outcome", () => {
    const result = runReceiptHelper(receiptFixture({
      review_receipt: {
        base_sha: SHA40_A,
        head_sha: SHA40_B,
        branch: "feature/receipt",
        selected_reviewers: ["correctness-reviewer", "adversarial-openai"],
        required_reviewers: ["correctness-reviewer"],
        completed_reviewers: ["correctness-reviewer"],
        failed_reviewers: [],
        terminal_status: "complete",
      },
    }))

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("selected reviewer adversarial-openai has no terminal outcome")
  })

  test("rejects a reviewer recorded as both completed and failed", () => {
    const result = runReceiptHelper(receiptFixture({
      review_receipt: {
        base_sha: SHA40_A,
        head_sha: SHA40_B,
        branch: "feature/receipt",
        selected_reviewers: ["correctness-reviewer"],
        required_reviewers: ["correctness-reviewer"],
        completed_reviewers: ["correctness-reviewer"],
        failed_reviewers: [
          { reviewer: "correctness-reviewer", reason: "late malformed result", required: true },
        ],
        terminal_status: "complete",
      },
    }))

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("cannot be both completed and failed")
  })
  test("rejects scope head and branch identities that disagree with the receipt", () => {
    const headMismatch = runReceiptHelper(receiptFixture({ scope: {
      base: "pr:123", branch: "feature/receipt", head_sha: SHA40_A,
      pr_url: "https://github.com/example/repo/pull/123", files_changed: 2,
      changed_paths: ["src/review.ts", "tests/review.test.ts"],
      full_change_digest: DIGEST64,
    } }))
    expect(headMismatch.status).not.toBe(0)
    expect(headMismatch.stderr).toContain("scope.head_sha must agree")

    const branchMismatch = runReceiptHelper(receiptFixture({ scope: {
      base: "pr:123", branch: "feature/other", head_sha: SHA40_B,
      pr_url: "https://github.com/example/repo/pull/123", files_changed: 2,
      changed_paths: ["src/review.ts", "tests/review.test.ts"],
      full_change_digest: DIGEST64,
    } }))
    expect(branchMismatch.status).not.toBe(0)
    expect(branchMismatch.stderr).toContain("scope.branch must agree")
  })

  test("rejects failed reviewer requiredness that disagrees with required_reviewers", () => {
    const result = runReceiptHelper(receiptFixture({
      review_receipt: {
        base_sha: SHA40_A,
        head_sha: SHA40_B,
        branch: "feature/receipt",
        selected_reviewers: ["correctness-reviewer", "testing-reviewer"],
        required_reviewers: ["correctness-reviewer", "testing-reviewer"],
        completed_reviewers: ["correctness-reviewer"],
        failed_reviewers: [{ reviewer: "testing-reviewer", reason: "malformed return", required: false }],
        terminal_status: "complete",
      },
      reviewers: ["correctness", "testing"],
    }))
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("required flag disagrees with required_reviewers")
  })


  test("rejects an unselected completed reviewer", () => {
    const result = runReceiptHelper(receiptFixture({
      review_receipt: {
        base_sha: SHA40_A,
        head_sha: SHA40_B,
        branch: "feature/receipt",
        selected_reviewers: ["correctness-reviewer"],
        required_reviewers: ["correctness-reviewer"],
        completed_reviewers: ["correctness-reviewer", "testing-reviewer"],
        failed_reviewers: [],
        terminal_status: "complete",
      },
    }))

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("completed reviewer testing-reviewer is not selected")
  })

  test("rejects an unselected failed reviewer", () => {
    const result = runReceiptHelper(receiptFixture({
      review_receipt: {
        base_sha: SHA40_A,
        head_sha: SHA40_B,
        branch: "feature/receipt",
        selected_reviewers: ["correctness-reviewer"],
        required_reviewers: ["correctness-reviewer"],
        completed_reviewers: ["correctness-reviewer"],
        failed_reviewers: [
          { reviewer: "testing-reviewer", reason: "unexpected result", required: false },
        ],
        terminal_status: "complete",
      },
    }))

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("failed reviewer testing-reviewer is not selected")
  })

  test("rejects a missing required reviewer completion", () => {
    const result = runReceiptHelper(receiptFixture({
      review_receipt: {
        base_sha: SHA40_A,
        head_sha: SHA40_B,
        branch: "feature/receipt",
        selected_reviewers: ["correctness-reviewer", "testing-reviewer"],
        required_reviewers: ["correctness-reviewer", "testing-reviewer"],
        completed_reviewers: ["correctness-reviewer"],
        failed_reviewers: [],
        terminal_status: "complete",
      },
    }))

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("required reviewer")
  })

  test("rejects complete status when a required reviewer failed", () => {
    const result = runReceiptHelper(receiptFixture({
      review_receipt: {
        base_sha: SHA40_A,
        head_sha: SHA40_B,
        branch: "feature/receipt",
        selected_reviewers: ["correctness-reviewer"],
        required_reviewers: ["correctness-reviewer"],
        completed_reviewers: [],
        failed_reviewers: [
          { reviewer: "correctness-reviewer", reason: "malformed output", required: true },
        ],
        terminal_status: "complete",
      },
    }))

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("failed required reviewer")
  })

  test("rejects complete status when no reviewer produced a usable return", () => {
    const result = runReceiptHelper(receiptFixture({
      review_receipt: {
        base_sha: SHA40_A,
        head_sha: SHA40_B,
        branch: "feature/receipt",
        selected_reviewers: ["adversarial-openai"],
        required_reviewers: [],
        completed_reviewers: [],
        failed_reviewers: [
          { reviewer: "adversarial-openai", reason: "peer unavailable", required: false },
        ],
        terminal_status: "complete",
      },
    }))

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("correctness-reviewer")
  })

  test("rejects degraded status without a required coverage gap", () => {
    const incomplete = receiptCrossModel("incomplete")
    incomplete.manifest_accounting = { directly_investigated: [], insufficient_evidence: [] }
    incomplete.attempts[0].manifest_accounting = incomplete.manifest_accounting
    const result = runReceiptHelper(receiptFixture({
      status: "degraded",
      reviewers: ["correctness", "adversarial"],
      coverage: { cross_model: incomplete },
      review_receipt: {
        base_sha: SHA40_A,
        head_sha: SHA40_B,
        branch: "feature/receipt",
        selected_reviewers: ["correctness-reviewer", "adversarial-reviewer"],
        required_reviewers: ["correctness-reviewer", "adversarial-reviewer"],
        completed_reviewers: ["correctness-reviewer", "adversarial-reviewer"],
        failed_reviewers: [],
        terminal_status: "degraded",
        cross_model: incomplete,
      },
    }))

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("degraded receipt")
  })

  test("accepts degraded status with a usable return and required coverage gap", () => {
    const payload = receiptFixture({
      status: "degraded",
      review_receipt: {
        base_sha: SHA40_A,
        head_sha: SHA40_B,
        branch: "feature/receipt",
        selected_reviewers: ["correctness-reviewer", "testing-reviewer"],
        required_reviewers: ["correctness-reviewer", "testing-reviewer"],
        completed_reviewers: ["correctness-reviewer"],
        failed_reviewers: [
          { reviewer: "testing-reviewer", reason: "malformed output", required: true },
        ],
        terminal_status: "degraded",
      },
    })
    const result = runReceiptHelper(payload)

    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual(payload)
  })

  test("rejects degraded status when no reviewer produced a usable return", () => {
    const result = runReceiptHelper(receiptFixture({
      status: "degraded",
      review_receipt: {
        base_sha: SHA40_A,
        head_sha: SHA40_B,
        branch: "feature/receipt",
        selected_reviewers: ["correctness-reviewer", "testing-reviewer"],
        required_reviewers: ["correctness-reviewer", "testing-reviewer"],
        completed_reviewers: [],
        failed_reviewers: [
          { reviewer: "correctness-reviewer", reason: "timed out", required: true },
          { reviewer: "testing-reviewer", reason: "malformed output", required: true },
        ],
        terminal_status: "degraded",
      },
    }))

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("no usable completed reviewer return")
  })

  test("accepts a full failed payload when every dispatched reviewer failed", () => {
    const incomplete = receiptCrossModel("incomplete")
    incomplete.manifest_accounting = { directly_investigated: [], insufficient_evidence: [] }
    incomplete.attempts[0].manifest_accounting = incomplete.manifest_accounting
    const payload = receiptFixture({
      status: "failed",
      verdict: "Not ready",
      reviewers: ["correctness", "adversarial"],
      coverage: { cross_model: incomplete },
      review_receipt: {
        base_sha: SHA40_A,
        head_sha: SHA40_B,
        branch: "feature/receipt",
        selected_reviewers: ["correctness-reviewer", "adversarial-reviewer"],
        required_reviewers: ["correctness-reviewer", "adversarial-reviewer"],
        completed_reviewers: [],
        failed_reviewers: [
          { reviewer: "correctness-reviewer", reason: "timed out", required: true },
          { reviewer: "adversarial-reviewer", reason: "malformed", required: true },
        ],
        terminal_status: "failed",
        cross_model: incomplete,
      },
    })
    const result = runReceiptHelper(payload)

    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual(payload)
  })

  test("rejects failed status when a usable reviewer return exists", () => {
    const result = runReceiptHelper(receiptFixture({
      status: "failed",
      verdict: "Not ready",
      review_receipt: {
        base_sha: SHA40_A,
        head_sha: SHA40_B,
        branch: "feature/receipt",
        selected_reviewers: ["correctness-reviewer", "testing-reviewer"],
        required_reviewers: ["correctness-reviewer", "testing-reviewer"],
        completed_reviewers: ["correctness-reviewer"],
        failed_reviewers: [
          { reviewer: "testing-reviewer", reason: "malformed output", required: true },
        ],
        terminal_status: "failed",
      },
    }))

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("failed status requires no usable completed reviewer returns")
  })


  test("rejects top-level and receipt status mismatch", () => {
    const result = runReceiptHelper(receiptFixture({
      status: "degraded",
    }))

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("status")
  })

  test("rejects non-concrete receipt SHAs", () => {
    const result = runReceiptHelper(receiptFixture({
      review_receipt: {
        base_sha: "pr:123",
        head_sha: SHA40_B,
        branch: "feature/receipt",
        selected_reviewers: ["correctness-reviewer"],
        required_reviewers: ["correctness-reviewer"],
        completed_reviewers: ["correctness-reviewer"],
        failed_reviewers: [],
        terminal_status: "complete",
      },
    }))

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("base_sha")
  })

  test("accepts remote scope identity with a 64-character concrete SHA", () => {
    const sha64 = "c".repeat(64)
    const payload = receiptFixture({
      scope: {
        base: "pr:321",
        branch: "fork-owner:feature/remote",
        head_sha: sha64,
        pr_url: "https://github.com/example/repo/pull/321",
        files_changed: 4,
        changed_paths: ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"],
        full_change_digest: DIGEST64,
      },
      review_receipt: {
        base_sha: "d".repeat(64),
        head_sha: sha64,
        branch: "fork-owner:feature/remote",
        selected_reviewers: ["correctness-reviewer"],
        required_reviewers: ["correctness-reviewer"],
        completed_reviewers: ["correctness-reviewer"],
        failed_reviewers: [],
        terminal_status: "complete",
        full_change_digest: DIGEST64,
        cross_model: receiptCrossModel(),
      },
    })
    const result = runReceiptHelper(payload)

    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual(payload)
  })
  test("rejects truncated canonical envelopes and noncanonical verdicts", () => {
    const missingFields = [
      "verdict", "scope", "intent", "intent_confidence", "reviewers", "findings",
      "actionable_findings", "triage_groups", "pre_existing_findings",
      "requirements_completeness", "learnings", "agent_native_gaps", "deployment_notes",
      "residual_risks", "testing_gaps", "coverage", "artifact_path", "run_id", "review_receipt",
    ]

    for (const field of missingFields) {
      const payload = receiptFixture()
      delete payload[field]
      expect(runReceiptHelper(payload).status, field).not.toBe(0)
    }
    for (const field of ["base", "branch", "head_sha", "pr_url", "files_changed", "changed_paths"]) {
      const payload = receiptFixture()
      delete (payload.scope as Record<string, unknown>)[field]
      expect(runReceiptHelper(payload).status, `scope.${field}`).not.toBe(0)
    }
    expect(runReceiptHelper(receiptFixture({ verdict: "Looks good" })).status).not.toBe(0)
  })

  test("requires nonempty canonical core coverage and explicit top-level identity materialization", () => {
    const emptyRoster = receiptFixture({
      status: "failed",
      verdict: "Not ready",
      reviewers: [],
      review_receipt: {
        base_sha: SHA40_A, head_sha: SHA40_B, branch: "feature/receipt",
        selected_reviewers: [], required_reviewers: [], completed_reviewers: [],
        failed_reviewers: [], terminal_status: "failed",
      },
    })
    expect(runReceiptHelper(emptyRoster).status).not.toBe(0)

    const coreless = receiptFixture({
      reviewers: ["testing"],
      review_receipt: {
        base_sha: SHA40_A, head_sha: SHA40_B, branch: "feature/receipt",
        selected_reviewers: ["testing-reviewer"], required_reviewers: ["testing-reviewer"],
        completed_reviewers: ["testing-reviewer"], failed_reviewers: [], terminal_status: "complete",
      },
    })
    expect(runReceiptHelper(coreless).status).not.toBe(0)
    expect(runReceiptHelper(receiptFixture({ reviewers: ["correctness"] })).status).toBe(0)
    expect(runReceiptHelper(receiptFixture({ reviewers: ["security"] })).status).not.toBe(0)
    expect(runReceiptHelper(receiptFixture({ reviewers: ["correctness-v2"] })).status).not.toBe(0)
  })

  test("rejects suppressed findings and confidence-ineligible actionable findings", () => {
    for (const confidence of [0, 25]) {
      expect(runReceiptHelper(receiptFixture({
        findings: [receiptFinding({ confidence })],
      })).status, `full finding confidence ${confidence}`).not.toBe(0)
    }

    const moderate = receiptFinding({ confidence: 50 })
    expect(runReceiptHelper(receiptFixture({
      verdict: "Ready with fixes", findings: [moderate], actionable_findings: [moderate],
    })).status).not.toBe(0)

    const urgentModerate = receiptFinding({ severity: "P0", confidence: 50 })
    expect(runReceiptHelper(receiptFixture({
      verdict: "Ready with fixes", findings: [urgentModerate], actionable_findings: [urgentModerate],
    })).status).toBe(0)
  })
  test("requires high-confidence first evidence to quote evidence[0]", () => {
    const mismatched = receiptFinding({ first_evidence: "src/review.ts:99 -- unrelated()" })
    expect(runReceiptHelper(receiptFixture({ findings: [mismatched] })).status).not.toBe(0)
    const urgentModerate = receiptFinding({ severity: "P0", confidence: 50, first_evidence: undefined })
    expect(runReceiptHelper(receiptFixture({ verdict: "Ready with fixes", findings: [urgentModerate], actionable_findings: [urgentModerate] })).status).toBe(0)
  })


  test("rejects malformed full findings, duplicate ids, and non-exact actionable projections", () => {
    const requiredFields = [
      "#", "title", "severity", "file", "line", "confidence", "autofix_class", "owner",
      "requires_verification", "pre_existing", "suggested_fix", "first_evidence",
      "why_it_matters", "evidence", "reviewers", "independent_reviewers",
    ]
    for (const field of requiredFields) {
      const malformed = receiptFinding()
      delete malformed[field]
      expect(runReceiptHelper(receiptFixture({ findings: [malformed] })).status, field).not.toBe(0)
    }

    const first = receiptFinding()
    const duplicate = receiptFinding({ title: "Duplicate id" })
    expect(runReceiptHelper(receiptFixture({ findings: [first, duplicate], actionable_findings: [first, duplicate] })).status).not.toBe(0)

    const altered = receiptFinding({ suggested_fix: "Different fix." })
    expect(runReceiptHelper(receiptFixture({ verdict: "Ready with fixes", findings: [first], actionable_findings: [altered] })).status).not.toBe(0)

    expect(runReceiptHelper(receiptFixture({ verdict: "Ready with fixes", findings: [first], actionable_findings: [] })).status).not.toBe(0)
  })
})

describe("ce-code-review pr-remote merge-base evidence", () => {
  test("immutable PR endpoint fetches produce the fork merge base, not the advanced base tip", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ce-pr-remote-base-"))
    const origin = path.join(root, "origin.git")
    const seed = path.join(root, "seed")
    const review = path.join(root, "review")

    try {
      gitCommand(root, "init", "--bare", origin)
      gitCommand(root, "init", "-b", "main", seed)
      gitCommand(seed, "config", "user.email", "review-contract@example.com")
      gitCommand(seed, "config", "user.name", "Review Contract")

      const forkMergeBase = await commitFile(seed, "shared.txt", "shared\n", "shared base")
      gitCommand(seed, "switch", "-c", "feature")
      const headRefOid = await commitFile(seed, "feature.txt", "feature\n", "feature change")
      gitCommand(seed, "switch", "main")
      const baseRefOid = await commitFile(seed, "base.txt", "advanced\n", "advance base branch")
      gitCommand(seed, "remote", "add", "origin", origin)
      gitCommand(seed, "push", "origin", "main", "feature")

      gitCommand(root, "init", review)
      gitCommand(review, "remote", "add", "origin", origin)
      const privateBaseRef = "refs/review/pr-17-base-oid"
      const privateHeadRef = "refs/review/pr-17-head-oid"
      gitCommand(
        review,
        "fetch",
        "--no-tags",
        "origin",
        `+${baseRefOid}:${privateBaseRef}`,
        `+${headRefOid}:${privateHeadRef}`,
      )

      expect(gitCommand(review, "rev-parse", `${privateBaseRef}^{commit}`)).toBe(baseRefOid)
      expect(gitCommand(review, "rev-parse", `${privateHeadRef}^{commit}`)).toBe(headRefOid)
      const reviewedMergeBase = gitCommand(review, "merge-base", privateBaseRef, privateHeadRef)
      expect(reviewedMergeBase).toBe(forkMergeBase)
      expect(reviewedMergeBase).not.toBe(baseRefOid)
      const receiptResult = runReceiptHelper(receiptFixture({
        scope: {
          base: "pr:17",
          branch: "feature",
          head_sha: headRefOid,
          pr_url: "https://github.com/example/repo/pull/17",
          files_changed: 1,
          changed_paths: ["src/review.ts"],
        },
        review_receipt: {
          base_sha: reviewedMergeBase,
          head_sha: headRefOid,
          branch: "feature",
          selected_reviewers: ["correctness-reviewer"],
          required_reviewers: ["correctness-reviewer"],
          completed_reviewers: ["correctness-reviewer"],
          failed_reviewers: [],
          terminal_status: "complete",
        },
      }))
      expect(receiptResult.status, receiptResult.stderr).toBe(0)
      expect(JSON.parse(receiptResult.stdout).review_receipt.base_sha).toBe(forkMergeBase)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  test("cross-model initial dispatch preserves compatible overrides and manifest identity", async () => {
    const contract = await readRepoFile("skills/ce-code-review/references/cross-model-review.md")
    expect((contract.match(/CROSS_MODEL_MODEL_OVERRIDE_TARGET=/g) ?? []).length).toBeGreaterThanOrEqual(2)
    expect((contract.match(/CROSS_MODEL_MODEL_OVERRIDE=/g) ?? []).length).toBeGreaterThanOrEqual(2)
    expect((contract.match(/CROSS_MODEL_EFFORT_OVERRIDE_TARGET="<preferred-effort-target-or-empty>"/g) ?? []).length).toBe(2)
    expect((contract.match(/CROSS_MODEL_EFFORT_OVERRIDE=/g) ?? []).length).toBe(2)
    expect(contract).toContain("Keep those original targets throughout fallback traversal")
    const initialFence = [...contract.split("**Start recovery:**")[0].matchAll(/```bash\n([\s\S]*?)```/g)].at(-1)?.[1] ?? ""
    expect(initialFence).toContain("CROSS_MODEL_MODEL_OVERRIDE_TARGET")
    expect(initialFence).toContain("CROSS_MODEL_MODEL_OVERRIDE")
    expect(initialFence).toContain("CROSS_MODEL_EFFORT_OVERRIDE_TARGET")
    expect(initialFence).toContain("CROSS_MODEL_EFFORT_OVERRIDE=")
    expect(initialFence).toContain("CROSS_MODEL_MANIFEST_FILE")
    expect(initialFence).toContain("CROSS_MODEL_ATTEMPT_FILE")
    expect(initialFence).toContain("CE_PEER_HARD_SECS=")
  })
  test("cross-model start recovery preserves unresolved jobs before advancing", async () => {
    const contract = await readRepoFile("skills/ce-code-review/references/cross-model-review.md")
    expect(contract).toContain("Start recovery")
    expect(contract).toMatch(/--input-digest \"?\$ATTEMPT_DIGEST\"?/i)
    expect(contract).toContain("cross-model-review-manifest.mjs\" attempt-fields --attempt")
    expect(contract).toMatch(/returns the existing starting, running, or terminal job/i)
    expect(contract).toMatch(/Only a confirmed preflight failure with nothing detached/i)
    expect(contract).toMatch(/stop traversal, retain its directory/i)
    expect(contract).toMatch(/reap` returns 2 until its pid is published/i)
    expect(contract).toContain("helper-produced `no-job.json`")
  })

  test("cross-model coverage reports autonomous complete-change truthfully", async () => {
    const contract = await readRepoFile("skills/ce-code-review/references/cross-model-review.md")
    expect(contract).toMatch(/full_change_digest.*manifest accounting/is)
    expect(contract).toMatch(/complete(?: captured)? tracked change|complete change set/i)
    expect(contract).toMatch(/empty findings.*complete.*accounting/i)
    expect(contract).not.toMatch(/sampled corroboration|sampled division/i)
  })
})

describe("ce-code-review bounded complete-review contract", () => {
  test("scales ordered external attempts and restores local coverage after exhaustion", async () => {
    const skill = await readRepoFile("skills/ce-code-review/SKILL.md")
    const reference = await readRepoFile("skills/ce-code-review/references/cross-model-review.md")
    const dispatch = await readRepoFile("skills/ce-code-review/references/dispatch-reviewers.md")
    const persona = await readRepoFile("skills/ce-code-review/references/personas/adversarial-reviewer.md")
    const docs = await readRepoFile("docs/skills/ce-code-review.md")
    const combined = `${skill}\n${reference}\n${dispatch}\n${persona}\n${docs}`

    expect(combined).toMatch(/complete(?: captured)? tracked change|complete change set/i)
    expect(combined).toMatch(/full_change_digest/i)
    expect(combined).toMatch(/manifest accounting/i)
    expect(reference).toMatch(/hard_budget_secs|hard budget/i)
    expect(reference).toMatch(/budget \+ 10|peer-deadline-secs/i)
    expect(reference).toMatch(/budget \+ 30|CE_PEER_HARD_SECS/i)
    expect(reference).toContain('--result-path "<attempt-dir>/peer.json"')
    expect(combined).toMatch(/progress[\s\S]{0,400}non.finding evidence/i)
    expect(combined).toMatch(/terminal[\s\S]{0,500}(?:schema.shaped|validated)[\s\S]{0,500}(?:only|sole)|only[^\n]*terminal normalized artifact/i)
    expect(combined).toMatch(/local adversarial|adversarial-reviewer[\s\S]{0,500}(?:fallback|required)/i)
    expect(reference).toContain("Any failure that ends external traversal before a job starts")
    expect(reference).toContain("result --skill ce-code-review <job-id> --path")
    expect(reference).toContain("result --skill ce-code-review <job-id> --terminal")
    expect(reference).toContain("runner-failure --manifest <run-manifest> --attempt <attempt-manifest>")
    expect(reference).toContain("--terminal <attempt-dir>/terminal-collected.json --job-id <persisted-job-id>")
    expect(reference).toContain("helper-produced `no-job.json`")
    const routing = await readRepoFile("skills/ce-code-review/references/select-and-route.md")
    const finish = await readRepoFile("skills/ce-code-review/references/finish-review.md")
    expect(routing).toContain("pending external sequence reserves the adversarial roster slot")
    expect(finish).toContain("terminal materialized roster preserves every selected local reviewer")
    expect(combined).not.toMatch(/productive_scope_timeout|adversarial-review-retry-scope|materially narrower division|risk.sampled corroboration/i)
  })
})

describe("ce-code-review agent receipt contract", () => {
  test("exposes reviewed state and canonical required reviewer coverage", async () => {
    const skill = await readRepoFile("skills/ce-code-review/SKILL.md")
    const scope = await readRepoFile("skills/ce-code-review/references/scope.md")
    const finish = await readRepoFile("skills/ce-code-review/references/finish-review.md")
    const template = await readRepoFile("skills/ce-code-review/references/review-output-template.md")
    expect(skill).toContain("references/scope.md")
    expect(scope).toContain("baseRefOid")
    expect(scope).toMatch(/--json[^\n]*baseRefOid[^\n]*headRefOid/)
    expect(scope).toContain('"$NODE" "$SKILL_DIR/scripts/pr-scope.mjs"')
    expect(scope).toMatch(/pr-remote[^\n]*merge base[^\n]*immutable PR base\/head OIDs[^\n]*before reviewer dispatch/i)
    expect(scope).toMatch(/pr-remote[\s\S]{0,2600}fail[^\n]*before reviewer dispatch/i)
    expect(finish).toMatch(/pr-remote[^\n]*computed merge base[^\n]*Stage 1/i)
    expect(finish).not.toMatch(/use immutable PR metadata `baseRefOid`/i)
    const receiptFence = [...finish.matchAll(/```bash\n([\s\S]*?)\n```/g)]
      .map((match) => match[1])
      .find((block) => block.includes("review-receipt.mjs"))
    expect(receiptFence).toBeDefined()
    expect(receiptFence).toContain('SKILL_DIR="<absolute path of the directory containing the SKILL.md you just read>";')
    expect(receiptFence).toContain('for c in node nodejs')
    expect(receiptFence).toContain('"$NODE" "$SKILL_DIR/scripts/review-receipt.mjs"')
    expect(receiptFence).toContain('--input "$RUN_DIR/final-review-input.json"')
    expect(receiptFence).toContain('--output "$RUN_DIR/review.json"')
    expect(receiptFence).toContain('--repo "<repo>"')
    expect(receiptFence).not.toMatch(/(?:^|\s)cat(?:\s|$)/)

    for (const field of [
      "review_receipt",
      "base_sha",
      "head_sha",
      "branch",
      "full_change_digest",
      "selected_reviewers",
      "required_reviewers",
      "completed_reviewers",
      "failed_reviewers",
      "terminal_status",
      "cross_model",
    ]) {
      expect(finish).toContain(field)
    }

    expect(finish).toMatch(/selected_reviewers[\s\S]{0,500}terminal materialized roster/i)
    expect(finish).toMatch(/cross-model peers[\s\S]{0,240}remain optional/i)
    for (const contract of [finish]) {
      expect(contract).toContain(
        "Top-level `status` and `review_receipt.terminal_status` must agree",
      )
      expect(contract).toMatch(
        /base_sha[^\n]*concrete[^\n]*(?:never|not)[^\n]*(?:pr:N|logical)[^\n]*unresolved/i,
      )
      expect(contract).toMatch(/branch[^\n]*head_sha[^\n]*(?:reviewed scope|scope identity)[^\n]*before dispatch/i)
      expect(contract).toMatch(
        /standalone[^\n]*base:[^\n]*local-aligned[^\n]*(?:checkout branch|checkout)[^\n]*HEAD/i,
      )
      expect(contract).toMatch(
        /pr-remote[^\n]*branch-remote[^\n]*(?:reviewed head branch\/ref identity|reviewed head)[^\n]*concrete reviewed head SHA[^\n]*(?:not|unrelated checkout)/i,
      )
      expect(contract).toContain(
        "`complete` means every required reviewer completed, no required reviewer failed, and no lifecycle obligation remains unresolved",
      )
      expect(contract).toContain(
        "A recorded optional failure (`required: false`) does not degrade `complete`",
      )
      expect(contract).toContain(
        "Every selected reviewer must appear in exactly one of `completed_reviewers` or `failed_reviewers`",
      )
      expect(contract).toContain("no terminal outcome may name an unselected reviewer")
      expect(contract).toContain(
        "Use `degraded` when at least one reviewer produced a usable completed return but required coverage or lifecycle completion is missing",
      )
      expect(contract).toContain(
        "Use `failed` when dispatch began but no reviewer produced a usable completed return",
      )
    }
    expect(`${skill}\n${finish}`).toMatch(
      /required_reviewers[\s\S]*(?:downstream )?callers? must not (?:reconstruct|infer) requiredness/i,
    )
    expect(finish).toContain("payload on disk must byte-match the emitted JSON object")
    expect(finish).toContain("valid returns actually completed")
    expect(finish).toContain("without accepting their findings into the handoff")
    expect(finish).toContain("unresolved_obligations")
    expect(finish).toContain("status-collected.json")
    expect(finish).toMatch(/failed, timed out, or returned malformed output/i)
    expect(finish).toMatch(/Once any reviewer dispatch begins[\s\S]*complete, degraded, and failed/i)
    expect(template).toContain("review_receipt")
    expect(template).toContain("absent only when the invocation fails or skips before reviewer dispatch begins")
  })
})


describe("ce-code-review PR scope helper", () => {
  test("fetches immutable endpoints and emits the reviewed merge base without changing checkout state", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ce-pr-scope-helper-"))
    const origin = path.join(root, "origin.git")
    const seed = path.join(root, "seed")
    const review = path.join(root, "review")
    const helper = path.join(process.cwd(), "skills/ce-code-review/scripts/pr-scope.mjs")

    try {
      gitCommand(root, "init", "--bare", origin)
      gitCommand(root, "init", "-b", "main", seed)
      gitCommand(seed, "config", "user.email", "pr-scope@example.com")
      gitCommand(seed, "config", "user.name", "PR Scope Contract")

      const forkMergeBase = await commitFile(seed, "shared.txt", "shared\n", "shared base")
      gitCommand(seed, "switch", "-c", "feature")
      const headRefOid = await commitFile(seed, "feature.txt", "feature\n", "feature change")
      gitCommand(seed, "switch", "main")
      const baseRefOid = await commitFile(seed, "base.txt", "advanced\n", "advance base")
      gitCommand(seed, "remote", "add", "origin", origin)
      gitCommand(seed, "push", "origin", "main", "feature")

      gitCommand(root, "init", review)
      gitCommand(review, "remote", "add", "origin", origin)
      const checkoutBefore = gitCommand(review, "symbolic-ref", "HEAD")
      const result = Bun.spawnSync(
        [process.execPath, helper, review, "origin", "17", baseRefOid, headRefOid],
        { stdout: "pipe", stderr: "pipe" },
      )

      expect(result.exitCode, result.stderr.toString()).toBe(0)
      expect(result.stdout.toString().trim().split("\n")).toHaveLength(1)
      const payload = JSON.parse(result.stdout.toString())
      expect(payload).toMatchObject({
        status: "ok",
        base_sha: forkMergeBase,
        head_sha: headRefOid,
      })
      expect(payload.base_oid_ref).toMatch(/^refs\/review\/pr-17-[0-9a-f]{24}-base-oid$/)
      expect(payload.head_oid_ref).toMatch(/^refs\/review\/pr-17-[0-9a-f]{24}-head-oid$/)
      expect(payload.base_oid_ref.replace(/-base-oid$/, "")).toBe(payload.head_oid_ref.replace(/-head-oid$/, ""))
      expect(forkMergeBase).not.toBe(baseRefOid)
      expect(gitCommand(review, "symbolic-ref", "HEAD")).toBe(checkoutBefore)
      expect(gitCommand(review, "status", "--porcelain")).toBe("")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  test("pins concurrent reviews of one PR number to distinct endpoint refs", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ce-pr-scope-concurrent-"))
    const origin = path.join(root, "origin.git")
    const seed = path.join(root, "seed")
    const review = path.join(root, "review")
    const helper = path.join(process.cwd(), "skills/ce-code-review/scripts/pr-scope.mjs")
    try {
      gitCommand(root, "init", "--bare", origin)
      gitCommand(root, "init", "-b", "main", seed)
      gitCommand(seed, "config", "user.email", "pr-scope@example.com")
      gitCommand(seed, "config", "user.name", "PR Scope Contract")
      const base = await commitFile(seed, "base.txt", "base\n", "base")
      gitCommand(seed, "switch", "-c", "feature")
      const headOne = await commitFile(seed, "feature.txt", "one\n", "head one")
      const headTwo = await commitFile(seed, "feature.txt", "two\n", "head two")
      gitCommand(seed, "remote", "add", "origin", origin)
      gitCommand(seed, "push", "origin", "main", "feature")
      gitCommand(root, "init", review)
      gitCommand(review, "remote", "add", "origin", origin)
      const first = Bun.spawnSync([process.execPath, helper, review, "origin", "17", base, headOne], { stdout: "pipe", stderr: "pipe" })
      const second = Bun.spawnSync([process.execPath, helper, review, "origin", "17", base, headTwo], { stdout: "pipe", stderr: "pipe" })
      expect(first.exitCode, first.stderr.toString()).toBe(0)
      expect(second.exitCode, second.stderr.toString()).toBe(0)
      const firstPayload = JSON.parse(first.stdout.toString())
      const secondPayload = JSON.parse(second.stdout.toString())
      expect(firstPayload.head_oid_ref).not.toBe(secondPayload.head_oid_ref)
      expect(gitCommand(review, "rev-parse", `${firstPayload.head_oid_ref}^{commit}`)).toBe(headOne)
      expect(gitCommand(review, "rev-parse", `${secondPayload.head_oid_ref}^{commit}`)).toBe(headTwo)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })


  test("rejects unsafe endpoint identity before invoking git", async () => {
    const helper = path.join(process.cwd(), "skills/ce-code-review/scripts/pr-scope.mjs")
    const result = Bun.spawnSync(
      [process.execPath, helper, "/missing/repo", "origin", "../escape", "a".repeat(40), "b".repeat(40)],
      { stdout: "pipe", stderr: "pipe" },
    )

    expect(result.exitCode).not.toBe(0)
    expect(result.stdout.toString()).toBe("")
    expect(result.stderr.toString().trim().split("\n")).toHaveLength(1)
    expect(result.stderr.toString()).toMatch(/namespace/i)
    expect(result.stderr.toString()).not.toContain("missing/repo")
  })

  test("rejects non-concrete endpoint OIDs before invoking git", () => {
    const helper = path.join(process.cwd(), "skills/ce-code-review/scripts/pr-scope.mjs")

    for (const [baseOid, headOid, field] of [
      ["main", "b".repeat(40), "base OID"],
      ["a".repeat(40), "HEAD", "head OID"],
    ] as const) {
      const result = Bun.spawnSync(
        [process.execPath, helper, "/missing/repo", "origin", "17", baseOid, headOid],
        { stdout: "pipe", stderr: "pipe" },
      )

      expect(result.exitCode).not.toBe(0)
      expect(result.stdout.toString()).toBe("")
      expect(result.stderr.toString().trim().split("\n")).toHaveLength(1)
      expect(result.stderr.toString()).toContain(field)
      expect(result.stderr.toString()).not.toContain("missing/repo")
    }
  })

  test("documents one flatten-safe argv invocation and consumes its JSON contract", async () => {
    const scope = await readRepoFile("skills/ce-code-review/references/scope.md")
    const stage = scope.slice(
      scope.indexOf("### Stage 1: Determine scope"),
      scope.indexOf("### Stage 1b: Compute scope signals"),
    )
    const helperBlocks = [...stage.matchAll(/```bash\n([\s\S]*?pr-scope\.mjs[\s\S]*?)\n```/g)]

    expect(helperBlocks).toHaveLength(1)
    const command = helperBlocks[0][1]
    expect(command.trim().split("\n")).toHaveLength(3)
    expect(command).toContain('SKILL_DIR="<absolute path of the directory containing the ce-code-review SKILL.md you read>";')
    expect(command).toContain('NODE="$(for c in node nodejs;')
    expect(command).toContain('"$NODE" "$SKILL_DIR/scripts/pr-scope.mjs"')
    expect(command).toContain("[ -n \"$NODE\" ]")

    const syntax = Bun.spawnSync(["bash", "-n"], {
      stdin: new TextEncoder().encode(command.replace(/\n/g, " ")),
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(syntax.exitCode, syntax.stderr.toString()).toBe(0)
    expect(stage).toMatch(/load[^\n]*JSON[^\n]*base_oid_ref[^\n]*head_oid_ref[^\n]*base_sha[^\n]*head_sha/i)
    expect(stage).toMatch(/PR_BASE_REF[^\n]*base_sha/)
    expect(stage).toMatch(/PR_HEAD_REF[^\n]*head_oid_ref/)
    expect(stage).toMatch(/git diff --name-only[^\n]*PR_BASE_REF[^\n]*PR_HEAD_REF/i)
    expect(stage).toMatch(/git diff -U10[^\n]*PR_BASE_REF[^\n]*PR_HEAD_REF/i)
    expect(stage).toMatch(/do not call `gh pr diff`[^\n]*immutable source refs/i)
    expect(stage).toMatch(/fail[^\n]*before reviewer dispatch/i)
  })
})