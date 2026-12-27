import { EventEmitter } from 'node:events'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { loadModule } from './load-module.mjs'

const HOUR = 3_600_000
const DAY = 24 * HOUR

const git = (cwd, ...args) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'bench', GIT_AUTHOR_EMAIL: 'bench@local', GIT_COMMITTER_NAME: 'bench', GIT_COMMITTER_EMAIL: 'bench@local' }
  }).trim()

function makeRepo(root) {
  const origin = join(root, 'origin.git')
  const src = join(root, 'src')
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', origin])
  mkdirSync(join(src, 'tests'), { recursive: true })
  mkdirSync(join(src, 'node_modules/fake-pkg'), { recursive: true })
  writeFileSync(join(src, 'node_modules/fake-pkg/index.js'), 'export const x = 1\n')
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

async function createEnv(options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-idle-bench-'))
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
    selfRepair: { ...RSI_DEFAULTS, workspace: 'worktree' },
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
      const handler = options.onRun
      const result = handler
        ? handler(input, id)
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
    electron: { app: { isPackaged: false, getVersion: () => '0.1.0' } },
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

  scheduler.startScheduler()

  const settleRepair = async () => {
    for (let i = 0; i < 400 && selfRepair.repairing(); i++) {
      await new Promise(r => setTimeout(r, 5))
    }
  }

  return {
    root,
    memDir,
    repo,
    db,
    bus,
    config,
    ingestSchedule,
    contextStoreMod,
    faultsMod,
    selfRepair,
    scheduler,
    startedRuns,
    settleRepair,
    cleanup() {
      try { scheduler.stopScheduler() } catch {}
      try { db.getDb().close() } catch {}
      rmSync(root, { recursive: true, force: true })
    }
  }
}

async function withSimulatedClock(startMs, fn) {
  const realNow = Date.now
  let fakeNow = startMs
  Date.now = () => fakeNow
  try {
    return await fn({
      now: () => fakeNow,
      advance: ms => { fakeNow += ms },
      set: ms => { fakeNow = ms }
    })
  } finally {
    Date.now = realNow
  }
}

function addUserEvent(db, runId, ts) {
  db.insertRun({
    id: runId,
    title: 'User chat',
    provider: 'claude',
    model: 'sonnet',
    status: 'succeeded',
    trigger: 'ui',
    triggerRef: null,
    conversationKey: 'ui:main',
    cwd: '/tmp',
    prompt: 'hello',
    sessionId: null,
    parentRunId: null,
    result: null,
    error: null,
    usage: null,
    createdAt: ts,
    startedAt: ts,
    finishedAt: ts + 100
  })
  db.appendEvent(runId, 'user', { text: 'hello from user' })
}

async function benchIdleFreshDay() {
  const env = await createEnv()
  try {
    const start = Date.parse('2026-12-01T00:00:00Z')
    const t0 = performance.now()
    await withSimulatedClock(start, async clock => {
      for (let h = 0; h < 24; h++) {
        clock.set(start + h * HOUR)
        env.selfRepair.sweepFaults()
        await env.settleRepair()
        if (h === 3) {
          clock.set(start + 3 * HOUR + 15 * 60_000)
          await env.scheduler.fireSchedule(env.ingestSchedule)
        }
      }
    })
    const wallMs = +(performance.now() - t0).toFixed(1)
    const discovery = env.startedRuns.filter(r => r.title.includes('Discover')).length
    const ingest = env.startedRuns.filter(r => r.triggerRef === 'memory-ingest').length
    return { discovery, ingest, total: discovery + ingest, wallMs }
  } finally {
    env.cleanup()
  }
}

async function benchIdle7DaysAfterActiveDay() {
  const env = await createEnv()
  try {
    const day0 = Date.parse('2026-12-01T00:00:00Z')
    let idleStartCount = 0
    let wallMs = 0
    await withSimulatedClock(day0, async clock => {
      // Day 0: user sends 1 message, nightly ingest commits checkpoint, discovery runs once
      addUserEvent(env.db, 'user-day0', day0 + 10 * HOUR)
      clock.set(day0 + 23 * HOUR)
      await env.scheduler.fireSchedule(env.ingestSchedule)
      const maxId = env.db.getDb().prepare('SELECT MAX(id) AS id FROM events').get().id
      env.db.kvSet(`context:${env.memDir}:throughEventId`, maxId)
      env.db.kvSet('context:legacyRoot', env.memDir)
      clock.set(day0 + 23 * HOUR + 30 * 60_000)
      env.selfRepair.sweepFaults()
      await env.settleRepair()

      idleStartCount = env.startedRuns.length
      const t0 = performance.now()
      // Days 1..7: completely idle (168 hourly ticks + 7 nightly ingest fires)
      for (let d = 1; d <= 7; d++) {
        for (let h = 0; h < 24; h++) {
          const ts = day0 + d * DAY + h * HOUR
          clock.set(ts)
          env.selfRepair.sweepFaults()
          await env.settleRepair()
          if (h === 3) {
            clock.set(ts + 15 * 60_000)
            await env.scheduler.fireSchedule(env.ingestSchedule)
          }
        }
      }
      wallMs = +(performance.now() - t0).toFixed(1)
    })
    const idleRuns = env.startedRuns.slice(idleStartCount)
    const discovery = idleRuns.filter(r => r.title.includes('Discover')).length
    const ingest = idleRuns.filter(r => r.triggerRef === 'memory-ingest').length
    return {
      days: 7,
      discovery,
      ingest,
      total: discovery + ingest,
      perDay: +((discovery + ingest) / 7).toFixed(2),
      wallMs
    }
  } finally {
    env.cleanup()
  }
}

async function benchActiveDay() {
  const env = await createEnv()
  try {
    const day0 = Date.parse('2026-12-01T00:00:00Z')
    const t0 = performance.now()
    await withSimulatedClock(day0, async clock => {
      // User sends messages during the day
      addUserEvent(env.db, 'user-active-1', day0 + 9 * HOUR)
      addUserEvent(env.db, 'user-active-2', day0 + 14 * HOUR)
      // Nightly ingest fires at 03:15 next morning
      clock.set(day0 + 27 * HOUR + 15 * 60_000)
      await env.scheduler.fireSchedule(env.ingestSchedule)
      // Discovery runs after activity
      clock.set(day0 + 28 * HOUR)
      env.selfRepair.sweepFaults()
      await env.settleRepair()
    })
    const wallMs = +(performance.now() - t0).toFixed(1)
    const discovery = env.startedRuns.filter(r => r.title.includes('Discover')).length
    const ingest = env.startedRuns.filter(r => r.triggerRef === 'memory-ingest').length
    return { discovery, ingest, total: discovery + ingest, wallMs }
  } finally {
    env.cleanup()
  }
}

async function benchHugeAccount() {
  const env = await createEnv()
  try {
    const day0 = Date.parse('2026-12-01T00:00:00Z')
    const raw = env.db.getDb()
    // Seed 2,000 runs, 50,000 events, and 200 historical faults
    const insertRun = raw.prepare(
      'INSERT INTO runs (id, title, provider, model, status, trigger, trigger_ref, conversation_key, cwd, prompt, created_at, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    const insertEvent = raw.prepare(
      'INSERT INTO events (run_id, seq, ts, type, data) VALUES (?, ?, ?, ?, ?)'
    )
    const insertFault = raw.prepare(
      'INSERT INTO faults (fingerprint, source, cls, name, message, sample, count, window_count, window_start, first_seen, last_seen, status, attempts, next_attempt_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    raw.transaction(() => {
      for (let i = 0; i < 2000; i++) {
        const ts = day0 - (2000 - i) * 60_000
        insertRun.run(`hist-run-${i}`, `Chat ${i}`, 'claude', 'sonnet', 'succeeded', i % 5 === 0 ? 'ui' : 'schedule', null, 'ui:main', '/tmp', 'hi', ts, ts, ts + 100)
        for (let j = 0; j < 25; j++) {
          insertEvent.run(`hist-run-${i}`, j, ts + j, j === 0 && i % 5 === 0 ? 'user' : 'text', '{"text":"x"}')
        }
      }
      for (let f = 0; f < 200; f++) {
        const ts = day0 - (200 - f) * 60_000
        insertFault.run(`fp-hist-${f}`, 'crash', 'code', 'TypeError', `err ${f}`, 'stack', 1, 1, ts, ts, ts, 'shipped', 1, 0)
      }
    })()

    const maxId = raw.prepare('SELECT MAX(id) AS id FROM events').get().id
    env.db.kvSet(`context:${env.memDir}:throughEventId`, maxId)
    env.db.kvSet('context:legacyRoot', env.memDir)

    let idleStart = 0
    let wallMs = 0
    await withSimulatedClock(day0, async clock => {
      // One initial discovery on day0 so baseline is established
      env.selfRepair.sweepFaults()
      await env.settleRepair()
      idleStart = env.startedRuns.length

      // Now simulate 24 idle hours on the 50k-event DB
      const t0 = performance.now()
      for (let h = 1; h <= 24; h++) {
        clock.set(day0 + h * HOUR)
        env.selfRepair.sweepFaults()
        await env.settleRepair()
        if (h === 3) {
          clock.set(day0 + 3 * HOUR + 15 * 60_000)
          await env.scheduler.fireSchedule(env.ingestSchedule)
        }
      }
      wallMs = +(performance.now() - t0).toFixed(1)
    })
    const idleRuns = env.startedRuns.slice(idleStart)
    const discovery = idleRuns.filter(r => r.title.includes('Discover')).length
    const ingest = idleRuns.filter(r => r.triggerRef === 'memory-ingest').length
    return { events: 50000, runs: 2000, faults: 200, discovery, ingest, total: discovery + ingest, wallMs }
  } finally {
    env.cleanup()
  }
}

async function benchDroppedConnectionRecovery() {
  let failDiscovery = true
  const env = await createEnv({
    onRun: (input, id) => {
      if (input.title.includes('Discover') && failDiscovery) {
        return { id, status: 'failed', error: 'ECONNRESET', finishedAt: Date.now() + 10 }
      }
      if (input.title.includes('Discover')) {
        return { id, status: 'succeeded', result: emptyProposal, finishedAt: Date.now() + 10 }
      }
      return { id, status: 'failed', error: 'crash before commit', finishedAt: Date.now() + 10 }
    }
  })
  try {
    const day0 = Date.parse('2026-12-01T00:00:00Z')
    let discoveryAttempts = 0
    let ingestAttempts = 0
    await withSimulatedClock(day0, async clock => {
      addUserEvent(env.db, 'user-drop', day0 + HOUR)
      // Attempt 1: both fail due to dropped connection / crash
      clock.set(day0 + 2 * HOUR)
      env.selfRepair.sweepFaults()
      await env.settleRepair()
      await env.scheduler.fireSchedule(env.ingestSchedule)

      // Connection recovers; after backoff (2h for discovery), both MUST still retry
      failDiscovery = false
      clock.set(day0 + 5 * HOUR)
      env.selfRepair.sweepFaults()
      await env.settleRepair()
      await env.scheduler.fireSchedule(env.ingestSchedule)

      discoveryAttempts = env.startedRuns.filter(r => r.title.includes('Discover')).length
      ingestAttempts = env.startedRuns.filter(r => r.triggerRef === 'memory-ingest').length
    })
    return { discoveryAttempts, ingestAttempts, recoveredBoth: discoveryAttempts === 2 && ingestAttempts === 2 }
  } finally {
    env.cleanup()
  }
}

const results = {
  idleFreshDay: await benchIdleFreshDay(),
  idle7DaysAfterActive: await benchIdle7DaysAfterActiveDay(),
  activeDay: await benchActiveDay(),
  hugeAccount50kEvents: await benchHugeAccount(),
  droppedConnectionRecovery: await benchDroppedConnectionRecovery()
}

console.log(JSON.stringify(results, null, 2))
