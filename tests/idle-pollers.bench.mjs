import { EventEmitter } from 'node:events'
import fs, { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { loadModule } from './load-module.mjs'

const WINDOW_MS = Number(process.env.BENCH_WINDOW_MS || 3200)
const DAY_MS = 86_400_000
const CPU_ITERS = Number(process.env.BENCH_CPU_ITERS || 5000)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Deterministic virtual timer scheduler for exact 24h wakeup counting without sleeping 24h. */
function withVirtualTimers(fn) {
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  const origSetInterval = globalThis.setInterval
  const origClearInterval = globalThis.clearInterval
  const origDateNow = Date.now

  let now = origDateNow()
  let nextId = 1
  const timers = new Map()

  const makeHandle = (id) => ({ id, unref() { return this }, ref() { return this } })

  globalThis.Date.now = () => now
  globalThis.setTimeout = (cb, ms = 0, ...args) => {
    const id = nextId++
    timers.set(id, { id, at: now + Math.max(0, Number(ms) || 0), interval: null, cb, args })
    return makeHandle(id)
  }
  globalThis.clearTimeout = (h) => { if (h) timers.delete(h.id ?? h) }
  globalThis.setInterval = (cb, ms = 0, ...args) => {
    const id = nextId++
    const interval = Math.max(1, Number(ms) || 1)
    timers.set(id, { id, at: now + interval, interval, cb, args })
    return makeHandle(id)
  }
  globalThis.clearInterval = (h) => { if (h) timers.delete(h.id ?? h) }

  const advance = async (durationMs) => {
    const end = now + durationMs
    let ticks = 0
    while (true) {
      let earliest = null
      for (const t of timers.values()) {
        if (t.at <= end && (!earliest || t.at < earliest.at || (t.at === earliest.at && t.id < earliest.id))) {
          earliest = t
        }
      }
      if (!earliest) break
      now = earliest.at
      if (earliest.interval !== null) {
        earliest.at = now + earliest.interval
      } else {
        timers.delete(earliest.id)
      }
      ticks++
      earliest.cb(...earliest.args)
      await Promise.resolve()
    }
    now = end
    return ticks
  }

  return Promise.resolve()
    .then(() => fn({ advance, activeTimers: () => timers.size }))
    .finally(() => {
      globalThis.setTimeout = origSetTimeout
      globalThis.clearTimeout = origClearTimeout
      globalThis.setInterval = origSetInterval
      globalThis.clearInterval = origClearInterval
      globalThis.Date.now = origDateNow
    })
}

async function createUpdaterFixture(mode) {
  const root = mkdtempSync(join(tmpdir(), `jarvis-bench-updater-${mode}-`))
  mkdirSync(join(root, '.git'))
  globalThis.__BUILD_COMMIT__ = 'a'.repeat(40)
  globalThis.__SOURCE_DIR__ = root

  let fsReads = 0
  let fsExists = 0
  const trackedFs = {
    ...fs,
    existsSync(p) {
      if (String(p).startsWith(root)) fsExists++
      return fs.existsSync(p)
    },
    readFileSync(p, ...args) {
      if (String(p).startsWith(root)) fsReads++
      return fs.readFileSync(p, ...args)
    }
  }

  if (mode === 'settled') {
    const id = '11111111-1111-4111-8111-111111111111'
    const dir = join(root, 'updater', 'jobs', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(root, 'updater', 'current.json'), JSON.stringify({ id }))
    writeFileSync(join(dir, 'job.json'), JSON.stringify({
      id, directory: dir, source: root, target: join(root, 'Jarvis.app'),
      commit: 'b'.repeat(40), previousCommit: 'a'.repeat(40), appName: 'Jarvis',
      uid: 501, serviceLabel: 'test', reopen: false, createdAt: Date.now() - 60_000,
      actor: 'system', environment: {}
    }))
    writeFileSync(join(dir, 'state.json'), JSON.stringify({
      jobId: id, commit: 'b'.repeat(40), phase: 'succeeded', message: 'Updated', updatedAt: Date.now() - 30_000
    }))
    writeFileSync(join(dir, 'notification.json'), JSON.stringify({ desktop: true, chat: 'sent' }))
  }

  const updateJobs = await loadModule('src/main/update-jobs.ts', {
    'node:fs': trackedFs,
    './paths': { paths: { data: root, backups: root } }
  })

  const updater = await loadModule('src/main/updater.ts', {
    'node:fs': trackedFs,
    './update-jobs': updateJobs,
    electron: {
      app: { isPackaged: true, getName: () => 'Jarvis', quit() {} },
      BrowserWindow: { getAllWindows: () => [] },
      Notification: class { show() {} }
    },
    'node:child_process': { execFile: (_c, _a, _o, cb) => cb(null, { stdout: '', stderr: '' }) },
    './paths': { paths: { data: root, backups: root }, expandHome: (p) => p, loadLoginEnv: async () => {}, loginEnv: () => ({}), resolveLoginPath: () => '/usr/bin', which: () => '/node' },
    './config': { cfg: () => ({ update: { sourceDir: root, branch: 'main', auto: true, checkHours: 24 } }) },
    './db': { audit() {}, getRun: () => null, kvGet: () => null, kvSet() {} },
    './runs': { activeRunIds: () => [], pauseRunAdmissions: () => true, resumeRunAdmissions() {} },
    './maintenance': { pendingCompletions: () => 0 },
    './provider-login': { loginsBusyForUpdate: () => false },
    './recovery': { replyTarget: () => null, continueAfterUpdate() {} },
    './gateways': { deliver: async () => {} },
    './gateways/sender-auth': { ownerPhone: () => '+10000000000', ownerSlack: () => 'U0123ABCD', setOwnerIds: () => ({ phone: null, slack: null }) },
    './control': { controlListening: () => true },
    './bus': { bus: new EventEmitter() },
    './signing': { localSigningIdentity: async () => null },
    './system': { appBundlePath: () => join(root, 'Jarvis.app'), SELF_LABEL: 'test', START_JARVIS_SH: '', runDetached: async () => {} }
  })

  return {
    root,
    updater,
    counts: () => ({ fsExists, fsReads }),
    cleanup: () => rmSync(root, { recursive: true, force: true })
  }
}

async function benchUpdaterIdle(mode) {
  const origResources = process.resourcesPath
  process.resourcesPath = resolve('resources')
  const f = await createUpdaterFixture(mode)
  try {
    // 1. Measure per-tick CPU cost of pollUpdateJob() over CPU_ITERS iterations.
    await f.updater.pollUpdateJob() // settle initial state
    const cpu0 = process.cpuUsage()
    for (let i = 0; i < CPU_ITERS; i++) await f.updater.pollUpdateJob()
    const cpu = process.cpuUsage(cpu0)
    const usPerPoll = (cpu.user + cpu.system) / CPU_ITERS

    // 2. Measure exact 24h wakeups/day using virtual timers (skipping initial boot poll).
    const sim = await withVirtualTimers(async ({ advance }) => {
      const f2 = await createUpdaterFixture(mode)
      try {
        f2.updater.startUpdater()
        await Promise.resolve()
        await Promise.resolve()
        const c0 = f2.counts()
        const ticks = await advance(DAY_MS)
        const c1 = f2.counts()
        f2.updater.stopUpdater()
        return {
          totalTimerTicks24h: ticks,
          fsExists24h: c1.fsExists - c0.fsExists,
          fsReads24h: c1.fsReads - c0.fsReads
        }
      } finally {
        f2.cleanup()
      }
    })

    // 3. Real-clock sanity check over WINDOW_MS.
    f.updater.startUpdater()
    await sleep(150)
    const r0 = f.counts()
    await sleep(WINDOW_MS)
    const r1 = f.counts()
    f.updater.stopUpdater()

    const monitorWakeups24h = mode === 'empty'
      ? Math.floor(sim.fsExists24h / 2) // baseline does 2 existsSync per poll when empty (or 0 when fixed)
      : sim.fsReads24h

    return {
      mode,
      usPerPoll: +usPerPoll.toFixed(2),
      monitorWakeupsPerDay: monitorWakeups24h,
      fsExistsPerDay: sim.fsExists24h,
      fsReadsPerDay: sim.fsReads24h,
      estimatedCpuMsPerDay: +((monitorWakeups24h * usPerPoll) / 1000).toFixed(2),
      realWindowFsOps: (r1.fsExists - r0.fsExists) + (r1.fsReads - r0.fsReads)
    }
  } finally {
    process.resourcesPath = origResources
    f.cleanup()
  }
}

async function createSchedulerFixture({ historyCount = 0, disabledSchedules = 0, futureJobDelayMs = null }) {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-bench-sched-'))
  const db = await loadModule('src/main/db.ts', { './paths': { paths: { db: join(dir, 'harness.db'), home: dir } } })
  db.openDb()
  const durableJobs = await loadModule('src/main/durable-jobs.ts', { './db': db })
  const rawDb = db.getDb()

  if (historyCount > 0) {
    const insert = rawDb.prepare(`INSERT INTO jobs (id, type, payload, run_at, status, attempts, created_at, last_error, output, run_id)
      VALUES (?, 'reminder', ?, ?, ?, ?, ?, ?, ?, ?)`)
    const now = Date.now()
    rawDb.transaction(() => {
      for (let i = 0; i < historyCount; i++) {
        const mod = i % 10
        const status = mod < 3 ? 'done' : 'failed'
        const attempts = mod < 3 ? 1 : (mod < 7 ? 3 : 1)
        const lastError = mod < 3 ? null : (mod < 7 ? 'Completed without output' : 'cancelled')
        const output = mod < 3 ? 'ok' : null
        insert.run(`hist-${i}`, `{"id":"h-${i}"}`, now - 10_000 - i, status, attempts, now - 20_000, lastError, output, `job:hist-${i}:1`)
      }
    })()
  }

  const list = []
  for (let i = 0; i < disabledSchedules; i++) {
    list.push({
      id: `retired-${i}`, name: `Retired ${i}`, kind: 'reminder', cron: '',
      runAt: '2025-01-01T12:00:00Z', prompt: `Reminder ${i}`, enabled: false, wakingHoursOnly: false
    })
  }
  if (futureJobDelayMs !== null) {
    list.push({
      id: 'future-1', name: 'Future reminder', kind: 'reminder', cron: '',
      runAt: new Date(Date.now() + futureJobDelayMs).toISOString(),
      prompt: 'Later', enabled: true, wakingHoursOnly: false
    })
  }

  let runnableCalls = 0
  let nextRunCalls = 0
  const trackedDurableJobs = {
    ...durableJobs,
    runnableJobs(...args) {
      runnableCalls++
      return durableJobs.runnableJobs(...args)
    },
    ...(typeof durableJobs.nextJobRunAt === 'function' ? {
      nextJobRunAt(...args) {
        nextRunCalls++
        return durableJobs.nextJobRunAt(...args)
      }
    } : {})
  }

  const bus = new EventEmitter()
  const schedules = { value: { schedules: list }, write(v) { this.value = v } }
  const scheduler = await loadModule('src/main/scheduler.ts', {
    './db': db,
    './durable-jobs': trackedDurableJobs,
    './bus': { bus },
    './watch': { checkWatch: async () => ({ matched: false, evidence: '' }) },
    './maintenance': { holdCompletion: () => () => {} },
    './config': { cfg: () => ({ timezone: 'UTC', wakingHours: { start: 8, end: 24 } }), files: { schedules }, hasGranolaConnection: () => false },
    './runs': { startRun: () => { throw new Error('unexpected startRun') }, waitForRun: () => new Promise(() => {}) },
    './schedule-notifications': { notifyScheduledRun: async () => {} }
  })

  return {
    scheduler,
    durableJobs,
    counts: () => ({ runnableCalls, nextRunCalls }),
    cleanup: () => {
      scheduler.stopScheduler()
      rawDb.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

async function benchSchedulerIdle(opts) {
  const f = await createSchedulerFixture(opts)
  try {
    // 1. Measure per-tick CPU cost of runnableJobs (+ nextJobRunAt if present).
    const now = Date.now()
    for (let i = 0; i < 50; i++) f.durableJobs.runnableJobs(now)
    const cpu0 = process.cpuUsage()
    for (let i = 0; i < CPU_ITERS; i++) {
      f.durableJobs.runnableJobs(now)
      if (typeof f.durableJobs.nextJobRunAt === 'function') f.durableJobs.nextJobRunAt()
    }
    const cpu = process.cpuUsage(cpu0)
    const usPerTick = (cpu.user + cpu.system) / CPU_ITERS

    // 2. Measure exact 24h wakeups/day via virtual timers.
    const sim = await withVirtualTimers(async ({ advance }) => {
      const f2 = await createSchedulerFixture(opts)
      try {
        f2.scheduler.startScheduler()
        await Promise.resolve()
        const c0 = f2.counts()
        await advance(DAY_MS)
        const c1 = f2.counts()
        return {
          runnableQueries24h: c1.runnableCalls - c0.runnableCalls,
          nextRunQueries24h: c1.nextRunCalls - c0.nextRunCalls
        }
      } finally {
        f2.cleanup()
      }
    })

    // 3. Real-clock sanity check over WINDOW_MS.
    f.scheduler.startScheduler()
    await sleep(150)
    const r0 = f.counts()
    await sleep(WINDOW_MS)
    const r1 = f.counts()
    f.scheduler.stopScheduler()

    const wakeups24h = sim.runnableQueries24h
    return {
      label: opts.label,
      usPerTick: +usPerTick.toFixed(2),
      wakeupsPerDay: wakeups24h,
      sqliteQueriesPerDay: sim.runnableQueries24h + sim.nextRunQueries24h,
      estimatedCpuMsPerDay: +((wakeups24h * usPerTick) / 1000).toFixed(2),
      realWindowQueries: (r1.runnableCalls - r0.runnableCalls) + (r1.nextRunCalls - r0.nextRunCalls)
    }
  } finally {
    f.cleanup()
  }
}

async function benchDelayedJobLatency(delayMs = 250) {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-bench-latency-'))
  try {
    const db = await loadModule('src/main/db.ts', { './paths': { paths: { db: join(dir, 'harness.db'), home: dir } } })
    db.openDb()
    const durableJobs = await loadModule('src/main/durable-jobs.ts', { './db': db })
    const targetAt = Date.now() + delayMs
    let firedAt = null
    let resolveFired
    const fired = new Promise((r) => { resolveFired = r })
    const schedules = {
      value: {
        schedules: [{
          id: 'delayed-1', name: 'Delayed', kind: 'reminder', cron: '',
          runAt: new Date(targetAt).toISOString(),
          prompt: 'Fire on time', enabled: true, wakingHoursOnly: false
        }]
      },
      write(v) { this.value = v }
    }
    const scheduler = await loadModule('src/main/scheduler.ts', {
      './db': db,
      './durable-jobs': durableJobs,
      './bus': { bus: new EventEmitter() },
      './watch': { checkWatch: async () => ({ matched: false, evidence: '' }) },
      './maintenance': { holdCompletion: () => () => {} },
      './config': { cfg: () => ({ timezone: 'UTC', wakingHours: { start: 0, end: 24 } }), files: { schedules }, hasGranolaConnection: () => false },
      './runs': {
        startRun(input) {
          firedAt = Date.now()
          resolveFired()
          return { id: input.jobRunId, status: 'succeeded', result: 'ok', finishedAt: firedAt }
        },
        waitForRun: async (id) => ({ id, status: 'succeeded', result: 'ok', finishedAt: Date.now() })
      },
      './schedule-notifications': { notifyScheduledRun: async () => {} }
    })

    scheduler.startScheduler()
    await Promise.race([fired, sleep(3000)])
    scheduler.stopScheduler()
    db.getDb().close()
    return {
      targetDelayMs: delayMs,
      fired: firedAt !== null,
      jitterMs: firedAt !== null ? firedAt - targetAt : null
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const updater = [
  await benchUpdaterIdle('empty'),
  await benchUpdaterIdle('settled')
]
const scheduler = [
  await benchSchedulerIdle({ label: 'idle (0 jobs)' }),
  await benchSchedulerIdle({ label: 'huge account (50k history + 2k schedules)', historyCount: 50_000, disabledSchedules: 2000 }),
  await benchSchedulerIdle({ label: '1 future job (+25h)', futureJobDelayMs: 25 * 3600_000 })
]
const delayedJobLatency = await benchDelayedJobLatency(250)

const combinedIdleWakeupsPerDay = updater[1].monitorWakeupsPerDay + scheduler[0].wakeupsPerDay
const combinedIdleCpuMsPerDay = +(updater[1].estimatedCpuMsPerDay + scheduler[0].estimatedCpuMsPerDay).toFixed(2)

console.log(JSON.stringify({
  windowMs: WINDOW_MS,
  cpuIters: CPU_ITERS,
  combinedIdleWakeupsPerDay,
  combinedIdleCpuMsPerDay,
  updater,
  scheduler,
  delayedJobLatency
}, null, 2))
