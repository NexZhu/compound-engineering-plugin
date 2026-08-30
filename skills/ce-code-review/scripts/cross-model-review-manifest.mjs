#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const DIGEST_PATTERN = /^[0-9a-f]{64}$/
const ROUTES = new Set(['codex', 'claude', 'grok-cli', 'grok-cursor', 'cursor', 'composer'])
const ZERO_SHA256 = sha256(Buffer.alloc(0))

class CaptureTimeoutError extends Error {
  constructor() {
    super('snapshot_capture_timeout')
  }
}

function captureDeadline(seconds) {
  return Date.now() + seconds * 1000
}

function remainingTimeout(deadline) {
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw new CaptureTimeoutError()
  return remaining
}

function checkDeadline(deadline) {
  remainingTimeout(deadline)
}

function fail(message) {
  throw new Error(message)
}

function object(value, field) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail(`${field} must be an object`)
  return value
}

function nonempty(value, field) {
  if (typeof value !== 'string' || value.trim() === '') fail(`${field} must be a non-empty string`)
  return value.trim()
}

function integer(value, field, { min = 0 } = {}) {
  if (!Number.isSafeInteger(value) || value < min) fail(`${field} must be an integer >= ${min}`)
  return value
}

function safePath(value, field) {
  const candidate = nonempty(value, field)
  if (path.isAbsolute(candidate) || candidate.includes('\0') || /[\r\n\t]/.test(candidate)) fail(`${field} must be a repo-relative path`)
  const normalized = path.posix.normalize(candidate)
  if (normalized !== candidate || normalized === '.' || normalized === '..' || normalized.startsWith('../')) fail(`${field} escapes the repository`)
  return candidate
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]))
  }
  return value
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function git(repo, args, { input, deadline, raw = false, env = {} } = {}) {
  const result = spawnSync('git', args, {
    cwd: repo,
    encoding: raw || input !== undefined ? undefined : 'utf8',
    input,
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', ...env },
    maxBuffer: 1024 * 1024 * 256,
    timeout: deadline === undefined ? undefined : remainingTimeout(deadline),
  })
  if (result.error?.code === 'ETIMEDOUT') throw new CaptureTimeoutError()
  if (result.error) fail(`git ${args.join(' ')} failed: ${result.error.message}`)
  if (result.status !== 0) {
    const stderr = Buffer.isBuffer(result.stderr) ? result.stderr.toString('utf8') : result.stderr
    fail(`git ${args.join(' ')} failed: ${(stderr ?? '').trim()}`)
  }
  return result.stdout
}

function readJson(file) {
  const stats = lstatSync(file)
  if (!stats.isFile() || stats.isSymbolicLink()) fail(`${file} must be a regular non-symlink file`)
  return JSON.parse(readFileSync(file, 'utf8'))
}

function assertSafeOutput(file) {
  const directory = path.dirname(file)
  const stats = lstatSync(directory)
  if (stats.isSymbolicLink()) fail(`output directory must not be a symlink: ${directory}`)
  if (!stats.isDirectory()) fail(`output directory is not a directory: ${directory}`)
}

function atomicWrite(file, contents, mode = 0o600) {
  assertSafeOutput(file)
  const directory = path.dirname(file)
  const temp = path.join(directory, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`)
  let fd
  try {
    fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, mode)
    writeFileSync(fd, contents)
    closeSync(fd)
    fd = undefined
    renameSync(temp, file)
    chmodSync(file, mode)
  } finally {
    if (fd !== undefined) closeSync(fd)
    rmSync(temp, { force: true })
  }
}

function args(values) {
  const result = {}
  for (let index = 0; index < values.length; index += 2) {
    const key = values[index]
    const value = values[index + 1]
    if (!key?.startsWith('--') || value === undefined) fail('arguments must be --key value pairs')
    result[key.slice(2)] = value
  }
  return result
}

function requireOptions(options, names) {
  for (const name of names) if (!options[name]) fail(`${name} is required`)
}

function validateArtifactLocations(manifest, manifestFile, snapshot, diffFile) {
  const root = path.dirname(path.resolve(manifestFile))
  const rootStats = lstatSync(root)
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) fail('manifest directory must be a non-symlink directory')
  if (path.dirname(path.resolve(snapshot)) !== root || path.dirname(path.resolve(diffFile)) !== root) fail('manifest artifacts must share the private run directory')
  if (path.resolve(snapshot) !== path.resolve(manifest.snapshot_path) || path.resolve(diffFile) !== path.resolve(manifest.diff_path)) fail('manifest artifact paths do not match validation inputs')
}

function parseIndexRecords(repo, deadline) {
  const output = git(repo, ['ls-files', '--stage', '-z'], { deadline }).toString()
  const flags = git(repo, ['ls-files', '-v', '-z'], { deadline }).toString()
  const skipWorktree = new Set(flags.split('\0').filter(Boolean).filter((entry) => entry.startsWith('S ') || entry.startsWith('s ')).map((entry) => safePath(entry.slice(2), 'tracked path')))
  const records = new Map()
  for (const entry of output.split('\0').filter(Boolean)) {
    const match = /^(\d{6}) ([0-9a-f]+) (\d)\t([\s\S]+)$/.exec(entry)
    if (!match) fail('git ls-files --stage returned malformed output')
    if (match[3] !== '0') fail(`captured index contains an unresolved merge entry: ${match[4]}`)
    const relativePath = safePath(match[4], 'tracked path')
    records.set(relativePath, { path: relativePath, mode: match[1], oid: match[2], skip_worktree: skipWorktree.has(relativePath) })
  }
  return records
}

function changedIndexStates(repo, baseSha, deadline) {
  const output = git(repo, ['diff', '--raw', '-z', '--no-renames', baseSha, '--'], { deadline }).toString()
  const fields = output.split('\0')
  const states = new Map()
  for (let index = 0; index < fields.length && fields[index] !== ''; index += 2) {
    const header = fields[index]
    const relativePath = safePath(fields[index + 1], 'changed path')
    const match = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])$/.exec(header)
    if (!match) fail('git diff --raw returned malformed output')
    states.set(relativePath, { old_mode: match[1], new_mode: match[2], old_oid: match[3], new_oid: match[4], status: match[5] })
  }
  return states
}

function fileRecord(repo, relativePath, { allowMissing = false, forcedDeleted = false } = {}) {
  if (forcedDeleted) return { path: relativePath, mode: '000000', kind: 'deleted', sha256: ZERO_SHA256 }
  const full = path.join(repo, relativePath)
  const stats = statSafe(full)
  if (!stats) {
    if (allowMissing) return { path: relativePath, mode: '000000', kind: 'deleted', sha256: ZERO_SHA256 }
    fail(`tracked path is missing: ${relativePath}`)
  }
  if (stats.isSymbolicLink()) {
    const target = readlinkSync(full)
    const resolvedTarget = path.resolve(path.dirname(full), target)
    const relativeTarget = path.relative(repo, resolvedTarget)
    if (path.isAbsolute(target) || relativeTarget === '..' || relativeTarget.startsWith(`..${path.sep}`)) fail(`tracked symlink escapes the repository: ${relativePath}`)
    return { path: relativePath, mode: '120000', kind: 'symlink', sha256: sha256(Buffer.from(target)), link_target: target }
  }
  if (!stats.isFile()) fail(`tracked path is not a file or symlink: ${relativePath}`)
  const executable = (stats.mode & 0o111) !== 0
  return { path: relativePath, mode: executable ? '100755' : '100644', kind: 'file', sha256: sha256(readFileSync(full)) }
}

function indexFileRecord(repo, record, deadline) {
  const bytes = git(repo, ['cat-file', 'blob', record.oid], { deadline, raw: true })
  if (record.mode === '120000') {
    const target = bytes.toString('utf8')
    if (!Buffer.from(target, 'utf8').equals(bytes)) fail(`tracked sparse symlink target is not valid UTF-8: ${record.path}`)
    const resolvedTarget = path.resolve(repo, path.dirname(record.path), target)
    const relativeTarget = path.relative(repo, resolvedTarget)
    if (path.isAbsolute(target) || relativeTarget === '..' || relativeTarget.startsWith(`..${path.sep}`)) fail(`tracked symlink escapes the repository: ${record.path}`)
    return { path: record.path, mode: '120000', kind: 'symlink', sha256: sha256(bytes), link_target: target, source_oid: record.oid }
  }
  return { path: record.path, mode: record.mode, kind: 'file', sha256: sha256(bytes), source_oid: record.oid }
}

function captureIdentity(repo, baseRef, route, baseline, deadline) {
  const baseSha = git(repo, ['rev-parse', '--verify', `${baseRef}^{commit}`], { deadline }).toString().trim()
  const headSha = git(repo, ['rev-parse', '--verify', 'HEAD^{commit}'], { deadline }).toString().trim()
  if (!SHA_PATTERN.test(baseSha) || !SHA_PATTERN.test(headSha)) fail('base or head SHA is malformed')
  const branch = git(repo, ['branch', '--show-current'], { deadline }).toString().trim() || 'detached'
  const indexRecords = parseIndexRecords(repo, deadline)
  const changedStates = changedIndexStates(repo, baseSha, deadline)
  const tracked = [...indexRecords.keys()].sort()
  const changed = [...changedStates.keys()].sort()
  if (changed.length === 0) fail('captured tracked change set is empty')
  const records = tracked.map((entry) => {
    const state = changedStates.get(entry)
    const deleted = state?.status === 'D' || state?.new_mode === '000000'
    const indexRecord = indexRecords.get(entry)
    if (indexRecord?.mode === '160000' && !deleted) return { path: entry, mode: '160000', kind: 'gitlink', sha256: sha256(Buffer.from(indexRecord.oid)), object_id: indexRecord.oid }
    if (!statSafe(path.join(repo, entry))) return !deleted && indexRecord?.skip_worktree ? indexFileRecord(repo, indexRecord, deadline) : null
    return fileRecord(repo, entry)
  }).filter(Boolean)
  const recordByPath = new Map(records.map((entry) => [entry.path, entry]))
  const changedFiles = changed.map((entry) => {
    const state = changedStates.get(entry)
    const deleted = state.status === 'D' || state.new_mode === '000000'
    const indexRecord = indexRecords.get(entry)
    if (indexRecord?.mode === '160000' && !deleted) {
      if (state.old_oid === state.new_oid) fail(`dirty gitlink change cannot be represented safely: ${entry}`)
      return { path: entry, mode: '160000', kind: 'gitlink', sha256: sha256(Buffer.from(indexRecord.oid)), object_id: indexRecord.oid }
    }
    if (!deleted && indexRecord?.skip_worktree && !statSafe(path.join(repo, entry))) return indexFileRecord(repo, indexRecord, deadline)
    return deleted ? fileRecord(repo, entry, { forcedDeleted: true }) : recordByPath.get(entry) ?? fileRecord(repo, entry)
  })
  const diff = git(repo, ['diff', '--binary', '--full-index', '--no-ext-diff', '--no-color', baseSha, '--'], { deadline, raw: true })
  const estimatedDiffTokens = Math.ceil(diff.length / 2)
  const budget = routeBudget(route, changedFiles.length, estimatedDiffTokens, baseline)
  const identity = { base_sha: baseSha, head_sha: headSha, branch, tracked_files: records, changed_files: changedFiles }
  return {
    identity,
    diff,
    estimatedDiffTokens,
    routeBaselineSecs: budget.route_baseline_secs,
    hardBudgetSecs: budget.hard_budget_secs,
    peerDeadlineSecs: budget.peer_deadline_secs,
    runnerHardSecs: budget.runner_hard_secs,
    fullChangeDigest: sha256(Buffer.from(JSON.stringify(canonical(identity)))),
    route,
  }
}

function currentIdentity(options) {
  requireOptions(options, ['repo', 'base'])
  const repo = path.resolve(options.repo)
  const captured = captureIdentity(repo, options.base, 'claude', 1200, captureDeadline(30))
  return { full_change_digest: captured.fullChangeDigest, changed_paths: captured.identity.changed_files.map((entry) => entry.path) }
}

function routeBudget(route, changedFiles, estimatedDiffTokens, baselineOverride) {
  if (!ROUTES.has(route)) fail('route is unsupported')
  const routeBaselineSecs = baselineOverride ?? (route === 'grok-cli' ? 600 : 1200)
  const scale = Math.max(1, changedFiles / 200, estimatedDiffTokens / 80000)
  const hardBudgetSecs = Math.min(2400, Math.ceil(routeBaselineSecs * scale))
  return {
    route_baseline_secs: routeBaselineSecs,
    hard_budget_secs: hardBudgetSecs,
    peer_deadline_secs: hardBudgetSecs + 10,
    runner_hard_secs: hardBudgetSecs + 30,
  }
}

function copyTrackedTree(repo, snapshot, records, deadline) {
  const materializer = process.env.CROSS_MODEL_MATERIALIZER_NODE || process.execPath
  const result = spawnSync(materializer, [process.argv[1], 'materialize', '--repo', repo, '--snapshot', snapshot], {
    encoding: 'utf8',
    input: JSON.stringify(records),
    maxBuffer: 1024 * 1024 * 256,
    timeout: remainingTimeout(deadline),
  })
  if (result.error?.code === 'ETIMEDOUT') throw new CaptureTimeoutError()
  if (result.error) throw result.error
  if (result.status !== 0) fail(result.stderr.trim() || 'snapshot materialization failed')
}

function materialize(options) {
  requireOptions(options, ['repo', 'snapshot'])
  const repo = path.resolve(options.repo)
  const snapshot = path.resolve(options.snapshot)
  const records = JSON.parse(readFileSync(0, 'utf8'))
  if (!Array.isArray(records)) fail('materialization records must be an array')
  mkdirSync(snapshot, { mode: 0o700 })
  for (const record of records) {
    if (record.kind === 'deleted' || record.kind === 'gitlink') continue
    const target = path.join(snapshot, record.path)
    mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
    if (record.source_oid) {
      const bytes = git(repo, ['cat-file', 'blob', record.source_oid], { raw: true })
      if (record.kind === 'symlink') symlinkSync(bytes.toString('utf8'), target)
      else { writeFileSync(target, bytes); chmodSync(target, record.mode === '100755' ? 0o700 : 0o600) }
    } else if (record.kind === 'symlink') symlinkSync(nonempty(record.link_target, 'materialization link target'), target)
    else { copyFileSync(path.join(repo, safePath(record.path, 'materialization path')), target); chmodSync(target, record.mode === '100755' ? 0o700 : 0o600) }
  }
}

function baseTreeRecords(repo, baseSha, deadline) {
  const output = git(repo, ['ls-tree', '-r', '-z', '--full-tree', baseSha], { deadline, raw: true })
  const records = []
  for (const entry of output.toString('utf8').split('\0').filter(Boolean)) {
    const match = /^(\d{6}) (blob|commit) ([0-9a-f]+)\t([\s\S]+)$/.exec(entry)
    if (!match) fail('git ls-tree returned malformed output')
    records.push({ mode: match[1], type: match[2], oid: match[3], path: safePath(match[4], 'base tree path') })
  }
  return records
}

function syntheticCommit(snapshot, tree, parent, message, deadline) {
  const args = ['commit-tree', tree]
  if (parent) args.push('-p', parent)
  const identity = {
    GIT_AUTHOR_NAME: 'Compound Engineering',
    GIT_AUTHOR_EMAIL: 'review@localhost',
    GIT_AUTHOR_DATE: '@0 +0000',
    GIT_COMMITTER_NAME: 'Compound Engineering',
    GIT_COMMITTER_EMAIL: 'review@localhost',
    GIT_COMMITTER_DATE: '@0 +0000',
  }
  return git(snapshot, args, { input: Buffer.from(`${message}\n`), deadline, env: identity }).toString().trim()
}

function createSyntheticGit(repo, snapshot, baseSha, records, deadline) {
  const snapshotGit = path.join(snapshot, '.git')
  const objectFormat = git(repo, ['rev-parse', '--show-object-format'], { deadline }).toString().trim()
  const initArgs = ['init', '--quiet']
  if (objectFormat !== 'sha1') initArgs.push(`--object-format=${objectFormat}`)
  git(snapshot, initArgs, { deadline })

  const baseIndex = path.join(snapshotGit, 'ce-base-index')
  const indexEnv = { GIT_INDEX_FILE: baseIndex }
  try {
    for (const record of baseTreeRecords(repo, baseSha, deadline)) {
      let oid = record.oid
      if (record.type === 'blob') {
        const blob = git(repo, ['cat-file', 'blob', record.oid], { deadline, raw: true })
        oid = git(snapshot, ['hash-object', '-w', '--stdin'], { input: blob, deadline }).toString().trim()
      }
      git(snapshot, ['update-index', '--add', '--cacheinfo', `${record.mode},${oid},${record.path}`], { deadline, env: indexEnv })
    }
    const baseTree = git(snapshot, ['write-tree'], { deadline, env: indexEnv }).toString().trim()
    const syntheticBaseSha = syntheticCommit(snapshot, baseTree, null, 'Captured review base', deadline)
    atomicWrite(path.join(snapshotGit, 'HEAD'), `${syntheticBaseSha}\n`)
    git(snapshot, ['reset', '--mixed', syntheticBaseSha], { deadline })
    git(snapshot, ['add', '--all'], { deadline })
    for (const record of records.filter((entry) => entry.kind === 'gitlink')) {
      git(snapshot, ['update-index', '--add', '--cacheinfo', `160000,${record.object_id},${record.path}`], { deadline })
      git(snapshot, ['config', `submodule.${record.path}.ignore`, 'all'], { deadline })
    }
    const capturedTree = git(snapshot, ['write-tree'], { deadline }).toString().trim()
    const syntheticHeadSha = syntheticCommit(snapshot, capturedTree, syntheticBaseSha, 'Captured review state', deadline)
    git(snapshot, ['update-ref', 'refs/ce-review/base', syntheticBaseSha], { deadline })
    git(snapshot, ['update-ref', 'refs/ce-review/captured', syntheticHeadSha], { deadline })
    atomicWrite(path.join(snapshotGit, 'HEAD'), `${syntheticHeadSha}\n`)
    git(snapshot, ['reset', '--mixed', syntheticHeadSha], { deadline })
    return { syntheticBaseSha, syntheticHeadSha }
  } finally {
    rmSync(baseIndex, { force: true })
  }
}

function statSafe(file) {
  try { return lstatSync(file) } catch { return null }
}

function validateManifest(manifest) {
  object(manifest, 'manifest')
  if (manifest.version !== 1) fail('manifest version must be 1')
  if (!SHA_PATTERN.test(manifest.base_sha ?? '') || !SHA_PATTERN.test(manifest.head_sha ?? '')) fail('manifest base/head SHA is malformed')
  if (!DIGEST_PATTERN.test(manifest.full_change_digest ?? '') || !DIGEST_PATTERN.test(manifest.diff_sha256 ?? '')) fail('manifest digest is malformed')
  nonempty(manifest.branch, 'manifest.branch')
  nonempty(manifest.intent, 'manifest.intent')
  if (!ROUTES.has(manifest.route)) fail('manifest route is unsupported')
  integer(manifest.estimated_diff_tokens, 'manifest.estimated_diff_tokens')
  integer(manifest.hard_budget_secs, 'manifest.hard_budget_secs', { min: 1 })
  integer(manifest.route_baseline_secs, 'manifest.route_baseline_secs', { min: 1 })
  integer(manifest.peer_deadline_secs, 'manifest.peer_deadline_secs', { min: 11 })
  integer(manifest.runner_hard_secs, 'manifest.runner_hard_secs', { min: 31 })
  if (manifest.peer_deadline_secs !== manifest.hard_budget_secs + 10) fail('manifest peer deadline does not nest over the worker budget')
  if (manifest.runner_hard_secs !== manifest.hard_budget_secs + 30) fail('manifest runner budget does not nest over the worker budget')
  if (manifest.hard_budget_secs > 2400) fail('manifest hard_budget_secs exceeds 2400')
  if (!Array.isArray(manifest.tracked_files) || !Array.isArray(manifest.changed_files) || manifest.changed_files.length === 0) fail('manifest inventories are malformed')
  const capture = object(manifest.capture, 'manifest.capture')
  nonempty(capture.captured_at, 'manifest.capture.captured_at')
  if (Number.isNaN(Date.parse(capture.captured_at))) fail('manifest capture timestamp is invalid')
  integer(capture.capture_timeout_secs, 'manifest.capture.capture_timeout_secs', { min: 1 })
  if (capture.snapshot_kind !== 'synthetic-git') fail('manifest snapshot kind is invalid')
  if (!SHA_PATTERN.test(capture.snapshot_base_sha ?? '') || !SHA_PATTERN.test(capture.snapshot_head_sha ?? '')) fail('manifest snapshot base/head SHA is malformed')
  if (integer(capture.tracked_file_count, 'manifest.capture.tracked_file_count') !== manifest.tracked_files.length) fail('manifest tracked file count is invalid')
  if (integer(capture.changed_file_count, 'manifest.capture.changed_file_count', { min: 1 }) !== manifest.changed_files.length) fail('manifest changed file count is invalid')
  const tracked = manifest.tracked_files.map((entry, index) => validateFileRecord(entry, `manifest.tracked_files[${index}]`))
  const changed = manifest.changed_files.map((entry, index) => validateFileRecord(entry, `manifest.changed_files[${index}]`))
  const trackedPaths = tracked.map((entry) => entry.path)
  const changedPaths = changed.map((entry) => entry.path)
  if (new Set(trackedPaths).size !== trackedPaths.length || new Set(changedPaths).size !== changedPaths.length) fail('manifest inventories contain duplicates')
  if (JSON.stringify([...trackedPaths].sort()) !== JSON.stringify(trackedPaths) || JSON.stringify([...changedPaths].sort()) !== JSON.stringify(changedPaths)) fail('manifest inventories must be sorted')
  if (!changed.every((entry) => trackedPaths.includes(entry.path) || entry.kind === 'deleted')) fail('manifest changed files must be tracked or deleted from the captured state')
  if (safePath(manifest.peer_manifest_path, 'manifest.peer_manifest_path') !== '.cross-model-review/manifest.json') fail('manifest peer_manifest_path is invalid')
  if (safePath(manifest.peer_diff_path, 'manifest.peer_diff_path') !== '.cross-model-review/review.diff') fail('manifest peer_diff_path is invalid')
  const identity = { base_sha: manifest.base_sha, head_sha: manifest.head_sha, branch: manifest.branch, tracked_files: tracked, changed_files: changed }
  if (sha256(Buffer.from(JSON.stringify(canonical(identity)))) !== manifest.full_change_digest) fail('manifest full_change_digest does not match identity')
  return manifest
}

function validateFileRecord(value, field) {
  const record = object(value, field)
  const normalized = {
    path: safePath(record.path, `${field}.path`),
    mode: nonempty(record.mode, `${field}.mode`),
    kind: nonempty(record.kind, `${field}.kind`),
    sha256: nonempty(record.sha256, `${field}.sha256`),
  }
  if (!['100644', '100755', '120000', '160000', '000000'].includes(normalized.mode)) fail(`${field}.mode is invalid`)
  if (!['file', 'symlink', 'gitlink', 'deleted'].includes(normalized.kind) || !DIGEST_PATTERN.test(normalized.sha256)) fail(`${field} is invalid`)
  if (normalized.kind === 'symlink') normalized.link_target = nonempty(record.link_target, `${field}.link_target`)
  if (normalized.kind === 'gitlink') {
    normalized.object_id = nonempty(record.object_id, `${field}.object_id`)
    if (!SHA_PATTERN.test(normalized.object_id) || normalized.mode !== '160000' || normalized.sha256 !== sha256(Buffer.from(normalized.object_id))) fail(`${field} gitlink identity is invalid`)
  }
  if (record.source_oid !== undefined) {
    normalized.source_oid = nonempty(record.source_oid, `${field}.source_oid`)
    if (!SHA_PATTERN.test(normalized.source_oid)) fail(`${field} source_oid is invalid`)
  }
  if ((normalized.kind === 'deleted') !== (normalized.mode === '000000')) fail(`${field} deleted mode is invalid`)
  if (normalized.kind !== 'gitlink' && normalized.mode === '160000') fail(`${field} gitlink mode is invalid`)
  return normalized
}

function validateSnapshot(manifest, snapshot, diffFile, manifestFileForValidation = manifest.snapshot_path) {
  if (path.resolve(snapshot) !== path.resolve(manifest.snapshot_path)) fail('snapshot path does not match manifest')
  if (path.resolve(diffFile) !== path.resolve(manifest.diff_path)) fail('diff path does not match manifest')
  const stats = lstatSync(snapshot)
  if (!stats.isDirectory() || stats.isSymbolicLink()) fail('snapshot must be a non-symlink directory')
  const diffStats = lstatSync(diffFile)
  if (!diffStats.isFile() || diffStats.isSymbolicLink()) fail('diff must be a regular non-symlink file')
  const snapshotIndex = parseIndexRecords(snapshot)
  const records = manifest.tracked_files.map((entry) => {
    if (entry.kind !== 'gitlink') {
      const actual = fileRecord(snapshot, entry.path, { allowMissing: entry.kind === 'deleted' })
      return entry.source_oid ? { ...actual, source_oid: entry.source_oid } : actual
    }
    const indexed = snapshotIndex.get(entry.path)
    if (indexed?.mode !== '160000' || indexed.oid !== entry.object_id) fail(`snapshot gitlink does not match manifest: ${entry.path}`)
    return entry
  })
  const recordByPath = new Map(records.map((entry) => [entry.path, entry]))
  const changed = manifest.changed_files.map((entry) => recordByPath.get(entry.path) ?? fileRecord(snapshot, entry.path, { allowMissing: true }))
  const identity = { base_sha: manifest.base_sha, head_sha: manifest.head_sha, branch: manifest.branch, tracked_files: records, changed_files: changed }
  if (sha256(Buffer.from(JSON.stringify(canonical(identity)))) !== manifest.full_change_digest) fail('snapshot full_change_digest does not match manifest')
  const diffBytes = readFileSync(diffFile)
  if (sha256(diffBytes) !== manifest.diff_sha256) fail('snapshot diff digest does not match manifest')
  const peerManifest = path.join(snapshot, manifest.peer_manifest_path)
  const peerDiff = path.join(snapshot, manifest.peer_diff_path)
  if (!readFileSync(peerManifest).equals(readFileSync(manifestFileForValidation))) fail('peer-visible manifest bytes do not match the trusted manifest')
  if (sha256(readFileSync(peerDiff)) !== manifest.diff_sha256) fail('peer-visible diff does not match canonical diff')
  const base = git(snapshot, ['rev-parse', '--verify', 'refs/ce-review/base^{commit}']).toString().trim()
  const head = git(snapshot, ['rev-parse', '--verify', 'HEAD^{commit}']).toString().trim()
  if (base !== manifest.capture.snapshot_base_sha || head !== manifest.capture.snapshot_head_sha) fail('snapshot synthetic identity does not match manifest')
}

function validateReviewFinding(value, field) {
  const finding = object(value, field)
  nonempty(finding.title, `${field}.title`)
  if (!['P0', 'P1', 'P2', 'P3'].includes(finding.severity)) fail(`${field}.severity is invalid`)
  safePath(finding.file, `${field}.file`)
  integer(finding.line, `${field}.line`, { min: 1 })
  nonempty(finding.why_it_matters, `${field}.why_it_matters`)
  if (!['gated_auto', 'manual', 'advisory'].includes(finding.autofix_class)) fail(`${field}.autofix_class is invalid`)
  if (!['downstream-resolver', 'human', 'release'].includes(finding.owner)) fail(`${field}.owner is invalid`)
  if (typeof finding.requires_verification !== 'boolean' || typeof finding.pre_existing !== 'boolean') fail(`${field} boolean fields are invalid`)
  if (![0, 25, 50, 75, 100].includes(finding.confidence)) fail(`${field}.confidence is invalid`)
  if (!Array.isArray(finding.evidence) || finding.evidence.length === 0) fail(`${field}.evidence must be a non-empty array`)
  finding.evidence.forEach((entry, index) => nonempty(entry, `${field}.evidence[${index}]`))
  if (!(finding.suggested_fix === null || finding.suggested_fix === undefined || typeof finding.suggested_fix === 'string')) fail(`${field}.suggested_fix is invalid`)
}

function validateReviewOutput(review) {
  nonempty(review.reviewer, 'review.reviewer')
  if (!Array.isArray(review.findings) || !Array.isArray(review.residual_risks) || !Array.isArray(review.testing_gaps)) fail('review must contain findings, residual_risks, and testing_gaps arrays')
  review.findings.forEach((finding, index) => validateReviewFinding(finding, `review.findings[${index}]`))
  review.residual_risks.forEach((entry, index) => nonempty(entry, `review.residual_risks[${index}]`))
  review.testing_gaps.forEach((entry, index) => nonempty(entry, `review.testing_gaps[${index}]`))
}

function validateAccounting(manifest, result) {
  object(result, 'result')
  const review = object(result.review, 'review')
  validateReviewOutput(review)
  const accounting = object(result.manifest_accounting, 'manifest_accounting')
  const allowed = new Set(['directly_investigated', 'insufficient_evidence'])
  if (Object.keys(accounting).some((field) => !allowed.has(field))) fail('manifest_accounting contains unsupported fields')
  const direct = pathList(accounting.directly_investigated, 'manifest_accounting.directly_investigated')
  const insufficient = pathList(accounting.insufficient_evidence, 'manifest_accounting.insufficient_evidence')
  const assignments = [...direct, ...insufficient]
  const expected = manifest.changed_files.map((entry) => entry.path).sort()
  const actual = [...assignments].sort()
  if (new Set(assignments).size !== assignments.length || JSON.stringify(actual) !== JSON.stringify(expected)) fail('manifest accounting must assign every changed path exactly once')
  return { coverage_status: insufficient.length === 0 ? 'complete' : 'incomplete', insufficient_evidence: insufficient, manifest_accounting: accounting }
}


function pathList(value, field) {
  if (!Array.isArray(value)) fail(`${field} must be an array`)
  return value.map((entry, index) => safePath(entry, `${field}[${index}]`))
}

function accountingSchema() {
  const pathArray = { type: 'array', items: { type: 'string', minLength: 1 }, uniqueItems: true }
  return {
    type: 'object',
    additionalProperties: false,
    required: ['directly_investigated', 'insufficient_evidence'],
    properties: {
      directly_investigated: pathArray,
      insufficient_evidence: pathArray,
    },
  }
}

function buildWrapperSchema(findingsSchema) {
  const review = object(findingsSchema, 'findings schema')
  return canonical({
    $schema: 'http://json-schema.org/draft-07/schema#',
    title: 'Complete Cross-Model Code Review',
    type: 'object',
    additionalProperties: false,
    required: ['review', 'manifest_accounting'],
    properties: {
      review,
      manifest_accounting: accountingSchema(),
    },
  })
}

function writeProgress(options) {
  requireOptions(options, ['manifest', 'out', 'terminal-reason', 'elapsed-secs', 'last-activity-age-secs', 'provider', 'route', 'requested-model', 'effort', 'host-serving-family', 'receipt-supported', 'job-id'])
  const manifest = validateManifest(readJson(options.manifest))
  if (manifest.route !== options.route) fail('progress route does not match manifest')
  const progress = canonical({
    version: 1,
    usable_review_output: false,
    coverage_status: 'incomplete',
    terminal_reason: nonempty(options['terminal-reason'], 'terminal-reason'),
    elapsed_secs: integer(Number(options['elapsed-secs']), 'elapsed-secs'),
    last_peer_activity_age_secs: integer(Number(options['last-activity-age-secs']), 'last-activity-age-secs', { min: -1 }),
    provider: nonempty(options.provider, 'provider'),
    route: options.route,
    requested_model: nonempty(options['requested-model'], 'requested-model'),
    producer_job_id: nonempty(options['job-id'], 'job-id'),
    effort_requested: nonempty(options.effort, 'effort'),
    host_serving_family: nonempty(options['host-serving-family'], 'host-serving-family'),
    serving_family: 'unknown',
    model_actual: 'unverified',
    effort_actual: 'unverified',
    receipt_supported: options['receipt-supported'] === 'true',
    independence_verified: false,
    base_sha: manifest.base_sha,
    head_sha: manifest.head_sha,
    branch: manifest.branch,
    full_change_digest: manifest.full_change_digest,
    hard_budget_secs: manifest.hard_budget_secs,
  })
  atomicWrite(options.out, `${JSON.stringify(progress)}\n`)
  return progress
}

function prepare(options) {
  requireOptions(options, ['repo', 'input', 'manifest-out', 'snapshot-out', 'diff-out'])
  const repo = path.resolve(options.repo)
  const input = object(readJson(options.input), 'input')
  const route = nonempty(input.route, 'input.route')
  if (!ROUTES.has(route)) fail('input.route is unsupported')
  const environmentBaseline = process.env.CROSS_MODEL_HARD_SECS
  const baselineOverride = environmentBaseline === undefined || environmentBaseline === ''
    ? (input.hard_baseline_secs === undefined ? undefined : integer(input.hard_baseline_secs, 'input.hard_baseline_secs', { min: 1 }))
    : integer(Number(environmentBaseline), 'CROSS_MODEL_HARD_SECS', { min: 1 })
  const captureTimeoutSecs = input.capture_timeout_secs === undefined ? 30 : integer(input.capture_timeout_secs, 'input.capture_timeout_secs', { min: 1 })
  const deadline = captureDeadline(captureTimeoutSecs)
  const outputs = [options['manifest-out'], options['diff-out'], options['snapshot-out']]
  for (const output of outputs) if (statSafe(output)) fail(`output already exists: ${output}`)
  assertSafeOutput(options['manifest-out'])
  assertSafeOutput(options['diff-out'])
  const snapshotParent = path.dirname(options['snapshot-out'])
  const parentStats = lstatSync(snapshotParent)
  if (parentStats.isSymbolicLink()) fail(`output directory must not be a symlink: ${snapshotParent}`)
  try {
    const captured = captureIdentity(repo, nonempty(input.base_ref, 'input.base_ref'), route, baselineOverride, deadline)
    copyTrackedTree(repo, options['snapshot-out'], captured.identity.tracked_files, deadline)
    const synthetic = createSyntheticGit(repo, options['snapshot-out'], captured.identity.base_sha, captured.identity.tracked_files, deadline)
    atomicWrite(options['diff-out'], captured.diff)
    const manifest = {
      version: 1,
      intent: nonempty(input.intent, 'input.intent'),
      route,
      base_sha: captured.identity.base_sha,
      head_sha: captured.identity.head_sha,
      branch: captured.identity.branch,
      tracked_files: captured.identity.tracked_files,
      changed_files: captured.identity.changed_files,
      full_change_digest: captured.fullChangeDigest,
      diff_sha256: sha256(captured.diff),
      estimated_diff_tokens: captured.estimatedDiffTokens,
      hard_budget_secs: captured.hardBudgetSecs,
      route_baseline_secs: captured.routeBaselineSecs,
      peer_deadline_secs: captured.peerDeadlineSecs,
      runner_hard_secs: captured.runnerHardSecs,
      snapshot_path: path.resolve(options['snapshot-out']),
      diff_path: path.resolve(options['diff-out']),
      peer_manifest_path: '.cross-model-review/manifest.json',
      peer_diff_path: '.cross-model-review/review.diff',
      capture: {
        captured_at: new Date().toISOString(),
        capture_timeout_secs: captureTimeoutSecs,
        snapshot_kind: 'synthetic-git',
        snapshot_base_sha: synthetic.syntheticBaseSha,
        snapshot_head_sha: synthetic.syntheticHeadSha,
        tracked_file_count: captured.identity.tracked_files.length,
        changed_file_count: captured.identity.changed_files.length,
      },
    }
    atomicWrite(options['manifest-out'], `${JSON.stringify(canonical(manifest))}\n`)
    const peerArtifactDir = path.join(options['snapshot-out'], '.cross-model-review')
    mkdirSync(peerArtifactDir, { mode: 0o700 })
    atomicWrite(path.join(peerArtifactDir, 'manifest.json'), `${JSON.stringify(canonical(manifest))}\n`)
    atomicWrite(path.join(peerArtifactDir, 'review.diff'), captured.diff)
    validateSnapshot(validateManifest(manifest), options['snapshot-out'], options['diff-out'], options['manifest-out'])
    return manifest
  } catch (error) {
    for (const output of outputs) rmSync(output, { recursive: true, force: true })
    throw error
  }
}

function main() {
  const [command, ...rest] = process.argv.slice(2)
  const options = args(rest)
  if (command === 'materialize') {
    materialize(options)
    return
  }
  if (command === 'prepare') {
    const manifest = prepare(options)
    process.stdout.write(`${JSON.stringify({ status: 'prepared', full_change_digest: manifest.full_change_digest, hard_budget_secs: manifest.hard_budget_secs })}\n`)
    return
  }
  if (command === 'validate') {
    requireOptions(options, ['manifest', 'snapshot', 'diff'])
    const manifest = validateManifest(readJson(options.manifest))
    validateArtifactLocations(manifest, options.manifest, options.snapshot, options.diff)
    validateSnapshot(manifest, options.snapshot, options.diff, options.manifest)
    process.stdout.write('{"status":"valid"}\n')
    return
  }
  if (command === 'build-schema') {
    requireOptions(options, ['findings-schema', 'out'])
    atomicWrite(options.out, `${JSON.stringify(buildWrapperSchema(readJson(options['findings-schema'])))}\n`)
    process.stdout.write('{"status":"written"}\n')
    return
  }
  if (command === 'validate-result') {
    requireOptions(options, ['manifest', 'result'])
    const status = validateAccounting(validateManifest(readJson(options.manifest)), readJson(options.result))
    process.stdout.write(`${JSON.stringify(canonical(status))}\n`)
    return
  }
  if (command === 'current-identity') {
    process.stdout.write(`${JSON.stringify(canonical(currentIdentity(options)))}\n`)
    return
  }
  if (command === 'write-progress') {
    const progress = writeProgress(options)
    process.stdout.write(`${JSON.stringify({ status: 'written', terminal_reason: progress.terminal_reason })}\n`)
    return
  }
  if (command === 'budget') {
    requireOptions(options, ['route', 'changed-files', 'estimated-diff-tokens'])
    const changedFiles = integer(Number(options['changed-files']), 'changed-files')
    const estimatedDiffTokens = integer(Number(options['estimated-diff-tokens']), 'estimated-diff-tokens')
    const baseline = options['baseline-secs'] === undefined ? undefined : integer(Number(options['baseline-secs']), 'baseline-secs', { min: 1 })
    process.stdout.write(`${JSON.stringify(routeBudget(options.route, changedFiles, estimatedDiffTokens, baseline))}\n`)
    return
  }
  fail('supported commands: prepare, validate, build-schema, validate-result, current-identity, write-progress, budget')
}

try {
  main()
} catch (error) {
  process.stderr.write(`cross-model manifest error: ${error.message}\n`)
  process.exitCode = 1
}
