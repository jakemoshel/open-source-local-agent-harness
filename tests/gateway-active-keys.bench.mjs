import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { loadModule } from './load-module.mjs'

const argv = new Set(process.argv.slice(2))
const QUICK = argv.has('--quick')
const HUGE = argv.has('--huge')
const CONCURRENT = argv.has('--concurrent')
const JSON_OUT = argv.has('--json')

function median(xs) {
  const s = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

function p95(xs) {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]
}

async function timeAsync(fn, warmup = 3, iters = 15) {
  let last
  for (let i = 0; i < warmup; i++) last = await fn()
  const samples = []
  for (let i = 0; i < iters; i++) {
    const t0 = performance.now()
    last = await fn()
    samples.push(performance.now() - t0)
  }
  return { medianMs: median(samples), p95Ms: p95(samples), minMs: Math.min(...samples), last }
}

async function setupHarness(dbPath) {
  const bus = new EventEmitter()
  const dbMod = await loadModule('src/main/db.ts', {
    './paths': { paths: { db: dbPath, home: dbPath } },
    './bus': { bus }
  })
  const db = dbMod.openDb()

  let queryCount = 0
  const dbProxy = {
    ...dbMod,
    listRuns(opts) {
      queryCount++
      return dbMod.listRuns(opts)
    },
    ...(typeof dbMod.activeConversationKeys === 'function' ? {
      activeConversationKeys() {
        queryCount++
        return dbMod.activeConversationKeys()
      }
    } : {})
  }

  const commands = await loadModule('src/main/gateways/commands.ts', {
    '../db': dbProxy,
    '../bus': { bus },
    '../config': { cfg: () => ({ gateways: { idleResetMinutes: 120, messageBatchMs: 0 } }) },
    '../accountability': { handleAccountabilityCommand: () => null },
    '../updater': { applyUpdate() {} },
    '../model-commands': { parseModelCommand: () => null, applyModelCommand() {}, runModelCommand: async () => '', splitModelPrefix: async () => null, chatModel: () => null },
    '../provider-login': { normalizeLoginCode: () => null, cancelLogin() {}, loginInstructions() {}, loginListening() {}, loginResultText() {}, startLogin() {}, submitLoginCode() {}, waitingForClaudeCode() {} },
    '../chat-terminal': { parseTerminalCommand: () => null, runTerminalCommand: async () => '' },
    '../code-cli': { isCodeCliRunning: () => false, hasCodeCliSession: () => false, startCodeCli() {}, stopCodeCli: () => 0 },
    '../mcp-login': { cancelMcpLogins: () => 0, looksLikeOAuthCallback: () => false, mcpLoginText: () => '', startMcpLogin: async () => ({}), submitMcpCallback: async () => ({}) },
    '../codex-resets': { redeemCodexReset: async () => '', viewResets: async () => '' },
    '../runs': { instantReply: () => ({}), cancelRun() {}, sendMessage: async () => ({ run: { id: 'r' }, steered: false }), waitForRun: async () => ({ status: 'succeeded', result: 'ok' }) }
  })

  return {
    db,
    dbMod,
    commands,
    resetQueryCount: () => { queryCount = 0 },
    getQueryCount: () => queryCount
  }
}

const CHAT_ROOT = 'imessage:any;-;+15551234567'

function seedRuns(db, totalRuns, now) {
  db.exec('DELETE FROM runs')
  const ins = db.prepare(`INSERT INTO runs
    (id, title, provider, model, status, trigger, trigger_ref, conversation_key, cwd, prompt, session_id, parent_run_id, result, error, usage, created_at, started_at, finished_at)
    VALUES (?, ?, 'claude', NULL, ?, ?, NULL, ?, '/tmp', 'hello', NULL, NULL, 'ok', NULL, NULL, ?, ?, ?)`)
  const triggers = ['ui', 'slack', 'imessage', 'schedule']
  const spanMs = 180 * 86_400_000
  const tx = db.transaction(() => {
    for (let i = 0; i < totalRuns; i++) {
      const ts = now - Math.floor(((totalRuns - 1 - i) / totalRuns) * spanMs)
      const trig = triggers[i % triggers.length]
      const conv = trig === 'imessage'
        ? `${CHAT_ROOT}#t${i % 2000}`
        : `conv-${trig}-${i % 200}`
      ins.run(`run-${i}`, `Run ${i}`, 'succeeded', trig, conv, ts, ts, ts + 500)
    }
    // Seed a couple of active runs on unrelated conversations so the active set is realistic and non-empty.
    ins.run('active-ui-1', 'Active UI', 'running', 'ui', 'ui:active-1', now - 1000, now - 900, null)
    ins.run('active-sched-1', 'Active Sched', 'queued', 'schedule', 'sched:active-1', now - 500, null, null)
  })
  tx()
}

function seedSavedChats(dbMod, count, now) {
  const chats = []
  for (let i = 0; i < count; i++) {
    chats.push({
      key: i === 0 ? CHAT_ROOT : `${CHAT_ROOT}#t${i}`,
      kind: 'jarvis',
      title: `Thread ${i + 1}`,
      lastUsedAt: now - (count - i) * 3_600_000
    })
  }
  const currentKey = chats[chats.length - 1].key
  dbMod.kvSet(`chat:sessions:${CHAT_ROOT}`, chats)
  dbMod.kvSet(`chat:thread:${CHAT_ROOT}`, currentKey)
  return currentKey
}

function startConcurrentWriter(dbPath) {
  const code = `
    const Database = require('better-sqlite3');
    const db = new Database(${JSON.stringify(dbPath)});
    db.pragma('busy_timeout = 5000');
    const upd = db.prepare("INSERT OR REPLACE INTO kv (key, value) VALUES ('bench:heartbeat', ?)");
    const timer = setInterval(() => {
      try { upd.run(JSON.stringify(Date.now())); } catch {}
    }, 2);
    process.on('SIGTERM', () => { clearInterval(timer); db.close(); process.exit(0); });
  `
  const child = spawn(process.execPath, ['-e', code], { stdio: 'ignore' })
  return child
}

const dir = mkdtempSync(join(tmpdir(), 'jarvis-gateway-active-keys-bench-'))
const dbPath = join(dir, 'jarvis.db')
const now = Date.now()
const results = { labeledReply: {}, chatList: {}, bad: {} }

try {
  const { db, dbMod, commands, resetQueryCount, getQueryCount } = await setupHarness(dbPath)
  const runCount = HUGE ? 500_000 : 100_000
  const tSeed = performance.now()
  seedRuns(db, runCount, now)
  const seedMs = performance.now() - tSeed

  const threadCounts = QUICK ? [10, 100, 1000] : [10, 100, 500, 1000, 2000]
  const doneRun = { id: 'done-1', status: 'succeeded', result: 'All set.', trigger: 'imessage', finishedAt: now }

  for (const n of threadCounts) {
    const currentKey = seedSavedChats(dbMod, n, now)
    let delivered = ''
    const transport = {
      reply: async (text) => { delivered = text }
    }

    resetQueryCount()
    await commands.deliverRunReply(doneRun, currentKey, transport, false)
    const replyQueries = getQueryCount()
    assert.equal(delivered, 'All set.')

    const lr = await timeAsync(() => commands.deliverRunReply(doneRun, currentKey, transport, false), 3, QUICK ? 10 : 20)
    results.labeledReply[n] = { medianMs: +lr.medianMs.toFixed(3), p95Ms: +lr.p95Ms.toFixed(3), minMs: +lr.minMs.toFixed(3), queries: replyQueries }

    resetQueryCount()
    const clTurn = await commands.interpretChat({ key: currentKey, text: '/chats', trigger: 'imessage', reply: async () => {} })
    const clQueries = getQueryCount()
    assert.ok(clTurn.reply.includes('Use /chat <number> to switch.'))

    const cl = await timeAsync(() => commands.interpretChat({ key: currentKey, text: '/chats', trigger: 'imessage', reply: async () => {} }), 2, QUICK ? 7 : 15)
    results.chatList[n] = { medianMs: +cl.medianMs.toFixed(3), p95Ms: +cl.p95Ms.toFixed(3), minMs: +cl.minMs.toFixed(3), queries: clQueries }
  }

  if (CONCURRENT) {
    const currentKey = seedSavedChats(dbMod, 1000, now)
    const writer = startConcurrentWriter(dbPath)
    await new Promise(r => setTimeout(r, 100))
    try {
      const transport = { reply: async () => {} }
      const lr = await timeAsync(() => commands.deliverRunReply(doneRun, currentKey, transport, false), 3, 20)
      const cl = await timeAsync(() => commands.interpretChat({ key: currentKey, text: '/chats', trigger: 'imessage', reply: async () => {} }), 2, 15)
      results.bad.concurrentWriterN1000 = {
        labeledReply: { medianMs: +lr.medianMs.toFixed(3), p95Ms: +lr.p95Ms.toFixed(3) },
        chatList: { medianMs: +cl.medianMs.toFixed(3), p95Ms: +cl.p95Ms.toFixed(3) }
      }
    } finally {
      writer.kill('SIGTERM')
      await new Promise(r => writer.once('exit', r))
    }
  }

  if (typeof dbMod.activeConversationKeys === 'function') {
    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT DISTINCT conversation_key FROM runs WHERE status IN ('queued','running','awaiting_approval') AND conversation_key IS NOT NULL`).all()
    results.queryPlan = plan.map(r => r.detail)
  }

  results.meta = { runs: runCount, seedMs: Math.round(seedMs), hasActiveConversationKeys: typeof dbMod.activeConversationKeys === 'function' }

  if (JSON_OUT) {
    console.log(JSON.stringify(results, null, 2))
  } else {
    console.log(`Seeded ${runCount.toLocaleString()} runs in ${Math.round(seedMs)} ms (activeConversationKeys=${results.meta.hasActiveConversationKeys})`)
    console.log('\nlabeledReply (via deliverRunReply):')
    for (const [n, r] of Object.entries(results.labeledReply)) {
      console.log(`  N=${String(n).padStart(4)} threads: median=${r.medianMs.toFixed(3)} ms  p95=${r.p95Ms.toFixed(3)} ms  min=${r.minMs.toFixed(3)} ms  queries=${r.queries}`)
    }
    console.log('\nchatList (via interpretChat /chats):')
    for (const [n, r] of Object.entries(results.chatList)) {
      console.log(`  N=${String(n).padStart(4)} threads: median=${r.medianMs.toFixed(3)} ms  p95=${r.p95Ms.toFixed(3)} ms  min=${r.minMs.toFixed(3)} ms  queries=${r.queries}`)
    }
    if (results.bad.concurrentWriterN1000) {
      const c = results.bad.concurrentWriterN1000
      console.log('\nConcurrent WAL writer (N=1000):')
      console.log(`  labeledReply: median=${c.labeledReply.medianMs.toFixed(3)} ms  p95=${c.labeledReply.p95Ms.toFixed(3)} ms`)
      console.log(`  chatList:     median=${c.chatList.medianMs.toFixed(3)} ms  p95=${c.chatList.p95Ms.toFixed(3)} ms`)
    }
    if (results.queryPlan) {
      console.log('\nEXPLAIN QUERY PLAN (activeConversationKeys):')
      for (const line of results.queryPlan) console.log(`  ${line}`)
    }
  }
  db.close()
} finally {
  rmSync(dir, { recursive: true, force: true })
}
