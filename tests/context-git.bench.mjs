// Main-thread blocking (event-loop lag) and wall time for context-store Git operations.
// Works on both baseline (sync execFileSync) and async context-store implementations.
// Run from any checkout root to measure that checkout: `cd <checkout> && node <this file>`.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { loadModule } from './load-module.mjs'

const execFileAsync = promisify(execFile)
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}
const round = (n) => +n.toFixed(2)

async function measureEventLoop(fn) {
  let last = performance.now()
  let maxBlock = 0
  let ticks = 0
  const beat = () => {
    const now = performance.now()
    const gap = now - last
    if (gap > maxBlock) maxBlock = gap
    last = now
    ticks++
  }
  const timer = setInterval(beat, 1)
  const start = performance.now()
  last = start
  const pending = fn()
  const syncMs = performance.now() - start
  const value = await pending
  beat()
  clearInterval(timer)
  const wallMs = performance.now() - start
  return { syncMs, maxBlock: Math.max(maxBlock, syncMs), wallMs, ticks, value }
}

function makeFixture(count) {
  const home = mkdtempSync(join(tmpdir(), 'jarvis-context-git-bench-'))
  const memories = join(home, 'memories')
  const root = join(memories, 'Context')
  const folders = ['entities/people', 'entities/orgs', 'knowledge/facts', 'knowledge/decisions', 'comms/phone']
  for (const folder of folders) mkdirSync(join(root, folder), { recursive: true })
  for (let i = 0; i < count; i++) {
    const folder = folders[i % folders.length]
    writeFileSync(
      join(root, folder, `record-${i}.md`),
      `---\nid: record-${i}\ntype: fact\naliases:\n  - project ${i}\ncreated: 2026-01-01\nupdated: 2026-09-20\nstatus: current\nsources:\n  - event:${i}\n---\n\n2026-09-20 | Rev 0 detail about project ${i}. | source: event:${i} | confidence: high\nRelated: [[record-${(i + 1) % count}]]\n`
    )
  }
  execFileSync('git', ['init', '--quiet'], { cwd: root })
  execFileSync('git', ['add', '-A'], { cwd: root })
  execFileSync('git', ['-c', 'user.name=Bench', '-c', 'user.email=bench@jarvis.local', 'commit', '--quiet', '-m', 'seed'], { cwd: root })
  return { home, memories, root }
}

async function runWorker(scenario, count, samples) {
  const { home, memories, root } = makeFixture(count)
  const dbMod = await loadModule('src/main/db.ts', {
    './paths': { paths: { home, db: join(home, 'jarvis.db') }, expandHome: (x) => x }
  })
  dbMod.openDb()
  const config = { memory: { memoriesDir: memories, contextRoots: [], limits: {}, inject: [] } }
  const mocks = {
    './rsi-metrics': { recordRsiMetric() {} },
    './skills': { skillsIndex() {} },
    './config': { cfg: () => config },
    './paths': { paths: { home }, expandHome: (x) => x },
    './db': dbMod
  }
  try {
    const store = await loadModule('src/main/context-store.ts', mocks)
    await store.initializeContextStore()

    // Warm up records cache and create a revision on record-0 so contextHistory has >= 2 commits
    store.writeContextRecord({
      id: 'record-0',
      type: 'fact',
      aliases: ['project 0'],
      body: '2026-09-21 | Warmup revision of project 0. | source: event:warmup | confidence: high',
      sources: ['event:warmup']
    })
    const warmCommit = await store.commitContext('Warmup commit')
    assert.equal(warmCommit.committed, true)
    const revHash = warmCommit.commit

    if (scenario === 'concurrent') {
      const blocks = []
      const walls = []
      for (let s = 0; s < samples; s++) {
        // Prepare 1 dirty record before measuring, then fire 5 overlapping git ops (commits + history reads).
        store.writeContextRecord({
          id: 'record-0',
          type: 'fact',
          aliases: ['project 0'],
          body: `2026-09-22 | Concurrent s=${s} | source: event:${s} | confidence: high`,
          sources: [`event:${s}`]
        })
        const res = await measureEventLoop(() => Promise.all([
          Promise.resolve().then(() => store.commitContext(`Concurrent commit ${s}-a`)),
          Promise.resolve().then(() => store.contextHistory('record-0', 5, revHash)),
          Promise.resolve().then(() => store.contextHistory('record-0', 5, revHash)),
          Promise.resolve().then(() => store.commitContext(`Concurrent commit ${s}-b`)),
          Promise.resolve().then(() => store.contextHistory('record-0', 5, revHash))
        ]))
        assert.equal(res.value[0].committed, true)
        assert.match(res.value[1].content, /Warmup revision/)
        blocks.push(res.maxBlock)
        walls.push(res.wallMs)
      }
      console.log(JSON.stringify({ maxBlock: round(median(blocks)), wallMs: round(median(walls)) }))
      return
    }

    const commitBlocks = []
    const commitWalls = []
    const historyBlocks = []
    const historyWalls = []

    for (let s = 0; s < samples; s++) {
      store.writeContextRecord({
        id: 'record-0',
        type: 'fact',
        aliases: ['project 0'],
        body: `2026-09-22 | Sample ${s} detail about project 0. | source: event:s${s} | confidence: high`,
        sources: [`event:s${s}`]
      })
      const c = await measureEventLoop(() => store.commitContext(`Bench commit ${s}`))
      assert.equal(c.value.committed, true)
      commitBlocks.push(c.maxBlock)
      commitWalls.push(c.wallMs)

      const h = await measureEventLoop(() => store.contextHistory('record-0', 5, revHash))
      assert.match(h.value.content, /Warmup revision/)
      historyBlocks.push(h.maxBlock)
      historyWalls.push(h.wallMs)
    }

    console.log(JSON.stringify({
      commitMaxBlock: round(median(commitBlocks)),
      commitWallMs: round(median(commitWalls)),
      historyMaxBlock: round(median(historyBlocks)),
      historyWallMs: round(median(historyWalls))
    }))
  } finally {
    dbMod.closeDb?.()
    rmSync(home, { recursive: true, force: true })
  }
}

if (process.argv[2] === '--worker') {
  await runWorker(process.argv[3], Number(process.argv[4]), Number(process.argv[5]))
} else {
  const self = fileURLToPath(import.meta.url)
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  const slowBin = mkdtempSync(join(tmpdir(), 'jarvis-slow-git-'))
  const slowGit = join(slowBin, 'git')
  writeFileSync(slowGit, `#!/bin/sh\nsleep 0.05\nexec "${realGit}" "$@"\n`)
  chmodSync(slowGit, 0o755)

  const runSub = async (cmd, args, env = process.env) => {
    const { stdout } = await execFileAsync(cmd, args, { env, timeout: 180_000 })
    return JSON.parse(stdout.trim().split('\n').pop())
  }

  const rows = []
  try {
    for (const [label, count, samples] of [
      ['100 records', 100, 5],
      ['1,000 records', 1000, 5],
      ['5,000 records', 5000, 3]
    ]) {
      const r = await runSub(process.execPath, [self, '--worker', 'normal', String(count), String(samples)])
      rows.push({ scenario: label, ...r })
    }

    // Old device: 1 CPU (taskset -c 0) + low priority (nice -n 19)
    const r1cpu = await runSub('taskset', ['-c', '0', 'nice', '-n', '19', process.execPath, self, '--worker', 'normal', '1000', '5'])
    rows.push({ scenario: '1,000 records (1 CPU, nice 19)', ...r1cpu })

    // Slow disk / slow git (+50ms per git subprocess)
    const rSlow = await runSub(process.execPath, [self, '--worker', 'normal', '1000', '3'], {
      ...process.env,
      PATH: `${slowBin}:${process.env.PATH}`
    })
    rows.push({ scenario: '1,000 records (slow git +50ms/call)', ...rSlow })

    // Concurrent burst (5 overlapping commit + history ops)
    const rConc = await runSub(process.execPath, [self, '--worker', 'concurrent', '1000', '3'])
    rows.push({
      scenario: '1,000 records (5 concurrent git ops)',
      commitMaxBlock: rConc.maxBlock,
      commitWallMs: rConc.wallMs,
      historyMaxBlock: '-',
      historyWallMs: '-'
    })
  } finally {
    rmSync(slowBin, { recursive: true, force: true })
  }

  console.table(rows)
  console.log(JSON.stringify({ value: rows[1].commitMaxBlock, lowerIsBetter: true, rows }))
}
