import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { devNull, tmpdir } from "node:os"
import path from "node:path"
setDefaultTimeout(15_000)


const SCRIPT = path.join(
  __dirname,
  "../../skills/ce-code-review/scripts/cross-model-review-manifest.mjs",
)
const tempRoots: string[] = []

function tempRoot(prefix: string): string {
  const root = mkdtempSync(path.join(tmpdir(), prefix))
  tempRoots.push(root)
  return root
}

afterAll(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true })
})

function git(repo: string, ...args: string[]): string {
  const result = spawnSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull },
  })
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`)
  }
  return result.stdout.trim()
}

function fixtureRepo(): { repo: string; base: string } {
  const repo = tempRoot("full-review-manifest-repo-")
  git(repo, "init", "-b", "main")
  git(repo, "config", "user.email", "test@example.com")
  git(repo, "config", "user.name", "Test")
  mkdirSync(path.join(repo, "src"), { recursive: true })
  writeFileSync(path.join(repo, "src/changed.ts"), "export const value = 1\n")
  writeFileSync(path.join(repo, "src/unchanged.ts"), "export { value } from './changed'\n")
  writeFileSync(path.join(repo, "tool.sh"), "#!/bin/sh\necho old\n")
  chmodSync(path.join(repo, "tool.sh"), 0o755)
  symlinkSync("src/changed.ts", path.join(repo, "changed-link"))
  git(repo, "add", ".")
  git(repo, "commit", "-m", "baseline")
  const base = git(repo, "rev-parse", "HEAD")

  writeFileSync(path.join(repo, "src/changed.ts"), "export const value = 2\n")
  git(repo, "add", "src/changed.ts")
  writeFileSync(path.join(repo, "src/changed.ts"), "export const value = 3\n")
  writeFileSync(path.join(repo, "tool.sh"), "#!/bin/sh\necho new\n")
  chmodSync(path.join(repo, "tool.sh"), 0o755)
  return { repo, base }
}

function prepare(
  repo: string,
  base: string,
  root: string,
  environment: Record<string, string> = {},
  captureTimeoutSecs = 30,
) {
  const input = path.join(root, "input.json")
  const manifest = path.join(root, "full-review-manifest.json")
  const snapshot = path.join(root, "snapshot")
  const diff = path.join(root, "review.diff")
  writeFileSync(input, JSON.stringify({
    version: 2,
    intent: "Review the complete tracked fixture change.",
    base_ref: base,
    capture_timeout_secs: captureTimeoutSecs,
  }))
  const result = spawnSync("node", [
    SCRIPT,
    "prepare",
    "--repo", repo,
    "--input", input,
    "--manifest-out", manifest,
    "--snapshot-out", snapshot,
    "--diff-out", diff,
  ], { encoding: "utf8", env: { ...process.env, ...environment } })
  return { result, manifest, snapshot, diff }
}


  test("rejects retired or route-bearing snapshot input", () => {
    const { repo, base } = fixtureRepo()
    const root = tempRoot("full-review-manifest-retired-input-")
    const input = path.join(root, "input.json")
    const manifest = path.join(root, "manifest.json")
    const snapshot = path.join(root, "snapshot")
    const diff = path.join(root, "review.diff")
    for (const value of [
      { version: 1, intent: "legacy", base_ref: base, capture_timeout_secs: 30 },
      { version: 2, intent: "routed", base_ref: base, route: "claude", capture_timeout_secs: 30 },
    ]) {
      writeFileSync(input, JSON.stringify(value))
      const result = spawnSync("node", [SCRIPT, "prepare", "--repo", repo, "--input", input, "--manifest-out", manifest, "--snapshot-out", snapshot, "--diff-out", diff], { encoding: "utf8" })
      expect(result.status).toBe(1)
    }
  })
describe("cross-model full-review manifest", () => {
  test("captures committed, staged, and unstaged tracked state in an immutable navigable snapshot", () => {
    const { repo, base } = fixtureRepo()
    const root = tempRoot("full-review-manifest-run-")
    const prepared = prepare(repo, base, root)

    expect(prepared.result.status, prepared.result.stderr).toBe(0)
    const manifest = JSON.parse(readFileSync(prepared.manifest, "utf8"))
    expect(manifest.version).toBe(2)
    expect(manifest.base_sha).toBe(base)
    expect(manifest.head_sha).toBe(git(repo, "rev-parse", "HEAD"))
    expect(manifest.changed_files.map((entry: { path: string }) => entry.path)).toEqual([
      "src/changed.ts",
      "tool.sh",
    ])
    expect(manifest.full_change_digest).toMatch(/^[0-9a-f]{64}$/)
    expect(manifest.estimated_diff_tokens).toBeGreaterThan(0)
    expect(manifest.capture).toMatchObject({
      snapshot_kind: "synthetic-git",
      tracked_file_count: 4,
      changed_file_count: 2,
      capture_timeout_secs: 30,
    })
    expect(manifest.capture.snapshot_base_sha).toMatch(/^[0-9a-f]{40}$/)
    expect(manifest.capture.snapshot_head_sha).toMatch(/^[0-9a-f]{40}$/)
    expect(Date.parse(manifest.capture.captured_at)).not.toBeNaN()

    expect(readFileSync(path.join(prepared.snapshot, "src/changed.ts"), "utf8")).toBe(
      "export const value = 3\n",
    )
    expect(readFileSync(path.join(prepared.snapshot, "src/unchanged.ts"), "utf8")).toContain(
      "./changed",
    )
    expect(lstatSync(path.join(prepared.snapshot, "changed-link")).isSymbolicLink()).toBe(true)
    expect(lstatSync(path.join(prepared.snapshot, "tool.sh")).mode & 0o111).not.toBe(0)
    expect(git(prepared.snapshot, "diff", "--name-only", "refs/ce-review/base", "HEAD", "--").split("\n").sort()).toEqual([
      "src/changed.ts",
      "tool.sh",
    ])
    expect(git(prepared.snapshot, "show", "refs/ce-review/base:src/changed.ts")).toContain("value = 1")
    expect(git(prepared.snapshot, "log", "-1", "--format=%H")).toBe(manifest.capture.snapshot_head_sha)
    expect(git(prepared.snapshot, "rev-list", "--count", "HEAD")).toBe("2")
    expect(JSON.parse(readFileSync(path.join(prepared.snapshot, ".cross-model-review/manifest.json"), "utf8"))).toEqual(manifest)
    expect(readFileSync(path.join(prepared.snapshot, ".cross-model-review/review.diff"))).toEqual(
      readFileSync(prepared.diff),
    )
  })

  test("preserves sparse tracked files from the index", () => {
    const repo = tempRoot("full-review-manifest-sparse-")
    git(repo, "init", "-b", "main")
    git(repo, "config", "user.email", "test@example.com")
    git(repo, "config", "user.name", "Test")
    mkdirSync(path.join(repo, "visible"), { recursive: true })
    mkdirSync(path.join(repo, "hidden"), { recursive: true })
    writeFileSync(path.join(repo, "visible/a.txt"), "visible\n")
    writeFileSync(path.join(repo, "hidden/b.txt"), "base hidden\n")
    git(repo, "add", ".")
    git(repo, "commit", "-m", "base")
    const base = git(repo, "rev-parse", "HEAD")
    writeFileSync(path.join(repo, "hidden/b.txt"), "changed hidden\n")
    git(repo, "commit", "-am", "change hidden")
    git(repo, "sparse-checkout", "init", "--cone")
    git(repo, "sparse-checkout", "set", "visible")
    expect(existsSync(path.join(repo, "hidden/b.txt"))).toBe(false)
    writeFileSync(path.join(repo, "visible/a.txt"), "working visible\n")
    const prepared = prepare(repo, base, tempRoot("full-review-manifest-sparse-run-"))
    expect(prepared.result.status, prepared.result.stderr).toBe(0)
    const manifest = JSON.parse(readFileSync(prepared.manifest, "utf8"))
    expect(manifest.tracked_files).toContainEqual(expect.objectContaining({ path: "hidden/b.txt", kind: "file", source_oid: expect.any(String) }))
    expect(readFileSync(path.join(prepared.snapshot, "hidden/b.txt"), "utf8")).toBe("changed hidden\n")
    expect(git(prepared.snapshot, "diff", "--name-only", "refs/ce-review/base", "HEAD", "--").split("\n").sort()).toEqual(["hidden/b.txt", "visible/a.txt"])
  })

  test("preserves sparse files also marked assume-unchanged", () => {
    const repo = tempRoot("full-review-manifest-sparse-assume-")
    git(repo, "init", "-b", "main")
    git(repo, "config", "user.email", "test@example.com")
    git(repo, "config", "user.name", "Test")
    mkdirSync(path.join(repo, "visible"), { recursive: true })
    mkdirSync(path.join(repo, "hidden"), { recursive: true })
    writeFileSync(path.join(repo, "visible/a.txt"), "visible\n")
    writeFileSync(path.join(repo, "hidden/b.txt"), "hidden\n")
    git(repo, "add", ".")
    git(repo, "commit", "-m", "base")
    const base = git(repo, "rev-parse", "HEAD")
    git(repo, "sparse-checkout", "init", "--cone")
    git(repo, "sparse-checkout", "set", "visible")
    git(repo, "update-index", "--assume-unchanged", "hidden/b.txt")
    writeFileSync(path.join(repo, "visible/a.txt"), "changed\n")
    const prepared = prepare(repo, base, tempRoot("full-review-manifest-sparse-assume-run-"))
    expect(prepared.result.status, prepared.result.stderr).toBe(0)
    const manifest = JSON.parse(readFileSync(prepared.manifest, "utf8"))
    expect(manifest.tracked_files).toContainEqual(expect.objectContaining({ path: "hidden/b.txt", source_oid: expect.any(String) }))
    expect(readFileSync(path.join(prepared.snapshot, "hidden/b.txt"), "utf8")).toBe("hidden\n")
  })

  test("rejects sparse index-backed symlinks that escape the repository", () => {
    const repo = tempRoot("full-review-manifest-sparse-link-")
    git(repo, "init", "-b", "main")
    git(repo, "config", "user.email", "test@example.com")
    git(repo, "config", "user.name", "Test")
    mkdirSync(path.join(repo, "visible"), { recursive: true })
    mkdirSync(path.join(repo, "hidden"), { recursive: true })
    writeFileSync(path.join(repo, "visible/a.txt"), "visible\n")
    symlinkSync("../../outside", path.join(repo, "hidden/escape"))
    git(repo, "add", ".")
    git(repo, "commit", "-m", "base")
    const base = git(repo, "rev-parse", "HEAD")
    writeFileSync(path.join(repo, "visible/a.txt"), "changed\n")
    git(repo, "sparse-checkout", "init", "--cone")
    git(repo, "sparse-checkout", "set", "visible")
    const prepared = prepare(repo, base, tempRoot("full-review-manifest-sparse-link-run-"))
    expect(prepared.result.status).toBe(1)
    expect(prepared.result.stderr).toContain("tracked symlink escapes the repository")
  })

  test("preserves non-UTF-8 diff bytes exactly", () => {
    const { repo, base } = fixtureRepo()
    writeFileSync(path.join(repo, "latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]))
    git(repo, "add", "latin1.txt")
    const root = tempRoot("full-review-manifest-binary-diff-")
    const prepared = prepare(repo, base, root)
    expect(prepared.result.status, prepared.result.stderr).toBe(0)
    const expected = spawnSync("git", ["diff", "--binary", "--full-index", "--no-ext-diff", "--no-color", base, "--"], { cwd: repo, env: { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull } }).stdout
    expect(readFileSync(prepared.diff)).toEqual(expected)
  })

  test("does not resurrect a staged-new file deleted from the worktree", () => {
    const { repo, base } = fixtureRepo()
    const vanished = path.join(repo, "vanished.txt")
    writeFileSync(vanished, "staged only\n")
    git(repo, "add", "vanished.txt")
    rmSync(vanished)
    const prepared = prepare(repo, base, tempRoot("full-review-manifest-vanished-add-"))
    expect(prepared.result.status, prepared.result.stderr).toBe(0)
    const manifest = JSON.parse(readFileSync(prepared.manifest, "utf8"))
    expect(manifest.tracked_files.some((entry: { path: string }) => entry.path === "vanished.txt")).toBe(false)
    expect(manifest.changed_files.some((entry: { path: string }) => entry.path === "vanished.txt")).toBe(false)
    expect(existsSync(path.join(prepared.snapshot, "vanished.txt"))).toBe(false)
  })

  test("captures unchanged gitlinks without materializing submodule contents", () => {
    const child = tempRoot("full-review-manifest-submodule-child-")
    git(child, "init", "-b", "main")
    git(child, "config", "user.email", "test@example.com")
    git(child, "config", "user.name", "Test")
    writeFileSync(path.join(child, "child.txt"), "child\n")
    git(child, "add", ".")
    git(child, "commit", "-m", "child")
    const { repo } = fixtureRepo()
    git(repo, "-c", "protocol.file.allow=always", "submodule", "add", child, "subm")
    git(repo, "commit", "-am", "add submodule")
    const base = git(repo, "rev-parse", "HEAD")
    writeFileSync(path.join(repo, "src/changed.ts"), "export const value = 9\n")
    const prepared = prepare(repo, base, tempRoot("full-review-manifest-submodule-"))
    expect(prepared.result.status, prepared.result.stderr).toBe(0)
    const manifest = JSON.parse(readFileSync(prepared.manifest, "utf8"))
    expect(manifest.tracked_files).toContainEqual(expect.objectContaining({ path: "subm", mode: "160000", kind: "gitlink" }))
    expect(existsSync(path.join(prepared.snapshot, "subm", "child.txt"))).toBe(false)
    expect(git(prepared.snapshot, "ls-files", "--stage", "subm")).toContain("160000")
  })

  test("rejects dirty gitlinks that cannot be represented in a Git tree", () => {
    const child = tempRoot("full-review-manifest-dirty-submodule-child-")
    git(child, "init", "-b", "main")
    git(child, "config", "user.email", "test@example.com")
    git(child, "config", "user.name", "Test")
    writeFileSync(path.join(child, "child.txt"), "child\n")
    git(child, "add", ".")
    git(child, "commit", "-m", "child")
    const { repo } = fixtureRepo()
    git(repo, "-c", "protocol.file.allow=always", "submodule", "add", child, "subm")
    git(repo, "commit", "-am", "add submodule")
    const base = git(repo, "rev-parse", "HEAD")
    writeFileSync(path.join(repo, "subm", "child.txt"), "dirty\n")
    const prepared = prepare(repo, base, tempRoot("full-review-manifest-dirty-submodule-"))
    expect(prepared.result.status).toBe(1)
    expect(prepared.result.stderr).toContain("dirty gitlink change cannot be represented safely")
  })

  test("enforces the capture timeout and removes partial outputs", () => {
    const { repo, base } = fixtureRepo()
    const root = tempRoot("full-review-manifest-timeout-")
    const bin = path.join(root, "bin")
    mkdirSync(bin)
    const realGit = Bun.which("git")
    expect(realGit).toBeTruthy()
    const shim = path.join(bin, "git")
    writeFileSync(shim, `#!/bin/sh\nsleep 2\nexec "${realGit}" "$@"\n`)
    chmodSync(shim, 0o755)

    const prepared = prepare(repo, base, root, { PATH: `${bin}:${process.env.PATH ?? ""}` }, 1)
    expect(prepared.result.status).toBe(1)
    expect(prepared.result.stderr).toContain("snapshot_capture_timeout")
    expect(existsSync(prepared.manifest)).toBe(false)
    expect(existsSync(prepared.snapshot)).toBe(false)
    expect(existsSync(prepared.diff)).toBe(false)
  })

  test("preserves pre-existing output paths when prepare refuses to overwrite", () => {
    const { repo, base } = fixtureRepo()
    const root = tempRoot("full-review-manifest-existing-output-")
    const existing = path.join(root, "full-review-manifest.json")
    writeFileSync(existing, "user-owned\n")
    const prepared = prepare(repo, base, root)
    expect(prepared.result.status).toBe(1)
    expect(prepared.result.stderr).toContain("output already exists")
    expect(readFileSync(existing, "utf8")).toBe("user-owned\n")
  })

  test("enforces the capture timeout during tracked-tree materialization", () => {
    const { repo, base } = fixtureRepo()
    const root = tempRoot("full-review-manifest-copy-timeout-")
    const realNode = process.execPath
    const shim = path.join(root, "slow-node")
    writeFileSync(shim, `#!/bin/sh\ncase "$*" in *materialize*) sleep 2 ;; esac\nexec "${realNode}" "$@"\n`)
    chmodSync(shim, 0o755)
    const input = path.join(root, "input.json")
    const manifest = path.join(root, "full-review-manifest.json")
    const snapshot = path.join(root, "snapshot")
    const diff = path.join(root, "review.diff")
    writeFileSync(input, JSON.stringify({ version: 2, intent: "test", base_ref: base, capture_timeout_secs: 1 }))
    const result = spawnSync(realNode, [SCRIPT, "prepare", "--repo", repo, "--input", input, "--manifest-out", manifest, "--snapshot-out", snapshot, "--diff-out", diff], { encoding: "utf8", env: { ...process.env, CROSS_MODEL_MATERIALIZER_NODE: shim } })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("snapshot_capture_timeout")
    expect(existsSync(manifest)).toBe(false)
    expect(existsSync(snapshot)).toBe(false)
    expect(existsSync(diff)).toBe(false)
  })

  test("uses sanitized Git metadata and exposes no unrelated refs", () => {
    const { repo, base } = fixtureRepo()
    git(repo, "config", "alias.peer-owned", "status")
    git(repo, "branch", "unrelated-review-history")
    const prepared = prepare(repo, base, tempRoot("full-review-manifest-sanitized-git-"))
    expect(prepared.result.status, prepared.result.stderr).toBe(0)
    const config = readFileSync(path.join(prepared.snapshot, ".git/config"), "utf8")
    expect(config).not.toContain("peer-owned")
    const unrelated = spawnSync("git", ["rev-parse", "--verify", "refs/heads/unrelated-review-history"], {
      cwd: prepared.snapshot,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull },
    })
    expect(unrelated.status).not.toBe(0)
    expect(git(prepared.snapshot, "show", "refs/ce-review/base:src/changed.ts")).toContain("value = 1")
  })

  test("does not expose ancestors or deleted historical blobs", () => {
    const { repo } = fixtureRepo()
    writeFileSync(path.join(repo, "historical-secret.txt"), "do not egress\n")
    git(repo, "add", "historical-secret.txt")
    git(repo, "commit", "-m", "temporary historical content")
    rmSync(path.join(repo, "historical-secret.txt"))
    git(repo, "add", "historical-secret.txt")
    git(repo, "commit", "-m", "remove historical content")
    const base = git(repo, "rev-parse", "HEAD")
    writeFileSync(path.join(repo, "src/changed.ts"), "export const value = 10\n")
    const prepared = prepare(repo, base, tempRoot("full-review-manifest-history-isolation-"))
    expect(prepared.result.status, prepared.result.stderr).toBe(0)
    expect(git(prepared.snapshot, "rev-list", "--count", "HEAD")).toBe("2")
    const secret = spawnSync("git", ["log", "--all", "--", "historical-secret.txt"], {
      cwd: prepared.snapshot,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull },
    })
    expect(secret.status).toBe(0)
    expect(secret.stdout).toBe("")
  })
  test("uses attempt input as the route baseline and ignores ambient overrides", () => {
    const { repo, base } = fixtureRepo()
    for (let index = 0; index < 398; index += 1) {
      const file = `src/extra-${String(index).padStart(3, "0")}.ts`
      writeFileSync(path.join(repo, file), "export const changed = true\n")
    }
    git(repo, "add", "src")
    const root = tempRoot("full-review-manifest-hard-secs-")
    const prepared = prepare(repo, base, root, { CROSS_MODEL_HARD_SECS: "99" })
    expect(prepared.result.status, prepared.result.stderr).toBe(0)
    const attemptDir = path.join(root, "adversarial-attempt-1-claude")
    mkdirSync(attemptDir)
    const input = path.join(attemptDir, "input.json")
    const attemptPath = path.join(attemptDir, "manifest.json")
    writeFileSync(input, JSON.stringify({ route: "claude", hard_baseline_secs: 3, route_receipt: { route: "claude", target: "claude", harness: "claude", model_requested: "claude-opus-5", effort_requested: "high", receipt_supported: true } }))
    const result = spawnSync("node", [SCRIPT, "prepare-attempt", "--snapshot-manifest", prepared.manifest, "--input", input, "--attempt-out", attemptPath], { encoding: "utf8", env: { ...process.env, CROSS_MODEL_HARD_SECS: "99" } })
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(readFileSync(attemptPath, "utf8"))).toMatchObject({
      route_baseline_secs: 3,
      hard_budget_secs: 6,
      peer_deadline_secs: 16,
      runner_hard_secs: 36,
    })
  })

  test("writes canonical no-job evidence from prepared artifacts", () => {
    const { repo, base } = fixtureRepo()
    const root = tempRoot("full-review-manifest-no-job-")
    const prepared = prepare(repo, base, root)
    expect(prepared.result.status, prepared.result.stderr).toBe(0)
    const attemptDir = path.join(root, "adversarial-attempt-1-claude")
    mkdirSync(attemptDir)
    const input = path.join(attemptDir, "input.json")
    const attempt = path.join(attemptDir, "manifest.json")
    const output = path.join(attemptDir, "no-job.json")
    writeFileSync(input, JSON.stringify({ route: "claude", hard_baseline_secs: 10, route_receipt: { route: "claude", target: "claude", harness: "claude", model_requested: "claude-opus-5", effort_requested: "high", receipt_supported: true } }))
    expect(spawnSync("node", [SCRIPT, "prepare-attempt", "--snapshot-manifest", prepared.manifest, "--input", input, "--attempt-out", attempt], { encoding: "utf8" }).status).toBe(0)
    const result = spawnSync("node", [SCRIPT, "write-no-job", "--manifest", prepared.manifest, "--attempt", attempt, "--out", output], { encoding: "utf8" })
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(readFileSync(output, "utf8"))).toMatchObject({ reviewer: "adversarial-claude", outcome: "failed", lifecycle: "no_job", terminal_reason: "no_job", producer_job_id: null, serving_family: "unknown", model_actual: "unverified", effort_actual: "unverified", independence_verified: false })
  })

  test("emits trusted attempt budget and digest without jq", () => {
    const { repo, base } = fixtureRepo()
    const root = tempRoot("full-review-manifest-attempt-fields-")
    const prepared = prepare(repo, base, root)
    const attemptDir = path.join(root, "adversarial-attempt-1-claude")
    mkdirSync(attemptDir)
    const input = path.join(attemptDir, "input.json")
    const attempt = path.join(attemptDir, "manifest.json")
    writeFileSync(input, JSON.stringify({ route: "claude", hard_baseline_secs: 3, route_receipt: { route: "claude", target: "claude", harness: "claude", model_requested: "claude-opus-5", effort_requested: "high", receipt_supported: true } }))
    expect(spawnSync("node", [SCRIPT, "prepare-attempt", "--snapshot-manifest", prepared.manifest, "--input", input, "--attempt-out", attempt], { encoding: "utf8" }).status).toBe(0)
    const result = spawnSync("node", [SCRIPT, "attempt-fields", "--attempt", attempt], { encoding: "utf8" })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout.trim()).toMatch(/^3 [0-9a-f]{64}$/)
  })

  test("rejects symlinked bound manifest and attempt topology", () => {
    const { repo, base } = fixtureRepo()
    const root = tempRoot("full-review-manifest-bound-symlink-")
    const prepared = prepare(repo, base, root)
    const attemptDir = path.join(root, "adversarial-attempt-1-claude")
    mkdirSync(attemptDir)
    const input = path.join(attemptDir, "input.json")
    const attempt = path.join(attemptDir, "manifest.json")
    writeFileSync(input, JSON.stringify({ route: "claude", route_receipt: { route: "claude", target: "claude", harness: "claude", model_requested: "claude-opus-5", effort_requested: "high", receipt_supported: true } }))
    expect(spawnSync("node", [SCRIPT, "prepare-attempt", "--snapshot-manifest", prepared.manifest, "--input", input, "--attempt-out", attempt], { encoding: "utf8" }).status).toBe(0)
    const boundManifest = path.join(root, "bound-manifest.json")
    const boundAttempt = path.join(attemptDir, "bound-attempt.json")
    symlinkSync(prepared.manifest, boundManifest)
    symlinkSync(attempt, boundAttempt)
    for (const args of [
      ["--bound-manifest", boundManifest, "--bound-attempt", attempt],
      ["--bound-manifest", prepared.manifest, "--bound-attempt", boundAttempt],
    ]) {
      const result = spawnSync("node", [SCRIPT, "validate-attempt", "--manifest", prepared.manifest, "--attempt", attempt, ...args], { encoding: "utf8" })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain("non-symlink")
    }
  })

  test("rejects symlinked attempt metadata during binding validation", () => {
    const { repo, base } = fixtureRepo()
    const root = tempRoot("full-review-manifest-attempt-symlink-")
    const prepared = prepare(repo, base, root)
    const attemptDir = path.join(root, "adversarial-attempt-1-claude")
    mkdirSync(attemptDir)
    const input = path.join(attemptDir, "input.json")
    const realAttempt = path.join(attemptDir, "real.json")
    const linkedAttempt = path.join(attemptDir, "manifest.json")
    writeFileSync(input, JSON.stringify({ route: "claude", route_receipt: { route: "claude", target: "claude", harness: "claude", model_requested: "claude-opus-5", effort_requested: "high", receipt_supported: true } }))
    expect(spawnSync("node", [SCRIPT, "prepare-attempt", "--snapshot-manifest", prepared.manifest, "--input", input, "--attempt-out", realAttempt], { encoding: "utf8" }).status).toBe(0)
    symlinkSync(realAttempt, linkedAttempt)
    const result = spawnSync("node", [SCRIPT, "validate-attempt", "--manifest", prepared.manifest, "--attempt", linkedAttempt], { encoding: "utf8" })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("non-symlink")
  })

  test("changes the digest when dirty tracked bytes change without moving HEAD", () => {
    const { repo, base } = fixtureRepo()
    const first = prepare(repo, base, tempRoot("full-review-manifest-first-"))
    expect(first.result.status).toBe(0)
    const firstManifest = JSON.parse(readFileSync(first.manifest, "utf8"))
    const head = git(repo, "rev-parse", "HEAD")

    writeFileSync(path.join(repo, "src/changed.ts"), "export const value = 4\n")
    const second = prepare(repo, base, tempRoot("full-review-manifest-second-"))
    expect(second.result.status).toBe(0)
    const secondManifest = JSON.parse(readFileSync(second.manifest, "utf8"))

    expect(git(repo, "rev-parse", "HEAD")).toBe(head)
    expect(secondManifest.head_sha).toBe(firstManifest.head_sha)
    expect(secondManifest.full_change_digest).not.toBe(firstManifest.full_change_digest)
  })


  test("rejects tracked symlinks that escape the captured repository", () => {
    const { repo, base } = fixtureRepo()
    symlinkSync("../outside.txt", path.join(repo, "escaping-link"))
    git(repo, "add", "escaping-link")
    const prepared = prepare(repo, base, tempRoot("full-review-manifest-escaping-link-"))
    expect(prepared.result.status).toBe(1)
    expect(prepared.result.stderr).toContain("tracked symlink escapes the repository")
  })

  test("preserves backslashes in tracked POSIX file names", () => {
    if (process.platform === "win32") return
    const { repo, base } = fixtureRepo()
    writeFileSync(path.join(repo, "tracked\\name.txt"), "tracked bytes\n")
    mkdirSync(path.join(repo, "tracked"), { recursive: true })
    writeFileSync(path.join(repo, "tracked/name.txt"), "untracked secret\n")
    git(repo, "add", "tracked\\name.txt")
    const prepared = prepare(repo, base, tempRoot("full-review-manifest-backslash-"))
    expect(prepared.result.status, prepared.result.stderr).toBe(0)
    expect(readFileSync(path.join(prepared.snapshot, "tracked\\name.txt"), "utf8")).toBe("tracked bytes\n")
    expect(existsSync(path.join(prepared.snapshot, "tracked/name.txt"))).toBe(false)
  })
  test("captures a tracked deletion in the complete changed-file manifest", () => {
    const { repo, base } = fixtureRepo()
    rmSync(path.join(repo, "tool.sh"))
    const prepared = prepare(repo, base, tempRoot("full-review-manifest-deletion-"))
    expect(prepared.result.status, prepared.result.stderr).toBe(0)
    const manifest = JSON.parse(readFileSync(prepared.manifest, "utf8"))
    expect(manifest.changed_files).toContainEqual(expect.objectContaining({
      path: "tool.sh", kind: "deleted", mode: "000000",
    }))
    expect(existsSync(path.join(prepared.snapshot, "tool.sh"))).toBe(false)
  })

  test("treats an index-only deletion as deleted when worktree bytes remain", () => {
    const { repo, base } = fixtureRepo()
    git(repo, "rm", "--cached", "tool.sh")
    expect(existsSync(path.join(repo, "tool.sh"))).toBe(true)
    const prepared = prepare(repo, base, tempRoot("full-review-manifest-index-deletion-"))
    expect(prepared.result.status, prepared.result.stderr).toBe(0)
    const manifest = JSON.parse(readFileSync(prepared.manifest, "utf8"))
    expect(manifest.changed_files).toContainEqual(expect.objectContaining({
      path: "tool.sh", kind: "deleted", mode: "000000",
    }))
    expect(existsSync(path.join(prepared.snapshot, "tool.sh"))).toBe(false)
  })

  test("fails closed when the captured snapshot no longer matches the manifest", () => {
    const { repo, base } = fixtureRepo()
    const prepared = prepare(repo, base, tempRoot("full-review-manifest-tamper-"))
    expect(prepared.result.status).toBe(0)
    writeFileSync(path.join(prepared.snapshot, "src/changed.ts"), "tampered\n")

    const result = spawnSync("node", [
      SCRIPT,
      "validate",
      "--manifest", prepared.manifest,
      "--snapshot", prepared.snapshot,
      "--diff", prepared.diff,
    ], { encoding: "utf8" })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("snapshot full_change_digest does not match manifest")
  })

  test("validates exact manifest accounting and treats insufficient evidence as incomplete", () => {
    const { repo, base } = fixtureRepo()
    const prepared = prepare(repo, base, tempRoot("full-review-manifest-accounting-"))
    expect(prepared.result.status).toBe(0)
    const resultPath = path.join(path.dirname(prepared.manifest), "result.json")
    writeFileSync(resultPath, JSON.stringify({
      review: { reviewer: "adversarial", findings: [], residual_risks: [], testing_gaps: [] },
      manifest_accounting: {
        directly_investigated: ["src/changed.ts"],
        insufficient_evidence: ["tool.sh"],
      },
    }))

    const result = spawnSync("node", [
      SCRIPT,
      "validate-result",
      "--manifest", prepared.manifest,
      "--result", resultPath,
    ], { encoding: "utf8" })
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ coverage_status: "incomplete" })

    writeFileSync(resultPath, JSON.stringify({
      review: { reviewer: "adversarial", findings: [], residual_risks: [], testing_gaps: [] },
      manifest_accounting: {
        directly_investigated: ["src/changed.ts"],
        insufficient_evidence: [],
      },
    }))
    const missing = spawnSync("node", [
      SCRIPT,
      "validate-result",
      "--manifest", prepared.manifest,
      "--result", resultPath,
    ], { encoding: "utf8" })
    expect(missing.status).toBe(1)
    expect(missing.stderr).toContain("manifest accounting must assign every changed path exactly once")
  })

  test("rejects malformed findings before complete coverage can publish", () => {
    const { repo, base } = fixtureRepo()
    const prepared = prepare(repo, base, tempRoot("full-review-manifest-malformed-finding-"))
    const resultPath = path.join(path.dirname(prepared.manifest), "malformed-result.json")
    writeFileSync(resultPath, JSON.stringify({
      review: { reviewer: "adversarial", findings: [{ title: "missing contract" }], residual_risks: [], testing_gaps: [] },
      manifest_accounting: {
        directly_investigated: ["src/changed.ts", "tool.sh"],
        insufficient_evidence: [],
      },
    }))
    const result = spawnSync("node", [SCRIPT, "validate-result", "--manifest", prepared.manifest, "--result", resultPath], { encoding: "utf8" })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("review.findings[0].severity is invalid")
  })

  test("builds a findings wrapper with required manifest accounting", () => {
    const root = tempRoot("full-review-manifest-schema-")
    const findings = path.join(root, "findings.json")
    const wrapper = path.join(root, "wrapper.json")
    writeFileSync(findings, JSON.stringify({
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      required: ["reviewer", "findings", "residual_risks", "testing_gaps"],
      properties: {
        reviewer: { type: "string" }, findings: { type: "array" },
        residual_risks: { type: "array" }, testing_gaps: { type: "array" },
      },
    }))
    const result = spawnSync("node", [SCRIPT, "build-schema", "--findings-schema", findings, "--out", wrapper], { encoding: "utf8" })
    expect(result.status, result.stderr).toBe(0)
    const schema = JSON.parse(readFileSync(wrapper, "utf8"))
    expect(schema.required).toEqual(["review", "manifest_accounting"])
    expect(schema.properties.review.required).toContain("findings")
    expect(schema.properties.manifest_accounting.required).toEqual([
      "directly_investigated", "insufficient_evidence",
    ])
    expect(schema.properties.manifest_accounting.properties.representative_groups).toBeUndefined()
  })

  test("rejects obsolete representative accounting", () => {
    const { repo, base } = fixtureRepo()
    const prepared = prepare(repo, base, tempRoot("full-review-manifest-invalid-accounting-"))
    const resultPath = path.join(path.dirname(prepared.manifest), "result.json")
    const review = { reviewer: "adversarial", findings: [], residual_risks: [], testing_gaps: [] }
    writeFileSync(resultPath, JSON.stringify({
      review,
      manifest_accounting: {
        directly_investigated: [],
        representative_groups: [{ source_path: "src/changed.ts", members: ["src/changed.ts", "tool.sh"], derivation: "generated" }],
        insufficient_evidence: [],
      },
    }))
    const result = spawnSync("node", [SCRIPT, "validate-result", "--manifest", prepared.manifest, "--result", resultPath], { encoding: "utf8" })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("unsupported fields")
  })

  test("rejects unsafe output roots before writing artifacts", () => {
    const { repo, base } = fixtureRepo()
    const root = tempRoot("full-review-manifest-unsafe-")
    const target = path.join(root, "target")
    const link = path.join(root, "linked")
    mkdirSync(target)
    symlinkSync(target, link)
    const prepared = prepare(repo, base, link)
    expect(prepared.result.status).toBe(1)
    expect(prepared.result.stderr).toContain("output directory must not be a symlink")
    expect(existsSync(path.join(target, "full-review-manifest.json"))).toBe(false)
  })
})
