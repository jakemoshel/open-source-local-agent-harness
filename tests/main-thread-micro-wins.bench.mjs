import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import * as realFs from 'node:fs'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { loadModule } from './load-module.mjs'

const argv = new Set(process.argv.slice(2))
const JSON_OUT = argv.has('--json')
const QUICK = argv.has('--quick')

function median(xs) {
  const s = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

function p95(xs) {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]
}

function busyWaitMs(ms) {
  if (ms <= 0) return
  const end = performance.now() + ms
  while (performance.now() < end) { /* simulate synchronous I/O stall */ }
}

function time(fn, warmup = 3, iters = 15) {
  let last
  for (let i = 0; i < warmup; i++) last = fn()
  const samples = []
  for (let i = 0; i < iters; i++) {
    const t0 = performance.now()
    last = fn()
    samples.push(performance.now() - t0)
  }
  return { medianMs: median(samples), p95Ms: p95(samples), minMs: Math.min(...samples), last }
}

function createCountingFs(delayMs = 0) {
  const counts = { statSync: 0, accessSync: 0, readdirSync: 0, rmSync: 0, mkdirSync: 0, writeFileSync: 0 }
  const wrap = (name) => (...args) => {
    counts[name]++
    if (delayMs > 0) busyWaitMs(delayMs)
    return realFs[name](...args)
  }
  return {
    counts,
    reset() { for (const k of Object.keys(counts)) counts[k] = 0 },
    fsMock: {
      ...realFs,
      statSync: wrap('statSync'),
      accessSync: wrap('accessSync'),
      readdirSync: wrap('readdirSync'),
      rmSync: wrap('rmSync'),
      mkdirSync: wrap('mkdirSync'),
      writeFileSync: wrap('writeFileSync')
    }
  }
}

async function benchWhich() {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-bench-which-'))
  const origShell = process.env.SHELL
  try {
    const setupPath = async (dirCount, targetIndex, delayMs) => {
      const sub = mkdtempSync(join(root, 'case-'))
      const dirs = []
      for (let i = 0; i < dirCount; i++) {
        const d = join(sub, `bin-${i}`)
        mkdirSync(d, { recursive: true })
        dirs.push(d)
      }
      const targetBin = join(dirs[targetIndex], 'claude')
      writeFileSync(targetBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      const shell = join(sub, 'shell')
      writeFileSync(shell, `#!/bin/bash\nexport PATH="${dirs.join(':')}:$PATH"\nexec /bin/sh -c "$2"\n`, { mode: 0o755 })
      process.env.SHELL = shell
      const { counts, reset, fsMock } = createCountingFs(delayMs)
      const mod = await loadModule('src/main/paths.ts', { 'node:fs': fsMock })
      await mod.loadLoginEnv()
      return { mod, targetBin, counts, reset }
    }

    // Normal: 18 PATH dirs, binary at index 14 (realistic macOS/homebrew/nvm PATH), 3 lookups per turn (claude + codex/auth + node)
    const nvme = await setupPath(18, 14, 0)
    assert.equal(nvme.mod.which('claude'), nvme.targetBin)
    nvme.reset()
    const nvmeRes = time(() => {
      const p = nvme.mod.which('claude')
      assert.equal(p, nvme.targetBin)
      return p
    }, 5, QUICK ? 50 : 200)
    const nvmeOpsPerCall = (nvme.counts.statSync + nvme.counts.accessSync) / (5 + (QUICK ? 50 : 200))

    // Slow disk (1 ms/op) and network home (5 ms/op)
    const slow = await setupPath(18, 14, 1)
    assert.equal(slow.mod.which('claude'), slow.targetBin)
    slow.reset()
    const slowRes = time(() => slow.mod.which('claude'), 1, QUICK ? 3 : 5)
    const slowOpsPerCall = (slow.counts.statSync + slow.counts.accessSync) / (1 + (QUICK ? 3 : 5))

    const net = await setupPath(18, 14, 5)
    assert.equal(net.mod.which('claude'), net.targetBin)
    net.reset()
    const netRes = time(() => net.mod.which('claude'), 1, QUICK ? 2 : 3)
    const netOpsPerCall = (net.counts.statSync + net.counts.accessSync) / (1 + (QUICK ? 2 : 3))

    // Bad condition: huge PATH (60 dirs, binary at index 55) on NVMe and slow disk (1 ms/op)
    const hugeNvme = await setupPath(60, 55, 0)
    assert.equal(hugeNvme.mod.which('claude'), hugeNvme.targetBin)
    hugeNvme.reset()
    const hugeNvmeRes = time(() => hugeNvme.mod.which('claude'), 5, QUICK ? 50 : 200)
    const hugeNvmeOpsPerCall = (hugeNvme.counts.statSync + hugeNvme.counts.accessSync) / (5 + (QUICK ? 50 : 200))

    const hugeSlow = await setupPath(60, 55, 1)
    assert.equal(hugeSlow.mod.which('claude'), hugeSlow.targetBin)
    hugeSlow.reset()
    const hugeSlowRes = time(() => hugeSlow.mod.which('claude'), 1, QUICK ? 2 : 3)

    return {
      nvme_18dirs: { medianMs: nvmeRes.medianMs, p95Ms: nvmeRes.p95Ms, opsPerCall: nvmeOpsPerCall },
      slowDisk_1ms_18dirs: { medianMs: slowRes.medianMs, p95Ms: slowRes.p95Ms, opsPerCall: slowOpsPerCall },
      netHome_5ms_18dirs: { medianMs: netRes.medianMs, p95Ms: netRes.p95Ms, opsPerCall: netOpsPerCall },
      hugePath_60dirs_nvme: { medianMs: hugeNvmeRes.medianMs, p95Ms: hugeNvmeRes.p95Ms, opsPerCall: hugeNvmeOpsPerCall },
      hugePath_60dirs_slow1ms: { medianMs: hugeSlowRes.medianMs, p95Ms: hugeSlowRes.p95Ms }
    }
  } finally {
    if (origShell === undefined) delete process.env.SHELL
    else process.env.SHELL = origShell
    rmSync(root, { recursive: true, force: true })
  }
}

async function benchReplyFile() {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-bench-reply-'))
  try {
    const runCase = async (dayDirs, delayMs, iters) => {
      const data = mkdtempSync(join(root, `d${dayDirs}-`))
      const base = join(data, 'replies')
      const now = Date.now()
      for (let i = 0; i < dayDirs; i++) {
        const d = new Date(now - i * 86_400_000).toISOString().slice(0, 10)
        const dir = join(base, d)
        mkdirSync(dir, { recursive: true })
        // Keep all directories within 30 days so subsequent calls still see them (steady state)
        const t = new Date(now - Math.min(i, 25) * 86_400_000)
        utimesSync(dir, t, t)
      }
      const { counts, reset, fsMock } = createCountingFs(delayMs)
      const mod = await loadModule('src/main/gateways/reply-file.ts', {
        'node:fs': fsMock,
        '../paths': { paths: { data } }
      })
      // 1st call (cold day)
      const t0 = performance.now()
      mod.writeReplyFile('# first reply\n' + 'x'.repeat(2500))
      const firstCallMs = performance.now() - t0
      const firstCallPruneOps = counts.readdirSync + counts.statSync + counts.rmSync

      // Steady-state subsequent calls on the same day
      reset()
      const steady = time(() => mod.writeReplyFile('# reply\n' + 'x'.repeat(2500)), 1, iters)
      const steadyPruneOpsPerCall = (counts.readdirSync + counts.statSync + counts.rmSync) / (1 + iters)
      const steadyTotalOpsPerCall = (counts.readdirSync + counts.statSync + counts.rmSync + counts.mkdirSync + counts.writeFileSync) / (1 + iters)
      return {
        firstCallMs,
        firstCallPruneOps,
        steadyMedianMs: steady.medianMs,
        steadyP95Ms: steady.p95Ms,
        steadyPruneOpsPerCall,
        steadyTotalOpsPerCall
      }
    }

    return {
      nvme_30dirs: await runCase(30, 0, QUICK ? 20 : 50),
      slowDisk_1ms_30dirs: await runCase(30, 1, QUICK ? 3 : 5),
      netHome_5ms_30dirs: await runCase(30, 5, QUICK ? 2 : 3),
      huge_100dirs_nvme: await runCase(100, 0, QUICK ? 20 : 50),
      huge_100dirs_slow1ms: await runCase(100, 1, QUICK ? 2 : 3),
      huge_365dirs_nvme: await runCase(365, 0, QUICK ? 10 : 20)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

async function benchListAudit() {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-bench-audit-'))
  try {
    const runSize = async (totalRows) => {
      const dbPath = join(dir, `audit-${totalRows}.db`)
      const sql = new DatabaseSync(dbPath)
      class Adapter { constructor() { return sql } }
      sql.pragma = (pragma, options) => options?.simple
        ? Object.values(sql.prepare(`PRAGMA ${pragma}`).get())[0]
        : sql.exec(`PRAGMA ${pragma}`)
      sql.transaction = (fn) => () => {
        sql.exec('BEGIN')
        try { fn(); sql.exec('COMMIT') } catch (err) { sql.exec('ROLLBACK'); throw err }
      }
      const bus = new EventEmitter()
      const dbMod = await loadModule('src/main/db.ts', {
        'better-sqlite3': { default: Adapter },
        './paths': { paths: { db: dbPath, home: dir } },
        './bus': { bus }
      })
      dbMod.openDb()

      // Seed realistic mix: 99% common kinds, 1% rare kind ('security')
      const kinds = ['run', 'tool', 'gateway', 'system', 'config', 'outbound']
      const ins = sql.prepare('INSERT INTO audit (ts, actor, kind, summary, before, after) VALUES (?,?,?,?,?,?)')
      const now = Date.now()
      sql.exec('BEGIN')
      for (let i = 0; i < totalRows; i++) {
        const kind = i % 200 === 0 ? 'security' : kinds[i % kinds.length]
        ins.run(now - (totalRows - i) * 1000, 'system', kind, `audit entry ${i}`, null, null)
      }
      sql.exec('COMMIT')

      const plan = sql.prepare('EXPLAIN QUERY PLAN SELECT * FROM audit WHERE kind = ? ORDER BY id DESC LIMIT ?')
        .all('security', 100).map((r) => r.detail).join(' | ')

      const rareRes = time(() => {
        const rows = dbMod.listAudit('security', 100)
        assert.equal(rows.length, Math.min(100, Math.ceil(totalRows / 200)))
        return rows
      }, 3, QUICK ? 15 : 40)

      // Worst-case: kind with 0 matches (forces full scan without index)
      const emptyRes = time(() => {
        const rows = dbMod.listAudit('nonexistent', 100)
        assert.equal(rows.length, 0)
        return rows
      }, 3, QUICK ? 15 : 40)

      sql.close()
      return {
        plan,
        rareKind_medianMs: rareRes.medianMs,
        rareKind_p95Ms: rareRes.p95Ms,
        missingKind_medianMs: emptyRes.medianMs,
        missingKind_p95Ms: emptyRes.p95Ms
      }
    }

    return {
      rows_50k: await runSize(50_000),
      rows_100k: await runSize(100_000),
      rows_250k: QUICK ? undefined : await runSize(250_000)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const results = {
  which: await benchWhich(),
  replyFile: await benchReplyFile(),
  listAudit: await benchListAudit()
}

if (JSON_OUT) {
  console.log(JSON.stringify(results, null, 2))
} else {
  const f = (n) => typeof n === 'number' ? n.toFixed(3) : String(n)
  console.log('=== 1. paths.ts which() ===')
  for (const [k, v] of Object.entries(results.which)) {
    console.log(`  ${k}: median=${f(v.medianMs)}ms p95=${f(v.p95Ms)}ms${v.opsPerCall !== undefined ? ` ops/call=${v.opsPerCall}` : ''}`)
  }
  console.log('\n=== 2. gateways/reply-file.ts writeReplyFile() ===')
  for (const [k, v] of Object.entries(results.replyFile)) {
    console.log(`  ${k}: first=${f(v.firstCallMs)}ms (pruneOps=${v.firstCallPruneOps}) | steady median=${f(v.steadyMedianMs)}ms p95=${f(v.steadyP95Ms)}ms (pruneOps=${v.steadyPruneOpsPerCall}, totalOps=${v.steadyTotalOpsPerCall})`)
  }
  console.log('\n=== 3. db.ts listAudit(kind) ===')
  for (const [k, v] of Object.entries(results.listAudit)) {
    if (!v) continue
    console.log(`  ${k}: rareKind median=${f(v.rareKind_medianMs)}ms p95=${f(v.rareKind_p95Ms)}ms | missingKind median=${f(v.missingKind_medianMs)}ms | plan=${v.plan}`)
  }
}
