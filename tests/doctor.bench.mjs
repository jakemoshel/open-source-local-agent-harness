import { mkdtempSync, readFileSync, rmSync, statSync, statfsSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance, monitorEventLoopDelay } from 'node:perf_hooks'
import { loadModule } from './load-module.mjs'

const NOW = 1_800_000_000_000

const TIERS = {
  '10k': { runs: 10_000, eventsPerRun: 5, payloadBytes: 64 },
  '100k': { runs: 100_000, eventsPerRun: 5, payloadBytes: 64 },
  '100k-heavy': { runs: 100_000, eventsPerRun: 5, payloadBytes: 512 },
  '250k': { runs: 250_000, eventsPerRun: 5, payloadBytes: 64 }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function loadDb(dbPath) {
  return loadModule('src/main/db.ts', {
    './paths': { paths: { db: dbPath, home: tmpdir() } },
    './bus': { bus: { emit() {} } }
  })
}

async function seedDb(dbPath, spec, { sparseLatency = true } = {}) {
  const mod = await loadDb(dbPath)
  const db = mod.openDb()
  const insertRun = db.prepare(
    `INSERT INTO runs (id,title,provider,model,status,trigger,trigger_ref,conversation_key,cwd,prompt,session_id,parent_run_id,result,error,usage,created_at,started_at,finished_at,request_key)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`
  )
  const insertEvent = db.prepare(
    `INSERT INTO events (run_id, seq, ts, type, data) VALUES (?,?,?,?,?)`
  )
  const eventTypes = ['user', 'tool_call', 'tool_result', 'thinking', 'text']
  const payload = JSON.stringify({ text: 'x'.repeat(spec.payloadBytes) })
  const tx = db.transaction(() => {
    for (let i = 0; i < spec.runs; i++) {
      const id = `run-${i}`
      const ts = NOW - (spec.runs - i) * 1000
      const hasLatency = sparseLatency ? (i < 50) : (i % 2 === 0)
      const usage = hasLatency
        ? JSON.stringify({ inputTokens: 1000, outputTokens: 200, firstOutputMs: 1200 + (i % 500) })
        : JSON.stringify({ inputTokens: 1000, outputTokens: 200 })
      insertRun.run(
        id, `Task ${i}`, 'claude', 'sonnet', 'succeeded', 'ui', null,
        `conv:${i % 200}`, '/tmp', `Prompt ${i}`, null, null,
        'ok', null, usage, ts, ts + 10, ts + 500
      )
      for (let s = 0; s < spec.eventsPerRun; s++) {
        insertEvent.run(id, s + 1, ts + s * 10, eventTypes[s % eventTypes.length], payload)
      }
    }
  })
  tx()
  db.close()
}

async function loadDoctorWithRealDb(dbPath, dbMod) {
  const src = readFileSync('src/main/doctor.ts', 'utf8')
  const mocks = Object.fromEntries(
    [...src.matchAll(/import \{ ([^}]+) \} from '(\.\/[^']+)'/g)].map(([, names, path]) => [
      path,
      Object.fromEntries(names.split(',').map((name) => [name.trim().replace(/^type /, ''), () => ({})]))
    ])
  )
  return loadModule('src/main/doctor.ts', {
    ...mocks,
    electron: { app: { isPackaged: false } },
    'node:fs': { existsSync, statSync, statfsSync },
    'node:util': { promisify: () => async () => ({ stdout: '' }) },
    './db': dbMod,
    './paths': {
      paths: { db: dbPath, home: tmpdir(), socket: '/tmp/test.sock' },
      expandHome: (p) => p,
      loadLoginEnv: async () => {},
      which: () => null
    },
    './config': {
      cfg: () => ({ defaultProvider: 'claude', timezone: 'UTC', maxConcurrentRuns: 2, maxRunMinutes: 30, ui: { keepAlive: false }, gateways: { imessage: { enabled: false } }, memory: { contextRoots: [] } }),
      files: { schedules: { value: { schedules: [] } }, mcp: { value: { mcpServers: {} } } },
      validTimezone: () => true
    },
    './auth': { authStatus: async () => ({ claude: { ok: true, method: 'oauth' }, codex: { ok: false, detail: '' } }) },
    './phone': { phoneDiagnostics: () => ({ listening: true }) },
    './mcp-share': { mcpShareStatus: () => [] },
    './concurrency-tracker': { concurrencyTracker: { getActiveFiles: () => [], getConflicts: () => [] } },
    './env': { blockedInProcessEnv: () => [] },
    './control': { controlListening: () => true },
    './gateways': { gatewayStatuses: () => [], restartFailedGateways: async () => {} },
    './system': { appBundlePath: () => '', listServices: async () => [], permissionStatus: () => ({ fullDiskAccess: true, accessibility: true, screenRecording: true }), SELF_LABEL: 'test', syncKeepAlive: async () => {} },
    './scheduler': { catchUpSchedules: () => {}, scheduleError: () => null },
    './memory': { listMemoryFiles: () => [], soulPath: () => '/nonexistent' },
    './faults': { faultDue: () => false, listFaults: () => [] },
    './late-bound': { selfRepairStatus: () => ({ enabled: false, reason: 'test' }) },
    './updater': { getUpdateStatus: () => ({ state: 'unsupported' }) }
  })
}

async function measureDoctor(doctor, { concurrentWriter = null } = {}) {
  const h = monitorEventLoopDelay({ resolution: 1 })
  h.enable()
  let maxGapMs = 0
  let ticks = 0
  let lastTick = performance.now()
  let writerTimer = null
  let writesDone = 0

  const tickTimer = setInterval(() => {
    const now = performance.now()
    const gap = now - lastTick
    if (gap > maxGapMs) maxGapMs = gap
    lastTick = now
    ticks++
  }, 1)

  if (concurrentWriter) {
    writerTimer = setInterval(() => {
      try {
        concurrentWriter()
        writesDone++
      } catch {
        // ignore busy error in bench writer
      }
    }, 5)
  }

  // Let event loop establish baseline ticks before calling runDoctor()
  await sleep(5)
  h.reset()
  maxGapMs = 0
  ticks = 0
  writesDone = 0
  lastTick = performance.now()

  const t0 = performance.now()
  const report = await doctor.runDoctor()
  const wallMs = performance.now() - t0

  // Yield a tick so monitorEventLoopDelay & setInterval record the post-call lag
  await sleep(5)
  clearInterval(tickTimer)
  if (writerTimer) clearInterval(writerTimer)
  h.disable()

  const dbCheck = report.checks.find((c) => c.id === 'database')
  const latCheck = report.checks.find((c) => c.id === 'latency')
  const maxLoopDelayMs = Number(h.max) / 1e6
  return {
    wallMs,
    maxLoopDelayMs,
    maxGapMs,
    ticks,
    writesDone,
    dbStatus: dbCheck?.status,
    dbDetail: dbCheck?.detail,
    latTitle: latCheck?.title,
    latDetail: latCheck?.detail?.split('\n')[0]
  }
}

async function runTier(tierName, opts = {}) {
  const spec = TIERS[tierName]
  const dir = mkdtempSync(join(tmpdir(), `jarvis-doctor-bench-${tierName}-`))
  const dbPath = join(dir, 'harness.db')
  try {
    const tSeed = performance.now()
    await seedDb(dbPath, spec, opts)
    const seedMs = performance.now() - tSeed
    const sizeMb = (statSync(dbPath).size / 1024 ** 2).toFixed(1)

    const dbMod = await loadDb(dbPath)
    const db = dbMod.openDb()
    const doctor = await loadDoctorWithRealDb(dbPath, dbMod)

    const concurrentWriter = opts.concurrentWriter
      ? () => dbMod.audit('bench', 'system', 'concurrent write')
      : null

    // Measure 3 runs
    const runs = []
    for (let i = 0; i < 3; i++) {
      runs.push(await measureDoctor(doctor, { concurrentWriter }))
    }

    // Measure latency query directly (old vs bounded) for comparison
    const tOld = performance.now()
    db.prepare(`SELECT json_extract(usage,'$.firstOutputMs') ms FROM runs WHERE json_extract(usage,'$.firstOutputMs') IS NOT NULL ORDER BY created_at DESC LIMIT 200`).all()
    const oldLatMs = performance.now() - tOld

    const tBounded = performance.now()
    db.prepare(`SELECT ms FROM (SELECT json_extract(usage,'$.firstOutputMs') ms FROM runs ORDER BY created_at DESC LIMIT 1000) WHERE ms IS NOT NULL LIMIT 200`).all()
    const boundedLatMs = performance.now() - tBounded

    db.close()

    const med = (arr) => arr.slice().sort((a, b) => a - b)[Math.floor(arr.length / 2)]
    console.log(JSON.stringify({
      tier: tierName,
      label: opts.label ?? tierName,
      dbSizeMb: Number(sizeMb),
      seedMs: Number(seedMs.toFixed(1)),
      medianWallMs: Number(med(runs.map((r) => r.wallMs)).toFixed(2)),
      medianMaxBlockMs: Number(med(runs.map((r) => r.maxLoopDelayMs)).toFixed(2)),
      medianMaxGapMs: Number(med(runs.map((r) => r.maxGapMs)).toFixed(2)),
      ticksDuringDoctor: med(runs.map((r) => r.ticks)),
      writesDuringDoctor: opts.concurrentWriter ? med(runs.map((r) => r.writesDone)) : undefined,
      oldLatencyQueryMs: Number(oldLatMs.toFixed(3)),
      boundedLatencyQueryMs: Number(boundedLatMs.toFixed(3)),
      dbStatus: runs[0].dbStatus,
      dbDetail: runs[0].dbDetail,
      latTitle: runs[0].latTitle,
      latDetail: runs[0].latDetail
    }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const arg = process.argv[2] ?? '100k'
if (arg === 'all') {
  await runTier('10k', { label: '10k-sparse', sparseLatency: true })
  await runTier('100k', { label: '100k-sparse', sparseLatency: true })
  await runTier('100k', { label: '100k-dense', sparseLatency: false })
  await runTier('100k-heavy', { label: '100k-heavy-sparse', sparseLatency: true })
  await runTier('100k', { label: '100k-concurrent-writer', sparseLatency: true, concurrentWriter: true })
  await runTier('250k', { label: '250k-sparse', sparseLatency: true })
} else if (TIERS[arg]) {
  await runTier(arg, { label: `${arg}-sparse`, sparseLatency: true })
} else {
  console.error(`Unknown tier: ${arg}. Use 10k | 100k | 100k-heavy | 250k | all`)
  process.exit(1)
}
