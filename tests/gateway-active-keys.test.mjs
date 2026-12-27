import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { loadModule } from './load-module.mjs'

async function openDbFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-active-keys-test-'))
  const dbPath = join(dir, 'jarvis.db')
  const bus = new EventEmitter()
  const dbMod = await loadModule('src/main/db.ts', {
    './paths': { paths: { db: dbPath, home: dir } },
    './bus': { bus }
  })
  const db = dbMod.openDb()
  const insertRun = (id, status, conversationKey, trigger = 'imessage', prompt = 'hi', createdAt = Date.now(), finishedAt = null) => {
    db.prepare(`INSERT INTO runs
      (id, title, provider, model, status, trigger, trigger_ref, conversation_key, cwd, prompt, session_id, parent_run_id, result, error, usage, created_at, started_at, finished_at)
      VALUES (?, ?, 'claude', NULL, ?, ?, NULL, ?, '/tmp', ?, NULL, NULL, 'ok', NULL, NULL, ?, ?, ?)`)
      .run(id, prompt, status, trigger, conversationKey, prompt, createdAt, createdAt, finishedAt)
  }
  const cleanup = () => {
    try { db.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
  return { dir, dbPath, bus, dbMod, db, insertRun, cleanup }
}

async function loadCommandsWithDb(dbMod, { useFastPath = true, codeRunning = new Set() } = {}) {
  const calls = { listRuns: 0, activeConversationKeys: 0 }
  const dbProxy = {
    ...dbMod,
    listRuns(opts) {
      calls.listRuns++
      return dbMod.listRuns(opts)
    },
    activeConversationKeys: useFastPath
      ? () => {
          calls.activeConversationKeys++
          return dbMod.activeConversationKeys()
        }
      : undefined
  }
  const commands = await loadModule('src/main/gateways/commands.ts', {
    '../db': dbProxy,
    '../bus': { bus: new EventEmitter() },
    '../config': { cfg: () => ({ gateways: { idleResetMinutes: 120, messageBatchMs: 0 } }) },
    '../accountability': { handleAccountabilityCommand: () => null },
    '../updater': { applyUpdate() {} },
    '../model-commands': { parseModelCommand: () => null, applyModelCommand() {}, runModelCommand: async () => '', splitModelPrefix: async () => null, chatModel: () => null },
    '../provider-login': { normalizeLoginCode: () => null, cancelLogin() {}, loginInstructions() {}, loginListening() {}, loginResultText() {}, startLogin() {}, submitLoginCode() {}, waitingForClaudeCode() {} },
    '../chat-terminal': { parseTerminalCommand: () => null, runTerminalCommand: async () => '' },
    '../code-cli': { isCodeCliRunning: (k) => codeRunning.has(k), hasCodeCliSession: () => false, startCodeCli() {}, stopCodeCli: () => 0 },
    '../mcp-login': { cancelMcpLogins: () => 0, looksLikeOAuthCallback: () => false, mcpLoginText: () => '', startMcpLogin: async () => ({}), submitMcpCallback: async () => ({}) },
    '../codex-resets': { redeemCodexReset: async () => '', viewResets: async () => '' },
    '../runs': { instantReply: () => ({}), cancelRun() {}, sendMessage: async () => ({ run: { id: 'r' }, steered: false }), waitForRun: async () => ({ status: 'succeeded', result: 'ok' }) }
  })
  return { commands, calls }
}

test('activeConversationKeys returns distinct non-null active keys and clears on restart recovery', async () => {
  const f = await openDbFixture()
  try {
    const now = Date.now()
    f.insertRun('r1', 'queued', 'imessage:chat#a', 'imessage', 'p1', now - 6000)
    f.insertRun('r2', 'running', 'imessage:chat#b', 'imessage', 'p2', now - 5000)
    f.insertRun('r3', 'awaiting_approval', 'imessage:chat#c', 'imessage', 'p3', now - 4000)
    f.insertRun('r4', 'running', 'imessage:chat#b', 'imessage', 'p4', now - 3000) // duplicate key
    f.insertRun('r5', 'running', null, 'schedule', 'p5', now - 2000) // NULL conversation_key
    f.insertRun('r6', 'succeeded', 'imessage:chat#done', 'imessage', 'p6', now - 1000, now)
    f.insertRun('r7', 'failed', 'imessage:chat#fail', 'imessage', 'p7', now - 1000, now)
    f.insertRun('r8', 'cancelled', 'imessage:chat#cancel', 'imessage', 'p8', now - 1000, now)

    const active = f.dbMod.activeConversationKeys()
    assert.deepEqual([...active].sort(), ['imessage:chat#a', 'imessage:chat#b', 'imessage:chat#c'])

    // Simulate process restart: reopen DB, which fails stale active runs.
    f.db.close()
    const reopened = await loadModule('src/main/db.ts', {
      './paths': { paths: { db: f.dbPath, home: f.dir } },
      './bus': { bus: new EventEmitter() }
    })
    const db2 = reopened.openDb()
    try {
      assert.deepEqual([...reopened.activeConversationKeys()], [])
    } finally {
      db2.close()
    }
  } finally {
    f.cleanup()
  }
})

test('labeledReply and chatList have exact parity with legacy activeRuns path while using O(1) queries', async () => {
  const f = await openDbFixture()
  try {
    const now = Date.now()
    const root = 'imessage:any;-;+15550001111'
    const threads = Array.from({ length: 25 }, (_, i) => ({
      key: i === 0 ? root : `${root}#t${i}`,
      kind: 'jarvis',
      title: `Thread ${i + 1}`,
      lastUsedAt: now - (25 - i) * 60_000
    }))
    // Seed an older thread only in runs (not yet in kv) to test chatList recovery parity too.
    f.insertRun('hist-1', 'succeeded', `${root}#recovered`, 'imessage', 'Recovered prompt', now - 30_000, now - 25_000)

    const doneRun = { id: 'done-1', status: 'succeeded', result: 'Hello from Jarvis', trigger: 'imessage', finishedAt: now }
    const currentKey = threads[threads.length - 1].key

    async function runPair(label, setupFn, codeRunning = new Set()) {
      f.db.exec(`DELETE FROM runs WHERE id LIKE 'case-%'`)
      f.dbMod.kvSet(`chat:sessions:${root}`, structuredClone(threads))
      f.dbMod.kvSet(`chat:thread:${root}`, currentKey)
      setupFn()
      const initialChats = structuredClone(f.dbMod.kvGet(`chat:sessions:${root}`))

      const fast = await loadCommandsWithDb(f.dbMod, { useFastPath: true, codeRunning })
      let fastReply = ''
      await fast.commands.deliverRunReply(doneRun, currentKey, { reply: async (t) => { fastReply = t } }, false)
      const fastReplyCalls = { ...fast.calls }

      // Reset kv before fallback so both start from identical state.
      f.dbMod.kvSet(`chat:sessions:${root}`, structuredClone(initialChats))
      f.dbMod.kvSet(`chat:thread:${root}`, currentKey)
      const legacy = await loadCommandsWithDb(f.dbMod, { useFastPath: false, codeRunning })
      let legacyReply = ''
      await legacy.commands.deliverRunReply(doneRun, currentKey, { reply: async (t) => { legacyReply = t } }, false)

      assert.equal(fastReply, legacyReply, `labeledReply parity failed for: ${label}`)
      assert.equal(fastReplyCalls.listRuns, 0, `fast labeledReply should not call listRuns (${label})`)
      assert.ok(fastReplyCalls.activeConversationKeys <= 1, `fast labeledReply should call activeConversationKeys at most once (${label})`)

      // Now compare chatList (/chats) parity from identical initial kv state.
      f.dbMod.kvSet(`chat:sessions:${root}`, structuredClone(initialChats))
      f.dbMod.kvSet(`chat:thread:${root}`, currentKey)
      fast.calls.listRuns = 0
      fast.calls.activeConversationKeys = 0
      const fastList = (await fast.commands.interpretChat({ key: currentKey, text: '/chats', trigger: 'imessage', reply: async () => {} })).reply
      const fastKvAfter = f.dbMod.kvGet(`chat:sessions:${root}`)

      f.dbMod.kvSet(`chat:sessions:${root}`, structuredClone(initialChats))
      f.dbMod.kvSet(`chat:thread:${root}`, currentKey)
      const legacyList = (await legacy.commands.interpretChat({ key: currentKey, text: '/chats', trigger: 'imessage', reply: async () => {} })).reply
      const legacyKvAfter = f.dbMod.kvGet(`chat:sessions:${root}`)

      assert.equal(fastList, legacyList, `chatList parity failed for: ${label}`)
      // Compare kv state (ignoring the 1ms Date.now() tick on currentKey.lastUsedAt).
      const stripCurrentTs = (arr) => arr.map((c) => c.key === currentKey ? { ...c, lastUsedAt: 0 } : c)
      assert.deepEqual(stripCurrentTs(fastKvAfter), stripCurrentTs(legacyKvAfter), `chatList kv state parity failed for: ${label}`)
      assert.equal(fast.calls.listRuns, 1, `fast chatList should only call listRuns once for history recovery (${label})`)
      assert.equal(fast.calls.activeConversationKeys, 1, `fast chatList should call activeConversationKeys once (${label})`)
    }

    await runPair('all idle', () => {})
    await runPair('only current thread active', () => {
      f.insertRun('case-self', 'running', currentKey, 'imessage', 'self', now)
    })
    await runPair('another thread queued', () => {
      f.insertRun('case-q', 'queued', threads[3].key, 'imessage', 'other', now)
    })
    await runPair('another thread running', () => {
      f.insertRun('case-r', 'running', threads[5].key, 'imessage', 'other', now)
    })
    await runPair('another thread awaiting_approval', () => {
      f.insertRun('case-a', 'awaiting_approval', threads[7].key, 'imessage', 'other', now)
    })
    await runPair('mixed jarvis and code threads (idle)', () => {
      const mixed = structuredClone(threads)
      mixed[2].kind = 'code'
      f.dbMod.kvSet(`chat:sessions:${root}`, mixed)
    })
    await runPair('mixed jarvis and running code thread', () => {
      const mixed = structuredClone(threads)
      mixed[2].kind = 'code'
      f.dbMod.kvSet(`chat:sessions:${root}`, mixed)
    }, new Set([threads[2].key]))
  } finally {
    f.cleanup()
  }
})

test('activeConversationKeys reflects concurrent WAL writes from another connection', async () => {
  const f = await openDbFixture()
  const other = new Database(f.dbPath)
  try {
    other.pragma('busy_timeout = 5000')
    assert.equal(f.dbMod.activeConversationKeys().size, 0)

    other.prepare(`INSERT INTO runs
      (id, title, provider, model, status, trigger, trigger_ref, conversation_key, cwd, prompt, session_id, parent_run_id, result, error, usage, created_at, started_at, finished_at)
      VALUES ('ext-1', 'ext', 'claude', NULL, 'running', 'imessage', NULL, 'imessage:ext#1', '/tmp', 'hi', NULL, NULL, NULL, NULL, NULL, ?, ?, NULL)`)
      .run(Date.now(), Date.now())

    assert.ok(f.dbMod.activeConversationKeys().has('imessage:ext#1'))

    other.prepare(`UPDATE runs SET status = 'succeeded', finished_at = ? WHERE id = 'ext-1'`).run(Date.now())
    assert.equal(f.dbMod.activeConversationKeys().has('imessage:ext#1'), false)
  } finally {
    other.close()
    f.cleanup()
  }
})
