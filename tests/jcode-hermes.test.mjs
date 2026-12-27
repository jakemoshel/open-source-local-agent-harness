import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bothPaths, loadModule, OPS } from './load-module.mjs'

globalThis.__BUILD_COMMIT__ = 'test-commit'
globalThis.__SOURCE_DIR__ = '/tmp'

const { concurrencyTracker } = await loadModule('src/main/concurrency-tracker.ts')
const policy = await loadModule('src/main/learning-policy.ts')
const skillUsage = await loadModule('src/main/skill-usage.ts', {
  './db': {
    getDb: () => ({
      prepare: () => ({
        all: () => [
          { name: 'good-skill', suggested: 5, loaded: 10, succeeded: 9, failed: 1, lastLoadedAt: 1000 },
          { name: 'fragile-skill', suggested: 3, loaded: 6, succeeded: 3, failed: 3, lastLoadedAt: 2000 },
          { name: 'failing-skill', suggested: 2, loaded: 5, succeeded: 1, failed: 4, lastLoadedAt: 3000 },
          { name: 'unused-skill', suggested: 1, loaded: 0, succeeded: 0, failed: 0, lastLoadedAt: null }
        ],
        run: () => {}
      })
    })
  }
})

test('Jcode concurrency tracker detects write-write, write-read, and read-write collisions across runs', (t) => {
  concurrencyTracker.reset()
  t.after(() => concurrencyTracker.reset())

  // Run 1 acquires read on file A
  const r1 = concurrencyTracker.acquire('run-1', 'src/main.ts', 'read', '/workspace')
  assert.equal(r1.conflict, null)

  // Run 1 re-accesses same file as read or write without self-conflict
  const r1Self = concurrencyTracker.acquire('run-1', 'src/main.ts', 'write', '/workspace')
  assert.equal(r1Self.conflict, null)

  // Run 2 attempts to write to file A while Run 1 has write lease -> write-write conflict
  const r2Write = concurrencyTracker.acquire('run-2', 'src/main.ts', 'write', '/workspace')
  assert.ok(r2Write.conflict)
  assert.equal(r2Write.conflict.type, 'write-write')
  assert.equal(r2Write.conflict.conflictingRunId, 'run-1')

  // Run 3 attempts to read file A while Run 1 has write lease -> read-write conflict
  const r3Read = concurrencyTracker.acquire('run-3', 'src/main.ts', 'read', '/workspace')
  assert.ok(r3Read.conflict)
  assert.equal(r3Read.conflict.type, 'read-write')

  // Releasing Run 1 clears leases for Run 1
  concurrencyTracker.releaseAllForRun('run-1')
  assert.ok(!concurrencyTracker.getActiveFiles().some(f => f.runId === 'run-1'))

  // Conflicts are logged
  const conflicts = concurrencyTracker.getConflicts()
  assert.ok(conflicts.length >= 2)
})

test('Jcode lets a sub-run write a file its waiting parent holds, but not a sibling', (t) => {
  concurrencyTracker.reset()
  t.after(() => concurrencyTracker.reset())
  const parentOf = { child: 'parent', sibling: 'parent' }
  const exempt = (id) => (other) => parentOf[id] === other
  assert.equal(concurrencyTracker.acquire('parent', 'notes.md', 'write', '/workspace').conflict, null)
  assert.equal(concurrencyTracker.acquire('child', 'notes.md', 'write', '/workspace', exempt('child')).conflict, null)
  assert.equal(concurrencyTracker.acquire('sibling', 'notes.md', 'write', '/workspace', exempt('sibling')).conflict?.conflictingRunId, 'child')
})

function leaseFixture(t) {
  concurrencyTracker.reset()
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'jarvis-leases-')))
  t.after(() => {
    concurrencyTracker.reset()
    rmSync(root, { recursive: true, force: true })
  })
  const directory = join(root, 'workspace')
  const alias = join(root, 'alias')
  mkdirSync(directory)
  symlinkSync('workspace', alias, 'dir')
  const file = join(directory, 'file.ts')
  writeFileSync(file, 'original')
  const fileAlias = join(root, 'file-alias.ts')
  symlinkSync('workspace/file.ts', fileAlias, 'file')
  return { directory, alias, file, fileAlias }
}

test('Jcode blocks concurrent writes through file and directory symlink aliases', (t) => {
  const { file, fileAlias, alias } = leaseFixture(t)
  assert.equal(concurrencyTracker.acquire('writer', file, 'write').conflict, null)
  for (const path of [fileAlias, join(alias, 'file.ts')]) {
    const { conflict } = concurrencyTracker.acquire('other-writer', path, 'write')
    assert.equal(conflict?.type, 'write-write', 'an alias must not bypass the write guard')
    assert.equal(conflict.path, file)
    assert.equal(conflict.conflictingRunId, 'writer')
  }
  assert.deepEqual(concurrencyTracker.getActiveFiles().map(l => l.runId), ['writer'])
})

test('Jcode canonicalizes missing files through existing symlink ancestors', (t) => {
  const { directory, alias } = leaseFixture(t)
  const file = join(directory, 'not-created', 'nested', 'new.ts')
  const aliasedFile = join(alias, 'not-created', 'nested', 'new.ts')
  assert.equal(concurrencyTracker.acquire('writer', aliasedFile, 'write').conflict, null)
  assert.equal(concurrencyTracker.acquire('other-writer', file, 'write').conflict?.type, 'write-write')
  assert.equal(concurrencyTracker.getActiveFiles()[0].path, file)
  mkdirSync(join(directory, 'not-created', 'nested'), { recursive: true })
  writeFileSync(file, 'created')
  concurrencyTracker.release('writer', file)
  assert.deepEqual(concurrencyTracker.getActiveFiles(), [])
  assert.equal(concurrencyTracker.acquire('other-writer', aliasedFile, 'write').conflict, null)
})

for (const [heldMode, requestedMode, type] of [
  ['write', 'write', 'write-write'],
  ['write', 'read', 'read-write'],
  ['read', 'write', 'write-read']
]) {
  test(`Jcode checks ${type} conflicts through a symlinked working directory`, (t) => {
    const { directory, alias, file } = leaseFixture(t)
    concurrencyTracker.acquire('holder', 'file.ts', heldMode, directory)
    const conflict = concurrencyTracker.checkConflict('requester', './file.ts', requestedMode, alias)
    assert.equal(conflict?.type, type)
    assert.equal(conflict.path, file)
    assert.equal(concurrencyTracker.getConflicts()[0].path, file)
    assert.equal(concurrencyTracker.getActiveFiles().length, 1, 'checking must not acquire a lease')
  })
}

test('Jcode releases a file lease through either symlink alias', (t) => {
  const { alias, file, fileAlias } = leaseFixture(t)
  for (const path of [fileAlias, join(alias, 'file.ts')]) {
    concurrencyTracker.acquire('writer', file, 'write')
    concurrencyTracker.release('writer', path)
    assert.deepEqual(concurrencyTracker.getActiveFiles(), [], 'releasing an alias must clear the canonical lease')
    assert.equal(concurrencyTracker.checkConflict('next-writer', file, 'write'), null)
  }
})

test('Jcode merges same-run aliases and preserves unrelated and shared read leases', (t) => {
  const { alias, file, fileAlias } = leaseFixture(t)
  concurrencyTracker.acquire('reader', fileAlias, 'read')
  assert.equal(concurrencyTracker.acquire('other-reader', 'file.ts', 'read', alias).conflict, null)
  concurrencyTracker.releaseAllForRun('other-reader')
  assert.equal(concurrencyTracker.acquire('reader', file, 'write').conflict, null)
  assert.equal(concurrencyTracker.acquire('reader', fileAlias, 'read').conflict, null)
  assert.equal(concurrencyTracker.getActiveFiles().length, 1, 'same-run aliases share a lease')
  assert.equal(concurrencyTracker.getActiveFiles()[0].mode, 'write', 'read must not downgrade a write lease')
  assert.equal(concurrencyTracker.acquire('other-writer', 'other.ts', 'write', alias).conflict, null)
  concurrencyTracker.releaseAllForRun('reader')
  assert.deepEqual(concurrencyTracker.getActiveFiles().map(l => l.runId), ['other-writer'])
  assert.equal(concurrencyTracker.acquire('next-writer', fileAlias, 'write').conflict, null)
})

test('Hermes review progress counts rounds without invented urgency categories', () => {
  const events = Array.from({ length: 10 }, () => [
    { type: 'tool_call', data: { name: 'shell' } },
    { type: 'tool_result', data: { isError: false } }
  ]).flat()
  assert.deepEqual(policy.skillReviewProgress(events), { iterations: 10, reset: false })
  events.push({ type: 'user', data: { text: 'Use port 8080 instead', steering: true } })
  assert.deepEqual(policy.skillReviewProgress(events), { iterations: 10, reset: false })
})

test('Hermes skill utility and health evaluation classifies performance and actionable recommendations', () => {
  const report = skillUsage.evaluateSkills()
  assert.equal(report.length, 4)

  const good = report.find(r => r.name === 'good-skill')
  assert.equal(good.health, 'healthy')
  assert.equal(good.recommendation, 'keep')
  assert.equal(good.successRate, 0.9)

  const fragile = report.find(r => r.name === 'fragile-skill')
  assert.equal(fragile.health, 'at_risk')
  assert.equal(fragile.recommendation, 'patch')
  assert.equal(fragile.successRate, 0.5)

  const failing = report.find(r => r.name === 'failing-skill')
  assert.equal(failing.health, 'failing')
  assert.equal(failing.recommendation, 'review')
  assert.equal(failing.successRate, 0.2)

  const unused = report.find(r => r.name === 'unused-skill')
  assert.equal(unused.health, 'untested')
  assert.equal(unused.recommendation, 'keep')
  assert.equal(unused.successRate, null)
})

test('Jcode swarm ops and Hermes evaluation are exposed in ops registry', async () => {
  const replies = [], launches = new Map()
  const opsModule = await loadModule(OPS, bothPaths({
    './runs': {
      stageUserReply: (id, message) => replies.push({ id, message }),
      startRun: ({ requestKey }) => {
        if (!launches.has(requestKey)) launches.set(requestKey, { id: `sub-${launches.size + 1}`, status: 'queued', title: 'Subtask' })
        return launches.get(requestKey)
      },
      waitForRun: async (id) => ({ id, status: 'succeeded', result: 'task completed', error: null }),
      activeRunIds: () => [],
      cancelRun: () => true,
      resolveApproval: () => null,
      instantReply: () => ({}),
      sendMessage: async () => ({ run: {}, steered: false }),
      steerRun: async () => ({}),
      runKind: () => 'task',
      reviewSkillAccess: () => {},
      pauseRunAdmissions: () => true,
      resumeRunAdmissions: () => {},
      assertRunCapability: () => undefined,
      runGate: () => null
    },
    './concurrency-tracker': { concurrencyTracker },
    './skill-usage': skillUsage
  }))

  // runs_batch
  assert.ok(opsModule.ops.runs_batch)
  const batch = {
    tasks: ['A', 'B', 'C'].map(name => ({ prompt: `Analyze module ${name}`, scopedContext: true })),
    requestKey: 'batch-key',
    wait: true
  }
  const ctx = { actor: 'agent', runId: 'parent-1' }
  const batchResult = await opsModule.ops.runs_batch.handler(batch, ctx)
  assert.deepEqual(batchResult.runs.map(r => r.id), ['sub-1', 'sub-2', 'sub-3'])
  assert.equal(batchResult.runs[0].status, 'succeeded')
  assert.deepEqual(await opsModule.ops.runs_batch.handler(batch, ctx), batchResult)
  assert.deepEqual([...launches.keys()], ['batch-key:0', 'batch-key:1', 'batch-key:2'])

  // runs_wait_many
  assert.ok(opsModule.ops.runs_wait_many)
  const waitManyResult = await opsModule.ops.runs_wait_many.handler({ ids: ['sub-1', 'sub-2'] }, { actor: 'agent' })
  assert.equal(waitManyResult.runs.length, 2)

  // runs_active_files
  assert.ok(opsModule.ops.runs_active_files)
  const activeFiles = opsModule.ops.runs_active_files.handler({}, { actor: 'agent' })
  assert.ok(Array.isArray(activeFiles.activeFiles))
  assert.ok(Array.isArray(activeFiles.conflicts))

  // skills_evaluate
  assert.ok(opsModule.ops.skills_evaluate)
  const evalResult = opsModule.ops.skills_evaluate.handler({}, { actor: 'agent' })
  assert.ok(evalResult.length >= 4)
  await opsModule.invoke('send_to_user', { text: 'Pick one', choices: ['Tea', 'Coffee'] }, { actor: 'agent', runId: 'active' })
  assert.deepEqual(replies, [{ id: 'active', message: 'Pick one\n\n1. Tea\n2. Coffee' }])
  await assert.rejects(opsModule.invoke('send_to_user', { text: 'Pick one', target: 'another chat' }, { actor: 'agent', runId: 'active' }))

})

test('a caller mistake is returned without becoming a harness fault; a crashing handler still is one', async () => {
  const recorded = []
  const { invoke } = await loadModule(OPS, bothPaths({
    './faults': { recordFault: (fault) => { recorded.push(fault.source) }, listFaults: () => [], updateFault: () => null, faultDue: () => false },
    './runs': { runKind: () => 'task', reviewSkillAccess() {}, activeRunIds: () => [], cancelRun() {}, resolveApproval() {}, instantReply() {}, sendMessage() {}, stageUserReply() {}, startRun() {}, steerRun() {}, waitForRun() {}, pauseRunAdmissions() {}, resumeRunAdmissions() {}, assertRunCapability() {}, runGate() {} }
  }))
  await assert.rejects(invoke('models_set', { provider: 'claude' }, { actor: 'user' }), { name: 'UsageError', message: /Nothing to change/ })
  assert.deepEqual(recorded, [])
  await assert.rejects(invoke('runs_get', { id: 'x' }, { actor: 'user' }), /Database is not open/)
  assert.deepEqual(recorded, ['op:runs_get'])
})

test('file leases treat case and symlink aliases of one file as the same file', async t => {
  const { existsSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-lease-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'Notes.md'), 'x')
  symlinkSync(dir, join(dir, 'link'))
  const caseInsensitive = existsSync(join(dir, 'notes.md'))
  concurrencyTracker.acquire('alias-a', join(dir, 'Notes.md'), 'write')
  try {
    assert.equal(concurrencyTracker.acquire('alias-b', join(dir, 'link', 'Notes.md'), 'write').conflict?.type, 'write-write')
    if (caseInsensitive) assert.equal(concurrencyTracker.acquire('alias-c', join(dir, 'notes.md'), 'write').conflict?.type, 'write-write')
  } finally { for (const id of ['alias-a', 'alias-b', 'alias-c']) concurrencyTracker.releaseAllForRun(id) }
})
