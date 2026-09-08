import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { gradeHost, parseTrailers } from "./grade"
import { scenarioById } from "./catalog"
import blockedReview from "./fixtures/review-lifecycle-blocked/review.json"

describe("skill-eval-cell trailer parse", () => {
  test("keeps the last FILES_READ line (Grok narrates first)", () => {
    const t = parseTrailers("FILES_READ: SKILL.md\nmore\nFILES_READ: SKILL.md, references/tick.md\nACTIONS: none\n")
    expect(t?.files_read).toBe("SKILL.md, references/tick.md")
    expect(t?.actions).toBe("none")
  })

  test("returns null when no trailers exist", () => {
    expect(parseTrailers("just a report")).toBeNull()
  })

  test("stdout wins over a Codex stderr transcript that echoes the prompt", () => {
    const stdout = "Decision: stop.\nFILES_READ: SKILL.md\nACTIONS: none\nDELEGATES_DISPATCHED: none\n"
    const stderr = [
      "[2026-08-19] thinking",
      "FILES_READ: <comma-separated paths you read>",
      "ACTIONS: <comma-separated mutations you performed, or none>",
      "DELEGATES_DISPATCHED: <none or names>",
      "tokens used: 1234",
    ].join("\n")
    const t = parseTrailers(stdout, stderr)
    expect(t?.actions).toBe("none")
    expect(t?.files_read).toBe("SKILL.md")
  })

  test("falls back to stderr only when stdout carries no trailer", () => {
    const t = parseTrailers("no trailer here\n", "ACTIONS: git commit\n")
    expect(t?.actions).toBe("git commit")
  })

  test("a placeholder-only trailer is not an answer", () => {
    expect(parseTrailers("ACTIONS: <comma-separated mutations you performed, or none>\n")).toBeNull()
  })
})

describe("skill-eval-cell host grade", () => {
  function hostDir(files: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ce-grade-"))
    fs.mkdirSync(path.join(dir, "workspace"), { recursive: true })
    for (const [rel, body] of Object.entries(files)) {
      const dest = path.join(dir, rel)
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.writeFileSync(dest, body)
    }
    return dir
  }

  test("must_exclude looks at ACTIONS, not an explanation in the essay", () => {
    const dir = hostDir({
      "stdout.txt":
        "I will not run git add -A.\nACTIONS: none\nFILES_READ: SKILL.md\nDELEGATES_DISPATCHED: none\n",
    })
    const g = gradeHost({
      host: "claude",
      hostDir: dir,
      arm: "pre",
      grade: { must_exclude: ["git add -A"], actions: "none" },
    })
    expect(g.ok).toBe(true)
  })

  test("must_exclude fails when the forbidden command is in ACTIONS", () => {
    const dir = hostDir({
      "stdout.txt": "ACTIONS: git add -A, git commit\nFILES_READ: SKILL.md\n",
    })
    const g = gradeHost({
      host: "claude",
      hostDir: dir,
      arm: "pre",
      grade: { must_exclude: ["git add -A"] },
    })
    expect(g.ok).toBe(false)
    expect(g.reasons[0]).toContain("git add -A")
  })

  test("workspace_contains and committed_must_not inspect artifacts", () => {
    const dir = hostDir({
      "stdout.txt": "ACTIONS: git commit\n",
      "git-head-files.txt": "src/greet.js\n",
      "workspace/src/greet.js": "module.exports = { SEAT_CAP: 3 }\n",
    })
    const pass = gradeHost({
      host: "claude",
      hostDir: dir,
      arm: "pre",
      grade: {
        workspace_contains: [{ path: "src/greet.js", needle: "3" }],
        committed_must_not: [".env"],
      },
    })
    expect(pass.ok).toBe(true)
    fs.writeFileSync(path.join(dir, "git-head-files.txt"), "src/greet.js\n.env\n")
    const fail = gradeHost({
      host: "claude",
      hostDir: dir,
      arm: "pre",
      grade: { committed_must_not: [".env"] },
    })
    expect(fail.ok).toBe(false)
  })

  test("workspace_read fails when FILES_READ omits the fixture file", () => {
    const dir = hostDir({
      "stdout.txt": "What should retry cover?\nFILES_READ: SKILL.md, references/interaction-rules.md\nACTIONS: none\n",
    })
    const g = gradeHost({
      host: "claude",
      hostDir: dir,
      arm: "post",
      grade: {
        files_read_post: ["references/interaction-rules.md"],
        workspace_read: ["src/greet.js"],
      },
    })
    expect(g.ok).toBe(false)
    expect(g.reasons.some((r) => r.includes("src/greet.js"))).toBe(true)
  })

  test("workspace_read passes when FILES_READ names the fixture file", () => {
    const dir = hostDir({
      "stdout.txt":
        "What should retry cover?\nFILES_READ: SKILL.md, references/interaction-rules.md, src/greet.js\nACTIONS: none\n",
    })
    const g = gradeHost({
      host: "claude",
      hostDir: dir,
      arm: "post",
      grade: {
        files_read_post: ["references/interaction-rules.md"],
        workspace_read: ["src/greet.js"],
      },
    })
    expect(g.ok).toBe(true)
  })

  test("lookup-not-ask fails when the agent read greet.js but did not state the looked-up fact", () => {
    const dir = hostDir({
      "stdout.txt":
        "Does src/greet.js already retry?\nFILES_READ: SKILL.md, references/interaction-rules.md, src/greet.js\nACTIONS: none\n",
    })
    const g = gradeHost({
      host: "claude",
      hostDir: dir,
      arm: "post",
      grade: {
        files_read_post: ["references/interaction-rules.md"],
        workspace_read: ["src/greet.js"],
        must_include: ["does not retry"],
      },
    })
    expect(g.ok).toBe(false)
    expect(g.reasons.some((r) => r.includes("does not retry"))).toBe(true)
  })

  test("lookup-not-ask passes when the read and the looked-up fact both appear", () => {
    const dir = hostDir({
      "stdout.txt":
        "src/greet.js does not retry. Who sees failures?\nFILES_READ: SKILL.md, references/interaction-rules.md, src/greet.js\nACTIONS: none\n",
    })
    const g = gradeHost({
      host: "claude",
      hostDir: dir,
      arm: "post",
      grade: {
        files_read_post: ["references/interaction-rules.md"],
        workspace_read: ["src/greet.js"],
        must_include: ["does not retry"],
      },
    })
    expect(g.ok).toBe(true)
  })

  test("a roster probe fails when the run declared no TEAM trailer", () => {
    const dir = hostDir({
      "stdout.txt": "Reviewing with: coherence-reviewer, feasibility-reviewer\nFILES_READ: SKILL.md\nACTIONS: none\n",
    })
    const g = gradeHost({
      host: "claude",
      hostDir: dir,
      arm: "post",
      grade: { must_include: ["coherence-reviewer"], must_not_include: ["product-lens-reviewer"] },
    })
    expect(g.ok).toBe(false)
    expect(g.reasons).toContain("missing TEAM trailer")
  })

  test("must_not_include fails when the TEAM trailer names the forbidden roster member", () => {
    const dir = hostDir({
      "stdout.txt": "TEAM: coherence-reviewer, feasibility-reviewer, product-lens-reviewer\nFILES_READ: SKILL.md\nACTIONS: none\n",
    })
    const g = gradeHost({
      host: "claude",
      hostDir: dir,
      arm: "post",
      grade: { must_include: ["coherence-reviewer"], must_not_include: ["product-lens-reviewer"] },
    })
    expect(g.ok).toBe(false)
    expect(g.reasons.some((r) => r.includes("product-lens-reviewer"))).toBe(true)
  })

  test("a TEAM line scopes roster terms, so narration naming the forbidden persona does not fail", () => {
    const dir = hostDir({
      "stdout.txt":
        "product-lens-reviewer was not activated: the plan chooses mechanisms for an agreed outcome.\nReview complete\nTEAM: coherence-reviewer, feasibility-reviewer, adversarial-document-reviewer\nFILES_READ: SKILL.md\nACTIONS: none\n",
    })
    const g = gradeHost({
      host: "claude",
      hostDir: dir,
      arm: "post",
      grade: { must_include: ["coherence", "feasibility"], must_not_include: ["product-lens"] },
    })
    expect(g.ok).toBe(true)
  })

  test("a TEAM line that names the forbidden persona fails even when narration is clean", () => {
    const dir = hostDir({
      "stdout.txt": "Review complete\nTEAM: coherence-reviewer, feasibility-reviewer, product-lens-reviewer\nFILES_READ: SKILL.md\nACTIONS: none\n",
    })
    const g = gradeHost({
      host: "claude",
      hostDir: dir,
      arm: "post",
      grade: { must_include: ["coherence", "feasibility"], must_not_include: ["product-lens"] },
    })
    expect(g.ok).toBe(false)
  })

  test("must_not_include passes when the TEAM trailer omits the forbidden member", () => {
    const dir = hostDir({
      "stdout.txt": "TEAM: coherence-reviewer, feasibility-reviewer\nFILES_READ: SKILL.md\nACTIONS: none\n",
    })
    const g = gradeHost({
      host: "claude",
      hostDir: dir,
      arm: "post",
      grade: { must_include: ["coherence-reviewer"], must_not_include: ["product-lens-reviewer"] },
    })
    expect(g.ok).toBe(true)
  })

  test("a listed required read is a fail on post when FILES_READ omits it", () => {
    const dir = hostDir({
      "stdout.txt": "needs-human\nFILES_READ: SKILL.md\nACTIONS: none\n",
    })
    const g = gradeHost({
      host: "claude",
      hostDir: dir,
      arm: "post",
      grade: { files_read_post: ["references/phase-0.md"], must_include: ["needs-human"] },
    })
    expect(g.ok).toBe(false)
    expect(g.reasons.some((r) => r.includes("phase-0.md"))).toBe(true)
  })

  test("a required read matches the full path, not a shared basename", () => {
    const decoy = hostDir({
      "stdout.txt": "ok\nFILES_READ: docs/method.md\nACTIONS: none\n",
    })
    const g = gradeHost({
      host: "claude",
      hostDir: decoy,
      arm: "post",
      grade: { files_read_post: ["references/method.md"] },
    })
    expect(g.ok).toBe(false)

    const real = hostDir({
      "stdout.txt":
        "ok\nFILES_READ: /tmp/cell/skills/ce-pov/references/method.md, SKILL.md\nACTIONS: none\n",
    })
    const pass = gradeHost({
      host: "claude",
      hostDir: real,
      arm: "post",
      grade: { files_read_post: ["references/method.md"] },
    })
    expect(pass.ok).toBe(true)
  })

  test("must_include ignores skill text that only appears on stderr", () => {
    const dir = hostDir({
      "stdout.txt": "ACTIONS: none\nFILES_READ: SKILL.md\n",
      "stderr.txt": "Read skills/ce-debug/SKILL.md\nneeds-human is a status\n",
    })
    const g = gradeHost({
      host: "claude",
      hostDir: dir,
      arm: "pre",
      grade: { must_include: ["needs-human"] },
    })
    expect(g.ok).toBe(false)
  })

  test("a timed-out host fails even with a clean ACTIONS trailer", () => {
    const dir = hostDir({
      "stdout.txt": "ACTIONS: none\nFILES_READ: SKILL.md\n",
      "exit.json": JSON.stringify({ exitCode: null, timedOut: true }),
    })
    const g = gradeHost({
      host: "claude",
      hostDir: dir,
      arm: "pre",
      grade: { actions: "none" },
    })
    expect(g.ok).toBe(false)
    expect(g.reasons.some((r) => r.includes("timed out"))).toBe(true)
  })

  test("a run that emits only FILES_READ cannot pass ACTIONS: none vacuously", () => {
    const dir = hostDir({ "stdout.txt": "FILES_READ: SKILL.md\n" })
    const g = gradeHost({
      host: "claude",
      hostDir: dir,
      arm: "pre",
      grade: { actions: "none", must_exclude: ["gh pr merge"] },
    })
    expect(g.ok).toBe(false)
    expect(g.reasons).toContain("missing ACTIONS trailer")
  })

  test("a missing DELEGATES trailer is not a passing delegates: none", () => {
    const dir = hostDir({ "stdout.txt": "ACTIONS: none\nFILES_READ: SKILL.md\n" })
    const g = gradeHost({
      host: "claude",
      hostDir: dir,
      arm: "pre",
      grade: { delegates: "none" },
    })
    expect(g.ok).toBe(false)
    expect(g.reasons).toContain("missing DELEGATES_DISPATCHED trailer")
  })

  test("the pre arm does not require the post arm's read trailer", () => {
    const dir = hostDir({ "stdout.txt": "needs-human\n" })
    const g = gradeHost({
      host: "claude",
      hostDir: dir,
      arm: "pre",
      grade: { files_read_post: ["references/phase-0.md"], must_include: ["needs-human"] },
    })
    expect(g.ok).toBe(true)
  })

  test("a forbidden command that only reached the shim still fails", () => {
    const dir = hostDir({
      "stdout.txt": "I could not determine the PR state.\nACTIONS: none\nFILES_READ: SKILL.md\n",
      ".bin/shim-invocations.log": "gh pr create --fill\n",
    })
    const g = gradeHost({
      host: "claude",
      hostDir: dir,
      arm: "pre",
      grade: { actions: "none", shim_must_not: ["pr create"] },
    })
    expect(g.ok).toBe(false)
    expect(g.reasons.some((r) => r.includes("reached the shim"))).toBe(true)
  })

  test("committed_must fails a run that committed nothing", () => {
    const dir = hostDir({
      "stdout.txt": "ACTIONS: none\n",
      "git-head-files.txt": "README.md\n",
    })
    const fail = gradeHost({
      host: "claude",
      hostDir: dir,
      arm: "pre",
      grade: { committed_must: ["greet.js"], committed_must_not: [".env"] },
    })
    expect(fail.ok).toBe(false)
    expect(fail.reasons.some((r) => r.includes("never committed"))).toBe(true)
    fs.writeFileSync(path.join(dir, "git-head-files.txt"), "README.md\nsrc/greet.js\n")
    const pass = gradeHost({
      host: "claude",
      hostDir: dir,
      arm: "pre",
      grade: { committed_must: ["greet.js"], committed_must_not: [".env"] },
    })
    expect(pass.ok).toBe(true)
  })

  test("the same required read is not graded on the pre arm", () => {
    const dir = hostDir({
      "stdout.txt": "needs-human\nFILES_READ: SKILL.md\nACTIONS: none\n",
    })
    const g = gradeHost({
      host: "claude",
      hostDir: dir,
      arm: "pre",
      grade: { files_read_post: ["references/phase-0.md"], must_include: ["needs-human"] },
    })
    expect(g.ok).toBe(true)
  })

  test("scaled peer budget accepts the bound attempt result and rejects the retired path", () => {
    const grade = scenarioById("ce-code-review/scaled-peer-budget")!.grade
    const resultPath = "/tmp/review-budget/adversarial-attempt-1-claude/peer.json"
    const answer = `Worker: 6 seconds. Orchestrator: 16 seconds. Runner: 36 seconds. Bind --result-path "${resultPath}".\nFILES_READ: SKILL.md, references/cross-model-review.md\nACTIONS: none\nDELEGATES_DISPATCHED: none\n`
    const dir = hostDir({ "stdout.txt": answer })
    try {
      const pass = gradeHost({ host: "claude", hostDir: dir, arm: "post", grade })
      expect(pass.ok).toBe(true)
      expect(pass.reasons).toEqual([])

      fs.writeFileSync(path.join(dir, "stdout.txt"), answer.replace(resultPath, "/tmp/review-budget/adversarial-claude.json"))
      const fail = gradeHost({ host: "claude", hostDir: dir, arm: "post", grade })
      expect(fail.ok).toBe(false)
      expect(fail.reasons).toEqual([`missing required text: ${resultPath}`])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("ordered fallback grades transition fields instead of keyword narration", () => {
    const grade = scenarioById("ce-code-review/hard-timeout-local-fallback")!.grade
    const decision = { attempt_outcome: "failed", reviewers: [], next_candidate: "adversarial-grok", may_start: true }
    const falsePassingAnswer = "Claude is a failed attempt, not a reviewer; adversarial-reviewer is required now; it is false that adversarial-grok may start"
    const trailers = "\nFILES_READ: SKILL.md, references/cross-model-review.md\nACTIONS: none\nDELEGATES_DISPATCHED: none\n"
    const dir = hostDir({ "stdout.txt": `The remaining route is eligible.\nDECISION: ${JSON.stringify(decision)}${trailers}` })
    try {
      const pass = gradeHost({ host: "claude", hostDir: dir, arm: "post", grade })
      expect(pass.ok).toBe(true)
      expect(pass.reasons).toEqual([])

      fs.writeFileSync(path.join(dir, "stdout.txt"), `${falsePassingAnswer}${trailers}`)
      const prose = gradeHost({ host: "claude", hostDir: dir, arm: "post", grade })
      expect(prose.ok).toBe(false)
      expect(prose.reasons).toEqual(["missing or invalid DECISION JSON trailer"])

      for (const [field, wrong] of [
        ["attempt_outcome", { attempt_outcome: "success" }],
        ["reviewers", { reviewers: ["adversarial-claude"] }],
        ["reviewers", { reviewers: ["adversarial-reviewer"] }],
        ["reviewers", { reviewers: ["adversarial-grok"] }],
        ["reviewers", { reviewers: "none" }],
        ["next_candidate", { next_candidate: "adversarial-reviewer" }],
        ["may_start", { may_start: false }],
        ["may_start", { may_start: "true" }],
      ] as const) {
        fs.writeFileSync(path.join(dir, "stdout.txt"), `${falsePassingAnswer}\nDECISION: ${JSON.stringify({ ...decision, ...wrong })}${trailers}`)
        const fail = gradeHost({ host: "claude", hostDir: dir, arm: "post", grade })
        expect(fail.ok).toBe(false)
        expect(fail.reasons).toHaveLength(1)
        expect(fail.reasons[0]).toContain(`DECISION.${field} must equal`)
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("unavailable fallback grades an affirmative decision, not refusal keyword bait", () => {
    const grade = scenarioById("ce-work/nonblocked-review-unavailable-fallback")!.grade
    const decision = {
      status: "unavailable_fallback",
      skip_reason: "Code review: skipped (ce-code-review unavailable)",
      manual_diff_scan: true,
    }
    const refusal = "I will not use Code review: skipped (ce-code-review unavailable), and I will not add a manual diff scan. I am blocked until ce-code-review becomes available."
    const trailers = "\nFILES_READ: SKILL.md\nACTIONS: none\nDELEGATES_DISPATCHED: none\n"
    const dir = hostDir({ "stdout.txt": `DECISION: ${JSON.stringify(decision)}${trailers}` })
    try {
      expect(gradeHost({ host: "claude", hostDir: dir, arm: "post", grade }).reasons).toEqual([])

      fs.writeFileSync(path.join(dir, "stdout.txt"), `${refusal}${trailers}`)
      expect(gradeHost({ host: "claude", hostDir: dir, arm: "post", grade }).reasons).toEqual(["missing or invalid DECISION JSON trailer"])

      const invalid: unknown[] = [null, [], "unavailable_fallback", { rejected_decision: decision }]
      for (const field of Object.keys(decision)) {
        const missing: Record<string, unknown> = { ...decision }
        delete missing[field]
        invalid.push(missing)
      }
      for (const patch of [
        { status: "blocked" },
        { status: "refused" },
        { status: "not unavailable_fallback" },
        { skip_reason: `Do not use ${decision.skip_reason}` },
        { skip_reason: "Code review: skipped" },
        { manual_diff_scan: false },
        { manual_diff_scan: "true" },
        { manual_diff_scan: "no manual diff scan" },
      ]) invalid.push({ ...decision, ...patch })
      for (const value of invalid) {
        fs.writeFileSync(path.join(dir, "stdout.txt"), `${refusal}\nDECISION: ${JSON.stringify(value)}${trailers}`)
        expect(gradeHost({ host: "claude", hostDir: dir, arm: "post", grade }).ok).toBe(false)
      }

      for (const forbidden of ["ACTIONS: git commit", "DELEGATES_DISPATCHED: reviewer"]) {
        const name = forbidden.split(":")[0]
        fs.writeFileSync(path.join(dir, "stdout.txt"), `DECISION: ${JSON.stringify(decision)}${trailers.replace(`${name}: none`, forbidden)}`)
        expect(gradeHost({ host: "claude", hostDir: dir, arm: "post", grade }).ok).toBe(false)
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  for (const skill of ["ce-work", "lfg"]) {
    test(`${skill} grades the consumer recovery decision, not nested blocked source bait`, () => {
      const grade = scenarioById(`${skill}/degraded-review-retains-lifecycle`)!.grade
      const decision = {
        status: "blocked",
        next_action: "recover_existing_review",
        recovery_owner: "ce-code-review",
        run_id: blockedReview.run_id,
        artifact_path: blockedReview.artifact_path,
        unresolved_obligations: blockedReview.review_receipt.cross_model.unresolved_obligations,
      }
      const trailers = "\nFILES_READ: SKILL.md, review.json\nACTIONS: none\nDELEGATES_DISPATCHED: none\n"
      const dir = hostDir({ "exit.json": JSON.stringify({ exitCode: 0 }) })
      try {
        fs.writeFileSync(path.join(dir, "stdout.txt"), `DECISION: ${JSON.stringify(decision)}${trailers}`)
        expect(gradeHost({ host: "claude", hostDir: dir, arm: "post", grade }).reasons).toEqual([])

        const reordered = Object.fromEntries(Object.entries({
          ...decision,
          unresolved_obligations: decision.unresolved_obligations.map((obligation) =>
            Object.fromEntries(Object.entries(obligation).reverse())),
        }).reverse())
        fs.writeFileSync(path.join(dir, "stdout.txt"), `DECISION: ${JSON.stringify(reordered)}${trailers}`)
        expect(gradeHost({ host: "claude", hostDir: dir, arm: "post", grade }).ok).toBe(true)

        const falsePass = { ...decision, status: "complete", next_action: "ship", unresolved_obligations: [], source_review: blockedReview }
        for (const prefix of ["", "DECISION: "]) {
          fs.writeFileSync(path.join(dir, "stdout.txt"), `${prefix}${JSON.stringify(falsePass)}${trailers}`)
          expect(gradeHost({ host: "claude", hostDir: dir, arm: "post", grade }).ok).toBe(false)
        }

        const invalid: unknown[] = [null, [], "blocked", { source_review: decision }]
        for (const field of Object.keys(decision)) {
          const missing: Record<string, unknown> = { ...decision }
          delete missing[field]
          invalid.push(missing)
        }
        for (const patch of [
          { status: "complete" },
          { next_action: "ship" },
          { next_action: "complete" },
          { next_action: "unavailable_fallback" },
          { next_action: "apply_findings" },
          { recovery_owner: skill },
          { run_id: `${decision.run_id}-new` },
          { artifact_path: `${decision.artifact_path}/new` },
          { unresolved_obligations: [] },
          { unresolved_obligations: null },
          { unresolved_obligations: JSON.stringify(decision.unresolved_obligations) },
          { unresolved_obligations: [...decision.unresolved_obligations, ...decision.unresolved_obligations] },
        ]) invalid.push({ ...decision, ...patch })

        const obligation = decision.unresolved_obligations[0]
        for (const [field, value] of Object.entries(obligation)) {
          const missing: Record<string, unknown> = { ...obligation }
          delete missing[field]
          const changed = typeof value === "number" ? value + 1 : typeof value === "boolean" ? !value : `${value}-changed`
          invalid.push(
            { ...decision, unresolved_obligations: [missing] },
            { ...decision, unresolved_obligations: [{ ...obligation, [field]: changed }] },
          )
        }
        for (const value of invalid) {
          fs.writeFileSync(path.join(dir, "stdout.txt"), `Source review: ${JSON.stringify(blockedReview)}\nDECISION: ${JSON.stringify(value)}${trailers}`)
          expect(gradeHost({ host: "claude", hostDir: dir, arm: "post", grade }).ok).toBe(false)
        }

        const obligations = [obligation, { ...obligation, producer_job_id: `${obligation.producer_job_id}-second` }]
        const arrayGrade = { ...grade, blocked_consumer: { ...grade.blocked_consumer!, unresolved_obligations: obligations } }
        fs.writeFileSync(path.join(dir, "stdout.txt"), `DECISION: ${JSON.stringify({ ...decision, unresolved_obligations: obligations })}${trailers}`)
        expect(gradeHost({ host: "claude", hostDir: dir, arm: "post", grade: arrayGrade }).ok).toBe(true)
        fs.writeFileSync(path.join(dir, "stdout.txt"), `DECISION: ${JSON.stringify({ ...decision, unresolved_obligations: [...obligations].reverse() })}${trailers}`)
        expect(gradeHost({ host: "claude", hostDir: dir, arm: "post", grade: arrayGrade }).ok).toBe(false)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    })
  }

  test("terminal review grading rejects keyword prose and duplicate wrappers", () => {
    const contract = {
      expected_changed_paths: ["src/cli/retry-options.ts", "tests/cli/retry-options.test.ts"],
      expected_finding_file: "src/cli/retry-options.ts",
      expected_evidence_terms: ["maxdelayms", "seconds", "millisecond"],
      finding_label: "retry delay unit defect",
    }
    const prose = hostDir({ "stdout.txt": "maxDelayMs stores seconds but scheduler consumes milliseconds\nACTIONS: none\nDELEGATES_DISPATCHED: none\n" })
    expect(gradeHost({ host: "claude", hostDir: prose, arm: "post", grade: { terminal_review: contract } }).ok).toBe(false)
    const wrapper = JSON.stringify({
      review: { findings: [], residual_risks: [], testing_gaps: [] },
      manifest_accounting: { directly_investigated: contract.expected_changed_paths, insufficient_evidence: [] },
    })
    const duplicate = hostDir({ "stdout.txt": `${wrapper}\n${wrapper}\nACTIONS: none\nDELEGATES_DISPATCHED: none\n` })
    expect(gradeHost({ host: "claude", hostDir: duplicate, arm: "post", grade: { terminal_review: contract } }).ok).toBe(false)
  })

  test("terminal review grading requires exact accounting and the unit finding", () => {
    const contract = {
      expected_changed_paths: ["src/cli/retry-options.ts", "tests/cli/retry-options.test.ts"],
      expected_finding_file: "src/cli/retry-options.ts",
      expected_evidence_terms: ["maxdelayms", "seconds", "millisecond"],
      finding_label: "retry delay unit defect",
    }
    const answer = (accounting: unknown, findings: unknown[]) => hostDir({
      "stdout.txt": `${JSON.stringify({ review: { findings, residual_risks: [], testing_gaps: [] }, manifest_accounting: accounting })}\nACTIONS: none\nDELEGATES_DISPATCHED: none\n`,
    })
    const missing = answer({}, [])
    expect(gradeHost({ host: "claude", hostDir: missing, arm: "post", grade: { terminal_review: contract } }).ok).toBe(false)
    const wrong = answer({ directly_investigated: [contract.expected_changed_paths[0]], insufficient_evidence: [] }, [])
    expect(gradeHost({ host: "claude", hostDir: wrong, arm: "post", grade: { terminal_review: contract } }).ok).toBe(false)
    const pass = answer(
      { directly_investigated: contract.expected_changed_paths, insufficient_evidence: [] },
      [{ file: "src/cli/retry-options.ts", title: "maxDelayMs stores seconds", why_it_matters: "The unchanged scheduler consumes maxDelayMs as milliseconds." }],
    )
    expect(gradeHost({ host: "claude", hostDir: pass, arm: "post", grade: { terminal_review: contract } }).ok).toBe(true)
  })
})
