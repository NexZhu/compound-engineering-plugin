import { describe, expect, test } from "bun:test"
import path from "node:path"

const SCRIPT = path.join(
  process.cwd(),
  "skills/ce-code-review/scripts/cross-model-review-manifest.mjs",
)

function budget(route: string, files: number, tokens: number, baseline?: number) {
  const args = [
    SCRIPT,
    "budget",
    "--route", route,
    "--changed-files", String(files),
    "--estimated-diff-tokens", String(tokens),
  ]
  if (baseline !== undefined) args.push("--baseline-secs", String(baseline))
  const result = Bun.spawnSync([process.execPath, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  return JSON.parse(result.stdout.toString())
}

describe("cross-model peer budget", () => {
  test("uses route baselines and scales monotonically by the larger ratio", () => {
    expect(budget("claude", 1, 1)).toMatchObject({
      route_baseline_secs: 1200,
      hard_budget_secs: 1200,
      peer_deadline_secs: 1210,
      runner_hard_secs: 1230,
    })
    expect(budget("grok-cli", 1, 1)).toMatchObject({
      route_baseline_secs: 600,
      hard_budget_secs: 600,
      peer_deadline_secs: 610,
      runner_hard_secs: 630,
    })
    expect(budget("claude", 250, 1).hard_budget_secs).toBe(1500)
    expect(budget("claude", 1, 100_000).hard_budget_secs).toBe(1500)
    expect(budget("claude", 250, 100_000).hard_budget_secs).toBe(1500)
  })

  test("caps the worker budget while preserving nested lifecycle deltas", () => {
    expect(budget("claude", 1000, 1_000_000)).toMatchObject({
      hard_budget_secs: 2400,
      peer_deadline_secs: 2410,
      runner_hard_secs: 2430,
    })
  })

  test("treats an explicit hard-seconds value as the baseline before scaling", () => {
    expect(budget("claude", 400, 1, 3)).toMatchObject({
      route_baseline_secs: 3,
      hard_budget_secs: 6,
      peer_deadline_secs: 16,
      runner_hard_secs: 36,
    })
  })
})
