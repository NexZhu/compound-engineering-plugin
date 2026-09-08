#!/usr/bin/env node
import { constants, lstat, open, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const MANIFEST_HELPER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cross-model-review-manifest.mjs')

const SHA_PATTERN = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/
const TERMINAL_STATUSES = new Set(['complete', 'degraded', 'failed'])
const VERDICTS = new Set(['Ready to merge', 'Ready with fixes', 'Not ready'])
const FINDING_CONFIDENCES = new Set([0, 25, 50, 75, 100])
const FINDING_SEVERITIES = new Set(['P0', 'P1', 'P2', 'P3'])
const FINDING_AUTOFIX_CLASSES = new Set(['gated_auto', 'manual', 'advisory'])
const FINDING_OWNERS = new Set(['downstream-resolver', 'human', 'release'])
const ACTIONABLE_AUTOFIX_CLASSES = new Set(['gated_auto', 'manual'])
const LOCAL_REVIEWER_IDENTITIES = new Map([
  ['correctness', 'correctness-reviewer'],
  ['project-standards', 'project-standards-reviewer'],
  ['testing', 'testing-reviewer'],
  ['maintainability', 'maintainability-reviewer'],
  ['agent-native', 'agent-native-reviewer'],
  ['learnings', 'learnings-researcher'],
  ['security', 'security-reviewer'],
  ['performance', 'performance-reviewer'],
  ['api-contract', 'api-contract-reviewer'],
  ['data-migration', 'data-migration-reviewer'],
  ['reliability', 'reliability-reviewer'],
  ['adversarial', 'adversarial-reviewer'],
  ['previous-comments', 'previous-comments-reviewer'],
  ['julik-frontend-races', 'julik-frontend-races-reviewer'],
  ['swift-ios', 'swift-ios-reviewer'],
])
const FINDING_REVIEWER_IDENTITIES = new Map([...LOCAL_REVIEWER_IDENTITIES].map(([persona, identity]) => [persona, identity]))

function fail(message) {
  throw new Error(message)
}

function object(value, field) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(`${field} must be an object`)
  }
  return value
}

function string(value, field, { nonempty = false } = {}) {
  if (typeof value !== 'string') fail(`${field} must be a string`)
  if (nonempty && value.trim() === '') fail(`${field} must be non-empty`)
  return value
}

function boolean(value, field) {
  if (typeof value !== 'boolean') fail(`${field} must be a boolean`)
  return value
}

function array(value, field) {
  if (!Array.isArray(value)) fail(`${field} must be an array`)
  return value
}

function stringArray(value, field) {
  return array(value, field).map((entry, index) =>
    string(entry, `${field}[${index}]`, { nonempty: true }),
  )
}

function unique(values, field) {
  if (new Set(values).size !== values.length) fail(`${field} must not contain duplicates`)
}

function integer(value, field, { minimum } = {}) {
  if (!Number.isInteger(value)) fail(`${field} must be an integer`)
  if (minimum !== undefined && value < minimum) fail(`${field} must be at least ${minimum}`)
  return value
}

function nullableString(value, field) {
  if (value !== null) string(value, field, { nonempty: true })
  return value
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]),
    )
  }
  return value
}

function repoGit(repo, args) {
  try {
    return execFileSync('git', ['-C', repo, ...args], {
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  } catch (error) {
    fail(`trusted repository evidence failed: ${error.stderr?.toString().trim() || error.message}`)
  }
}

function canonicalLocalIdentity(repo, baseSha, branch, headSha, changedPaths, fullChangeDigest = null) {
  const actualBranch = repoGit(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  const actualHead = repoGit(repo, ['rev-parse', '--verify', 'HEAD^{commit}'])
  const actualBase = repoGit(repo, ['merge-base', 'HEAD', baseSha])
  if (actualBranch !== branch || actualHead !== headSha || actualBase !== baseSha) fail('trusted repository identity disagrees with the review receipt')
  const actualPaths = repoGit(repo, ['diff', '--name-only', '--no-renames', '-z', baseSha, '--']).split('\0').filter(Boolean).sort()
  if (JSON.stringify(actualPaths) !== JSON.stringify([...changedPaths].sort())) fail('trusted repository changed paths disagree with the review scope')
  if (fullChangeDigest !== null) {
    const current = JSON.parse(execFileSync(process.execPath, [MANIFEST_HELPER, 'current-identity', '--repo', repo, '--base', baseSha], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } }))
    if (current.full_change_digest !== fullChangeDigest) fail('trusted repository tracked bytes disagree with the review receipt')
  }
}

async function withPrivateCopy(directory, basename, bytes, callback) {
  const copyPath = path.join(directory, `.${basename}.${randomUUID()}.tmp`)
  let handle
  try {
    handle = await open(copyPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)
    await handle.writeFile(bytes)
    await handle.sync()
    await handle.close()
    handle = null
    return await callback(copyPath)
  } finally {
    if (handle) await handle.close().catch(() => {})
    await rm(copyPath, { force: true }).catch(() => {})
  }
}

function validateTrustedManifest(validationPath, boundManifestPath, manifest) {
  const snapshotPath = string(manifest.snapshot_path, 'trusted manifest snapshot_path', { nonempty: true })
  const diffPath = string(manifest.diff_path, 'trusted manifest diff_path', { nonempty: true })
  try {
    execFileSync(process.execPath, [MANIFEST_HELPER, 'validate', '--manifest', validationPath, '--bound-manifest', boundManifestPath, '--snapshot', snapshotPath, '--diff', diffPath], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    fail(`trusted manifest validation failed: ${error.stderr?.toString().trim() || error.message}`)
  }
}

function trustedPeerEvidence(value, field) {
  const evidence = object(value, field)
  return {
    status: evidence.coverage_status,
    terminal_reason: evidence.coverage_status === 'complete' ? null : 'insufficient_evidence',
    base_sha: evidence.base_sha,
    head_sha: evidence.head_sha,
    branch: evidence.branch,
    full_change_digest: evidence.full_change_digest,
    hard_budget_secs: evidence.hard_budget_secs,
    route: evidence.cross_model_route,
    target: evidence.cross_model_target,
    harness: evidence.cross_model_harness,
    host_serving_family: evidence.host_serving_family,
    serving_family: evidence.serving_family,
    model_requested: evidence.model_requested,
    model_actual: evidence.model_actual,
    effort_requested: evidence.effort_requested,
    effort_actual: evidence.effort_actual,
    receipt_supported: evidence.receipt_supported,
    independence_verified: evidence.independence_verified,
    producer_job_id: evidence.producer_job_id,
    manifest_accounting: evidence.manifest_accounting,
  }
}

function peerFindingFingerprint(finding) {
  return JSON.stringify(canonicalize({
    title: finding.title.toLowerCase().trim().replace(/\s+/g, ' '),
    severity: finding.severity,
    file: finding.file.trim().toLowerCase(),
    line: String(finding.line).trim(),
    confidence: finding.confidence,
    autofix_class: finding.autofix_class,
    owner: finding.owner,
    requires_verification: finding.requires_verification,
    pre_existing: finding.pre_existing,
    suggested_fix: finding.suggested_fix,
    first_evidence: finding.first_evidence,
    why_it_matters: finding.why_it_matters,
    evidence: finding.evidence,
  }))
}

function validateFindingReviewers(findings, completedReviewers, expectedPeer = null, peerArtifact = null) {
  const completed = new Set(completedReviewers)
  const peerFindings = new Set((peerArtifact?.findings ?? []).map(peerFindingFingerprint))
  for (let index = 0; index < findings.length; index += 1) {
    const finding = findings[index]
    for (const reviewer of finding.reviewers) {
      const identity = FINDING_REVIEWER_IDENTITIES.get(reviewer) ?? reviewer
      if (!completed.has(identity)) fail(`findings[${index}] reviewer ${reviewer} has no completed canonical reviewer`)
      if (identity === expectedPeer && !peerFindings.has(peerFindingFingerprint(finding))) fail(`findings[${index}] peer attribution is not present in the trusted peer artifact`)
    }
    if (expectedPeer && finding.independent_reviewers.includes(expectedPeer) && peerArtifact?.independence_verified !== true) fail(`findings[${index}] cannot claim unattested peer independence`)
  }
}
function validateProgressArtifact(progress, evidence, reviewer) {
  if (!progress) fail(`failed cross-model attempt ${reviewer} requires trusted progress artifact evidence`)
  if (progress.provider !== evidence.target || progress.route !== evidence.route || progress.terminal_reason !== evidence.terminal_reason || progress.base_sha !== evidence.base_sha || progress.head_sha !== evidence.head_sha || progress.branch !== evidence.branch || progress.full_change_digest !== evidence.full_change_digest || progress.hard_budget_secs !== evidence.hard_budget_secs || progress.requested_model !== evidence.model_requested || progress.producer_job_id !== evidence.producer_job_id || progress.effort_requested !== evidence.effort_requested || progress.host_serving_family !== evidence.host_serving_family || progress.serving_family !== evidence.serving_family || progress.model_actual !== evidence.model_actual || progress.effort_actual !== evidence.effort_actual || progress.receipt_supported !== evidence.receipt_supported || progress.independence_verified !== evidence.independence_verified) fail(`trusted progress artifact disagrees with cross-model attempt ${reviewer}`)
}

function validateTrustedEvidence(root, validatedCrossModelReceipt, options, snapshotManifest, attemptArtifacts) {
  if (!options.repo) return
  const evidence = validatedCrossModelReceipt.evidence
  const remoteScope = root.scope.mode === 'pr-remote' || root.scope.mode === 'branch-remote'
  if (!remoteScope) canonicalLocalIdentity(options.repo, root.review_receipt.base_sha, root.review_receipt.branch, root.review_receipt.head_sha, root.scope.changed_paths, root.review_receipt.full_change_digest)
  validateFindingReviewers(root.findings, root.review_receipt.completed_reviewers)
  if (evidence.status === 'not_started') return
  if (remoteScope) fail('started cross-model coverage is invalid for remote scope')
  if (!snapshotManifest) fail('started cross-model coverage requires trusted manifest evidence')
  const manifestPaths = stringArray(snapshotManifest.changed_files?.map((entry) => entry?.path), 'trusted manifest changed paths').sort()
  if (snapshotManifest.base_sha !== root.review_receipt.base_sha || snapshotManifest.head_sha !== root.review_receipt.head_sha || snapshotManifest.branch !== root.review_receipt.branch || snapshotManifest.full_change_digest !== root.review_receipt.full_change_digest || JSON.stringify(manifestPaths) !== JSON.stringify([...root.scope.changed_paths].sort())) fail('trusted manifest disagrees with canonical review identity')
  let acceptedPeer = null
  for (let index = 0; index < validatedCrossModelReceipt.attempts.length; index += 1) {
    const attempt = validatedCrossModelReceipt.attempts[index]
    const artifacts = attemptArtifacts[index]
    if (artifacts.attempt.route !== attempt.evidence.route || artifacts.attempt.hard_budget_secs !== attempt.evidence.hard_budget_secs || artifacts.attempt.full_change_digest !== attempt.evidence.full_change_digest) fail(`trusted attempt metadata disagrees with ${attempt.reviewer}`)
    const routeReceipt = artifacts.attempt.route_receipt
    if (routeReceipt.route !== attempt.evidence.route || routeReceipt.target !== attempt.evidence.target || routeReceipt.harness !== attempt.evidence.harness || routeReceipt.model_requested !== attempt.evidence.model_requested || routeReceipt.effort_requested !== attempt.evidence.effort_requested || routeReceipt.receipt_supported !== attempt.evidence.receipt_supported) fail(`trusted route receipt disagrees with ${attempt.reviewer}`)
    if (attempt.lifecycle === 'no_job') {
      if (!artifacts.noJob) fail(`no-job cross-model attempt ${attempt.reviewer} requires its canonical helper artifact`)
      if (JSON.stringify(canonicalize(artifacts.noJob)) !== JSON.stringify(canonicalize(attempt.evidence))) fail(`trusted no-job artifact disagrees with cross-model attempt ${attempt.reviewer}`)
      continue
    }
    if (typeof attempt.evidence.producer_job_id !== 'string' || attempt.evidence.producer_job_id.trim() === '' || attempt.evidence.producer_job_id === 'unverified') fail(`cross-model attempt ${attempt.reviewer} lacks collected job identity`)
    if (attempt.outcome === 'failed') {
      if (artifacts.runnerFailure) {
        if (JSON.stringify(canonicalize(artifacts.runnerFailure)) !== JSON.stringify(canonicalize(attempt.evidence))) fail(`trusted runner terminal evidence disagrees with cross-model attempt ${attempt.reviewer}`)
      } else validateProgressArtifact(artifacts.progress, attempt.evidence, attempt.reviewer)
    } else {
      if (!artifacts.peer || artifacts.peer.reviewer !== attempt.reviewer) fail(`completed cross-model attempt ${attempt.reviewer} requires its matching trusted peer artifact`)
      if (JSON.stringify(canonicalize(trustedPeerEvidence(artifacts.peer, 'trusted peer artifact'))) !== JSON.stringify(canonicalize(crossModelProjection(attempt.evidence)))) fail(`trusted peer artifact disagrees with cross-model attempt ${attempt.reviewer}`)
      acceptedPeer = artifacts.peer
    }
  }
  if (validatedCrossModelReceipt.acceptedReviewer && validatedCrossModelReceipt.acceptedReviewer !== 'adversarial-reviewer') validateFindingReviewers(root.findings, root.review_receipt.completed_reviewers, validatedCrossModelReceipt.acceptedReviewer, acceptedPeer)
}

function validateResultShape(root) {
  const verdict = string(requireField(root, 'verdict'), 'verdict', { nonempty: true })
  if (!VERDICTS.has(verdict)) fail('verdict must be Ready to merge, Ready with fixes, or Not ready')
  const scope = object(requireField(root, 'scope'), 'scope')
  string(requireField(scope, 'base', 'scope.'), 'scope.base', { nonempty: true })
  string(requireField(scope, 'branch', 'scope.'), 'scope.branch', { nonempty: true })
  concreteSha(requireField(scope, 'head_sha', 'scope.'), 'scope.head_sha')
  nullableString(requireField(scope, 'pr_url', 'scope.'), 'scope.pr_url')
  const scopeMode = scope.mode ?? 'local-aligned'
  if (!new Set(['standalone', 'base', 'local-aligned', 'pr-remote', 'branch-remote']).has(scopeMode)) fail('scope.mode is invalid')
  const changedPaths = stringArray(requireField(scope, 'changed_paths', 'scope.'), 'scope.changed_paths')
  unique(changedPaths, 'scope.changed_paths')
  const filesChanged = integer(requireField(scope, 'files_changed', 'scope.'), 'scope.files_changed', { minimum: 0 })
  if (filesChanged !== changedPaths.length) fail('scope.files_changed must equal scope.changed_paths length')

  string(requireField(root, 'intent'), 'intent', { nonempty: true })
  const intentConfidence = string(requireField(root, 'intent_confidence'), 'intent_confidence')
  if (!new Set(['explicit', 'inferred', 'uncertain']).has(intentConfidence)) {
    fail('intent_confidence must be explicit, inferred, or uncertain')
  }

  const reviewers = stringArray(requireField(root, 'reviewers'), 'reviewers')
  unique(reviewers, 'reviewers')
  if (reviewers.length === 0) fail('reviewers must contain at least one reviewer')
  for (const field of [
    'findings',
    'actionable_findings',
    'triage_groups',
    'pre_existing_findings',
    'learnings',
    'agent_native_gaps',
    'deployment_notes',
    'residual_risks',
    'testing_gaps',
  ]) array(requireField(root, field), field)

  const completeness = requireField(root, 'requirements_completeness')
  if (completeness !== null && typeof completeness !== 'object') {
    fail('requirements_completeness must be null, an array, or an object')
  }
  object(requireField(root, 'coverage'), 'coverage')
  string(requireField(root, 'artifact_path'), 'artifact_path', { nonempty: true })
  string(requireField(root, 'run_id'), 'run_id', { nonempty: true })
}

function findingId(value, field) {
  if (Number.isInteger(value) && value > 0) return String(value)
  if (typeof value === 'string' && value.trim() !== '') return value
  fail(`${field} must be a positive integer or non-empty string`)
}

function validateFinding(finding, field, { actionable = false } = {}) {
  const value = object(finding, field)
  findingId(requireField(value, '#', `${field}.`), `${field}.#`)
  string(requireField(value, 'title', `${field}.`), `${field}.title`, { nonempty: true })
  const severity = string(requireField(value, 'severity', `${field}.`), `${field}.severity`, { nonempty: true })
  if (!FINDING_SEVERITIES.has(severity)) fail(`${field}.severity must be P0, P1, P2, or P3`)
  string(requireField(value, 'file', `${field}.`), `${field}.file`, { nonempty: true })
  const line = requireField(value, 'line', `${field}.`)
  if (!(Number.isInteger(line) && line > 0) && !(typeof line === 'string' && line.trim() !== '')) fail(`${field}.line must identify a source location`)
  const confidence = requireField(value, 'confidence', `${field}.`)
  if (!FINDING_CONFIDENCES.has(confidence) || confidence === 0 || confidence === 25) fail(`${field}.confidence is not reportable`)
  const autofixClass = string(requireField(value, 'autofix_class', `${field}.`), `${field}.autofix_class`, { nonempty: true })
  if (!FINDING_AUTOFIX_CLASSES.has(autofixClass)) fail(`${field}.autofix_class is invalid`)
  const owner = string(requireField(value, 'owner', `${field}.`), `${field}.owner`, { nonempty: true })
  if (!FINDING_OWNERS.has(owner)) fail(`${field}.owner is invalid`)
  boolean(requireField(value, 'requires_verification', `${field}.`), `${field}.requires_verification`)
  boolean(requireField(value, 'pre_existing', `${field}.`), `${field}.pre_existing`)
  const suggestedFix = requireField(value, 'suggested_fix', `${field}.`)
  if (suggestedFix !== null) string(suggestedFix, `${field}.suggested_fix`, { nonempty: true })
  const firstEvidence = Object.hasOwn(value, 'first_evidence') ? value.first_evidence : undefined
  if (firstEvidence !== undefined) string(firstEvidence, `${field}.first_evidence`, { nonempty: true })
  string(requireField(value, 'why_it_matters', `${field}.`), `${field}.why_it_matters`, { nonempty: true })
  const evidence = stringArray(requireField(value, 'evidence', `${field}.`), `${field}.evidence`)
  if (evidence.length === 0) fail(`${field}.evidence must not be empty`)
  if (confidence >= 75 && firstEvidence !== evidence[0]) fail(`${field}.first_evidence must equal evidence[0]`)
  const reviewers = stringArray(requireField(value, 'reviewers', `${field}.`), `${field}.reviewers`)
  const independent = stringArray(requireField(value, 'independent_reviewers', `${field}.`), `${field}.independent_reviewers`)
  unique(reviewers, `${field}.reviewers`)
  unique(independent, `${field}.independent_reviewers`)
  if (independent.some((reviewer) => !reviewers.includes(reviewer))) fail(`${field}.independent_reviewers must be a subset of reviewers`)
  if (actionable) {
    if (!ACTIONABLE_AUTOFIX_CLASSES.has(autofixClass) || owner !== 'downstream-resolver') fail(`${field} is not canonically actionable`)
    if (confidence !== 75 && confidence !== 100 && !(severity === 'P0' && confidence === 50)) fail(`${field} is not confidence-eligible for action`)
  }
  return value
}

function validateFindingProjection(findings, actionableFindings) {
  const findingIds = findings.map((finding, index) => findingId(finding['#'], `findings[${index}].#`))
  const actionableIds = actionableFindings.map((finding, index) => findingId(finding['#'], `actionable_findings[${index}].#`))
  unique(findingIds, 'findings stable ids')
  unique(actionableIds, 'actionable_findings stable ids')
  const findingsById = new Map(findings.map((finding, index) => [findingIds[index], finding]))
  const expectedIds = findings
    .filter((finding) => ACTIONABLE_AUTOFIX_CLASSES.has(finding.autofix_class) && finding.owner === 'downstream-resolver')
    .map((finding) => findingId(finding['#'], 'finding.#'))
  if (expectedIds.length !== actionableIds.length || expectedIds.some((id) => !actionableIds.includes(id))) fail('actionable_findings must be the exact canonical actionable subset')
  for (let index = 0; index < actionableFindings.length; index += 1) {
    const id = actionableIds[index]
    if (JSON.stringify(canonicalize(actionableFindings[index])) !== JSON.stringify(canonicalize(findingsById.get(id)))) fail(`actionable_findings[${index}] must exactly match findings #${id}`)
  }
}
function materializedReviewerIdentity(reviewer) {
  if (LOCAL_REVIEWER_IDENTITIES.has(reviewer)) return LOCAL_REVIEWER_IDENTITIES.get(reviewer)
  if (LOCAL_REVIEWER_IDENTITIES.has(reviewer.replace(/-reviewer$/, ''))) {
    return LOCAL_REVIEWER_IDENTITIES.get(reviewer.replace(/-reviewer$/, ''))
  }
  if (/^adversarial-[a-z0-9][a-z0-9-]*$/.test(reviewer)) return reviewer
  return null
}

function validateReviewerMaterialization(reviewers, selected) {
  const materialized = reviewers.map((reviewer, index) => {
    const identity = materializedReviewerIdentity(reviewer)
    if (!identity) fail(`reviewers[${index}] has no explicit canonical identity mapping`)
    return identity
  })
  unique(materialized, 'materialized reviewer identities')
  if (materialized.length !== selected.length || materialized.some((reviewer) => !selected.includes(reviewer))) {
    fail('top-level reviewers must materialize exactly to review_receipt.selected_reviewers')
  }
}
function concreteSha(value, field) {
  string(value, field)
  if (!SHA_PATTERN.test(value)) fail(`${field} must be a concrete 40- or 64-character hexadecimal SHA`)
}

function requireField(record, field, prefix = '') {
  if (!Object.hasOwn(record, field)) fail(`${prefix}${field} is required`)
  return record[field]
}

function validateFailure(value, index) {
  const field = `review_receipt.failed_reviewers[${index}]`
  const failure = object(value, field)
  string(requireField(failure, 'reviewer', `${field}.`), `${field}.reviewer`, { nonempty: true })
  string(requireField(failure, 'reason', `${field}.`), `${field}.reason`, { nonempty: true })
  boolean(requireField(failure, 'required', `${field}.`), `${field}.required`)
  return failure
}

function validateManifestAccounting(value, field, status) {
  const accounting = object(value, field)
  const allowed = new Set(['directly_investigated', 'insufficient_evidence'])
  if (Object.keys(accounting).some((name) => !allowed.has(name))) fail(`${field} contains unsupported fields`)
  const directlyInvestigated = stringArray(
    requireField(accounting, 'directly_investigated', `${field}.`),
    `${field}.directly_investigated`,
  )
  const insufficientEvidence = stringArray(
    requireField(accounting, 'insufficient_evidence', `${field}.`),
    `${field}.insufficient_evidence`,
  )
  const assignments = [...directlyInvestigated, ...insufficientEvidence]
  unique(assignments, `${field} path assignments`)
  if (status === 'complete' && insufficientEvidence.length > 0) fail('complete cross-model coverage cannot contain insufficient evidence')
  return { accounting, assignments, insufficientEvidence }
}

function peerReviewer(reviewer) {
  return reviewer !== 'adversarial-reviewer' && /^adversarial-[a-z0-9][a-z0-9-]*$/.test(reviewer)
}

function validateCrossModelRoster(validated, changedPaths, selected, required, completed, failureByReviewer) {
  const { evidence, accounting, acceptedReviewer } = validated
  const peers = selected.filter(peerReviewer)
  if (peers.length > 1) fail('cross-model receipt must select at most one peer reviewer')
  if (evidence.status === 'not_started') {
    if (peers.length !== 0) fail('not-started cross-model coverage cannot select a peer reviewer')
    return
  }
  if (evidence.status === 'blocked') {
    if (peers.length !== 0) fail('blocked cross-model coverage cannot select a peer reviewer')
    return
  }
  if (!selected.includes(acceptedReviewer)) fail('accepted cross-model reviewer must be selected')
  if (acceptedReviewer === 'adversarial-reviewer') {
    if (peers.length !== 0 || !required.has('adversarial-reviewer')) fail('all-failed cross-model attempts require only the local adversarial reviewer')
    return
  }
  if (peers.length !== 1 || peers[0] !== acceptedReviewer || !completed.has(acceptedReviewer) || failureByReviewer.has(acceptedReviewer)) fail('accepted external reviewer must be the sole completed selected peer')
  if (JSON.stringify([...accounting.assignments].sort()) !== JSON.stringify([...changedPaths].sort())) fail('cross-model manifest accounting must assign every changed path exactly once')
}

function expectedRouteIdentity(route) {
  const identities = {
    codex: ['codex', 'codex'],
    claude: ['claude', 'claude'],
    'grok-cli': ['grok', 'grok'],
    'grok-cursor': ['grok', 'cursor-agent'],
    cursor: ['cursor', 'cursor-agent'],
    composer: ['composer', 'cursor-agent'],
  }
  return identities[route] ?? null
}

function validateCrossModelCore(value, canonical, field) {
  const evidence = object(value, field)
  const status = string(requireField(evidence, 'status', `${field}.`), `${field}.status`)
  if (!['complete', 'incomplete', 'not_started'].includes(status)) fail(`${field}.status must be complete, incomplete, or not_started`)
  const terminalReason = requireField(evidence, 'terminal_reason', `${field}.`)
  if (status === 'complete') {
    if (terminalReason !== null) fail(`${field}.terminal_reason must be null for complete coverage`)
  } else string(terminalReason, `${field}.terminal_reason`, { nonempty: true })
  if (status === 'not_started') return { evidence, accounting: null }
  const baseSha = requireField(evidence, 'base_sha', `${field}.`)
  const headSha = requireField(evidence, 'head_sha', `${field}.`)
  concreteSha(baseSha, `${field}.base_sha`)
  concreteSha(headSha, `${field}.head_sha`)
  const branch = string(requireField(evidence, 'branch', `${field}.`), `${field}.branch`, { nonempty: true })
  const fullChangeDigest = requireField(evidence, 'full_change_digest', `${field}.`)
  if (!/^[0-9a-fA-F]{64}$/.test(fullChangeDigest)) fail(`${field}.full_change_digest must be a 64-character hexadecimal digest`)
  integer(requireField(evidence, 'hard_budget_secs', `${field}.`), `${field}.hard_budget_secs`, { minimum: 1 })
  for (const name of ['route', 'target', 'harness', 'host_serving_family', 'serving_family', 'model_requested', 'model_actual', 'effort_requested', 'effort_actual']) string(requireField(evidence, name, `${field}.`), `${field}.${name}`, { nonempty: true })
  const producerJobId = requireField(evidence, 'producer_job_id', `${field}.`)
  if (producerJobId !== null) {
    string(producerJobId, `${field}.producer_job_id`, { nonempty: true })
    if (producerJobId === 'unverified') fail(`${field}.producer_job_id must be runner-attested or null`)
  }
  const routeIdentity = expectedRouteIdentity(evidence.route)
  if (!routeIdentity || evidence.target !== routeIdentity[0] || evidence.harness !== routeIdentity[1]) fail(`${field} target or harness disagrees with route`)
  const receiptSupported = boolean(requireField(evidence, 'receipt_supported', `${field}.`), `${field}.receipt_supported`)
  const independenceVerified = boolean(requireField(evidence, 'independence_verified', `${field}.`), `${field}.independence_verified`)
  const expectedIndependence = evidence.host_serving_family !== 'unknown' && evidence.serving_family !== 'unknown' && evidence.host_serving_family !== evidence.serving_family && (!receiptSupported || evidence.model_actual !== 'unverified')
  if (receiptSupported && independenceVerified && evidence.model_actual === 'unverified') fail(`${field} requires verified served model identity for receipt-backed independence`)
  if (independenceVerified !== expectedIndependence) fail(`${field}.independence_verified contradicts the served identity tuple`)
  const accounting = validateManifestAccounting(requireField(evidence, 'manifest_accounting', `${field}.`), `${field}.manifest_accounting`, status)
  if (baseSha !== canonical.baseSha || headSha !== canonical.headSha || branch !== canonical.branch || fullChangeDigest !== canonical.fullChangeDigest) fail(`${field} immutable identity must agree with canonical review identity`)
  return { evidence, accounting }
}

function crossModelProjection(evidence) {
  const { attempts, accepted_attempt, accepted_reviewer, reviewer, outcome, lifecycle, ...projection } = evidence
  return projection
}

function validateCrossModelEvidence(value, canonical, field) {
  if (value?.status === 'blocked') {
    const evidence = object(value, field)
    const allowed = new Set(['status', 'terminal_reason', 'base_sha', 'head_sha', 'branch', 'full_change_digest', 'attempts', 'accepted_attempt', 'accepted_reviewer', 'unresolved_obligations'])
    if (Object.keys(evidence).some((name) => !allowed.has(name)) || evidence.terminal_reason !== null || evidence.accepted_attempt !== null || evidence.accepted_reviewer !== null) fail(`${field} blocked coverage cannot claim terminal or accepted evidence`)
    if (evidence.base_sha !== canonical.baseSha || evidence.head_sha !== canonical.headSha || evidence.branch !== canonical.branch || evidence.full_change_digest !== canonical.fullChangeDigest) fail(`${field} blocked identity disagrees with canonical review`)
    const history = array(evidence.attempts, `${field}.attempts`)
    if (history.some((attempt) => attempt?.outcome !== 'failed')) fail(`${field} blocked history must contain only terminal failures`)
    const attempts = history.length === 0 ? [] : validateCrossModelEvidence({ ...history.at(-1), attempts: history, accepted_attempt: null, accepted_reviewer: 'adversarial-reviewer' }, canonical, `${field}.history`).attempts
    const obligations = array(evidence.unresolved_obligations, `${field}.unresolved_obligations`)
    if (obligations.length !== 1) fail(`${field} requires exactly one unresolved current attempt`)
    const obligation = object(obligations[0], `${field}.unresolved_obligations[0]`)
    const fields = ['reviewer', 'attempt_number', 'attempt_path', 'attempt_sha256', 'route', 'target', 'harness', 'hard_budget_secs', 'model_requested', 'effort_requested', 'receipt_supported', 'producer_job_id', 'run_id', 'job_dir', 'state']
    if (Object.keys(obligation).some((name) => !fields.includes(name))) fail(`${field} unresolved obligation contains unsupported fields`)
    for (const name of fields.filter((name) => !['attempt_number', 'hard_budget_secs', 'receipt_supported'].includes(name))) string(obligation[name], `${field}.unresolved.${name}`, { nonempty: true })
    integer(obligation.hard_budget_secs, `${field}.unresolved.hard_budget_secs`, { minimum: 1 })
    boolean(obligation.receipt_supported, `${field}.unresolved.receipt_supported`)
    const identity = expectedRouteIdentity(obligation.route)
    if (!identity || obligation.target !== identity[0] || obligation.harness !== identity[1] || obligation.reviewer !== `adversarial-${obligation.target}` || attempts.some((attempt) => attempt.reviewer === obligation.reviewer)) fail(`${field} unresolved route identity is invalid or repeated`)
    if (obligation.attempt_number !== attempts.length + 1 || !/^[0-9a-f]{64}$/.test(obligation.attempt_sha256) || !['starting', 'running'].includes(obligation.state) || obligation.producer_job_id === 'unverified') fail(`${field} unresolved obligation lacks a bound nonterminal identity`)
    return { evidence, accounting: null, attempts, acceptedAttempt: null, acceptedReviewer: null, obligation }
  }
  if (value && Object.hasOwn(value, 'unresolved_obligations')) fail(`${field} unresolved obligations require blocked coverage`)
  const validated = validateCrossModelCore(value, canonical, field)
  const evidence = validated.evidence
  if (evidence.status === 'not_started') {
    if (Object.keys(evidence).some((name) => !new Set(['status', 'terminal_reason']).has(name))) fail(`${field} not-started coverage contains stale peer evidence`)
    return { ...validated, attempts: [], acceptedReviewer: null }
  }
  const attempts = array(requireField(evidence, 'attempts', `${field}.`), `${field}.attempts`).map((value, index) => {
    const attemptField = `${field}.attempts[${index}]`
    const attempt = object(value, attemptField)
    const reviewer = string(requireField(attempt, 'reviewer', `${attemptField}.`), `${attemptField}.reviewer`, { nonempty: true })
    const outcome = string(requireField(attempt, 'outcome', `${attemptField}.`), `${attemptField}.outcome`)
    const lifecycle = string(requireField(attempt, 'lifecycle', `${attemptField}.`), `${attemptField}.lifecycle`)
    if (!['started', 'no_job'].includes(lifecycle)) fail(`${attemptField}.lifecycle must be started or no_job`)
    if (!['completed', 'failed'].includes(outcome)) fail(`${attemptField}.outcome must be completed or failed`)
    if (!['complete', 'incomplete'].includes(attempt.status)) fail(`${attemptField}.status must be complete or incomplete`)
    const attemptValidated = validateCrossModelCore(attempt, canonical, attemptField)
    if (reviewer !== `adversarial-${attempt.target}`) fail(`${attemptField}.reviewer disagrees with target`)
    if (lifecycle === 'no_job' && (attempt.producer_job_id !== null || outcome !== 'failed' || attempt.status !== 'incomplete' || attempt.terminal_reason !== 'no_job')) fail(`${attemptField} no-job lifecycle must be an unstarted failed outcome`)
    if (outcome === 'failed' && (attempt.serving_family !== 'unknown' || attempt.model_actual !== 'unverified' || attempt.effort_actual !== 'unverified' || attempt.independence_verified !== false)) fail(`${attemptField} failed outcome must use unknown/unverified served identity`)
    if (outcome === 'completed' && attempt.status === 'incomplete' && attempt.terminal_reason !== 'insufficient_evidence') fail(`${attemptField} incomplete completed outcome must use insufficient_evidence`)
    if (lifecycle === 'started' && attempt.producer_job_id === null) fail(`${attemptField} started lifecycle requires a job identity`)
    if (outcome === 'failed' && (attempt.status !== 'incomplete' || attemptValidated.accounting.assignments.length !== 0)) fail(`${attemptField} failed outcome cannot claim usable coverage`)
    if (outcome === 'completed' && (lifecycle !== 'started' || JSON.stringify([...attemptValidated.accounting.assignments].sort()) !== JSON.stringify([...canonical.changedPaths].sort()))) fail(`${attemptField} completed outcome must be started and account for every changed path`)
    return { ...attemptValidated, reviewer, outcome, lifecycle }
  })
  if (attempts.length === 0) fail(`${field}.attempts must contain at least one attempt`)
  unique(attempts.map((attempt) => attempt.reviewer), `${field}.attempts reviewer identities`)
  const completed = attempts.filter((attempt) => attempt.outcome === 'completed')
  if (completed.length > 1 || (completed.length === 1 && attempts.at(-1) !== completed[0])) fail(`${field}.attempts must stop at the first completed review`)
  const acceptedAttempt = requireField(evidence, 'accepted_attempt', `${field}.`)
  if (acceptedAttempt !== null) integer(acceptedAttempt, `${field}.accepted_attempt`, { minimum: 1 })
  const expectedAcceptedAttempt = completed.length === 1 ? attempts.indexOf(completed[0]) + 1 : null
  if (acceptedAttempt !== expectedAcceptedAttempt) fail(`${field}.accepted_attempt disagrees with attempt outcomes`)
  const acceptedReviewer = string(requireField(evidence, 'accepted_reviewer', `${field}.`), `${field}.accepted_reviewer`, { nonempty: true })
  const expectedAccepted = completed.length === 1 ? completed[0].reviewer : 'adversarial-reviewer'
  if (acceptedReviewer !== expectedAccepted) fail(`${field}.accepted_reviewer disagrees with attempt outcomes`)
  const projectedAttempt = acceptedAttempt === null ? attempts.at(-1) : attempts[acceptedAttempt - 1]
  if (JSON.stringify(canonicalize(crossModelProjection(projectedAttempt.evidence))) !== JSON.stringify(canonicalize(crossModelProjection(evidence)))) fail(`${field} outer projection must match its accepted or final attempt`)
  return { ...validated, attempts, acceptedAttempt, acceptedReviewer }
}

function validateReceipt(payload) {
  const root = object(payload, 'input')
  const status = string(requireField(root, 'status'), 'status')
  if (!TERMINAL_STATUSES.has(status)) {
    fail('status must be complete, degraded, or failed after reviewer dispatch')
  }
  validateResultShape(root)

  const scope = object(requireField(root, 'scope'), 'scope')
  const scopeBranch = string(requireField(scope, 'branch', 'scope.'), 'scope.branch', { nonempty: true })
  const scopeHead = requireField(scope, 'head_sha', 'scope.')
  concreteSha(scopeHead, 'scope.head_sha')
  const scopeFullChangeDigest = requireField(scope, 'full_change_digest', 'scope.')
  if (!/^[0-9a-fA-F]{64}$/.test(scopeFullChangeDigest)) fail('scope.full_change_digest must be a 64-character hexadecimal digest')

  const receipt = object(requireField(root, 'review_receipt'), 'review_receipt')
  const baseSha = requireField(receipt, 'base_sha', 'review_receipt.')
  const headSha = requireField(receipt, 'head_sha', 'review_receipt.')
  concreteSha(baseSha, 'review_receipt.base_sha')
  concreteSha(headSha, 'review_receipt.head_sha')
  const branch = string(
    requireField(receipt, 'branch', 'review_receipt.'),
    'review_receipt.branch',
    { nonempty: true },
  )
  const receiptFullChangeDigest = requireField(receipt, 'full_change_digest', 'review_receipt.')
  if (!/^[0-9a-fA-F]{64}$/.test(receiptFullChangeDigest)) fail('review_receipt.full_change_digest must be a 64-character hexadecimal digest')
  const validatedCrossModelReceipt = validateCrossModelEvidence(
    requireField(receipt, 'cross_model', 'review_receipt.'),
    { baseSha, headSha, branch, fullChangeDigest: receiptFullChangeDigest, changedPaths: scope.changed_paths },
    'review_receipt.cross_model',
  )
  const crossModelReceipt = validatedCrossModelReceipt.evidence

  const selected = stringArray(
    requireField(receipt, 'selected_reviewers', 'review_receipt.'),
    'review_receipt.selected_reviewers',
  )
  const required = stringArray(
    requireField(receipt, 'required_reviewers', 'review_receipt.'),
    'review_receipt.required_reviewers',
  )
  const completed = stringArray(
    requireField(receipt, 'completed_reviewers', 'review_receipt.'),
    'review_receipt.completed_reviewers',
  )
  const failures = array(
    requireField(receipt, 'failed_reviewers', 'review_receipt.'),
    'review_receipt.failed_reviewers',
  ).map(validateFailure)
  const terminalStatus = string(
    requireField(receipt, 'terminal_status', 'review_receipt.'),
    'review_receipt.terminal_status',
  )

  unique(selected, 'review_receipt.selected_reviewers')
  unique(required, 'review_receipt.required_reviewers')
  unique(completed, 'review_receipt.completed_reviewers')
  unique(failures.map((failure) => failure.reviewer), 'review_receipt.failed_reviewers reviewer identities')
  if (selected.length === 0) fail('review_receipt.selected_reviewers must contain at least one reviewer')
  if (!selected.includes('correctness-reviewer')) {
    fail('review_receipt.selected_reviewers must include correctness-reviewer')
  }
  validateReviewerMaterialization(root.reviewers, selected)

  const findings = root.findings.map((finding, index) => validateFinding(finding, `findings[${index}]`))
  const actionableFindings = root.actionable_findings.map((finding, index) =>
    validateFinding(finding, `actionable_findings[${index}]`, { actionable: true }),
  )
  validateFindingProjection(findings, actionableFindings)

  if (!TERMINAL_STATUSES.has(terminalStatus)) {
    fail('review_receipt.terminal_status must be complete, degraded, or failed')
  }
  if (status !== terminalStatus) {
    fail('top-level status must agree with review_receipt.terminal_status')
  }
  if (scopeHead !== headSha) fail('scope.head_sha must agree with review_receipt.head_sha')
  if (scopeBranch !== branch) fail('scope.branch must agree with review_receipt.branch')
  if (scopeFullChangeDigest !== receiptFullChangeDigest) fail('scope.full_change_digest must agree with review_receipt.full_change_digest')
  const coverage = object(requireField(root, 'coverage'), 'coverage')
  const validatedCrossModelCoverage = validateCrossModelEvidence(
    requireField(coverage, 'cross_model', 'coverage.'),
    { baseSha, headSha, branch, fullChangeDigest: receiptFullChangeDigest, changedPaths: scope.changed_paths },
    'coverage.cross_model',
  )
  const crossModelCoverage = validatedCrossModelCoverage.evidence
  if (JSON.stringify(canonicalize(crossModelCoverage)) !== JSON.stringify(canonicalize(crossModelReceipt))) {
    fail('coverage.cross_model must agree with review_receipt.cross_model')
  }

  const selectedSet = new Set(selected)
  const requiredSet = new Set(required)
  const completedSet = new Set(completed)
  const failureByReviewer = new Map(failures.map((failure) => [failure.reviewer, failure]))

  for (const reviewer of required) {
    if (!selectedSet.has(reviewer)) fail(`required reviewer ${reviewer} is not selected`)
  }
  for (const reviewer of completed) {
    if (!selectedSet.has(reviewer)) fail(`completed reviewer ${reviewer} is not selected`)
    if (failureByReviewer.has(reviewer)) fail(`reviewer ${reviewer} cannot be both completed and failed`)
  }
  for (const failure of failures) {
    if (!selectedSet.has(failure.reviewer)) fail(`failed reviewer ${failure.reviewer} is not selected`)
    if (failure.required !== requiredSet.has(failure.reviewer)) {
      fail(`failed reviewer ${failure.reviewer} required flag disagrees with required_reviewers`)
    }
  }

  for (const reviewer of selected) {
    if (!completedSet.has(reviewer) && !failureByReviewer.has(reviewer)) {
      const classification = requiredSet.has(reviewer) ? 'required reviewer' : 'selected reviewer'
      fail(`${classification} ${reviewer} has no terminal outcome`)
    }
  }
  validateCrossModelRoster(validatedCrossModelReceipt, scope.changed_paths, selected, requiredSet, completedSet, failureByReviewer)

  const failedRequired = failures.filter((failure) => failure.required)
  const blocked = crossModelReceipt.status === 'blocked'
  if (blocked) {
    const obligation = validatedCrossModelReceipt.obligation
    const attemptPath = path.join(path.resolve(root.artifact_path), `adversarial-attempt-${obligation.attempt_number}-${obligation.target}`, 'manifest.json')
    if (obligation.run_id !== root.run_id || obligation.attempt_path !== attemptPath || !path.isAbsolute(obligation.job_dir) || path.basename(obligation.job_dir) !== obligation.producer_job_id || path.basename(path.dirname(obligation.job_dir)) !== 'jobs' || path.basename(path.dirname(path.dirname(obligation.job_dir))) !== root.run_id) fail('blocked obligation disagrees with canonical run identity')
    if (root.verdict !== 'Not ready' || root.findings.length || root.actionable_findings.length || root.triage_groups.length || root.pre_existing_findings.length || terminalStatus === 'complete') fail('blocked lifecycle requires a non-ready failure envelope without accepted findings')
  }

  if (terminalStatus === 'complete' && failedRequired.length > 0) {
    fail(`complete receipt contains failed required reviewer: ${failedRequired.map((failure) => failure.reviewer).join(', ')}`)
  }
  if (completed.length === 0 && terminalStatus !== 'failed') {
    fail('receipt with no usable completed reviewer return must use failed status')
  }
  if (completed.length > 0 && terminalStatus === 'failed') {
    fail('failed status requires no usable completed reviewer returns; use degraded when required coverage is missing')
  }
  if (terminalStatus === 'degraded' && failedRequired.length === 0 && !blocked) {
    fail('degraded receipt requires a failed required reviewer')
  }

  return { root, validatedCrossModelReceipt }
}

function parseArgs(args) {
  if (args.length === 0) return { inputPath: null, outputPath: null, repo: null }

  const options = { inputPath: null, outputPath: null, repo: null }
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index]
    const value = args[index + 1]
    if (!['--input', '--output', '--repo'].includes(flag) || value === undefined || value === '') fail('usage: review-receipt.mjs --input <path> --output <path> [--repo <path>]')
    const key = { '--input': 'inputPath', '--output': 'outputPath', '--repo': 'repo' }[flag]
    if (options[key] !== null) fail(`${flag} must be specified exactly once`)
    options[key] = value
  }
  if ((options.inputPath === null) !== (options.outputPath === null)) fail('--input and --output must be provided together')
  return options
}

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

async function readSafeInput(inputPath) {
  const inputStats = await lstat(inputPath).catch((error) => {
    fail(`input path is not accessible: ${error.message}`)
  })
  if (inputStats.isSymbolicLink()) fail('input path must not be a symlink')
  if (!inputStats.isFile()) fail('input path must be a regular file')

  const inputHandle = await open(inputPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const openedStats = await inputHandle.stat()
    if (!openedStats.isFile()) fail('input path must be a regular file')
    if (openedStats.dev !== inputStats.dev || openedStats.ino !== inputStats.ino) {
      fail('input path changed while it was being opened')
    }
    return await inputHandle.readFile('utf8')
  } finally {
    await inputHandle.close()
  }
}

async function validateOutputPath(outputPath) {
  const outputDirectory = path.dirname(outputPath)
  const directoryStats = await lstat(outputDirectory).catch((error) => {
    fail(`output directory is not accessible: ${error.message}`)
  })
  if (directoryStats.isSymbolicLink()) fail('output directory must not be a symlink')
  if (!directoryStats.isDirectory()) fail('output directory must be a directory')

  const outputStats = await lstat(outputPath).catch((error) => {
    if (error.code === 'ENOENT') return null
    fail(`output path is not accessible: ${error.message}`)
  })
  if (outputStats?.isSymbolicLink()) fail('output path must not be a symlink')
  if (outputStats !== null && !outputStats.isFile()) fail('output path must be a regular file')

  return realpath(outputDirectory)
}

async function writeAtomic(outputPath, bytes) {
  const outputDirectory = await validateOutputPath(outputPath)
  const tempPath = path.join(outputDirectory, `.${path.basename(outputPath)}.${randomUUID()}.tmp`)
  let tempHandle
  try {
    tempHandle = await open(tempPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)
    await tempHandle.writeFile(bytes)
    await tempHandle.sync()
    await tempHandle.close()
    tempHandle = null
    await rename(tempPath, outputPath)
  } finally {
    if (tempHandle !== null && tempHandle !== undefined) await tempHandle.close().catch(() => {})
    await rm(tempPath, { force: true }).catch(() => {})
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const source = options.inputPath === null ? 'stdin' : 'input file'
  const input = options.inputPath === null ? await readStdin() : await readSafeInput(options.inputPath)
  if (input.trim() === '') fail(`${source} must contain one JSON object`)

  let payload
  try {
    payload = JSON.parse(input)
  } catch (error) {
    fail(`${source} is not valid JSON: ${error.message}`)
  }

  const validated = validateReceipt(payload)
  if (validated.validatedCrossModelReceipt.obligation && !options.repo) fail('blocked lifecycle requires trusted repository and runner status evidence')
  let manifest = null
  let manifestPath = null
  let manifestBytes = null
  let attemptArtifacts = []
  if (options.repo && validated.validatedCrossModelReceipt.evidence.status !== 'not_started') {
    if (!options.outputPath) fail('started cross-model coverage requires an output path bound to the run directory')
    const trustedArtifactDirectory = path.resolve(validated.root.artifact_path)
    const artifactPathStats = await lstat(trustedArtifactDirectory).catch((error) => fail(`artifact_path is not accessible: ${error.message}`))
    if (artifactPathStats.isSymbolicLink()) fail('artifact_path must not be a symlink')
    if (!artifactPathStats.isDirectory()) fail('artifact_path must be a directory')
    const outputDirectory = await realpath(path.dirname(options.outputPath))
    const artifactDirectory = await realpath(trustedArtifactDirectory)
    if (outputDirectory !== artifactDirectory) fail('artifact_path must match the review output directory')
    manifestPath = path.join(trustedArtifactDirectory, 'adversarial-review-manifest.json')
    manifestBytes = await readSafeInput(manifestPath)
    manifest = JSON.parse(manifestBytes)
    attemptArtifacts = await withPrivateCopy(trustedArtifactDirectory, 'manifest-validation', manifestBytes, async (manifestCopyPath) => {
      validateTrustedManifest(manifestCopyPath, manifestPath, manifest)
      return Promise.all(validated.validatedCrossModelReceipt.attempts.map(async (attempt, index) => {
        const attemptDirectory = path.join(trustedArtifactDirectory, `adversarial-attempt-${index + 1}-${attempt.evidence.target}`)
        const attemptPath = path.join(attemptDirectory, 'manifest.json')
        const attemptBytes = await readSafeInput(attemptPath)
        const attemptMetadata = JSON.parse(attemptBytes)
        try {
          await withPrivateCopy(attemptDirectory, 'attempt-validation', attemptBytes, async (copyPath) => {
            execFileSync(process.execPath, [MANIFEST_HELPER, 'validate-attempt', '--manifest', manifestCopyPath, '--attempt', copyPath, '--bound-manifest', manifestPath, '--bound-attempt', attemptPath], { env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }, stdio: ['ignore', 'pipe', 'pipe'] })
          })
        } catch (error) {
          fail(`trusted attempt validation failed: ${error.stderr?.toString().trim() || error.message}`)
        }
        let runnerFailure = null
        const terminalPath = path.join(attemptDirectory, 'terminal-collected.json')
        if (attempt.outcome === 'failed' && attempt.lifecycle === 'started' && await lstat(terminalPath).then(() => true).catch((error) => { if (error.code === 'ENOENT') return false; throw error })) {
          const terminalBytes = await readSafeInput(terminalPath)
          runnerFailure = await withPrivateCopy(attemptDirectory, 'attempt-validation', attemptBytes, async (copyPath) =>
            withPrivateCopy(attemptDirectory, 'terminal-validation', terminalBytes, async (terminalCopyPath) =>
              JSON.parse(execFileSync(process.execPath, [MANIFEST_HELPER, 'runner-failure', '--manifest', manifestCopyPath, '--attempt', copyPath, '--bound-manifest', manifestPath, '--bound-attempt', attemptPath, '--terminal', terminalCopyPath, '--job-id', attempt.evidence.producer_job_id], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }, stdio: ['ignore', 'pipe', 'pipe'] }))))
        }
        const peerPath = path.join(attemptDirectory, 'collected.json')
        const progressPath = path.join(attemptDirectory, 'progress-collected.json')
        const noJobPath = path.join(attemptDirectory, 'no-job.json')
        const peer = await lstat(peerPath).then(() => readSafeInput(peerPath).then(JSON.parse)).catch(() => null)
        const progress = await lstat(progressPath).then(() => readSafeInput(progressPath).then(JSON.parse)).catch(() => null)
        const noJob = await lstat(noJobPath).then(() => readSafeInput(noJobPath).then(JSON.parse)).catch(() => null)
        return { attempt: attemptMetadata, peer, progress, noJob, runnerFailure }
      }))
    })
    const obligation = validated.validatedCrossModelReceipt.obligation
    if (obligation) {
      const attemptPath = obligation.attempt_path
      const attemptDirectory = path.dirname(attemptPath)
      const attemptBytes = await readSafeInput(attemptPath)
      const statusBytes = await readSafeInput(path.join(attemptDirectory, 'status-collected.json'))
      const trusted = await withPrivateCopy(trustedArtifactDirectory, 'manifest-validation', manifestBytes, async (manifestCopyPath) =>
        withPrivateCopy(attemptDirectory, 'attempt-validation', attemptBytes, async (attemptCopyPath) =>
          withPrivateCopy(attemptDirectory, 'status-validation', statusBytes, async (statusCopyPath) =>
            JSON.parse(execFileSync(process.execPath, [MANIFEST_HELPER, 'runner-blocked', '--manifest', manifestCopyPath, '--bound-manifest', manifestPath, '--attempt', attemptCopyPath, '--bound-attempt', attemptPath, '--status', statusCopyPath, '--job-id', obligation.producer_job_id, '--run-id', validated.root.run_id], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })))))
      if (JSON.stringify(canonicalize(trusted)) !== JSON.stringify(canonicalize(obligation))) fail('trusted runner status evidence disagrees with unresolved obligation')
    }
  }
  validateTrustedEvidence(validated.root, validated.validatedCrossModelReceipt, options, manifest, attemptArtifacts)
  const bytes = Buffer.from(`${JSON.stringify(canonicalize(validated.root))}\n`)
  if (options.outputPath !== null) await writeAtomic(options.outputPath, bytes)
  process.stdout.write(bytes)
}

main().catch((error) => {
  process.stderr.write(`review receipt error: ${error.message}\n`)
  process.exitCode = 1
})
