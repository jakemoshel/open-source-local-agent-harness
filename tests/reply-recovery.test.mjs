process.env.JARVIS_OWNER_PHONE ??= '+15551234567'
process.env.JARVIS_OWNER_SLACK ??= 'U0123ABCD'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadModule, tick } from './load-module.mjs'

const key = 'imessage:any;-;+15551234567'
const target = key.slice('imessage:'.length)

async function fixture(t, transport = () => ({})) {
  const data = mkdtempSync(join(tmpdir(), 'jarvis-reply-test-'))
  t.after(() => rmSync(data, { recursive: true, force: true }))
  const paths = { data, db: join(data, 'runs.db') }
  const open = async () => {
    const api = await loadModule('src/main/db.ts', { './paths': { paths } })
    api.openDb()
    return api
  }
  const db = await open()
  t.after(() => db.getDb().close())
  const cfg = () => ({ gateways: { idleResetMinutes: 0, messageBatchMs: 0, slack: { enabled: true },
    imessage: { enabled: true, backend: 'bluebubbles', webhookHost: '127.0.0.1', webhookPort: 0, webhookPath: '/test' } } })
  const output = [], starts = []
  let handledRun, steered = false
  function add(id, result = 'Staged answer', status = 'succeeded', opts = {}) {
    const now = Date.now() - 10
    return db.insertRun({
      id, result, status, title: id, provider: 'codex', model: null, trigger: 'imessage', triggerRef: null,
      conversationKey: key, cwd: data, prompt: 'do the work', sessionId: null, parentRunId: null,
      error: null, usage: null, createdAt: now, startedAt: now, finishedAt: now, ...opts
    }, undefined, opts.trigger === 'ui' ? undefined : target, [`in-${id}`])
  }
  const inspect = id => db.getDb().prepare('SELECT state, text_hash, bubble_count, noted FROM reply_delivery WHERE run_id = ?').get(id)
  const commands = await loadModule('src/main/gateways/commands.ts', {
    '../db': db, '../config': { cfg }, '../paths': { paths },
    '../accountability': { handleAccountabilityCommand: () => null },
    '../runs': { cancelRun() {}, sendMessage: async input => {
      starts.push(input)
      if (!steered) handledRun = add('live')
      return { run: handledRun, steered }
    }, waitForRun: async () => handledRun },
    '../updater': { applyUpdate() {} },
    '../model-commands': { chatModel: () => null, parseModelCommand: () => null, applyModelCommand() {}, runModelCommand() {}, splitModelPrefix: async () => null },
    '../chat-terminal': { parseTerminalCommand: () => null, runTerminalCommand() {} },
    '../provider-login': { normalizeLoginCode: () => null, waitingForClaudeCode: () => false, cancelLogin() {}, loginInstructions() {}, loginListening() {}, loginResultText() {}, startLogin() {}, submitLoginCode() {} },
    '../mcp-login': { cancelMcpLogins() {}, looksLikeOAuthCallback: () => false, mcpLoginText() {}, startMcpLogin() {}, submitMcpCallback() {} },
    '../codex-resets': { viewResets() {}, redeemCodexReset() {} },
    '../code-cli': { hasCodeCliSession: () => false, isCodeCliRunning: () => false, startCodeCli() {}, stopCodeCli() {} }
  })
  const replies = (gw, to) => ({
    reply: async (text, key, _literal, _accepted, id) => output.push({ gw, to, text, key, id }),
    replyFile: async (path, _name, key) => output.push({ gw, to, file: readFileSync(path, 'utf8'), key }),
    ...transport(gw, to)
  })
  const recovery = await loadModule('src/main/recovery.ts', {
    './db': db, './config': { files: { config: { get value() { return cfg() } } } },
    './gateways/commands': commands, './gateways': { deliver: async (gw, to, text) => output.push({ gw, to, text }), gatewayReplies: replies },
    './faults': { recordFault: ({ error }) => { throw error } },
    './runs': { startRun() {}, waitForRun() {} }
  })
  return { open, db, add, inspect, cfg, commands, replies, output, starts, recovery, steer() { steered = true } }
}

test('boot recovers only the owned result, keeps exact Slack target, and uses normal file rendering', async t => {
  const f = await fixture(t)
  f.add('cancelled', 'private', 'cancelled')
  f.add('quiet', 'NO_DIGEST')
  f.add('staged')
  const long = 'x'.repeat(2600)
  f.add('long', long)
  f.add('ui', 'not for a gateway', 'succeeded', { trigger: 'ui' })
  f.add('slack', 'channel reply', 'succeeded', { trigger: 'slack', conversationKey: 'slack:C1:123.456' })
  f.db.getDb().prepare("UPDATE reply_delivery SET target = 'C1' WHERE run_id = 'slack'").run()
  f.add('uncertain', 'never replay this')
  f.db.replyTransition('uncertain', 'pending', 'sending')
  f.add('too-old', 'not current', 'succeeded', { finishedAt: Date.now() - 3601_000 })
  const reopened = await f.open()
  const snapshot = reopened.interruptedReplies()
  t.after(() => reopened.getDb().close())
  await f.recovery.recoverFinishedReplies(snapshot)
  const count = f.output.length
  await f.recovery.recoverFinishedReplies(snapshot)
  assert.equal(f.output.length, count)
  assert.equal(f.inspect('cancelled').state, 'not_applicable')
  assert.equal(f.inspect('quiet').state, 'not_applicable')
  assert.equal(f.inspect('staged').state, 'sent')
  assert.match(f.inspect('long').text_hash, /^[a-f0-9]{64}$/)
  assert.equal(f.inspect('long').bubble_count, 1)
  assert.ok(f.output.some(o => o.key === key && o.file === long))
  assert.ok(f.output.some(o => o.gw === 'slack' && o.to === 'C1' && o.text === 'channel reply'))
  assert.deepEqual(f.output.filter(o => o.id === 'staged').map(o => o.text), ['Staged answer'])
  assert.equal(f.inspect('uncertain').state, 'uncertain')
  assert.equal(f.output.filter(o => o.text?.includes('may have sent')).length, 1)
  assert.ok(!f.output.some(o => o.text === 'never replay this' || o.text === 'not current' || o.text === 'not for a gateway'))
})

test('gateway admission honors durable inbound receipts and steered turns do not acquire a second reply', async t => {
  const f = await fixture(t)
  f.add('already-finished')
  const send = messageId => f.commands.handleInbound({
    key, messageId, text: 'finish the work', trigger: 'imessage', triggerRef: messageId,
    ownedReplyTarget: target, ...f.replies('imessage', target)
  })
  await send('in-already-finished')
  assert.deepEqual(f.starts, [])
  await send('in-live')
  assert.equal(f.starts[0].ownedReplyTarget, target)
  assert.deepEqual(f.starts[0].ownedInboundIds, ['in-live'])
  f.steer()
  await send('in-steer')
  await send('in-steer')
  assert.equal(f.starts.length, 2)
  assert.equal(f.output.length, 1)
  assert.equal(f.output[0].id, 'live')
  assert.equal(f.db.interruptedReplies().length, 1, 'only the earlier finished run is still pending')
})

test('BlueBubbles never replays a partial final reply and ages out one queued reply with one notice', async t => {
  const f = await fixture(t)
  const { createIMessage } = await loadModule('src/main/gateways/imessage.ts', {
    '../db': f.db, '../config': { cfg: f.cfg },
    '../env': { readEnvFile: () => ({ BLUEBUBBLES_PASSWORD: 'test-only' }) },
    './commands': { handleInbound() {} }
  })
  const gw = createIMessage(() => {})
  t.after(() => gw.stop())
  const sent = []
  let mode = 'partial'
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = new URL(url).pathname
    if (path !== '/api/v1/message/text') return { ok: true, json: async () => ({ data: [] }) }
    const { message } = JSON.parse(init.body)
    sent.push(message)
    if (mode === 'partial' && sent.length === 2) return { ok: false, status: 503 }
    if (mode === 'offline') throw new TypeError('connection refused', { cause: { code: 'ECONNREFUSED' } })
    return { ok: true, json: async () => ({ data: {} }) }
  })
  const partial = f.add('partial', 'first\n\nsecond')
  await f.commands.deliverRunReply(partial, key, gw.replies(target), true)
  assert.deepEqual(sent, ['first', 'second'])
  assert.equal(f.inspect('partial').state, 'uncertain')
  assert.equal(f.inspect('partial').bubble_count, 2)
  assert.equal(f.db.kvGet(f.db.IMESSAGE_OUTBOX), null)

  mode = 'offline'
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const queued = f.add('queued', 'queued reply text')
  const sending = f.commands.deliverRunReply(queued, key, gw.replies(target), true)
  for (const delay of [2000, 10000, 30000, 60000]) {
    await tick()
    t.mock.timers.tick(delay)
  }
  await sending
  t.mock.timers.reset()
  assert.equal(f.inspect('queued').state, 'queued')
  const outbox = f.db.kvGet(f.db.IMESSAGE_OUTBOX)
  assert.equal(outbox[0].runId, 'queued')
  outbox[0].at -= 7 * 3600_000
  f.db.kvSet(f.db.IMESSAGE_OUTBOX, outbox)
  f.db.kvSet('imessage:bb:lastTs', Date.now())

  mode = 'online'
  sent.length = 0
  await gw.start()
  await tick()
  assert.equal(f.inspect('queued').state, 'not_applicable')
  assert.equal(f.db.kvGet(f.db.IMESSAGE_OUTBOX), null)
  assert.equal(sent.length, 1)
  assert.match(sent[0], /expired before delivery/)
  await gw.stop()
  await gw.start()
  await tick()
  assert.equal(sent.length, 1)
})
