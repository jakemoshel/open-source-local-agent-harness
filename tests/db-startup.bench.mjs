import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import Database from 'better-sqlite3'
import { loadModule } from './load-module.mjs'

const NOW = 1_800_000_000_000
const DAY = 86_400_000
const RETENTION_DAYS = 30
const CUTOFF = NOW - RETENTION_DAYS * DAY

const TIERS = {
  '1k': { runs: 1_000, eventsPerRun: 5, approvals: 500, replies: 500, expiredFrac: 0.1 },
  '10k': { runs: 10_000, eventsPerRun: 5, approvals: 5_000, replies: 5_000, expiredFrac: 0.1 },
  '100k': { runs: 100_000, eventsPerRun: 5, approvals: 50_000, replies: 50_000, expiredFrac: 0.1 },
  '100k-50pct-expired': { runs: 100_000, eventsPerRun: 5, approvals: 50_000, replies: 50_000, expiredFrac: 0.5 },
  '1M-events': { runs: 200_000, eventsPerRun: 5, approvals: 50_000, replies: 50_000, expiredFrac: 0.5 }
}

async function loadDb(dbPath) {
  return loadModule('src/main/db.ts', {
    './paths': { paths: { db: dbPath, home: tmpdir() } },
    './bus': { bus: { emit() {} } }
  })
}

async function seedDb(dbPath, spec) {
  const mod = await loadDb(dbPath)
  const db = mod.openDb()

  const insertRun = db.prepare(
    `INSERT INTO runs (id,title,provider,model,status,trigger,trigger_ref,conversation_key,cwd,prompt,session_id,parent_run_id,result,error,usage,created_at,started_at,finished_at,request_key)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`
  )
  const insertEvent = db.prepare(
    `INSERT INTO events (run_id, seq, ts, type, data) VALUES (?,?,?,?,?)`
  )
  const insertApproval = db.prepare(
    `INSERT INTO approvals (id, run_id, tool, input, rule_id, status, created_at, resolved_at) VALUES (?,?,?,?,?,?,?,?)`
  )
  const insertReply = db.prepare(
    `INSERT INTO reply_delivery (run_id, target, state, text_hash, bubble_count, noted) VALUES (?,?,?,?,?,?)`
  )

  const expiredCount = Math.floor(spec.runs * spec.expiredFrac)
  const eventTypes = ['user', 'tool_call', 'tool_result', 'thinking', 'text']

  const tx = db.transaction(() => {
    for (let i = 0; i < spec.runs; i++) {
      const id = `run-${i}`
      const isExpired = i < expiredCount
      // Spread timestamps deterministically
      const ts = isExpired
        ? CUTOFF - (expiredCount - i) * 1000 - DAY
        : NOW - (spec.runs - i) * 1000
      const isActive = i >= spec.runs - 3
      const status = isActive ? 'running' : (i % 20 === 0 ? 'failed' : 'succeeded')
      const parentRunId = i > 0 && i % 50 === 0 ? `run-${i - 1}` : null
      const trigger = i % 100 === 0 ? 'imported' : (i % 3 === 0 ? 'ui' : 'imessage')
      insertRun.run(
        id, `Task ${i}`, 'claude', 'sonnet', status, trigger, null,
        `conv:${i % 200}`, '/tmp', `Prompt ${i}`, null, parentRunId,
        status === 'succeeded' ? 'ok' : null, null, null,
        ts, ts + 10, isActive ? null : ts + 500
      )
      for (let s = 0; s < spec.eventsPerRun; s++) {
        insertEvent.run(id, s + 1, ts + s * 10, eventTypes[s % eventTypes.length], '{}')
      }
    }

    for (let i = 0; i < spec.approvals; i++) {
      const isPending = i >= spec.approvals - 2
      const ts = NOW - (spec.approvals - i) * 1000
      insertApproval.run(
        `app-${i}`, `run-${i % spec.runs}`, 'bash', '{}', null,
        isPending ? 'pending' : 'approved', ts, isPending ? null : ts + 500
      )
    }

    for (let i = 0; i < spec.replies; i++) {
      const isPending = i === spec.replies - 1
      const isUncertainUnnoted = i === spec.replies - 2
      const isUncertainNoted = i % 50 === 0 && !isPending && !isUncertainUnnoted
      const state = isPending ? 'pending' : (isUncertainUnnoted || isUncertainNoted ? 'uncertain' : 'sent')
      const noted = isUncertainNoted ? 1 : 0
      // Attach to recent runs so interruptedReplies' 60-minute window matches the active ones
      const runIdx = spec.runs - 1 - (spec.replies - 1 - i)
      insertReply.run(`run-${runIdx}`, 'imessage:owner', state, null, null, noted)
    }
  })
  tx()
  db.pragma('wal_checkpoint(TRUNCATE)')
  db.close()
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

function explain(db, sql, params = []) {
  return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map(r => r.detail)
}

async function benchTier(name, spec) {
  const dir = mkdtempSync(join(tmpdir(), `jarvis-bench-${name}-`))
  const dbPath = join(dir, 'jarvis.db')
  try {
    await seedDb(dbPath, spec)

    // Measure openDb() + interruptedReplies() on a freshly opened module (like real boot)
    const mod = await loadDb(dbPath)
    const t0 = performance.now()
    const db = mod.openDb()
    const openDbMs = performance.now() - t0

    const t1 = performance.now()
    const replies = mod.interruptedReplies(NOW)
    const interruptedRepliesMs = performance.now() - t1

    // Runtime queries (median of 5)
    const measureQuery = (fn) => {
      const samples = []
      for (let i = 0; i < 5; i++) {
        const s = performance.now()
        fn()
        samples.push(performance.now() - s)
      }
      return median(samples)
    }

    const listRunsStatusMs = measureQuery(() => mod.listRuns({ status: 'running', limit: 100 }))
    const parentTarget = `run-${Math.floor(spec.runs / 2) - (Math.floor(spec.runs / 2) % 50) - 1}`
    const listRunsParentMs = measureQuery(() => mod.listRuns({ parentRunId: parentTarget, limit: 100 }))
    const learningReflectStmt = db.prepare("SELECT 1 FROM runs WHERE title LIKE '↻ %' AND status IN ('queued','running','awaiting_approval') LIMIT 1")
    const learningReflectMs = measureQuery(() => learningReflectStmt.get())
    const learningCurateStmt = db.prepare("SELECT id FROM runs WHERE title = '↻ Curate memory & skills' AND status IN ('queued','running','awaiting_approval') LIMIT 1")
    const learningCurateMs = measureQuery(() => learningCurateStmt.get())
    const listApprovalsMs = measureQuery(() => mod.listApprovals('pending', 100))

    // EXPLAIN QUERY PLAN checks (captured once on 100k or requested tier)
    const plans = {
      staleRuns: explain(db, "SELECT * FROM runs WHERE status IN ('queued','running','awaiting_approval')"),
      pendingApprovals: explain(db, "SELECT * FROM approvals WHERE status = 'pending'"),
      listRunsStatus: explain(db, 'SELECT * FROM runs WHERE status = ? ORDER BY created_at DESC LIMIT ?', ['running', 100]),
      listRunsParent: explain(db, 'SELECT * FROM runs WHERE parent_run_id = ? ORDER BY created_at DESC LIMIT ?', [parentTarget, 100]),
      learningReflect: explain(db, "SELECT 1 FROM runs WHERE title LIKE '↻ %' AND status IN ('queued','running','awaiting_approval') LIMIT 1"),
      learningCurate: explain(db, "SELECT id FROM runs WHERE title = '↻ Curate memory & skills' AND status IN ('queued','running','awaiting_approval') LIMIT 1"),
      listApprovals: explain(db, 'SELECT * FROM approvals WHERE status = ? ORDER BY created_at DESC LIMIT ?', ['pending', 100])
    }

    // Measure pruneEvents: chunked async if available, else sync
    let pruneFirstPassMs = 0
    let pruneDeleted = 0
    let pruneMaxChunkMs = 0
    let pruneSteadyStateMs = 0

    // Freeze Date.now() to NOW during prune so cutoff matches seeded timestamps
    const realNow = Date.now
    Date.now = () => NOW
    try {
      if (typeof mod.pruneEventsChunked === 'function') {
        let lastTick = performance.now()
        const onChunk = () => {
          const now = performance.now()
          const dt = now - lastTick
          if (dt > pruneMaxChunkMs) pruneMaxChunkMs = dt
          lastTick = now
        }
        const ps = performance.now()
        pruneDeleted = await mod.pruneEventsChunked(RETENTION_DAYS, { onChunk })
        pruneFirstPassMs = performance.now() - ps

        const steadySamples = []
        for (let i = 0; i < 5; i++) {
          const s = performance.now()
          await mod.pruneEventsChunked(RETENTION_DAYS)
          steadySamples.push(performance.now() - s)
        }
        pruneSteadyStateMs = median(steadySamples)
      } else {
        const ps = performance.now()
        pruneDeleted = mod.pruneEvents(RETENTION_DAYS)
        pruneFirstPassMs = performance.now() - ps
        pruneMaxChunkMs = pruneFirstPassMs

        const steadySamples = []
        for (let i = 0; i < 3; i++) {
          const s = performance.now()
          mod.pruneEvents(RETENTION_DAYS)
          steadySamples.push(performance.now() - s)
        }
        pruneSteadyStateMs = median(steadySamples)
      }
    } finally {
      Date.now = realNow
    }

    const syncBootTotalMs = typeof mod.pruneEventsChunked === 'function'
      ? openDbMs + interruptedRepliesMs
      : openDbMs + interruptedRepliesMs + pruneFirstPassMs

    db.close()
    return {
      tier: name,
      runs: spec.runs,
      events: spec.runs * spec.eventsPerRun,
      expiredFrac: spec.expiredFrac,
      repliesFound: replies.length,
      openDbMs: +openDbMs.toFixed(3),
      interruptedRepliesMs: +interruptedRepliesMs.toFixed(3),
      pruneFirstPassMs: +pruneFirstPassMs.toFixed(3),
      pruneMaxChunkMs: +pruneMaxChunkMs.toFixed(3),
      pruneSteadyStateMs: +pruneSteadyStateMs.toFixed(3),
      pruneDeleted,
      preWindowBlockingMs: +syncBootTotalMs.toFixed(3),
      listRunsStatusMs: +listRunsStatusMs.toFixed(3),
      listRunsParentMs: +listRunsParentMs.toFixed(3),
      learningReflectMs: +learningReflectMs.toFixed(3),
      learningCurateMs: +learningCurateMs.toFixed(3),
      listApprovalsMs: +listApprovalsMs.toFixed(3),
      plans
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function benchConcurrentReads() {
  const spec = TIERS['100k-50pct-expired']
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-bench-concurrent-'))
  const dbPath = join(dir, 'jarvis.db')
  try {
    await seedDb(dbPath, spec)
    const mod = await loadDb(dbPath)
    const db = mod.openDb()
    const reader = new Database(dbPath, { readonly: true })
    reader.pragma('busy_timeout = 5000')
    const readStmt = reader.prepare('SELECT id, status FROM runs WHERE status = ? ORDER BY created_at DESC LIMIT 10')

    const readLatencies = []
    let busyErrors = 0
    const realNow = Date.now
    Date.now = () => NOW
    try {
      if (typeof mod.pruneEventsChunked === 'function') {
        const timer = setInterval(() => {
          const s = performance.now()
          try { readStmt.all('running'); readLatencies.push(performance.now() - s) }
          catch { busyErrors++ }
        }, 5)
        try {
          await mod.pruneEventsChunked(RETENTION_DAYS)
        } finally {
          clearInterval(timer)
        }
      } else {
        // Synchronous prune blocks the event loop; measure how long a scheduled reader is delayed
        const scheduledAt = performance.now()
        let timerDelayMs = 0
        const p = new Promise(resolve => setTimeout(() => {
          timerDelayMs = performance.now() - scheduledAt
          const s = performance.now()
          try { readStmt.all('running'); readLatencies.push(performance.now() - s) }
          catch { busyErrors++ }
          resolve()
        }, 5))
        mod.pruneEvents(RETENTION_DAYS)
        await p
        readLatencies.push(timerDelayMs)
      }
    } finally {
      Date.now = realNow
      reader.close()
      db.close()
    }
    readLatencies.sort((a, b) => a - b)
    return {
      samples: readLatencies.length,
      busyErrors,
      p50Ms: +(readLatencies[Math.floor(readLatencies.length * 0.5)] ?? 0).toFixed(3),
      maxMs: +(readLatencies[readLatencies.length - 1] ?? 0).toFixed(3)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const args = process.argv.slice(2)
const tierIdx = args.indexOf('--tier')
const selected = tierIdx !== -1 ? [args[tierIdx + 1]] : Object.keys(TIERS)
const includeConcurrent = args.includes('--concurrent') || tierIdx === -1

const results = []
for (const name of selected) {
  if (!TIERS[name]) throw new Error(`Unknown tier: ${name}`)
  results.push(await benchTier(name, TIERS[name]))
}

const output = { results }
if (includeConcurrent) output.concurrent = await benchConcurrentReads()
console.log(JSON.stringify(output, null, 2))
