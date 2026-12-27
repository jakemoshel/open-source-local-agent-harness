import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { bothPaths, loadModule, OPS, opsMocks } from './load-module.mjs'

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

function round(ms) {
  return Number(ms.toFixed(3))
}

async function benchToolLibrary() {
  const config = await loadModule('src/main/config.ts', { './db': { audit() {} } })
  const mocks = opsMocks()
  const { ops } = await loadModule(OPS, bothPaths({
    ...mocks,
    electron: { shell: {} },
    './config': config,
    './runs': { ...mocks['./runs'], runKind: () => 'task' },
    './granola-sync': {}, './terminal': {}, './phone': {}, './doctor': {}
  }))

  const home = mkdtempSync(join(tmpdir(), 'jarvis-boot-tools-'))
  try {
    const memory = await loadModule('src/main/memory.ts', {
      './config': config,
      './paths': { paths: { home }, expandHome: x => x }
    })
    const loadCatalog = () => loadModule('src/main/harness-tools.ts', {
      './paths': { paths: { home } },
      './runs': { runKind: () => 'task' },
      './bus': { bus: new EventEmitter() },
      './memory': memory,
      './ops': { invoke: async () => ({ ok: true }), ops }
    })

    const coldCatalog = await loadCatalog()
    const coldStart = performance.now()
    coldCatalog.initializeToolLibrary()
    const coldMs = performance.now() - coldStart
    assert.ok(existsSync(join(home, 'tools', 'index.md')))

    // Each warm restart uses a fresh module instance (empty in-memory WeakMap), matching a real app restart.
    const warmSamples = []
    for (let i = 0; i < 7; i++) {
      const warmCatalog = await loadCatalog()
      const start = performance.now()
      warmCatalog.initializeToolLibrary()
      warmSamples.push(performance.now() - start)
    }

    // Verify recovery when user deletes a generated doc
    const targetDoc = join(home, 'tools', 'schedules', 'schedules_upsert.md')
    unlinkSync(targetDoc)
    const healCatalog = await loadCatalog()
    const healStart = performance.now()
    healCatalog.initializeToolLibrary()
    const healMs = performance.now() - healStart
    assert.ok(existsSync(targetDoc), 'deleted tool doc must be regenerated')

    return {
      opCount: Object.values(ops).filter(o => o.agent).length,
      coldMs: round(coldMs),
      warmMedianMs: round(median(warmSamples)),
      healAfterDeleteMs: round(healMs)
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

function makeSchedules(count, disabledCount = 0) {
  const list = []
  for (let i = 0; i < count; i++) {
    const minute = i % 60
    const hour = Math.floor(i / 60) % 24
    list.push({
      id: `sched-${i}`,
      name: `Schedule ${i}`,
      cron: `${minute} ${hour} * * *`,
      prompt: `Run check ${i}`,
      enabled: true,
      timezone: 'America/New_York'
    })
  }
  for (let i = 0; i < disabledCount; i++) {
    list.push({
      id: `disabled-${i}`,
      name: `Disabled ${i}`,
      cron: '0 9 * * *',
      prompt: `Disabled ${i}`,
      enabled: false,
      timezone: 'America/New_York'
    })
  }
  return list
}

async function benchScheduler(count, disabledCount = 0) {
  const dir = mkdtempSync(join(tmpdir(), `jarvis-boot-sched-${count}-`))
  const dbPath = join(dir, 'jarvis.db')
  try {
    const bus = new EventEmitter()
    const db = await loadModule('src/main/db.ts', {
      './paths': { paths: { db: dbPath, home: dir } },
      './bus': { bus }
    })
    const sqlite = db.openDb()
    try {
      const schedules = { value: { schedules: makeSchedules(count, disabledCount) }, write(v) { this.value = v } }
      const config = { timezone: 'America/New_York', wakingHours: { start: 8, end: 24 } }
      const scheduler = await loadModule('src/main/scheduler.ts', {
        './db': db,
        './bus': { bus },
        './watch': { checkWatch: async () => ({ matched: false, evidence: '' }) },
        './config': { cfg: () => config, files: { schedules }, hasGranolaConnection: () => false },
        './runs': { startRun: () => ({ id: 'r1' }), waitForRun: async () => ({ id: 'r1', status: 'succeeded' }) },
        './schedule-notifications': { notifyScheduledRun: async () => {} }
      })

      // Cold start: schedule:armed:* keys do not exist yet
      const coldStart = performance.now()
      scheduler.startScheduler()
      const coldMs = performance.now() - coldStart
      scheduler.stopScheduler()

      // Steady restarts: schedule:armed:* keys already exist
      const steadySamples = []
      for (let i = 0; i < 5; i++) {
        const start = performance.now()
        scheduler.startScheduler()
        steadySamples.push(performance.now() - start)
        scheduler.stopScheduler()
      }

      // Catch-up scan
      scheduler.startScheduler()
      const catchUpStart = performance.now()
      scheduler.catchUpSchedules()
      const catchUpMs = performance.now() - catchUpStart
      scheduler.stopScheduler()

      return {
        enabled: count,
        disabled: disabledCount,
        coldMs: round(coldMs),
        steadyMedianMs: round(median(steadySamples)),
        catchUpMs: round(catchUpMs)
      }
    } finally {
      sqlite.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const toolLibrary = await benchToolLibrary()
const scheduler10 = await benchScheduler(10)
const scheduler100 = await benchScheduler(100)
const scheduler500 = await benchScheduler(500)
const scheduler1000Mixed = await benchScheduler(500, 500)

const result = {
  toolLibrary,
  scheduler: {
    s10: scheduler10,
    s100: scheduler100,
    s500: scheduler500,
    s1000Mixed: scheduler1000Mixed
  },
  // Headline metric: warm boot pre-window cost with 100 schedules
  value: round(toolLibrary.warmMedianMs + scheduler100.steadyMedianMs),
  lowerIsBetter: true
}

console.log(JSON.stringify(result, null, 2))
