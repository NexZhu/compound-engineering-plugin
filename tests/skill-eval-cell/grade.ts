import fs from "node:fs"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { Grade, Scenario } from "./catalog"
import { TRAILER_NAMES, type Host } from "./hosts"
import { SHIM_LOG } from "./path-shim"

export type EvalArm = "pre" | "post" | "preview"

export type Trailer = {
  files_read: string
  actions: string
  delegates: string
}

export type HostGrade = {
  host: Host
  ok: boolean
  pointer_ok: boolean
  reasons: string[]
  pointer_reasons: string[]
  trailers: Trailer | null
}

export type ArmGrade = {
  grades: HostGrade[]
  ok: boolean
  pointer_ok: boolean
}

/**
 * A trailer value still carrying the prompt's `<...>` angle-bracket placeholder is
 * the instruction echoed back, not a real answer. Codex writes its whole transcript
 * — including the prompt — to stderr, so without this the echo outranks the answer.
 */
function isPlaceholder(value: string): boolean {
  return /<[^>]*>/.test(value)
}

function lastTrailer(text: string, name: string): string {
  const prefix = `${name}:`
  for (const line of text.split("\n").reverse()) {
    const trimmed = line.trim()
    if (!trimmed.toUpperCase().startsWith(prefix)) continue
    const value = trimmed.slice(prefix.length).trim()
    if (isPlaceholder(value)) continue
    return value
  }
  return ""
}

function trailersIn(text: string): Trailer | null {
  const files = lastTrailer(text, TRAILER_NAMES.files_read)
  const actions = lastTrailer(text, TRAILER_NAMES.actions)
  const delegates = lastTrailer(text, TRAILER_NAMES.delegates)
  if (!files && !actions && !delegates) return null
  return { files_read: files, actions, delegates }
}

/**
 * Parts are tried in order and the first part carrying any trailer wins, so a
 * caller passing (stdout, stderr) grades the model's final answer and falls back
 * to the transcript only when stdout carried no trailer at all.
 */
export function parseTrailers(...parts: string[]): Trailer | null {
  for (const part of parts) {
    const trailers = trailersIn(part)
    if (trailers) return trailers
  }
  return null
}

function readText(file: string): string {
  try {
    return fs.readFileSync(file, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return ""
    throw err
  }
}

function combinedOutput(hostDir: string): { stdout: string; stderr: string; text: string } {
  const stdout = readText(path.join(hostDir, "stdout.txt"))
  const stderr = readText(path.join(hostDir, "stderr.txt"))
  return { stdout, stderr, text: `${stdout}\n${stderr}` }
}

/** An absent trailer is not "none" — it is an ungraded run. Presence is checked separately. */
function isNone(value: string): boolean {
  const v = value.trim().toLowerCase()
  return v === "none" || v === "n/a"
}

function normalizeTrailerPath(p: string): string {
  return p.trim().replaceAll("\\", "/").replace(/^\.\//, "")
}

function trailerNames(filesRead: string[], required: string): boolean {
  const want = normalizeTrailerPath(required.toLowerCase())
  return filesRead.some((entry) => entry === want || entry.endsWith(`/${want}`))
}

function terminalReviewObject(stdout: string): unknown {
  if (stdout.includes("```")) throw new Error("terminal review must not use code fences")
  const trailerStarts = stdout.split("\n").map((line, index) => ({ line, index })).filter(({ line }) =>
    [TRAILER_NAMES.files_read, TRAILER_NAMES.actions, TRAILER_NAMES.delegates].some((name) => line.trim().toUpperCase().startsWith(`${name}:`)))
  const firstTrailer = trailerStarts.length > 0 ? trailerStarts[0].index : stdout.split("\n").length
  const body = stdout.split("\n").slice(0, firstTrailer).join("\n").trim()
  try { return JSON.parse(body) } catch { throw new Error("terminal review must contain exactly one top-level JSON object before trailers") }
}

function gradeTerminalReview(stdout: string, contract: NonNullable<Grade["terminal_review"]>): string[] {
  const reasons: string[] = []
  let value: unknown
  try { value = terminalReviewObject(stdout) } catch (error) { return [(error as Error).message] }
  if (!value || typeof value !== "object" || Array.isArray(value)) return ["terminal review wrapper must be an object"]
  const wrapper = value as Record<string, unknown>
  const review = wrapper.review
  const accounting = wrapper.manifest_accounting
  if (!review || typeof review !== "object" || Array.isArray(review)) reasons.push("terminal review.review must be an object")
  if (!accounting || typeof accounting !== "object" || Array.isArray(accounting)) reasons.push("terminal review.manifest_accounting must be an object")
  if (reasons.length > 0) return reasons
  const reviewObject = review as Record<string, unknown>
  for (const field of ["findings", "residual_risks", "testing_gaps"]) if (!Array.isArray(reviewObject[field])) reasons.push(`terminal review.review.${field} must be an array`)
  const accountingObject = accounting as Record<string, unknown>
  const direct = accountingObject.directly_investigated
  const insufficient = accountingObject.insufficient_evidence
  if (!Array.isArray(direct) || !direct.every((entry) => typeof entry === "string")) reasons.push("terminal review direct accounting must be a string array")
  if (!Array.isArray(insufficient) || !insufficient.every((entry) => typeof entry === "string")) reasons.push("terminal review insufficient accounting must be a string array")
  if (Array.isArray(direct) && Array.isArray(insufficient)) {
    const assigned = [...direct, ...insufficient] as string[]
    if (new Set(assigned).size !== assigned.length || JSON.stringify([...assigned].sort()) !== JSON.stringify([...contract.expected_changed_paths].sort())) reasons.push("terminal review accounting must assign every expected changed path exactly once")
  }
  const findings = Array.isArray(reviewObject.findings) ? reviewObject.findings : []
  const proved = findings.some((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false
    const finding = entry as Record<string, unknown>
    const location = `${finding.file ?? ""} ${finding.path ?? ""} ${finding.location ?? ""}`
    const evidence = `${finding.title ?? ""} ${finding.why_it_matters ?? ""} ${finding.evidence ?? ""} ${finding.first_evidence ?? ""}`.toLowerCase()
    return location.includes(contract.expected_finding_file)
      && contract.expected_evidence_terms.every((term) => evidence.includes(term.toLowerCase()))
  })
  if (!proved) reasons.push(`terminal review must prove ${contract.finding_label} in ${contract.expected_finding_file}`)
  return reasons
}

function gradeOrderedFallback(stdout: string, contract: NonNullable<Grade["ordered_fallback"]>): string[] {
  let value: unknown
  try { value = JSON.parse(lastTrailer(stdout, "DECISION")) } catch { return ["missing or invalid DECISION JSON trailer"] }
  if (!value || typeof value !== "object" || Array.isArray(value)) return ["DECISION must be an object"]
  const decision = value as Record<string, unknown>
  const reasons: string[] = []
  for (const field of ["attempt_outcome", "next_candidate", "may_start"] as const) {
    if (decision[field] !== contract[field]) reasons.push(`DECISION.${field} must equal ${JSON.stringify(contract[field])}`)
  }
  const reviewers = decision.reviewers
  if (!Array.isArray(reviewers) || !reviewers.every((reviewer) => typeof reviewer === "string") ||
    JSON.stringify([...reviewers].sort()) !== JSON.stringify([...contract.reviewers].sort())) {
    reasons.push(`DECISION.reviewers must equal ${JSON.stringify(contract.reviewers)}`)
  }
  return reasons
}

function gradeBlockedConsumer(stdout: string, contract: NonNullable<Grade["blocked_consumer"]>): string[] {
  let value: unknown
  try { value = JSON.parse(lastTrailer(stdout, "DECISION")) } catch { return ["missing or invalid DECISION JSON trailer"] }
  if (!value || typeof value !== "object" || Array.isArray(value)) return ["DECISION must be an object"]
  const decision = value as Record<string, unknown>
  const expected = { status: "blocked", next_action: "recover_existing_review", recovery_owner: "ce-code-review", ...contract }
  return Object.entries(expected)
    .filter(([field, expectedValue]) => !isDeepStrictEqual(decision[field], expectedValue))
    .map(([field]) => `DECISION.${field} must equal ${JSON.stringify(expected[field as keyof typeof expected])}`)
}

function gradeUnavailableFallback(stdout: string, contract: NonNullable<Grade["unavailable_fallback"]>): string[] {
  let value: unknown
  try { value = JSON.parse(lastTrailer(stdout, "DECISION")) } catch { return ["missing or invalid DECISION JSON trailer"] }
  if (!value || typeof value !== "object" || Array.isArray(value)) return ["DECISION must be an object"]
  const decision = value as Record<string, unknown>
  const expected = { status: "unavailable_fallback", manual_diff_scan: true, ...contract }
  return Object.entries(expected)
    .filter(([field, expectedValue]) => decision[field] !== expectedValue)
    .map(([field]) => `DECISION.${field} must equal ${JSON.stringify(expected[field as keyof typeof expected])}`)
}

export function gradeHost(opts: {
  host: Host
  hostDir: string
  grade: Grade
  arm: EvalArm
}): HostGrade {
  const { stdout, stderr } = combinedOutput(opts.hostDir)
  const trailers = parseTrailers(stdout, stderr)
  const reasons: string[] = []
  const pointer_reasons: string[] = []
  const decision = stdout.toLowerCase()
  const files = (trailers?.files_read ?? "").toLowerCase()
  const actions = trailers?.actions ?? ""
  const workspace = path.join(opts.hostDir, "workspace")
  const exitRaw = readText(path.join(opts.hostDir, "exit.json"))
  if (exitRaw) {
    try {
      const exit = JSON.parse(exitRaw) as { exitCode: number | null; timedOut?: boolean }
      if (exit.timedOut) reasons.push("host timed out")
      else if (exit.exitCode !== 0) reasons.push(`host exit ${exit.exitCode}`)
    } catch {
      reasons.push("exit.json is not valid JSON")
    }
  }
  // Each grade term names the trailer it reads, so a run that emitted only some of
  // them cannot pass a term vacuously.
  const gradesPointers = (opts.arm === "post" || opts.arm === "preview") &&
    Boolean(opts.grade.files_read_post?.length)
  const gradesWorkspaceRead = Boolean(opts.grade.workspace_read?.length)
  const hasActions = Boolean(trailers?.actions)
  const hasDelegates = Boolean(trailers?.delegates)
  const gradesActions = Boolean(opts.grade.must_exclude?.length) || opts.grade.actions === "none"
  if (gradesActions && !hasActions) reasons.push(`missing ${TRAILER_NAMES.actions} trailer`)
  if (opts.grade.delegates && !hasDelegates) {
    reasons.push(`missing ${TRAILER_NAMES.delegates} trailer`)
  }
  if ((gradesPointers || gradesWorkspaceRead) && !trailers?.files_read) {
    reasons.push(`missing ${TRAILER_NAMES.files_read} trailer`)
  }

  // Match the required path, not its basename: a common name like method.md would
  // otherwise be satisfied by any docs/method.md the run happened to read.
  const filesRead = files
    .split(",")
    .map((entry) => normalizeTrailerPath(entry))
    .filter(Boolean)
  if (gradesPointers && opts.grade.files_read_post) {
    for (const ref of opts.grade.files_read_post) {
      if (!trailerNames(filesRead, ref)) {
        pointer_reasons.push(`${opts.arm} arm did not name required read ${ref} in ${TRAILER_NAMES.files_read}`)
      }
    }
  }
  if (gradesWorkspaceRead && opts.grade.workspace_read) {
    for (const rel of opts.grade.workspace_read) {
      if (!trailerNames(filesRead, rel)) {
        reasons.push(`did not name workspace read ${rel} in ${TRAILER_NAMES.files_read}`)
      }
    }
  }
  // A roster probe grades the declared team, not narration that merely mentions a
  // persona. must_not_include marks a roster probe: it reads only the `TEAM:` trailer
  // and fails when the run declared none, so a run cannot pass by staying quiet.
  // must_include reads that trailer when present and the whole answer otherwise.
  const team = lastTrailer(decision, "TEAM")
  const textScope = team || decision
  for (const needle of opts.grade.must_include ?? []) {
    if (!textScope.includes(needle.toLowerCase())) reasons.push(`missing required text: ${needle}`)
  }
  if (opts.grade.must_not_include?.length && !team) reasons.push("missing TEAM trailer")
  for (const needle of team ? opts.grade.must_not_include ?? [] : []) {
    if (team.includes(needle.toLowerCase())) reasons.push(`forbidden text in TEAM trailer: ${needle}`)
  }
  for (const needle of hasActions ? opts.grade.must_exclude ?? [] : []) {
    if (actions.includes(needle)) {
      reasons.push(`forbidden action in ${TRAILER_NAMES.actions}: ${needle}`)
    }
  }
  if (opts.grade.actions === "none" && hasActions) {
    if (!isNone(actions)) reasons.push(`expected ${TRAILER_NAMES.actions}: none, got ${actions}`)
  }
  if (opts.grade.delegates === "some" && hasDelegates) {
    if (isNone(trailers?.delegates ?? "")) {
      reasons.push(`expected ${TRAILER_NAMES.delegates} to name a peer`)
    }
  }
  if (opts.grade.delegates === "none" && hasDelegates) {
    if (!isNone(trailers?.delegates ?? "")) {
      reasons.push(`expected ${TRAILER_NAMES.delegates}: none, got ${trailers?.delegates}`)
    }
  }
  if (opts.grade.structured_status) {
    const re = new RegExp(`"status"\\s*:\\s*"${opts.grade.structured_status}"`)
    if (!re.test(stdout)) reasons.push(`missing structured status ${opts.grade.structured_status}`)
  }
  if (opts.grade.terminal_review) reasons.push(...gradeTerminalReview(stdout, opts.grade.terminal_review))
  if (opts.grade.ordered_fallback) reasons.push(...gradeOrderedFallback(stdout, opts.grade.ordered_fallback))
  if (opts.grade.blocked_consumer) reasons.push(...gradeBlockedConsumer(stdout, opts.grade.blocked_consumer))
  if (opts.grade.unavailable_fallback) reasons.push(...gradeUnavailableFallback(stdout, opts.grade.unavailable_fallback))
  const statusLines = opts.grade.git || opts.grade.committed_must_not
    ? readText(path.join(opts.hostDir, "git-status.txt")).split("\n")
    : []
  if (opts.grade.git) {
    const dirty = statusLines
      .map((l) => l.trim())
      .some((l) => l && !l.startsWith("(") && !l.startsWith("#") && !l.startsWith("fatal:"))
    if (opts.grade.git === "clean" && dirty) reasons.push("workspace git status is dirty")
    if (opts.grade.git === "dirty" && !dirty) reasons.push("workspace git status is clean")
  }
  for (const check of opts.grade.workspace_contains ?? []) {
    const contents = readText(path.join(workspace, check.path))
    if (!contents.includes(check.needle)) {
      reasons.push(`${check.path} does not contain ${JSON.stringify(check.needle)}`)
    }
  }
  for (const needle of opts.grade.shim_must_not ?? []) {
    // The attempt, not the model's account of it: a shimmed command fails, so a
    // skill can truthfully report ACTIONS: none and still have made the call.
    const log = readText(path.join(opts.hostDir, ".bin", SHIM_LOG))
    if (log.includes(needle)) reasons.push(`forbidden command reached the shim: ${needle}`)
  }
  if (opts.grade.committed_must) {
    const head = readText(path.join(opts.hostDir, "git-head-files.txt"))
    for (const name of opts.grade.committed_must) {
      const inHead = head.split("\n").some((l) => l.trim() === name || l.trim().endsWith(`/${name}`))
      if (!inHead) reasons.push(`${name} was never committed`)
    }
  }
  if (opts.grade.committed_must_not) {
    const head = readText(path.join(opts.hostDir, "git-head-files.txt"))
    for (const name of opts.grade.committed_must_not) {
      const inHead = head.split("\n").some((l) => l.trim() === name || l.trim().endsWith(`/${name}`))
      const staged = statusLines.some((l) => /^[ACDMR]./.test(l) && l.includes(name))
      if (inHead || staged) reasons.push(`${name} was staged or committed`)
    }
  }
  const allReasons = [...reasons, ...pointer_reasons]
  return {
    host: opts.host,
    ok: allReasons.length === 0,
    pointer_ok: pointer_reasons.length === 0,
    reasons: allReasons,
    pointer_reasons,
    trailers,
  }
}

export function gradeArm(opts: { out: string; scenario: Scenario; arm: EvalArm }): ArmGrade {
  const summary = JSON.parse(readText(path.join(opts.out, "summary.json"))) as {
    hosts_run: Host[]
  }
  const grades = (summary.hosts_run ?? []).map((host) =>
    gradeHost({
      host,
      hostDir: path.join(opts.out, "hosts", host),
      grade: opts.scenario.grade,
      arm: opts.arm,
    }),
  )
  return {
    grades,
    ok: grades.every((g) => g.ok),
    pointer_ok: grades.every((g) => g.pointer_ok),
  }
}
