import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadModule } from './load-module.mjs'

const HOUR = 3_600_000

const git = (cwd, ...args) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@local', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@local' }
  }).trim()

function makeRepo(root) {
  const origin = join(root, 'origin.git')
  const src = join(root, 'src')
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', origin])
  mkdirSync(join(src, 'tests'), { recursive: true })
  mkdirSync(join(src, 'node_modules'), { recursive: true })
  git(root, 'init', '--quiet', '--initial-branch=main', src)
  writeFileSync(join(src, '.gitignore'), 'node_modules\n')
  writeFileSync(join(src, 'package.json'), JSON.stringify({ type: 'module', scripts: { typecheck: 'node -e 0', test: 'node --test' } }))
  writeFileSync(join(src, 'package-lock.json'), '{}')
  writeFileSync(join(src, 'index.mjs'), 'export const ok = true\n')
  git(src, 'add', '-A')
  git(src, 'commit', '--quiet', '-m', 'init')
  git(src, 'remote', 'add', 'origin', origin)
  git(src, 'push', '--quiet', 'origin', 'main')
  return { origin, src }
}

const emptyProposal = JSON.stringify({
  none: true,
  title: '',
  evidence: '',
  expected: '',
  assessment: { size: 'small', reason: 'none', files: [], components: [], estimatedMinutes: 0, validation: 'checks', priority: 0 }
})

async function createFixture(options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-idle-gate-'))
  const memDir = join(root, 'memory')
  mkdirSync(memDir, { recursive: true })
  const repo = makeRepo(root)
  const bus = new EventEmitter()
  const pathsMock = {
    paths: { db: join(root, 'harness.db'), home: root, memory: memDir, context: memDir },
    expandHome: p => p,
    loadLoginEnv: async () => {}
  }

  const db = await loadModule('src/main/db.ts', { './paths': pathsMock, './bus': { bus } })
  db.openDb()

  const { RSI_DEFAULTS } = await loadModule('src/shared/rsi.ts')
  const ingestSchedule = {
    id: 'memory-ingest',
    name: 'Reconcile linked memory',
    cron: '15 3 * * *',
    enabled: true,
    source: 'default',
    prompt: 'Reconcile private linked Markdown memory.'
  }
  const schedules = { value: { schedules: [ingestSchedule] }, write(v) { this.value = v } }
  const config = {
    update: { branch: 'main' },
    defaultProvider: 'claude',
    timezone: 'UTC',
    wakingHours: { start: 8, end: 24 },
    selfRepair: { ...RSI_DEFAULTS, enabled: true, proactive: true, workspace: 'worktree', ...options.selfRepair },
    memory: { contextRoots: [memDir], memoriesDir: memDir, inject: [], durableMaxChars: 3600 },
    notifications: { imessageTarget: '+10000000000' }
  }
  const configMock = { cfg: () => config, files: { schedules }, hasGranolaConnection: () => false }

  const contextMod = await loadModule('src/main/context.ts', {
    './db': db,
    './config': configMock,
    './paths': pathsMock,
    './bus': { bus }
  })
  const contextStoreMod = await loadModule('src/main/context-store.ts', {
    './db': db,
    './config': configMock,
    './paths': pathsMock,
    './bus': { bus },
    './context': contextMod
  })
  const faultsMod = await loadModule('src/main/faults.ts', { './db': db, './bus': { bus } })

  let runCounter = 0
  const startedRuns = []
  const runResults = new Map()
  const runsMock = {
    providerAvailableAt: () => 0,
    startRun: input => {
      const id = `run-${++runCounter}`
      const now = Date.now()
      startedRuns.push({ id, title: input.title, trigger: input.trigger, triggerRef: input.triggerRef, kind: input.kind, at: now })
      db.insertRun({
        id,
        title: input.title,
        provider: input.provider ?? 'claude',
        model: input.model ?? 'sonnet',
        status: 'succeeded',
        trigger: input.trigger,
        triggerRef: input.triggerRef ?? null,
        conversationKey: input.conversationKey ?? null,
        cwd: input.cwd ?? root,
        prompt: input.prompt,
        sessionId: null,
        parentRunId: null,
        result: null,
        error: null,
        usage: null,
        createdAt: now,
        startedAt: now,
        finishedAt: now + 10
      })
      const result = options.onRun
        ? options.onRun(input, id)
        : input.title.includes('Discover')
          ? { id, status: 'succeeded', result: emptyProposal, finishedAt: now + 10 }
          : { id, status: 'succeeded', result: 'COMPLETE', finishedAt: now + 10 }
      runResults.set(id, result)
      return { id }
    },
    waitForRun: async id => runResults.get(id) ?? { id, status: 'succeeded', result: 'COMPLETE', finishedAt: Date.now() }
  }

  process.env.JARVIS_SELF_REPAIR = '1'
  const selfRepair = await loadModule('src/main/self-repair.ts', {
    electron: { app: { isPackaged: false, getVersion: () => options.appVersion?.() ?? '0.1.0' } },
    './db': db,
    './bus': { bus },
    './config': configMock,
    './faults': faultsMod,
    './runs': runsMock,
    './paths': pathsMock,
    './env': { readEnvFile: () => ({}) },
    './gateways': { deliver: async () => {} },
    './improvement': { noteLesson() {}, readImprovement: () => '' },
    './rsi-metrics': { recordRsiMetric() {}, rsiStatistics: () => [] },
    './maintenance': { holdCompletion: () => () => {} },
    './updater': { buildEnv: () => process.env, checkForUpdates: async () => ({}), sourceDir: () => repo.src }
  })

  const scheduler = await loadModule('src/main/scheduler.ts', {
    './db': db,
    './bus': { bus },
    './config': configMock,
    './runs': runsMock,
    './context-store': contextStoreMod,
    './watch': { checkWatch: async () => ({ matched: false, evidence: '' }) },
    './maintenance': { holdCompletion: () => () => {} },
    './schedule-notifications': { notifyScheduledRun: async () => {} }
  })

  const nightly = await loadModule('src/main/nightly-status.ts', {
    './config': configMock,
    './db': db
  })

  scheduler.startScheduler()

  const settleRepair = async () => {
    for (let i = 0; i < 400 && selfRepair.repairing(); i++) {
      await new Promise(r => setTimeout(r, 5))
    }
  }

  const addRun = (id, trigger, ts, eventType = 'user') => {
    db.insertRun({
      id,
      title: `Run ${id}`,
      provider: 'claude',
      model: 'sonnet',
      status: 'succeeded',
      trigger,
      triggerRef: null,
      conversationKey: trigger === 'ui' ? 'ui:main' : null,
      cwd: root,
      prompt: 'hi',
      sessionId: null,
      parentRunId: null,
      result: null,
      error: null,
      usage: null,
      createdAt: ts,
      startedAt: ts,
      finishedAt: ts + 10
    })
    if (eventType) db.appendEvent(id, eventType, { text: 'message' }, ts)
  }

  return {
    root,
    memDir,
    repo,
    db,
    RSI_DEFAULTS,
    ingestSchedule,
    contextStoreMod,
    faultsMod,
    selfRepair,
    scheduler,
    nightly,
    startedRuns,
    settleRepair,
    addRun,
    cleanup() {
      try { scheduler.stopScheduler() } catch {}
      try { db.getDb().close() } catch {}
      rmSync(root, { recursive: true, force: true })
    }
  }
}

async function withClock(startMs, fn) {
  const realNow = Date.now
  let fakeNow = startMs
  Date.now = () => fakeNow
  try {
    return await fn({ set: ms => { fakeNow = ms } })
  } finally {
    Date.now = realNow
  }
}

test('memory-ingest skips on idle nights, runs on new user events or resume cursor or manual trigger, and nightlyIssues treats idle skips as healthy', async () => {
  const f = await createFixture()
  try {
    const day1 = Date.parse('2026-11-29T03:15:00-05:00')
    await withClock(day1, async clock => {
      // 1. Fresh idle DB: automatic fire skips without starting a model run
      assert.equal(await f.scheduler.fireSchedule(f.ingestSchedule), null)
      assert.equal(f.startedRuns.length, 0)
      assert.equal(f.db.kvGet('schedule:last:memory-ingest'), day1)
      assert.deepEqual(f.db.kvGet('schedule:idle-skip:memory-ingest'), [day1])

      // 2. Non-user events (schedule run or assistant text event) do not trigger memory-ingest
      f.addRun('sched-1', 'schedule', day1 + 1000, 'user')
      f.addRun('ui-text-only', 'ui', day1 + 2000, 'text')
      clock.set(day1 + 25 * 60_000)
      assert.equal(await f.scheduler.fireSchedule(f.ingestSchedule), null)
      assert.equal(f.startedRuns.length, 0)

      // 3. nightlyIssues sees both 03:15 and 03:40 idle skips as healthy on Nov 29, flags Nov 30 as missing,
      // and does not let a single 03:40 skip mask a missed 03:15 pass
      const multi = [{ id: 'memory-ingest', enabled: true, cron: '15,40 3 * * *' }]
      const anchor29 = Date.parse('2026-11-29T04:55:00-05:00')
      const now29 = Date.parse('2026-11-29T05:10:00-05:00')
      assert.deepEqual(f.nightly.nightlyIssues(multi, anchor29, now29, 'America/New_York'), { issues: [], pending: false })
      f.db.kvSet('schedule:idle-skip:memory-ingest', [day1 + 25 * 60_000])
      assert.deepEqual(f.nightly.nightlyIssues(multi, anchor29, now29, 'America/New_York'), {
        issues: ['memory ingestion pass 1 missing'],
        pending: true
      })
      const anchor30 = Date.parse('2026-11-30T04:55:00-05:00')
      const now30 = Date.parse('2026-11-30T05:10:00-05:00')
      assert.deepEqual(f.nightly.nightlyIssues(multi, anchor30, now30, 'America/New_York'), {
        issues: ['memory ingestion pass 1 missing', 'memory ingestion pass 2 missing'],
        pending: true
      })

      // 3b. Heartbeat-enabled memory-ingest does not skip on idle nights
      const hbSchedule = { ...f.ingestSchedule, heartbeat: true }
      const hbId = await f.scheduler.fireSchedule(hbSchedule)
      assert.ok(hbId)
      assert.equal(f.startedRuns.length, 1)

      // 4. Manual trigger always runs even when idle
      const manualId = await f.scheduler.fireSchedule(f.ingestSchedule, { manual: true })
      assert.ok(manualId)
      assert.equal(f.startedRuns.length, 2)

      // 5. Real user message triggers automatic memory-ingest
      f.addRun('ui-user-1', 'ui', day1 + HOUR, 'user')
      clock.set(day1 + 2 * HOUR)
      const autoId = await f.scheduler.fireSchedule(f.ingestSchedule)
      assert.ok(autoId)
      assert.equal(f.startedRuns.length, 3)

      // 6. Once throughEventId is committed, automatic fire skips again
      const maxId = f.db.getDb().prepare('SELECT MAX(id) AS id FROM events').get().id
      f.db.kvSet('context:legacyRoot', f.memDir)
      f.db.kvSet(`context:${f.memDir}:throughEventId`, maxId)
      clock.set(day1 + 3 * HOUR)
      assert.equal(await f.scheduler.fireSchedule(f.ingestSchedule), null)
      assert.equal(f.startedRuns.length, 3)

      // 7. A saved partial resumeCursor overrides the idle gate so backlog continues
      f.db.kvSet(`context:${f.memDir}:cursor`, { eventId: maxId, offset: 0, throughEventId: maxId, since: 0 })
      clock.set(day1 + 4 * HOUR)
      const resumeId = await f.scheduler.fireSchedule(f.ingestSchedule)
      assert.ok(resumeId)
      assert.equal(f.startedRuns.length, 4)
    })
  } finally {
    f.cleanup()
  }
})

test('proactive discovery stays idle when nothing changed, wakes on new runs/faults/commits, and retries after failures', async () => {
  let version = '0.1.0'
  let failNextDiscovery = false
  const f = await createFixture({
    appVersion: () => version,
    onRun: (input, id) => {
      if (input.title.includes('Discover') && failNextDiscovery) {
        failNextDiscovery = false
        return { id, status: 'failed', error: 'ECONNRESET', finishedAt: Date.now() + 10 }
      }
      return { id, status: 'succeeded', result: emptyProposal, finishedAt: Date.now() + 10 }
    }
  })
  try {
    // Default RSI_DEFAULTS are preserved (not flipped)
    assert.equal(f.RSI_DEFAULTS.proactive, false)
    assert.equal(f.RSI_DEFAULTS.intervalHours, 1)

    const t0 = Date.parse('2026-12-01T00:00:00Z')
    await withClock(t0, async clock => {
      // 1. Fresh idle machine: 0 discovery runs over 24 hours
      for (let h = 0; h < 24; h++) {
        clock.set(t0 + h * HOUR)
        f.selfRepair.sweepFaults()
        await f.settleRepair()
      }
      assert.equal(f.startedRuns.length, 0)

      // 2. New user run wakes discovery once, saves watermark, then stays silent for 48 hours
      f.addRun('user-1', 'ui', t0 + 25 * HOUR, 'user')
      clock.set(t0 + 26 * HOUR)
      f.selfRepair.sweepFaults()
      await f.settleRepair()
      assert.equal(f.startedRuns.length, 1)
      assert.ok(f.db.kvGet('self-repair:discovery-watermark'))

      for (let h = 27; h < 75; h++) {
        clock.set(t0 + h * HOUR)
        f.selfRepair.sweepFaults()
        await f.settleRepair()
      }
      assert.equal(f.startedRuns.length, 1, 'no discovery runs during 48 idle hours')

      // 3. New commit on sourceDir HEAD wakes discovery
      writeFileSync(join(f.repo.src, 'index.mjs'), 'export const ok = 2\n')
      git(f.repo.src, 'add', '-A')
      git(f.repo.src, 'commit', '--quiet', '-m', 'second')
      git(f.repo.src, 'push', '--quiet', 'origin', 'main')
      clock.set(t0 + 76 * HOUR)
      f.selfRepair.sweepFaults()
      await f.settleRepair()
      assert.equal(f.startedRuns.length, 2, 'new commit triggers discovery')

      // 4. App version change wakes discovery, and a failure does NOT advance watermark so it retries after backoff
      version = '0.2.0'
      failNextDiscovery = true
      clock.set(t0 + 96 * HOUR)
      f.selfRepair.sweepFaults()
      await f.settleRepair()
      assert.equal(f.startedRuns.length, 3, 'failed discovery attempted')
      assert.equal(f.db.kvGet('self-repair:discovery-in-progress'), true)

      clock.set(t0 + 120 * HOUR)
      f.selfRepair.sweepFaults()
      await f.settleRepair()
      assert.equal(f.startedRuns.length, 4, 'discovery retried after failure and succeeded')
      assert.equal(f.db.kvGet('self-repair:discovery-in-progress'), null)

      // 5. After succeeding, stays quiet again
      clock.set(t0 + 144 * HOUR)
      f.selfRepair.sweepFaults()
      await f.settleRepair()
      assert.equal(f.startedRuns.length, 4)

      // 6. New fault recorded wakes discovery (after fault is handled)
      f.faultsMod.recordFault({ source: 'crash', error: new TypeError('boom') })
      const fp = f.faultsMod.listFaults({ limit: 1 })[0].fingerprint
      f.faultsMod.updateFault(fp, { status: 'ignored' })
      clock.set(t0 + 168 * HOUR)
      f.selfRepair.sweepFaults()
      await f.settleRepair()
      assert.equal(f.startedRuns.length, 5, 'new fault triggers discovery')
    })
  } finally {
    f.cleanup()
  }
})

test('upgraded idle install with last-discovery but no watermark skips and seeds watermark', async () => {
  const f = await createFixture()
  try {
    const t0 = Date.parse('2026-12-01T00:00:00Z')
    await withClock(t0, async clock => {
      // Simulate prior version that ran discovery yesterday (t0 - 24h) after an old run (t0 - 30h)
      f.addRun('old-user', 'ui', t0 - 30 * HOUR, 'user')
      f.db.kvSet('self-repair:last-discovery', t0 - 24 * HOUR)
      clock.set(t0)
      f.selfRepair.sweepFaults()
      await f.settleRepair()
      assert.equal(f.startedRuns.length, 0, 'idle upgraded install skips discovery')
      assert.ok(f.db.kvGet('self-repair:discovery-watermark'), 'seeds watermark for future commit checks')
    })
  } finally {
    f.cleanup()
  }
})

test('fresh idle install wakes discovery on app upgrade or fetched origin/<branch> update', async () => {
  let version = '0.1.0'
  const f = await createFixture({ appVersion: () => version })
  try {
    const t0 = Date.parse('2026-12-01T00:00:00Z')
    await withClock(t0, async clock => {
      // Fresh idle sweep seeds watermark without running
      clock.set(t0)
      f.selfRepair.sweepFaults()
      await f.settleRepair()
      assert.equal(f.startedRuns.length, 0)
      assert.ok(f.db.kvGet('self-repair:discovery-watermark'))

      // Revision-only app version upgrade wakes discovery even with 0 runs and 0 faults
      version = '0.2.0'
      clock.set(t0 + 2 * HOUR)
      f.selfRepair.sweepFaults()
      await f.settleRepair()
      assert.equal(f.startedRuns.length, 1, 'app version upgrade wakes discovery on fresh idle install')

      // Fetched commit on origin/main (without moving local HEAD) wakes discovery
      const peer = join(f.root, 'peer')
      execFileSync('git', ['clone', '--quiet', f.repo.origin, peer])
      writeFileSync(join(peer, 'index.mjs'), 'export const ok = 3\n')
      git(peer, 'add', '-A')
      git(peer, 'commit', '--quiet', '-m', 'remote-only')
      git(peer, 'push', '--quiet', 'origin', 'main')
      git(f.repo.src, 'fetch', '--quiet', 'origin', 'main')
      clock.set(t0 + 24 * HOUR)
      f.selfRepair.sweepFaults()
      await f.settleRepair()
      assert.equal(f.startedRuns.length, 2, 'fetched origin/<branch> commit wakes discovery')

      // Unfetched remote commit picked up by discovery's own inWorktree fetch does not trigger a duplicate next sweep
      writeFileSync(join(peer, 'index.mjs'), 'export const ok = 4\n')
      git(peer, 'add', '-A')
      git(peer, 'commit', '--quiet', '-m', 'unfetched-remote')
      git(peer, 'push', '--quiet', 'origin', 'main')
      f.addRun('user-trigger', 'ui', t0 + 25 * HOUR, 'user')
      clock.set(t0 + 48 * HOUR)
      f.selfRepair.sweepFaults()
      await f.settleRepair()
      assert.equal(f.startedRuns.length, 3, 'user run triggers discovery which fetches unfetched-remote')
      clock.set(t0 + 96 * HOUR)
      f.selfRepair.sweepFaults()
      await f.settleRepair()
      assert.equal(f.startedRuns.length, 3, 'watermark records post-fetch revision so next sweep does not duplicate discovery')
    })
  } finally {
    f.cleanup()
  }
})
