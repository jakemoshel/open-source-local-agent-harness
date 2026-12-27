import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { loadModule } from './load-module.mjs'

const args = new Set(process.argv.slice(2))
const includeHuge = args.has('--huge')

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

async function bench(reps, fn) {
  const samples = []
  for (let i = 0; i < reps; i++) {
    const t0 = performance.now()
    await fn(i)
    samples.push(performance.now() - t0)
  }
  return {
    medianMs: Number(median(samples).toFixed(2)),
    minMs: Number(Math.min(...samples).toFixed(2)),
    maxMs: Number(Math.max(...samples).toFixed(2)),
    samples: samples.map(s => Number(s.toFixed(2)))
  }
}

function writeFixtureLog(file, totalLines, { sendRatio = 0.01 } = {}) {
  const lines = []
  lines.push(JSON.stringify({
    timestamp: '2026-01-01T00:00:00.000Z',
    job_id: 'old-job',
    action: 'send',
    target: 'slack:C_OLD',
    result: 'sent',
    error: null,
    text: 'oldest confirmed delivery marker'
  }))
  const sendEvery = Math.max(1, Math.round(1 / sendRatio))
  for (let i = 1; i < totalLines - 1; i++) {
    if (i % sendEvery === 0) {
      lines.push(JSON.stringify({
        timestamp: '2026-06-01T12:00:00.000Z',
        job_id: `job-${i}`,
        action: i % (sendEvery * 3) === 0 ? 'refusal' : 'send',
        target: `slack:C${i % 50}`,
        result: i % (sendEvery * 3) === 0 ? 'refused' : 'sent',
        error: null,
        text: `delivery payload number ${i}`
      }))
    } else {
      lines.push(JSON.stringify({
        timestamp: '2026-06-01T12:00:00.000Z',
        job_id: `run-${i % 1000}`,
        action: 'tool_call',
        target: 'Bash',
        result: 'requested',
        error: null
      }))
    }
  }
  lines.push(JSON.stringify({
    timestamp: '2026-12-24T23:59:59.000Z',
    job_id: 'recent-job',
    action: 'send',
    target: 'slack:C_RECENT',
    result: 'sent',
    error: null,
    text: 'most recent confirmed delivery marker'
  }))
  writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 })
}

const home = mkdtempSync(join(tmpdir(), 'jarvis-action-bench-'))
try {
  const actionLog = await loadModule('src/main/action-log.ts', {
    './paths': { paths: { home } }
  })
  const db = await loadModule('src/main/db.ts', {
    './paths': { paths: { db: join(home, 'harness.db') } },
    './action-log': actionLog
  })
  db.openDb()

  const makeRun = (id) => db.insertRun({
    id,
    title: `bench-${id}`,
    provider: 'claude',
    model: null,
    status: 'running',
    trigger: 'app',
    triggerRef: null,
    conversationKey: null,
    cwd: home,
    prompt: 'bench',
    sessionId: null,
    parentRunId: null,
    result: null,
    error: null,
    usage: null,
    createdAt: Date.now(),
    startedAt: Date.now(),
    finishedAt: null
  })

  // Warm up SQLite statements
  makeRun('warmup')
  for (let i = 0; i < 10; i++) {
    db.appendEvent('warmup', 'tool_call', { id: `w-${i}`, name: 'Read', input: { path: '/tmp/a' } })
    db.appendEvent('warmup', 'text', { text: 'warmup' })
  }

  const results = {}

  // 1. appendEvent: 200 tool_call events
  results.appendEvent_200_tool_call = await bench(5, (rep) => {
    const runId = `tc-200-${rep}`
    makeRun(runId)
    for (let i = 0; i < 200; i++) {
      db.appendEvent(runId, 'tool_call', { id: `tc-${i}`, name: 'Bash', input: { command: 'ls' } })
    }
  })

  // 2. appendEvent: 200 text events (reference)
  results.appendEvent_200_text = await bench(5, (rep) => {
    const runId = `txt-200-${rep}`
    makeRun(runId)
    for (let i = 0; i < 200; i++) {
      db.appendEvent(runId, 'text', { text: `chunk ${i}` })
    }
  })

  // 3. Huge burst: 2,000 tool_call events
  if (includeHuge) {
    results.appendEvent_2000_tool_call = await bench(3, (rep) => {
      const runId = `tc-2000-${rep}`
      makeRun(runId)
      for (let i = 0; i < 2000; i++) {
        db.appendEvent(runId, 'tool_call', { id: `tc-${i}`, name: 'Bash', input: { command: 'ls' } })
      }
    })
  }

  // Record actions.jsonl size after tool_call bursts
  const logFile = join(home, 'actions.jsonl')
  let bytesAfterToolCalls = 0
  try { bytesAfterToolCalls = statSync(logFile).size } catch { bytesAfterToolCalls = 0 }
  results.actionsJsonlBytesAfterToolCalls = bytesAfterToolCalls

  // 4. Durable send receipt path (verify it still works and measure 20 sends)
  results.recordSend_20 = await bench(3, async (rep) => {
    for (let i = 0; i < 20; i++) {
      await actionLog.recordSend('slack:C123', `msg-${rep}-${i}`, async () => {})
    }
  })

  // 5. didSend() scan across file sizes (cold first scan + warm repeated scans + incremental after append)
  const sizes = [10_000, 100_000, 300_000]
  results.didSend = {}
  for (const n of sizes) {
    writeFixtureLog(logFile, n, { sendRatio: 0.01 })
    const freshLog = await loadModule('src/main/action-log.ts', { './paths': { paths: { home } } })
    const coldT0 = performance.now()
    assert.match(await freshLog.didSend('most recent confirmed delivery marker'), /A matching send was confirmed/)
    const coldHitMs = Number((performance.now() - coldT0).toFixed(2))

    const recent = await bench(5, async () => {
      const out = await freshLog.didSend('most recent confirmed delivery marker')
      assert.match(out, /A matching send was confirmed/)
    })
    const oldest = await bench(5, async () => {
      const out = await freshLog.didSend('oldest confirmed delivery marker')
      assert.match(out, /A matching send was confirmed/)
    })
    const miss = await bench(5, async () => {
      const out = await freshLog.didSend('definitely-not-in-log-xyz')
      assert.match(out, /No matching send, reminder, or refusal is recorded/)
    })
    await freshLog.recordSend('slack:C_APPEND', `after-append-${n}`, async () => {})
    const appendT0 = performance.now()
    assert.match(await freshLog.didSend(`after-append-${n}`), /A matching send was confirmed/)
    const afterAppendHitMs = Number((performance.now() - appendT0).toFixed(2))

    results.didSend[`lines_${n}`] = {
      fileMB: Number((statSync(logFile).size / (1024 * 1024)).toFixed(2)),
      coldHitMs,
      warmRecentHitMs: recent.medianMs,
      warmOldestHitMs: oldest.medianMs,
      warmMissMs: miss.medianMs,
      afterAppendHitMs
    }
  }

  // 6. Huge dense send log (100k actual send/refusal receipts, no tool_call)
  if (includeHuge) {
    writeFixtureLog(logFile, 100_000, { sendRatio: 1.0 })
    const freshLog = await loadModule('src/main/action-log.ts', { './paths': { paths: { home } } })
    const coldT0 = performance.now()
    assert.match(await freshLog.didSend('most recent confirmed delivery marker'), /A matching send was confirmed/)
    const coldHitMs = Number((performance.now() - coldT0).toFixed(2))
    const recent = await bench(5, async () => {
      const out = await freshLog.didSend('most recent confirmed delivery marker')
      assert.match(out, /A matching send was confirmed/)
    })
    const miss = await bench(5, async () => {
      const out = await freshLog.didSend('definitely-not-in-log-xyz')
      assert.match(out, /No matching send, reminder, or refusal is recorded/)
    })
    results.didSend.dense_100k_sends = {
      fileMB: Number((statSync(logFile).size / (1024 * 1024)).toFixed(2)),
      coldHitMs,
      warmRecentHitMs: recent.medianMs,
      warmMissMs: miss.medianMs
    }
  }

  db.getDb().close()
  console.log(JSON.stringify(results, null, 2))
} finally {
  rmSync(home, { recursive: true, force: true })
}
