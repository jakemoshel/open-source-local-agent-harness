import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import Database from 'better-sqlite3'
import { parse as parseDotenv } from 'dotenv'
import { loadModule } from './load-module.mjs'

const OWNER = '+15551234567'
const CHAT = `iMessage;-;${OWNER}`
const BB_CHAT = `any;-;${OWNER}`

function createKvStore(dir) {
  const db = new Database(join(dir, 'jarvis.db'))
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = NORMAL')
  db.pragma('busy_timeout = 5000')
  db.pragma('cache_size = -8000')
  db.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  const getStmt = db.prepare('SELECT value FROM kv WHERE key = ?')
  const setStmt = db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
  const delStmt = db.prepare('DELETE FROM kv WHERE key = ?')
  const stats = { gets: 0, sets: 0 }
  let onKeyGet = null
  return {
    db,
    stats,
    resetStats() { stats.gets = 0; stats.sets = 0 },
    waitForGet(targetKey) {
      return new Promise(resolve => {
        onKeyGet = (k) => {
          if (k === targetKey) { onKeyGet = null; resolve() }
        }
      })
    },
    kvGet(key) {
      stats.gets++
      const row = getStmt.get(key)
      const val = row ? JSON.parse(row.value) : null
      if (onKeyGet) onKeyGet(key)
      return val
    },
    kvSet(key, value) {
      stats.sets++
      if (value == null) delStmt.run(key)
      else setStmt.run(key, JSON.stringify(value))
    },
    close() { db.close() }
  }
}

function createChatDb(filePath, totalMsgs, trailingNonInbound) {
  const db = new Database(filePath)
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = NORMAL')
  db.exec(`
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL);
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT NOT NULL);
    CREATE TABLE message (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      guid TEXT NOT NULL,
      text TEXT,
      attributedBody BLOB,
      service TEXT DEFAULT 'iMessage',
      handle_id INTEGER DEFAULT 0,
      is_from_me INTEGER DEFAULT 0,
      item_type INTEGER DEFAULT 0,
      associated_message_type INTEGER DEFAULT 0,
      thread_originator_guid TEXT,
      reply_to_guid TEXT
    );
    CREATE TABLE chat_message_join (
      chat_id INTEGER NOT NULL,
      message_id INTEGER NOT NULL,
      PRIMARY KEY (chat_id, message_id)
    );
    CREATE INDEX chat_message_join_idx_message_id ON chat_message_join(message_id);
  `)
  db.prepare('INSERT INTO handle (id) VALUES (?)').run(OWNER)
  db.prepare('INSERT INTO chat (guid) VALUES (?)').run(CHAT)
  const insertMsg = db.prepare(`
    INSERT INTO message (guid, text, handle_id, is_from_me, item_type, associated_message_type)
    VALUES (?, ?, 1, ?, 0, ?)
  `)
  const insertJoin = db.prepare('INSERT INTO chat_message_join (chat_id, message_id) VALUES (1, ?)')
  const baseCount = totalMsgs - trailingNonInbound
  db.transaction(() => {
    for (let i = 1; i <= baseCount; i++) {
      const info = insertMsg.run(`base-${i}`, `msg ${i}`, i % 2, 0)
      insertJoin.run(info.lastInsertRowid)
    }
    for (let i = 1; i <= trailingNonInbound; i++) {
      const isTapback = i % 3 === 0
      const info = insertMsg.run(`trail-${i}`, isTapback ? 'Liked a message' : `out ${i}`, isTapback ? 0 : 1, isTapback ? 2000 : 0)
      insertJoin.run(info.lastInsertRowid)
    }
  })()
  db.close()
  return { lastInboundRowid: baseCount, maxRowid: totalMsgs }
}

function appendInbound(filePath, count, startIdx = 1) {
  const db = new Database(filePath)
  const insertMsg = db.prepare(`
    INSERT INTO message (guid, text, handle_id, is_from_me, item_type, associated_message_type)
    VALUES (?, ?, 1, 0, 0, 0)
  `)
  const insertJoin = db.prepare('INSERT INTO chat_message_join (chat_id, message_id) VALUES (1, ?)')
  db.transaction(() => {
    for (let i = 0; i < count; i++) {
      const info = insertMsg.run(`burst-${startIdx + i}`, `hello ${startIdx + i}`)
      insertJoin.run(info.lastInsertRowid)
    }
  })()
  db.close()
}

function median(arr) {
  const s = [...arr].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}

async function benchPollTrailing(rootDir, totalMsgs, trailingCounts) {
  const results = {}
  for (const trailing of trailingCounts) {
    const dir = mkdtempSync(join(rootDir, `trail-${trailing}-`))
    mkdirSync(join(dir, 'Library/Messages'), { recursive: true })
    const chatDbPath = join(dir, 'Library/Messages/chat.db')
    const { lastInboundRowid } = createChatDb(chatDbPath, totalMsgs, trailing)
    const kv = createKvStore(dir)
    kv.kvSet('imessage:lastRowid', lastInboundRowid)

    let pollFn = null
    const origSetInterval = globalThis.setInterval
    const origClearInterval = globalThis.clearInterval
    globalThis.setInterval = (fn) => { pollFn = fn; return { unref() {} } }
    globalThis.clearInterval = () => {}

    try {
      const m = await loadModule('src/main/gateways/imessage.ts', {
        'node:os': { homedir: () => dir, tmpdir },
        '../config': { cfg: () => ({ gateways: { imessage: { backend: 'messages', pollMs: 1000 } } }) },
        '../env': { readEnvFile: () => ({}) },
        '../db': { kvGet: k => kv.kvGet(k), kvSet: (k, v) => kv.kvSet(k, v) },
        './commands': { handleInbound: async () => {} }
      })
      const gw = m.createIMessage(() => {})
      await gw.start()

      // First tick settles any one-time advance, then measure steady-state 1s polling ticks
      await pollFn()
      kv.resetStats()
      const ticks = 30
      const samples = []
      for (let i = 0; i < ticks; i++) {
        const t0 = performance.now()
        await pollFn()
        samples.push(performance.now() - t0)
      }
      await gw.stop()
      results[`${totalMsgs}_total_${trailing}_trailing`] = {
        medianMs: Number(median(samples).toFixed(4)),
        meanMs: Number((samples.reduce((a, b) => a + b, 0) / samples.length).toFixed(4)),
        kvSetsPerTick: Number((kv.stats.sets / ticks).toFixed(2))
      }
    } finally {
      globalThis.setInterval = origSetInterval
      globalThis.clearInterval = origClearInterval
      kv.close()
    }
  }
  return results
}

async function benchPollBurst(rootDir, burstSizes) {
  const results = {}
  for (const size of burstSizes) {
    const dir = mkdtempSync(join(rootDir, `burst-${size}-`))
    mkdirSync(join(dir, 'Library/Messages'), { recursive: true })
    const chatDbPath = join(dir, 'Library/Messages/chat.db')
    const { maxRowid } = createChatDb(chatDbPath, 1000, 0)
    const kv = createKvStore(dir)
    kv.kvSet('imessage:lastRowid', maxRowid)
    appendInbound(chatDbPath, size, 1)

    let pollFn = null
    let dispatched = 0
    const origSetInterval = globalThis.setInterval
    const origClearInterval = globalThis.clearInterval
    globalThis.setInterval = (fn) => { pollFn = fn; return { unref() {} } }
    globalThis.clearInterval = () => {}

    try {
      const m = await loadModule('src/main/gateways/imessage.ts', {
        'node:os': { homedir: () => dir, tmpdir },
        '../config': { cfg: () => ({ gateways: { imessage: { backend: 'messages', pollMs: 1000 } } }) },
        '../env': { readEnvFile: () => ({}) },
        '../db': { kvGet: k => kv.kvGet(k), kvSet: (k, v) => kv.kvSet(k, v) },
        './commands': { handleInbound: async () => { dispatched++ } }
      })
      const gw = m.createIMessage(() => {})
      await gw.start()

      kv.resetStats()
      const batches = Math.ceil(size / 100)
      const t0 = performance.now()
      for (let i = 0; i < batches; i++) await pollFn()
      const elapsedMs = performance.now() - t0
      await gw.stop()

      results[`burst_${size}`] = {
        elapsedMs: Number(elapsedMs.toFixed(3)),
        batches,
        dispatched,
        kvSets: kv.stats.sets
      }
    } finally {
      globalThis.setInterval = origSetInterval
      globalThis.clearInterval = origClearInterval
      kv.close()
    }
  }
  return results
}

async function benchBlueBubblesEmptyReceipts(rootDir, counts) {
  const results = {}
  for (const count of counts) {
    const dir = mkdtempSync(join(rootDir, `receipts-${count}-`))
    const kv = createKvStore(dir)
    let webhookHandler = null
    const origFetch = globalThis.fetch
    const origSetInterval = globalThis.setInterval
    const origClearInterval = globalThis.clearInterval
    globalThis.setInterval = () => ({ unref() {} })
    globalThis.clearInterval = () => {}
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ data: [] }) })

    try {
      const { EventEmitter } = await import('node:events')
      const m = await loadModule('src/main/gateways/imessage.ts', {
        'node:http': {
          createServer: (handler) => {
            webhookHandler = handler
            const srv = new EventEmitter()
            srv.listen = (_p, _h, cb) => cb()
            srv.close = () => {}
            srv.closeIdleConnections = () => {}
            return srv
          }
        },
        '../config': { cfg: () => ({ gateways: { imessage: { backend: 'bluebubbles', webhookHost: '127.0.0.1', webhookPort: 0, webhookPath: '/hook' } } }) },
        '../env': { readEnvFile: () => ({ BLUEBUBBLES_PASSWORD: 'test' }) },
        '../db': { kvGet: k => kv.kvGet(k), kvSet: (k, v) => kv.kvSet(k, v) },
        './commands': { handleInbound: async () => {} },
        'better-sqlite3': { default: class {} }
      })
      const gw = m.createIMessage(() => {})
      await gw.start()

      kv.resetStats()
      const payloads = Array.from({ length: count }, (_, i) => Buffer.from(JSON.stringify({
        type: 'updated-message',
        data: { guid: `out-${i}`, isFromMe: true, dateDelivered: Date.now(), text: 'ok' }
      })))
      const t0 = performance.now()
      for (const buf of payloads) {
        const req = Object.assign(new EventEmitter(), { method: 'POST', url: '/hook?password=test' })
        webhookHandler(req, { writeHead() { return this }, end() {} })
        req.emit('data', buf)
        req.emit('end')
      }
      const elapsedMs = performance.now() - t0
      await gw.stop()

      results[`empty_receipts_${count}`] = {
        elapsedMs: Number(elapsedMs.toFixed(3)),
        kvGets: kv.stats.gets,
        kvSets: kv.stats.sets
      }
    } finally {
      globalThis.fetch = origFetch
      globalThis.setInterval = origSetInterval
      globalThis.clearInterval = origClearInterval
      kv.close()
    }
  }
  return results
}

async function startMockBbServer({ records, rttMs = 0 }) {
  let queryRequests = 0
  let infoRequests = 0
  const srv = createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const reply = () => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1')
        res.writeHead(200, { 'content-type': 'application/json' })
        if (u.pathname === '/api/v1/ping') return res.end(JSON.stringify({ status: 200, data: 'pong' }))
        if (u.pathname === '/api/v1/server/info') {
          infoRequests++
          return res.end(JSON.stringify({ data: { server_version: '1.9.7', private_api: true, helper_connected: true } }))
        }
        if (u.pathname === '/api/v1/webhook') return res.end(JSON.stringify({ data: [] }))
        if (u.pathname === '/api/v1/message/text') {
          return res.end(JSON.stringify({ data: { guid: `sent-${Date.now()}`, isFromMe: true, dateDelivered: Date.now() } }))
        }
        if (u.pathname === '/api/v1/message/query') {
          queryRequests++
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
          const after = Number(body.after ?? 0)
          const limit = Number(body.limit ?? 50)
          const offset = Number(body.offset ?? 0)
          const filtered = records.filter(r => r.dateCreated > after)
          const page = filtered.slice(offset, offset + limit)
          return res.end(JSON.stringify({ data: page }))
        }
        res.end(JSON.stringify({ data: [] }))
      }
      if (rttMs > 0) setTimeout(reply, rttMs)
      else reply()
    })
  })
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
  const port = srv.address().port
  return {
    url: `http://127.0.0.1:${port}`,
    get stats() { return { queryRequests, infoRequests } },
    resetStats() { queryRequests = 0; infoRequests = 0 },
    close: () => new Promise(resolve => { srv.closeAllConnections?.(); srv.close(resolve) })
  }
}

async function benchCatchUpAndNativeReply(rootDir) {
  const scenarios = [
    { name: 'catchup_100_localhost', msgCount: 100, rttMs: 0 },
    { name: 'catchup_500_localhost', msgCount: 500, rttMs: 0 },
    { name: 'catchup_500_50ms_rtt', msgCount: 500, rttMs: 50 },
    { name: 'catchup_2000_localhost_huge', msgCount: 2000, rttMs: 0 }
  ]
  const catchUpResults = {}

  for (const sc of scenarios) {
    const dir = mkdtempSync(join(rootDir, `${sc.name}-`))
    const envPath = join(dir, '.env')
    const kv = createKvStore(dir)
    const now = Date.now()
    const windowMs = 5 * 60_000
    // Spread messages evenly across the 5-minute window, 50% outgoing isFromMe, 50% inbound already seen
    const records = Array.from({ length: sc.msgCount }, (_, i) => {
      const ts = now - windowMs + Math.floor(((i + 1) / sc.msgCount) * windowMs)
      const isFromMe = i % 2 === 0
      return {
        guid: `msg-${i}`,
        isFromMe,
        text: `message ${i}`,
        dateCreated: ts,
        handle: { address: OWNER },
        chats: [{ guid: BB_CHAT }],
        chatGuid: BB_CHAT,
        attachments: []
      }
    })
    kv.kvSet('imessage:bb:lastTs', now)
    kv.kvSet('imessage:bb:seen', records.filter(r => !r.isFromMe).slice(-500).map(r => r.guid))

    const mockBb = await startMockBbServer({ records, rttMs: sc.rttMs })
    writeFileSync(envPath, `BLUEBUBBLES_SERVER_URL=${mockBb.url}\nBLUEBUBBLES_PASSWORD=secret-pass\nOTHER_KEY=1\n`)

    let envReads = 0
    const realReadEnvFile = () => {
      envReads++
      if (!existsSync(envPath)) return {}
      return parseDotenv(readFileSync(envPath, 'utf8'))
    }

    let catchUpFn = null
    const origSetInterval = globalThis.setInterval
    const origClearInterval = globalThis.clearInterval
    globalThis.setInterval = (fn) => { catchUpFn = fn; return { unref() {} } }
    globalThis.clearInterval = () => {}

    try {
      const m = await loadModule('src/main/gateways/imessage.ts', {
        '../config': { cfg: () => ({ gateways: { imessage: { backend: 'bluebubbles', webhookHost: '127.0.0.1', webhookPort: 0, webhookPath: '/hook' } } }) },
        '../env': { readEnvFile: realReadEnvFile },
        '../db': { IMESSAGE_OUTBOX: 'imessage:outbox', kvGet: k => kv.kvGet(k), kvSet: (k, v) => kv.kvSet(k, v) },
        './commands': { handleInbound: async () => {} },
        'better-sqlite3': { default: class {} }
      })
      const gw = m.createIMessage(() => {})
      const startupDone = kv.waitForGet('imessage:outbox')
      await gw.start()
      await startupDone

      // Measure steady-state tick
      kv.resetStats()
      mockBb.resetStats()
      envReads = 0
      const tickDone = kv.waitForGet('imessage:outbox')
      const t0 = performance.now()
      catchUpFn()
      await tickDone
      const elapsedMs = performance.now() - t0
      await gw.stop()

      catchUpResults[sc.name] = {
        elapsedMs: Number(elapsedMs.toFixed(2)),
        pages: mockBb.stats.queryRequests,
        kvSets: kv.stats.sets,
        envReads
      }
    } finally {
      globalThis.setInterval = origSetInterval
      globalThis.clearInterval = origClearInterval
      await mockBb.close()
      kv.close()
    }
  }

  // nativeReply benchmark: 10 threaded replies at 50ms RTT and 200ms RTT
  const nativeReplyResults = {}
  for (const rttMs of [50, 200]) {
    const dir = mkdtempSync(join(rootDir, `reply-${rttMs}-`))
    const envPath = join(dir, '.env')
    const kv = createKvStore(dir)
    const mockBb = await startMockBbServer({ records: [], rttMs })
    writeFileSync(envPath, `BLUEBUBBLES_SERVER_URL=${mockBb.url}\nBLUEBUBBLES_PASSWORD=secret-pass\n`)
    let envReads = 0
    const realReadEnvFile = () => {
      envReads++
      return parseDotenv(readFileSync(envPath, 'utf8'))
    }
    const origSetInterval = globalThis.setInterval
    const origClearInterval = globalThis.clearInterval
    globalThis.setInterval = () => ({ unref() {} })
    globalThis.clearInterval = () => {}
    try {
      const m = await loadModule('src/main/gateways/imessage.ts', {
        '../config': { cfg: () => ({ gateways: { imessage: { backend: 'bluebubbles', webhookHost: '127.0.0.1', webhookPort: 0, webhookPath: '/hook' } } }) },
        '../env': { readEnvFile: realReadEnvFile },
        '../db': { kvGet: k => kv.kvGet(k), kvSet: (k, v) => kv.kvSet(k, v) },
        './commands': { handleInbound: async () => {} },
        'better-sqlite3': { default: class {} }
      })
      const gw = m.createIMessage(() => {})
      await gw.start()
      mockBb.resetStats()
      envReads = 0
      const target = `${BB_CHAT}#reply:parent-guid-123`
      const t0 = performance.now()
      for (let i = 0; i < 10; i++) {
        await gw.replies(target).reply(`reply ${i}`)
      }
      const elapsedMs = performance.now() - t0
      await gw.stop()
      nativeReplyResults[`native_reply_10_${rttMs}ms_rtt`] = {
        elapsedMs: Number(elapsedMs.toFixed(2)),
        serverInfoCalls: mockBb.stats.infoRequests,
        envReads
      }
    } finally {
      globalThis.setInterval = origSetInterval
      globalThis.clearInterval = origClearInterval
      await mockBb.close()
      kv.close()
    }
  }

  return { catchUpResults, nativeReplyResults }
}

const rootDir = mkdtempSync(join(tmpdir(), 'imessage-bench-'))
try {
  const trailing100k = await benchPollTrailing(rootDir, 100_000, [100, 1_000, 10_000, 50_000])
  const trailing500k = await benchPollTrailing(rootDir, 500_000, [100_000])
  const burst = await benchPollBurst(rootDir, [100, 1_000, 5_000])
  const receipts = await benchBlueBubblesEmptyReceipts(rootDir, [500, 5_000])
  const { catchUpResults, nativeReplyResults } = await benchCatchUpAndNativeReply(rootDir)

  console.log(JSON.stringify({
    trailing: { ...trailing100k, ...trailing500k },
    burst,
    receipts,
    catchUp: catchUpResults,
    nativeReply: nativeReplyResults
  }, null, 2))
} finally {
  rmSync(rootDir, { recursive: true, force: true })
}
