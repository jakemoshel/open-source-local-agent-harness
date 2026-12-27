import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { loadModule } from './load-module.mjs'

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function makeSchedules(disabledCount, enabledCount) {
  const list = []
  for (let i = 0; i < disabledCount; i++) {
    list.push({
      id: `retired-${i}`,
      name: `Retired reminder ${i}`,
      kind: 'reminder',
      cron: '',
      runAt: '2025-01-01T12:00:00Z',
      prompt: `One-off reminder ${i}`,
      enabled: false,
      wakingHoursOnly: false
    })
  }
  for (let i = 0; i < enabledCount; i++) {
    list.push({
      id: `active-${i}`,
      name: `Active job ${i}`,
      cron: `${i % 60} * * * *`,
      prompt: `Recurring job ${i}`,
      enabled: true,
      wakingHoursOnly: false
    })
  }
  return list
}

async function benchSync(disabledCount, enabledCount, iterations = 15) {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-bench-sync-'))
  try {
    const db = await loadModule('src/main/db.ts', { './paths': { paths: { db: join(dir, 'harness.db'), home: dir } } })
    db.openDb()
    const bus = new EventEmitter()
    const schedules = {
      value: { schedules: makeSchedules(disabledCount, enabledCount) },
      write(v) { this.value = v; bus.emit('config:changed', 'schedules') }
    }
    const scheduler = await loadModule('src/main/scheduler.ts', {
      './db': db,
      './bus': { bus },
      './watch': { checkWatch: async () => ({ matched: false, evidence: '' }) },
      './config': { cfg: () => ({ timezone: 'UTC', wakingHours: { start: 8, end: 24 } }), files: { schedules }, hasGranolaConnection: () => false },
      './runs': { startRun: () => { throw new Error('unexpected startRun') }, waitForRun: () => new Promise(() => {}) },
      './schedule-notifications': { notifyScheduledRun: async () => {} }
    })

    const bootStart = performance.now()
    scheduler.startScheduler()
    const bootMs = performance.now() - bootStart

    // Warm up one config:changed
    bus.emit('config:changed', 'schedules')

    const samples = []
    for (let i = 0; i < iterations; i++) {
      const t0 = performance.now()
      bus.emit('config:changed', 'schedules')
      samples.push(performance.now() - t0)
    }

    // Also measure editing 1 enabled schedule among N disabled
    const editSamples = []
    for (let i = 0; i < iterations; i++) {
      schedules.value.schedules[disabledCount] = {
        ...schedules.value.schedules[disabledCount],
        prompt: `Recurring job 0 v${i}`
      }
      const t0 = performance.now()
      bus.emit('config:changed', 'schedules')
      editSamples.push(performance.now() - t0)
    }

    scheduler.stopScheduler()
    db.getDb().close()
    return {
      label: `${disabledCount} disabled + ${enabledCount} enabled`,
      bootMs: +bootMs.toFixed(3),
      unchangedMedianMs: +median(samples).toFixed(3),
      singleEditMedianMs: +median(editSamples).toFixed(3)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function benchWorkJobs(orphanCount, totalSchedules, ticks = 20) {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-bench-work-'))
  try {
    const db = await loadModule('src/main/db.ts', { './paths': { paths: { db: join(dir, 'harness.db'), home: dir } } })
    db.openDb()
    const durableJobs = await loadModule('src/main/durable-jobs.ts', { './db': db })
    const bus = new EventEmitter()

    const list = []
    for (let i = 0; i < totalSchedules; i++) {
      list.push({
        id: `sched-${i}`,
        name: `Schedule ${i}`,
        kind: 'reminder',
        cron: '',
        runAt: '2024-01-01T00:00:00Z',
        prompt: `Reminder ${i}`,
        enabled: false,
        wakingHoursOnly: false
      })
    }
    const schedules = { value: { schedules: list }, write(v) { this.value = v } }

    // Seed orphaned pending jobs for the first orphanCount disabled schedules
    const insertOrphans = db.getDb().transaction(() => {
      for (let i = 0; i < orphanCount; i++) {
        durableJobs.ensureJob({ ...list[i], enabled: true })
      }
    })
    insertOrphans()

    const scheduler = await loadModule('src/main/scheduler.ts', {
      './db': db,
      './durable-jobs': durableJobs,
      './bus': { bus },
      './watch': { checkWatch: async () => ({ matched: false, evidence: '' }) },
      './config': { cfg: () => ({ timezone: 'UTC', wakingHours: { start: 8, end: 24 } }), files: { schedules }, hasGranolaConnection: () => false },
      './runs': { startRun: () => { throw new Error('unexpected startRun') }, waitForRun: () => new Promise(() => {}) },
      './schedule-notifications': { notifyScheduledRun: async () => {} }
    })

    // startScheduler calls workJobs() once during startup (first tick)
    const firstTickStart = performance.now()
    scheduler.startScheduler()
    const startWithFirstTickMs = performance.now() - firstTickStart

    // Measure steady-state ticks via catchUpSchedules() (which calls workJobs() and scans disabled schedules)
    // Also isolate runnableJobs() directly
    const steadySamples = []
    for (let i = 0; i < ticks; i++) {
      const t0 = performance.now()
      scheduler.catchUpSchedules()
      steadySamples.push(performance.now() - t0)
    }

    const remainingPending = db.getDb().prepare("SELECT COUNT(*) AS c FROM jobs WHERE status = 'pending'").get().c
    scheduler.stopScheduler()
    db.getDb().close()
    return {
      label: `${orphanCount} orphans / ${totalSchedules} schedules`,
      startWithFirstTickMs: +startWithFirstTickMs.toFixed(3),
      steadyTickMedianMs: +median(steadySamples).toFixed(3),
      remainingPending
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function benchRunnableJobs(historyCount, iterations = 50) {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-bench-runnable-'))
  try {
    const db = await loadModule('src/main/db.ts', { './paths': { paths: { db: join(dir, 'harness.db'), home: dir } } })
    db.openDb()
    const durableJobs = await loadModule('src/main/durable-jobs.ts', { './db': db })
    const rawDb = db.getDb()

    // Seed historical terminal jobs: 40% failed (attempts=3), 30% failed (cancelled), 30% done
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

    // Warm up
    for (let i = 0; i < 5; i++) durableJobs.runnableJobs(now)

    const samples = []
    for (let i = 0; i < iterations; i++) {
      const t0 = performance.now()
      const rows = durableJobs.runnableJobs(now)
      samples.push(performance.now() - t0)
      if (rows.length !== 0) throw new Error(`Expected 0 runnable jobs, got ${rows.length}`)
    }

    rawDb.close()
    return {
      label: `${historyCount} historical jobs`,
      medianMs: +median(samples).toFixed(4)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const results = {
  sync: [
    await benchSync(100, 20),
    await benchSync(500, 20),
    await benchSync(2000, 20),
    await benchSync(5000, 20)
  ],
  workJobs: [
    await benchWorkJobs(0, 20),
    await benchWorkJobs(500, 2000),
    await benchWorkJobs(2000, 5000)
  ],
  runnableJobs: [
    await benchRunnableJobs(500),
    await benchRunnableJobs(5000),
    await benchRunnableJobs(25000),
    await benchRunnableJobs(50000)
  ]
}

console.log(JSON.stringify(results, null, 2))
