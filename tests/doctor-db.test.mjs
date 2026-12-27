import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'
import { loadModule } from './load-module.mjs'

async function loadRealDb(dbPath) {
  return loadModule('src/main/db.ts', {
    './paths': { paths: { db: dbPath, home: tmpdir() } },
    './bus': { bus: { emit() {} } }
  })
}

async function loadDoctor(dbPath, dbMod) {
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

test('Doctor database check runs quick_check in a read-only worker and sees WAL-mode writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-doctor-wal-'))
  const dbPath = join(dir, 'harness.db')
  try {
    const dbMod = await loadRealDb(dbPath)
    const db = dbMod.openDb()
    // Write uncommitted-to-main-file WAL frames while keeping the main connection open.
    dbMod.audit('test', 'system', 'wal-frame-1')
    dbMod.audit('test', 'system', 'wal-frame-2')
    assert.equal(existsSync(`${dbPath}-wal`), true)

    const doctor = await loadDoctor(dbPath, dbMod)
    const report = await doctor.runDoctor()
    const check = report.checks.find((c) => c.id === 'database')
    assert.equal(check.status, 'ok')
    assert.equal(check.title, 'Database healthy')
    assert.match(check.detail, /^\d+\.\d+ MB/)
    db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Doctor database check reports corruption detected by worker quick_check', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-doctor-corrupt-'))
  const dbPath = join(dir, 'corrupt.db')
  try {
    writeFileSync(dbPath, 'this is not a valid sqlite database file at all')
    const doctor = await loadDoctor(dbPath, {
      getDb: () => ({ prepare: () => ({ all: () => [] }), pragma: () => 'ok' }),
      listRuns: () => []
    })
    const report = await doctor.runDoctor()
    const check = report.checks.find((c) => c.id === 'database')
    assert.equal(check.status, 'fail')
    assert.equal(check.title, 'Database integrity check failed')
    assert.match(check.fix, /restore data\/harness\.db/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runQuickCheckInWorker handles locked DB (SQLITE_BUSY), worker crash, and timeout without hanging', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-doctor-edge-'))
  const dbPath = join(dir, 'locked.db')
  try {
    // Non-WAL rollback journal DB so BEGIN EXCLUSIVE blocks a read-only reader.
    const blocker = new Database(dbPath)
    blocker.exec('CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (1);')
    blocker.exec('BEGIN EXCLUSIVE; INSERT INTO t VALUES (2);')

    const doctor = await loadDoctor(dbPath, {
      getDb: () => blocker,
      listRuns: () => []
    })

    // 1. Locked DB -> rejects with SQLITE_BUSY after busyTimeoutMs
    await assert.rejects(
      () => doctor.runQuickCheckInWorker(dbPath, { busyTimeoutMs: 50, timeoutMs: 5000 }),
      (err) => err?.code === 'SQLITE_BUSY' || /locked|busy/i.test(err?.message ?? '')
    )
    blocker.exec('ROLLBACK;')
    blocker.close()

    // 2. Worker crash (throws uncaught error)
    const crashWorker = join(dir, 'crash-worker.mjs')
    writeFileSync(crashWorker, `throw new Error('simulated worker crash')`)
    await assert.rejects(
      () => doctor.runQuickCheckInWorker(dbPath, { workerPath: crashWorker, timeoutMs: 5000 }),
      /simulated worker crash/
    )

    // 3. Worker silent exit without message
    const exitWorker = join(dir, 'exit-worker.mjs')
    writeFileSync(exitWorker, `process.exit(2)`)
    await assert.rejects(
      () => doctor.runQuickCheckInWorker(dbPath, { workerPath: exitWorker, timeoutMs: 5000 }),
      /exited unexpectedly/
    )

    // 4. Worker hang -> terminated by timeout
    const hangWorker = join(dir, 'hang-worker.mjs')
    writeFileSync(hangWorker, `setInterval(() => {}, 1000)`)
    await assert.rejects(
      () => doctor.runQuickCheckInWorker(dbPath, { workerPath: hangWorker, timeoutMs: 100 }),
      (err) => err?.code === 'ETIMEDOUT' && /timed out/i.test(err?.message ?? '')
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveDoctorDbWorkerPath handles packaged app.asar.unpacked and bundled out/main layout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-doctor-path-'))
  try {
    // Simulate packaged app.asar + app.asar.unpacked layout
    const asarChunks = join(dir, 'app.asar', 'out', 'main', 'chunks')
    const unpackedMain = join(dir, 'app.asar.unpacked', 'out', 'main')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(asarChunks, { recursive: true })
    mkdirSync(unpackedMain, { recursive: true })
    const unpackedWorker = join(unpackedMain, 'doctor-db-worker.js')
    writeFileSync(unpackedWorker, '// worker')

    const doctor = await loadDoctor(':memory:', { getDb: () => ({}), listRuns: () => [] })
    assert.equal(doctor.resolveDoctorDbWorkerPath(asarChunks), unpackedWorker)

    // If electron-vite build output exists, verify the bundled worker actually runs quick_check
    const builtWorker = resolve('out/main/doctor-db-worker.js')
    if (existsSync(builtWorker)) {
      const dbPath = join(dir, 'smoke.db')
      const db = new Database(dbPath)
      db.exec('CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (1);')
      const result = await doctor.runQuickCheckInWorker(dbPath, { workerPath: builtWorker, timeoutMs: 5000 })
      assert.equal(result, 'ok')
      db.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Doctor latency check bounds scan to most recent 1,000 runs and preserves median parity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-doctor-latency-'))
  const dbPath = join(dir, 'harness.db')
  try {
    const dbMod = await loadRealDb(dbPath)
    const db = dbMod.openDb()
    const ins = db.prepare(
      `INSERT INTO runs (id,title,provider,model,status,trigger,trigger_ref,conversation_key,cwd,prompt,session_id,parent_run_id,result,error,usage,created_at,started_at,finished_at,request_key)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`
    )
    const now = 1_800_000_000_000
    // Insert 1,200 older runs with firstOutputMs=9000, followed by 1,050 newer runs without firstOutputMs
    db.transaction(() => {
      for (let i = 0; i < 1200; i++) {
        ins.run(`old-${i}`, 'Old', 'claude', 'sonnet', 'succeeded', 'ui', null, 'c1', '/tmp', 'p', null, null, 'ok', null, JSON.stringify({ firstOutputMs: 9000 }), now + i, now + i, now + i + 10)
      }
      for (let i = 0; i < 1050; i++) {
        ins.run(`new-${i}`, 'New', 'claude', 'sonnet', 'succeeded', 'ui', null, 'c1', '/tmp', 'p', null, null, 'ok', null, JSON.stringify({ inputTokens: 10 }), now + 2000 + i, now + 2000 + i, now + 2000 + i + 10)
      }
    })()

    const doctor = await loadDoctor(dbPath, dbMod)
    let report = await doctor.runDoctor()
    let lat = report.checks.find((c) => c.id === 'latency')
    assert.equal(lat.status, 'ok')
    assert.equal(lat.title, 'No latency samples yet')
    assert.match(lat.detail, /First output: n\/a \(0 runs\)/)

    // Now add 250 recent runs with known firstOutputMs (1000..3490ms, step 10ms)
    // Last 200 samples are 1500..3490ms -> sorted[100] = 2500ms -> 2.5s
    db.transaction(() => {
      for (let i = 0; i < 250; i++) {
        ins.run(`recent-${i}`, 'Recent', 'claude', 'sonnet', 'succeeded', 'ui', null, 'c1', '/tmp', 'p', null, null, 'ok', null, JSON.stringify({ firstOutputMs: 1000 + i * 10 }), now + 5000 + i, now + 5000 + i, now + 5000 + i + 10)
      }
    })()

    report = await doctor.runDoctor()
    lat = report.checks.find((c) => c.id === 'latency')
    assert.equal(lat.status, 'ok')
    assert.equal(lat.title, 'First output in 2.5s (median)')
    assert.match(lat.detail, /First output: 2\.5s \(200 runs\)/)
    db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
