process.env.JARVIS_OWNER_PHONE ??= '+15551234567'
process.env.JARVIS_OWNER_SLACK ??= 'U0123ABCD'
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule, deferred } from './load-module.mjs'

test('accepted BlueBubbles sends persist receipt tracking instead of claiming delivery', async () => {
  const kv = new Map(), original = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ data: { guid: 'outbound', isFromMe: true, isSent: true, dateDelivered: 0 } }) })
  try {
    const m = await loadModule('src/main/gateways/imessage.ts', {
      '../config': { cfg: () => ({ gateways: { imessage: { backend: 'bluebubbles' } } }) },
      '../env': { readEnvFile: () => ({ BLUEBUBBLES_PASSWORD: 'test' }) },
      '../db': { kvGet: k => kv.get(k), kvSet: (k,v) => kv.set(k,v) },
      './commands': { handleInbound() {} }, 'better-sqlite3': { default: class {} }
    })
    const gw = m.createIMessage(() => {})
    await gw.send('any;-;+15551234567', 'private text')
    assert.equal(kv.get('imessage:pendingReceipts')?.[0]?.guid, 'outbound')
    assert.ok(!JSON.stringify(kv.get('imessage:pendingReceipts')).includes('private text'))
    assert.match(gw.status.detail, /awaiting delivery receipt/)
  } finally { globalThis.fetch = original }
})

test('receipt reconciliation distinguishes accepted, failed and delivered without resending', async () => {
  const m = await loadModule('src/main/gateways/imessage.ts', {
    '../config': { cfg: () => ({}) }, '../env': { readEnvFile: () => ({}) },
    '../db': { kvGet() {}, kvSet() {} }, './commands': { handleInbound() {} }, 'better-sqlite3': { default: class {} }
  })
  const pending = [{ guid: 'a', at: 1 }]
  assert.deepEqual(m.reconcileReceipts(pending, { guid: 'a', isFromMe: true, isSent: true, dateDelivered: 0 }), pending)
  assert.deepEqual(m.reconcileReceipts(pending, { guid: 'a', isFromMe: true, error: 7 }), [{ guid: 'a', at: 1, error: 7 }])
  assert.deepEqual(m.reconcileReceipts(pending, { guid: 'a', isFromMe: true, dateDelivered: 5 }), [])
  assert.deepEqual(m.reconcileReceipts(pending, { guid: 'b', isFromMe: true, dateDelivered: 5 }), pending)
  assert.deepEqual(m.reconcileReceipts(pending, { guid: 'a', isFromMe: false, dateDelivered: 5 }), pending)
})

test('reset boundary survives repeated context builds and excludes old turns', async () => {
  const kv = new Map(); let now = 200
  const old = Date.now; Date.now = () => now
  try {
    const c = await loadModule('src/main/context.ts', {
      './config': { cfg: () => ({ memory: { recap: { enabled: true, maxTurns: 10, maxChars: 4000 } } }) },
      './db': { kvGet: k => kv.get(k), kvSet: (k,v) => kv.set(k,v), listRuns: () => [{ id: 'old', prompt: 'old secret task', createdAt: 100, status: 'succeeded' }], listEvents() {}, getDb() {} }
    })
    c.markExplicitReset('chat')
    assert.equal(c.compactionRecap('chat'), '')
    now = 300
    assert.equal(c.compactionRecap('chat'), '')
    // A flag left by an older build is consumed once and becomes a boundary instead of blocking recaps forever.
    kv.set('norecap:legacy', true)
    assert.equal(c.compactionRecap('legacy'), '')
    assert.equal(kv.get('norecap:legacy'), null)
    assert.equal(kv.get('resetAt:legacy'), 300)
  } finally { Date.now = old }
})

test('BlueBubbles sends separate bubbles, canonicalizes stale direct GUIDs and never retries ambiguous failures', async () => {
  const requests = []; let fail = false, refused = false
  const original = globalThis.fetch
  globalThis.fetch = async (url, opts) => {
    requests.push({ url, body: opts.body && JSON.parse(opts.body) })
    if (refused) throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) })
    if (fail) throw new TypeError('fetch failed after submitting')
    return { ok: true, json: async () => ({}) }
  }
  try {
    const m = await loadModule('src/main/gateways/imessage.ts', {
      '../config': { cfg: () => ({ gateways: { imessage: { backend: 'bluebubbles' } } }) },
      '../env': { readEnvFile: () => ({ BLUEBUBBLES_PASSWORD: 'test' }) },
      '../db': { kvGet: () => null, kvSet() {} },
      './commands': { handleInbound() {} },
      'better-sqlite3': { default: class {} }
    })
    const gw = m.createIMessage(() => {})
    await gw.send('iMessage;-;+15551234567', 'one\n\ntwo\n\nthree')
    assert.equal(requests.length, 3)
    assert.ok(requests.every(r => r.body.chatGuid === 'any;-;+15551234567'))
    assert.deepEqual(requests.map(r => r.body.message), ['one', 'two', 'three'])
    fail = true
    await assert.rejects(gw.send('any;-;+15551234567', 'test'), e => e.noRetry === true)
    // Nothing reached a server that refused the connection, so the reply stays retryable.
    refused = true
    await assert.rejects(gw.send('any;-;+15551234567', 'test'), e => !e.noRetry)
  } finally { globalThis.fetch = original }
})

test('NEW alone opens a new thread without a model; NEW with a prompt cancels the old run and runs in the new thread', async () => {
  const calls = []; const replies = []; const kv = new Map()
  const m = await loadModule('src/main/gateways/commands.ts', {
    '../accountability': { handleAccountabilityCommand: () => null },
    '../updater': { applyUpdate() {} },
    '../config': { cfg: () => ({ gateways: { idleResetMinutes: 0 } }) },
    '../db': { recordReplyLatency() {}, listRuns: ({conversationKey, status}) => status === 'running' && conversationKey === 'imessage:any;-;+15551234567' ? [{id:'old'}] : [], getConversation() {}, deleteConversation: k => calls.push(['delete', k]), kvGet: k => kv.get(k) ?? null, kvSet: (k, v) => kv.set(k, v) },
    './approvals': { rememberChat() {}, answerApproval() {} },
    '../provider-login': { waitingForClaudeCode: () => false, normalizeLoginCode() {}, cancelLogin() {}, loginInstructions() {}, loginListening() {}, loginResultText() {}, startLogin() {}, submitLoginCode() {} },
    '../model-commands': { parseModelCommand: () => null, splitModelPrefix: async () => null, applyModelCommand: async () => ({}), runModelCommand: async () => '', chatModel: () => null, copyChatModel: (from, to) => calls.push(['copy', from, to]) },
    '../runs': { cancelRun: id => calls.push(['cancel', id]), sendMessage: async input => { calls.push(['send', input.prompt, input.conversationKey]); return {run:{id:'next'},steered:false} }, waitForRun: async () => ({status:'succeeded',result:'done'}) }
  })
  const chat = 'imessage:any;-;+15551234567'
  const inbound = text => ({key:chat,text,trigger:'imessage',triggerRef:'guid',reply:async text => replies.push(text)})
  await m.handleInbound(inbound('NEW'))
  assert.deepEqual(calls.map(c => c[0]), ['cancel'], 'NEW must not copy the old model override')
  assert.deepEqual(replies, ["Fresh chat. What's up?"])
  const first = m.currentThread(chat)
  assert.match(first, /^imessage:any;-;\+15551234567#[a-z0-9]+$/, 'the chat moved to a new thread')
  await m.handleInbound(inbound('hello'))
  assert.deepEqual(calls.at(-1), ['send', 'hello', first], 'later messages stay in the new thread')
  calls.length = 0
  const clock = Date.now
  Date.now = () => 123456
  try {
    const rapid = m.startNewThread(first)
    assert.notEqual(m.startNewThread(rapid), rapid, 'two NEW commands in the same millisecond must be distinct')
  } finally { Date.now = clock }
  await m.handleInbound(inbound('NEW next task'))
  const second = m.currentThread(chat)
  assert.notEqual(second, first)
  assert.deepEqual(calls.at(-1), ['send', 'next task', second])
  assert.ok(!calls.some(c => c[0] === 'delete'), 'old threads keep their session')
  assert.equal(replies.at(-1), 'done')
  assert.equal(m.chatOfThread(second), chat)
})

test('autocapitalized New/Stop are commands; lowercase stays a message; idle conversations restart with a recap', async () => {
  const calls = []; const replies = []
  let lastRun = { finishedAt: Date.now() - 3 * 3_600_000 }
  const m = await loadModule('src/main/gateways/commands.ts', {
    '../accountability': { handleAccountabilityCommand: () => null },
    '../updater': { applyUpdate() {} },
    '../config': { cfg: () => ({ gateways: { idleResetMinutes: 120 } }) },
    '../db': { recordReplyLatency() {}, listRuns: ({ status }) => status ? [] : [lastRun], getConversation: () => ({ sessionId: 's1' }), deleteConversation: k => calls.push(['delete', k]), kvGet: () => null, kvSet() {} },
    '../model-commands': { parseModelCommand: () => null, splitModelPrefix: async () => null, applyModelCommand: async () => ({}), runModelCommand: async () => '', chatModel: () => null, copyChatModel: () => calls.push(['copy']) },
    './approvals': { rememberChat() {}, answerApproval() {} },
    '../provider-login': { waitingForClaudeCode: () => false, normalizeLoginCode() {}, cancelLogin() {}, loginInstructions() {}, loginListening() {}, loginResultText() {}, startLogin() {}, submitLoginCode() {} },
    '../runs': { cancelRun: id => calls.push(['cancel', id]), sendMessage: async input => { calls.push(['send', input.prompt]); return { run: { id: 'next' }, steered: false } }, waitForRun: async () => ({ status: 'succeeded', result: 'done' }) }
  })
  const inbound = text => ({ key: 'imessage:any;-;+15551234567', text, trigger: 'imessage', triggerRef: 'guid', reply: async text => replies.push(text) })
  await m.handleInbound(inbound('New'))
  assert.deepEqual(calls, [], 'New must not copy the old model override')
  assert.equal(replies.at(-1), "Fresh chat. What's up?")
  await m.handleInbound(inbound('Stop'))
  assert.equal(replies.at(-1), 'Stopped.', 'STOP also closes a saved warm conversation')
  calls.length = 0
  // Three hours idle: a new thread opens (recap carried over) before the message is sent.
  await m.handleInbound(inbound('new idea for the deck'))
  assert.deepEqual(calls, [['send', 'new idea for the deck']], 'idle opens a new thread without copying its model override')
  assert.ok(!replies.some(r => r.startsWith('New session:')))
  assert.equal(replies.at(-1), 'done')
  calls.length = 0
  lastRun = { finishedAt: Date.now() - 60_000 }
  await m.handleInbound(inbound('stop'))
  assert.deepEqual(calls, [['send', 'stop']])
})

test('the chat sidebar groups by date or by source, with background threads folded', async () => {
  const { renderToStaticMarkup } = await import('react-dom/server')
  const React = await import('react')
  const chats = ['ui','imessage','slack','schedule','imported','agent'].map(source => ({key:source,title:`${source} chat`,source,turns:1,lastStatus:'succeeded',updatedAt:Date.now()}))
  chats.push({key:'live',title:'live chat',source:'imessage',turns:2,lastStatus:'running',updatedAt:Date.now()})
  const original = { window: globalThis.window, localStorage: globalThis.localStorage }
  const saved = new Map()
  globalThis.window = {ea:{}, addEventListener() {}, removeEventListener() {}}
  globalThis.localStorage = { getItem: k => saved.get(k) ?? null, setItem: (k, v) => saved.set(k, v) }
  try {
    const { Chat } = await loadModule('src/renderer/src/pages/Chat.tsx', {
      'react-router-dom': { useNavigate: () => () => {}, useParams: () => ({}), Link: ({children,...props}) => React.createElement('a', props, children) },
      '@/lib/api': { ea: {}, useOp: op => ({data:op === 'conversations_list' ? chats : null}), useBus() {}, call() {} },
      '@/components/toast': { useAction: () => () => {}, useToast: () => () => {} }
    })
    let html = renderToStaticMarkup(React.createElement(Chat))
    assert.ok(html.includes('aria-label="Running"') && html.includes('aria-label="Today"'), 'date grouping is the default, running chats on top')
    for (const chat of chats) assert.ok(html.includes(chat.title), chat.title)
    saved.set('chat.sidebar.groupBy', '"source"')
    html = renderToStaticMarkup(React.createElement(Chat))
    for (const label of ['Running','App','iMessage','Slack','Schedules','Imported','Agent']) assert.ok(html.includes(`aria-label="${label}"`), label)
    for (const title of ['ui chat','imessage chat','slack chat','schedule chat','live chat']) assert.ok(html.includes(title), title)
    for (const title of ['imported chat','agent chat']) assert.ok(!html.includes(title), `${title} starts folded`)
  } finally { Object.assign(globalThis, original) }
})

test('transcript search returns persisted channel and routing metadata', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const sql = new DatabaseSync(':memory:')
  class Adapter {
    constructor() { return sql }
  }
  sql.pragma = (pragma, options) => options?.simple
    ? Object.values(sql.prepare(`PRAGMA ${pragma}`).get())[0]
    : sql.exec(`PRAGMA ${pragma}`)
  sql.transaction = (fn) => () => {
    sql.exec('BEGIN')
    try { fn(); sql.exec('COMMIT') } catch (err) { sql.exec('ROLLBACK'); throw err }
  }
  const db = await loadModule('src/main/db.ts', {
    'better-sqlite3': { default: Adapter },
    './paths': { paths: {db:':memory:'} },
    './bus': { bus: {emit() {}} }
  })
  try {
    db.openDb()
    db.insertRun({id:'sms',title:'Test',provider:'codex',model:null,status:'succeeded',trigger:'imessage',triggerRef:'any;-;+1555:message-guid',conversationKey:'imessage:any;-;+1555',cwd:'/tmp',prompt:'find this',sessionId:null,parentRunId:null,result:'done',error:null,usage:null,createdAt:100,startedAt:100,finishedAt:101})
    db.appendEvent('sms','user',{text:'searchable message'})
    const [hit] = db.searchTranscripts('searchable')
    assert.equal(hit.source,'imessage')
    assert.equal(hit.conversationKey,'imessage:any;-;+1555')
    assert.equal(hit.triggerRef,'any;-;+1555:message-guid')
    assert.match(hit.snippet,/searchable/)
    const base = db.getRun('sms')
    for (let i = 0; i < 25; i++) {
      const id = `prep-${i}`
      db.insertRun({ ...base, id, title: '↳ Prepare · Test', trigger: 'agent', parentRunId: 'sms', conversationKey: null })
      db.appendEvent(id, 'user', { text: 'searchable copied memory and instructions' })
      db.appendEvent(id, 'text', { text: 'searchable synthetic context brief' })
    }
    db.insertRun({ ...base, id: 'research', title: 'Delegated research', trigger: 'agent', parentRunId: 'sms', conversationKey: null })
    db.appendEvent('research', 'text', { text: 'searchable useful delegated research' })
    const hits = db.searchTranscripts('searchable', 100)
    assert.deepEqual(new Set(hits.map(h => h.runId)), new Set(['sms', 'research']), 'generated preparation must not crowd out the original conversations or ordinary research')
  } finally { sql.close() }
})

test('one conversation per 1:1 chat whatever service prefix or handle format BlueBubbles reports', async () => {
  const m = await loadModule('src/main/gateways/imessage.ts', {
    '../config': { cfg: () => ({ gateways: { imessage: { backend: 'bluebubbles' } } }) },
    '../env': { readEnvFile: () => ({}) }, '../db': { kvGet: () => null, kvSet() {} },
    './commands': { handleInbound() {} }, 'better-sqlite3': { default: class {} }
  })
  const forms = ['iMessage;-;+15551234567', 'SMS;-;+1 (555) 123-4567', 'any;-;15551234567', 'iMessage;-;5551234567']
  assert.deepEqual(new Set(forms.map((c) => m.canonicalChat(c, '+15551234567'))), new Set(['any;-;+15551234567']))
  assert.equal(m.canonicalChat('iMessage;-;Alex@Example.com', ''), 'any;-;alex@example.com')
  assert.equal(m.canonicalChat('iMessage;+;chat123', '+15551234567'), 'iMessage;+;chat123')
  assert.equal(m.canonicalChat('', '+1 555 123 4567'), 'any;-;+15551234567')
})

test('agent Markdown is sent as plain text on iMessage and as mrkdwn on Slack; Slack input is decoded', async () => {
  const t = await loadModule('src/main/gateways/types.ts')
  const md = '## Plan\n**Bold** [docs](https://x.com) `x`\n- item\n```\n**kept** <3\n```'
  assert.equal(t.plainText(md), 'Plan\nBold docs (https://x.com) x\n• item\n**kept** <3')
  assert.equal(t.slackText(md + '\nA & B'), '*Plan*\n*Bold* <https://x.com|docs> `x`\n• item\n```\n**kept** <3\n```\nA &amp; B')
  assert.equal(t.slackIncoming('<https://a.com/?x=1&amp;y|a.com> &lt;b&gt; <mailto:j@x.com|j@x.com>'), 'https://a.com/?x=1&y <b> j@x.com')
})

test('catch-up drains timestamp ties and live webhooks cannot skip missed messages', async () => {
  const { EventEmitter } = await import('node:events')
  const { deferred, tick } = await import('./load-module.mjs')
  const pending = deferred(), queried = deferred()
  const cursor = Date.now() - 1000
  const kv = new Map([['imessage:bb:lastTs', cursor]])
  const handled = [], queries = []
  let webhook, gw
  const original = globalThis.fetch
  const record = (id, at) => ({ guid: id, text: id, dateCreated: at, handle: { address: '+15551234567' }, chatGuid: 'any;-;+15551234567' })
  const records = Array.from({ length: 260 }, (_, i) => record(`missed-${i}`, cursor))
  records.push(record('tail', cursor + 100))
  globalThis.fetch = async (url, opts) => {
    let data = []
    if (url.includes('/message/query')) {
      const body = JSON.parse(opts.body)
      queries.push(body)
      if (queries.length === 1) { queried.resolve(); await pending.promise }
      data = records.slice(body.offset, body.offset + body.limit)
    }
    return { ok: true, json: async () => ({ data }) }
  }
  try {
    const m = await loadModule('src/main/gateways/imessage.ts', {
      'node:http': { createServer: handler => {
        webhook = handler
        const server = new EventEmitter()
        server.listen = (port, host, cb) => cb()
        server.close = () => {}
        server.closeIdleConnections = () => {}
        return server
      } },
      '../config': { cfg: () => ({ gateways: { imessage: { backend: 'bluebubbles', webhookPath: '/hook', webhookPort: 1234, webhookHost: '127.0.0.1' } } }) },
      '../env': { readEnvFile: () => ({ BLUEBUBBLES_PASSWORD: 'test' }) },
      '../db': { kvGet: key => kv.get(key) ?? null, kvSet: (key, value) => kv.set(key, value) },
      './commands': { handleInbound: async msg => { handled.push(msg.text) } },
      'better-sqlite3': { default: class {} }
    })
    gw = m.createIMessage(() => {})
    await gw.start()
    await queried.promise
    const req = new EventEmitter()
    Object.assign(req, { method: 'POST', url: '/hook?password=test' })
    const res = { writeHead() { return this }, end() {} }
    webhook(req, res)
    req.emit('data', Buffer.from(JSON.stringify({ type: 'new-message', data: record('live', cursor + 500) })))
    req.emit('end')
    assert.equal(kv.get('imessage:bb:lastTs'), cursor, 'webhook must not jump ahead of catch-up')
    pending.resolve()
    for (let i = 0; i < 100 && kv.get('imessage:bb:lastTs') === cursor; i++) await tick()
    assert.deepEqual(queries.map(q => q.offset), [0, 250])
    assert.equal(queries[0].after, cursor - 5 * 60_000 - 1, 'catch-up overlaps the cursor for late-delivered texts')
    assert.equal(handled.length, 262)
    assert.equal(new Set(handled).size, 262)
    assert.equal(kv.get('imessage:bb:lastTs'), cursor + 100)
    await gw.stop()
    await gw.start()
    for (let i = 0; i < 10; i++) await tick()
    assert.equal(handled.length, 262, 'persisted GUIDs prevent a second reply after restart')
  } finally {
    pending.resolve()
    if (gw) await gw.stop()
    globalThis.fetch = original
  }
})

test('NEW opens the returned empty thread; a late response cannot navigate away from another chat', async () => {
  for (const moved of [false, true]) {
    const React = await import('react')
    const navigated = [], refs = [], response = deferred()
    const { Chat } = await loadModule('src/renderer/src/pages/Chat.tsx', {
      react: { ...React.default, useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}], useRef: initial => { const ref = { current: initial }; refs.push(ref); return ref }, useEffect() {} },
      'react-router-dom': { useNavigate: () => path => navigated.push(path), useParams: () => ({ key: 'ui:old' }), Link: () => null },
      '@/lib/api': { ea: {}, useOp: () => ({ data: null }), useBus() {}, call: () => response.promise },
      '@/components/toast': { useAction: () => fn => fn(), useToast: () => () => {} }
    })
    const findComposer = node => {
      if (!node || typeof node !== 'object') return null
      if (node.props?.onSend) return node
      for (const child of [node.props?.children].flat()) { const found = findComposer(child); if (found) return found }
      return null
    }
    const composer = findComposer(Chat())
    assert.ok(composer)
    const sent = composer.props.onSend('NEW')
    if (moved) refs.find(ref => ref.current === 'ui:old').current = 'ui:other'
    response.resolve({ run: null, steered: false, notice: 'New chat started.', conversationKey: 'ui:new' })
    assert.equal(await sent, true)
    assert.deepEqual(navigated, moved ? [] : ['/chat/ui%3Anew'])
  }
})

for (const admitted of [false, true]) {
test(`an inbound failure only retries before admission: admitted=${admitted}`, async t => {
  const { EventEmitter } = await import('node:events')
  const { tick } = await import('./load-module.mjs')
  const first = deferred(), second = deferred(), kv = new Map()
  const original = globalThis.fetch
  let webhook, calls = 0, gw
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ data: [] }) })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const m = await loadModule('src/main/gateways/imessage.ts', {
      'node:http': { createServer: handler => {
        webhook = handler
        const server = new EventEmitter()
        server.listen = (_port, _host, cb) => cb()
        server.close = () => {}
        server.closeIdleConnections = () => {}
        return server
      } },
      '../config': { cfg: () => ({ gateways: { imessage: { backend: 'bluebubbles', webhookPath: '/hook', webhookPort: 1234, webhookHost: '127.0.0.1' } } }) },
      '../env': { readEnvFile: () => ({ BLUEBUBBLES_PASSWORD: 'test' }) },
      '../db': { kvGet: key => kv.get(key) ?? null, kvSet: (key, value) => kv.set(key, value) },
      './commands': { handleInbound: msg => { calls++; if (admitted) msg.onAdmit(); return calls === 1 ? first.promise : second.promise } },
      'better-sqlite3': { default: class {} }
    })
    gw = m.createIMessage(() => {})
    await gw.start()
    const deliver = () => {
      const req = Object.assign(new EventEmitter(), { method: 'POST', url: '/hook?password=test' })
      webhook(req, { writeHead() { return this }, end() {} })
      req.emit('data', Buffer.from(JSON.stringify({ type: 'new-message', data: { guid: 'retry-me', text: 'hello', dateCreated: Date.now(), handle: { address: '+15551234567' }, chatGuid: 'any;-;+15551234567' } })))
      req.emit('end')
    }
    deliver(); deliver()
    assert.equal(calls, 1, 'pending webhook duplicates do not dispatch twice')
    assert.ok(![...kv.values()].some(v => Array.isArray(v) && v.includes('retry-me')))
    first.reject(new Error('database locked'))
    await tick()
    if (admitted) {
      t.mock.timers.tick(30_000)
      await tick()
      deliver()
      assert.equal(calls, 1, 'delivery failure must never repeat admitted work')
      assert.ok([...kv.values()].some(v => Array.isArray(v) && v.includes('retry-me')))
      return
    }
    deliver()
    assert.equal(calls, 1, 'the GUID remains pending during retry backoff')
    t.mock.timers.tick(5000)
    await tick()
    assert.equal(calls, 2)
    second.resolve()
    await tick()
    deliver()
    assert.equal(calls, 2, 'successful handling persists deduplication')
    assert.ok([...kv.values()].some(v => Array.isArray(v) && v.includes('retry-me')))
  } finally {
    if (gw) await gw.stop()
    globalThis.fetch = original
  }
})

}

test('a partial AppleScript reply is never resent from the first bubble', async () => {
  const calls = []
  const m = await loadModule('src/main/gateways/imessage.ts', {
    'node:child_process': { execFileSync() {}, spawn() {}, execFile: (_bin, args, _opts, cb) => {
      calls.push(args[2])
      cb(calls.length === 2 ? new Error('Messages temporarily unavailable') : null, '', '')
    } },
    '../config': { cfg: () => ({ gateways: { imessage: { backend: 'messages' } } }) },
    '../env': { readEnvFile: () => ({}) }, '../db': { kvGet() {}, kvSet() {} },
    './commands': { handleInbound: async () => {} }, 'better-sqlite3': { default: class {} }
  })
  const { withRetry } = await loadModule('src/main/gateways/types.ts')
  const gw = m.createIMessage(() => {})
  await assert.rejects(withRetry(() => gw.send('iMessage;-;+15551234567', 'one\n\ntwo'), [0]), err => err.noRetry === true)
  assert.deepEqual(calls, ['one', 'two'])
})

test('an authorized iMessage sends the exact approved text in a single BlueBubbles request', async t => {
  const messages = []
  t.mock.method(globalThis, 'fetch', async (_url, opts) => {
    messages.push(JSON.parse(opts.body).message)
    return { ok: true, json: async () => ({ data: {} }) }
  })
  const m = await loadModule('src/main/gateways/imessage.ts', {
    '../config': { cfg: () => ({ gateways: { imessage: { backend: 'bluebubbles' } } }) },
    '../env': { readEnvFile: () => ({ BLUEBUBBLES_PASSWORD: 'test' }) },
    '../db': { kvGet() {}, kvSet() {} },
    './commands': { handleInbound() {} }, 'better-sqlite3': { default: class {} }
  })
  const text = '  **Keep** formatting\n\n> and spacing  '
  await m.createIMessage(() => {}).send('any;-;+15551234567', text, true)
  assert.deepEqual(messages, [text])
})

test('remote MCP commands reach the owner handler only from a direct iMessage', async t => {
  const { EventEmitter } = await import('node:events')
  const { tick } = await import('./load-module.mjs')
  const { ownerPhone } = await loadModule('src/main/gateways/sender-auth.ts'); const OWNER_PHONE = ownerPhone()
  let webhook
  let modelTurns = 0
  const commands = []
  const sent = []
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (new URL(url).pathname === '/api/v1/message/text') sent.push(JSON.parse(opts.body).message)
    return { ok: true, json: async () => ({ data: [] }) }
  })
  const { createIMessage } = await loadModule('src/main/gateways/imessage.ts', {
    'node:http': { createServer: handler => {
      webhook = handler
      const server = new EventEmitter()
      server.listen = (_port, _host, ready) => ready()
      server.close = server.closeIdleConnections = () => {}
      return server
    } },
    '../config': { cfg: () => ({ gateways: { imessage: {
      enabled: true, backend: 'bluebubbles', webhookHost: '127.0.0.1', webhookPort: 1234, webhookPath: '/hook'
    } } }) },
    '../env': { readEnvFile: () => ({ BLUEBUBBLES_PASSWORD: 'fixture' }) },
    '../db': { kvGet() {}, kvSet() {} },
    './commands': { async handleInbound() { modelTurns++ } },
    'better-sqlite3': { default: class {} }
  })
  const gateway = createIMessage(() => {}, undefined, command => {
    commands.push(command)
    return 'Pairing command processed.'
  })
  t.after(() => gateway.stop())
  await gateway.start()
  const command = 'JARVIS MCP INVITE OWNER'
  const receive = (guid, service, address, chatGuid) => {
    const req = Object.assign(new EventEmitter(), { method: 'POST', url: '/hook?password=fixture' })
    webhook(req, { writeHead() { return this }, end() {} })
    req.emit('data', Buffer.from(JSON.stringify({
      type: 'new-message', data: { guid, text: command, chatGuid, handle: { address, service } }
    })))
    req.emit('end')
  }
  receive('other', 'iMessage', '+15550000002', 'any;-;+15550000002')
  receive('group', 'iMessage', OWNER_PHONE, 'iMessage;+;group')
  receive('sms', 'SMS', OWNER_PHONE, `any;-;${OWNER_PHONE}`)
  receive('direct', 'iMessage', OWNER_PHONE, `any;-;${OWNER_PHONE}`)
  await tick()
  assert.deepEqual(commands, [command])
  assert.deepEqual(sent, ['Send this command from the owner’s direct iMessage chat.', 'Pairing command processed.'])
  assert.equal(modelTurns, 0)
})

test('inline iMessage webhook reads only the same-chat quote and preserves the thread on durable delivery', async t => {
  const { EventEmitter } = await import('node:events')
  const chat = 'any;-;+15551234567'
  const parent = '9C691302-6659-4606-9BB8-03AB55BEC1E1'
  const requests = []
  const received = deferred()
  let webhook
  let privateApi = true
  let quoteChat = chat
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { pathname } = new URL(url)
    let data = []
    if (pathname === `/api/v1/message/${parent}`) {
      assert.equal(new URL(url).searchParams.get('with'), 'chat')
      data = { guid: parent, text: 'Archived item status', chats: [{ guid: quoteChat }] }
    } else if (pathname === '/api/v1/server/info') {
      data = { private_api: privateApi, helper_connected: privateApi }
    } else if (pathname === '/api/v1/message/text') {
      requests.push(JSON.parse(options.body))
      data = {}
    }
    return { ok: true, json: async () => ({ data }) }
  })
  const kv = new Map()
  const { createIMessage } = await loadModule('src/main/gateways/imessage.ts', {
    'node:http': { createServer: handler => {
      webhook = handler
      const server = new EventEmitter()
      server.listen = (_port, _host, ready) => ready()
      server.close = server.closeIdleConnections = () => {}
      return server
    } },
    '../config': { cfg: () => ({ gateways: { imessage: {
      enabled: true, backend: 'bluebubbles', webhookHost: '127.0.0.1', webhookPort: 1234, webhookPath: '/hook'
    } } }) },
    '../env': { readEnvFile: () => ({ BLUEBUBBLES_PASSWORD: 'test' }) },
    '../db': { kvGet: key => kv.get(key), kvSet: (key, value) => kv.set(key, value) },
    './commands': { handleInbound: async msg => { received.resolve(msg) } },
    'better-sqlite3': { default: class {} }
  })
  const gateway = createIMessage(() => {})
  t.after(() => gateway.stop())
  await gateway.start()

  const req = Object.assign(new EventEmitter(), { method: 'POST', url: '/hook?password=test' })
  webhook(req, { writeHead() { return this }, end() {} })
  req.emit('data', Buffer.from(JSON.stringify({
    type: 'new-message',
    data: { guid: 'incoming', text: 'Delete that item', chatGuid: chat, handle: { address: '+15551234567' }, threadOriginatorGuid: `p:0/${parent}` }
  })))
  req.emit('end')
  const inbound = await received.promise
  assert.equal(inbound.text, 'Delete that item')
  assert.equal(inbound.replyTo, parent)
  assert.equal(await inbound.quotedMessage(), 'Archived item status')
  quoteChat = 'any;-;+15550000002'
  assert.equal(await inbound.quotedMessage(), undefined)

  await inbound.reply('Thread answer')
  await createIMessage(() => {}).replies(inbound.ownedReplyTarget).reply('Recovered answer')
  privateApi = false
  await gateway.stop()
  await gateway.start()
  await inbound.reply('Fallback answer')
  assert.deepEqual(requests.map(({ chatGuid, message, method, selectedMessageGuid }) =>
    [chatGuid, message, method, selectedMessageGuid]), [
    [chat, 'Thread answer', 'private-api', parent],
    [chat, 'Recovered answer', 'private-api', parent],
    [chat, 'Fallback answer', undefined, undefined]
  ])
})

test('pollChatDb advances past trailing non-inbound rows, batches cursor writes, and never skips or double-delivers', async () => {
  const { mkdtempSync, mkdirSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const Database = (await import('better-sqlite3')).default
  const { tick } = await import('./load-module.mjs')

  const dir = mkdtempSync(join(tmpdir(), 'jarvis-imessage-poll-'))
  mkdirSync(join(dir, 'Library/Messages'), { recursive: true })
  const chatDbPath = join(dir, 'Library/Messages/chat.db')
  const setupDb = new Database(chatDbPath)
  setupDb.exec(`
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL);
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT NOT NULL);
    CREATE TABLE message (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      guid TEXT NOT NULL,
      text TEXT,
      attributedBody BLOB,
      handle_id INTEGER DEFAULT 0,
      is_from_me INTEGER DEFAULT 0,
      item_type INTEGER DEFAULT 0,
      associated_message_type INTEGER DEFAULT 0,
      thread_originator_guid TEXT,
      reply_to_guid TEXT,
      service TEXT
    );
    CREATE TABLE chat_message_join (chat_id INTEGER NOT NULL, message_id INTEGER NOT NULL);
  `)
  setupDb.prepare('INSERT INTO handle (id) VALUES (?)').run('+15551234567')
  setupDb.prepare('INSERT INTO chat (guid) VALUES (?)').run('iMessage;-;+15551234567')
  const insMsg = setupDb.prepare('INSERT INTO message (guid, text, handle_id, is_from_me, item_type, associated_message_type) VALUES (?, ?, 1, ?, 0, ?)')
  const insJoin = setupDb.prepare('INSERT INTO chat_message_join (chat_id, message_id) VALUES (1, ?)')
  // 1 initial inbound + 20 trailing outgoing/tapback rows
  insJoin.run(insMsg.run('m-1', 'first', 0, 0).lastInsertRowid)
  for (let i = 0; i < 20; i++) insJoin.run(insMsg.run(`out-${i}`, `out ${i}`, i % 2, i % 2 === 0 ? 2000 : 0).lastInsertRowid)

  const kv = new Map([['imessage:lastRowid', 1]])
  let lastRowidWrites = 0
  let pollFn = null
  const received = []
  const origSetInterval = globalThis.setInterval
  const origClearInterval = globalThis.clearInterval
  globalThis.setInterval = (fn) => { pollFn = fn; return { unref() {} } }
  globalThis.clearInterval = () => {}

  try {
    const m = await loadModule('src/main/gateways/imessage.ts', {
      'node:os': { homedir: () => dir, tmpdir },
      '../config': { cfg: () => ({ gateways: { imessage: { backend: 'messages', pollMs: 1000 } } }) },
      '../env': { readEnvFile: () => ({}) },
      '../db': {
        kvGet: k => kv.get(k) ?? null,
        kvSet: (k, v) => { if (k === 'imessage:lastRowid') lastRowidWrites++; kv.set(k, v) }
      },
      './commands': { handleInbound: async msg => { received.push(msg.text) } }
    })
    const gw = m.createIMessage(() => {})
    await gw.start()

    // 1. Trailing non-inbound rows advance cursor to MAX(ROWID)=21 in one write; next poll does 0 writes
    await pollFn()
    assert.equal(kv.get('imessage:lastRowid'), 21)
    assert.equal(lastRowidWrites, 1)
    assert.deepEqual(received, [])
    await pollFn()
    assert.equal(lastRowidWrites, 1, 'idle poll with no new rows does not write cursor')

    // 2. Burst of 5 inbound messages writes lastRowid once for the whole batch
    for (let i = 1; i <= 5; i++) insJoin.run(insMsg.run(`in-${i}`, `msg ${i}`, 0, 0).lastInsertRowid)
    lastRowidWrites = 0
    await pollFn()
    await tick()
    assert.equal(lastRowidWrites, 1, 'burst writes lastRowid once per batch')
    assert.equal(kv.get('imessage:lastRowid'), 26)
    assert.deepEqual(received, ['msg 1', 'msg 2', 'msg 3', 'msg 4', 'msg 5'])

    // 3. Simulated crash before cursor write: rewind lastRowid to 21, add one new message (27).
    // Already-seen messages 22..26 must not double-deliver; new message 27 must be delivered.
    kv.set('imessage:lastRowid', 21)
    insJoin.run(insMsg.run('in-6', 'msg 6', 0, 0).lastInsertRowid)
    await pollFn()
    await tick()
    assert.equal(kv.get('imessage:lastRowid'), 27)
    assert.deepEqual(received, ['msg 1', 'msg 2', 'msg 3', 'msg 4', 'msg 5', 'msg 6'])

    // 4. DB restore where MAX(ROWID) falls below POLL_FLOOR still scans the recovery overlap window
    kv.set('imessage:pollFloor', 500)
    kv.set('imessage:lastRowid', 600)
    insJoin.run(insMsg.run('in-7', 'after restore', 0, 0).lastInsertRowid)
    await pollFn()
    await tick()
    assert.equal(kv.get('imessage:lastRowid'), 28)
    assert.ok(kv.get('imessage:pollFloor') < 28, 'pollFloor lowered to recovery overlap start, not max')
    assert.ok(received.includes('after restore'), 'unhandled message in restored DB recovery window is delivered')

    await gw.stop()
  } finally {
    globalThis.setInterval = origSetInterval
    globalThis.clearInterval = origClearInterval
    setupDb.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('BlueBubbles catch-up narrows steady-state overlap, widens after outage/sleep, caches bbConfig & server/info, and skips empty receipt writes', async t => {
  const { EventEmitter } = await import('node:events')
  const { tick } = await import('./load-module.mjs')

  let now = 1_700_000_000_000
  const origNow = Date.now
  Date.now = () => now

  const cursor = now - 10_000
  const kv = new Map([['imessage:bb:lastTs', cursor]])
  let receiptWrites = 0
  let envReads = 0
  let envPass = 'pass-1'
  let serverInfoCalls = 0
  let failQuery = false
  const queries = []
  const seenPasswords = []
  let catchUpFn = null

  const origFetch = globalThis.fetch
  const origSetInterval = globalThis.setInterval
  const origClearInterval = globalThis.clearInterval
  globalThis.setInterval = (fn) => { catchUpFn = fn; return { unref() {} } }
  globalThis.clearInterval = () => {}
  globalThis.fetch = async (url, opts) => {
    const u = new URL(url)
    seenPasswords.push(u.searchParams.get('password'))
    if (u.pathname === '/api/v1/server/info') {
      serverInfoCalls++
      return { ok: true, json: async () => ({ data: { server_version: '1.9', private_api: true, helper_connected: true } }) }
    }
    if (u.pathname === '/api/v1/message/query') {
      if (failQuery) throw new Error('ECONNRESET')
      const body = JSON.parse(opts.body)
      queries.push(body)
      // Return outgoing isFromMe records with empty pendingReceipts
      return { ok: true, json: async () => ({ data: [
        { guid: 'out-1', isFromMe: true, dateCreated: cursor, dateDelivered: cursor },
        { guid: 'out-2', isFromMe: true, dateCreated: cursor, dateDelivered: cursor }
      ] }) }
    }
    return { ok: true, json: async () => ({ data: [] }) }
  }

  const bus = new EventEmitter()
  let gw
  try {
    const m = await loadModule('src/main/gateways/imessage.ts', {
      'node:http': {
        createServer: () => {
          const srv = new EventEmitter()
          srv.listen = (_p, _h, cb) => cb()
          srv.close = srv.closeIdleConnections = () => {}
          return srv
        }
      },
      '../bus': { bus },
      '../config': { cfg: () => ({ gateways: { imessage: { backend: 'bluebubbles', webhookHost: '127.0.0.1', webhookPort: 1234, webhookPath: '/hook' } } }) },
      '../env': { readEnvFile: () => { envReads++; return { BLUEBUBBLES_PASSWORD: envPass } } },
      '../db': {
        IMESSAGE_OUTBOX: 'imessage:outbox',
        kvGet: k => kv.get(k) ?? null,
        kvSet: (k, v) => { if (k === 'imessage:pendingReceipts') receiptWrites++; kv.set(k, v) }
      },
      './commands': { handleInbound: async () => {} },
      'better-sqlite3': { default: class {} }
    })
    gw = m.createIMessage(() => {})
    await gw.start()
    for (let i = 0; i < 10; i++) await tick()

    // 1. Startup catch-up uses 5-min wide overlap and skips empty RECEIPTS writes
    assert.equal(queries.length, 1)
    assert.equal(queries[0].limit, 250)
    assert.equal(queries[0].after, cursor - 5 * 60_000 - 1, 'startup uses 5-min overlap')
    assert.equal(receiptWrites, 0, 'empty pendingReceipts must not trigger kvSet')
    assert.equal(envReads, 1, 'bbConfig cached across startBlueBubbles and catch-up calls')
    assert.equal(serverInfoCalls, 1)

    // 2. Steady-state tick 15s later uses 60s overlap and 0 .env reads
    now += 15_000
    catchUpFn()
    for (let i = 0; i < 10; i++) await tick()
    assert.equal(queries.length, 2)
    assert.equal(queries[1].after, cursor - 60_000 - 1, 'steady-state uses 60s overlap')
    assert.equal(envReads, 1)

    // 3. Threaded replies reuse cached server/info (0 additional /server/info calls)
    await gw.replies('any;-;+15551234567#reply:parent-1').reply('first reply')
    await gw.replies('any;-;+15551234567#reply:parent-1').reply('second reply')
    assert.equal(serverInfoCalls, 1, 'nativeReply reuses cached server/info')

    // 4. Dropped connection triggers 5-min wide overlap on recovery and refreshes server/info
    now += 15_000
    failQuery = true
    catchUpFn()
    for (let i = 0; i < 10; i++) await tick()
    failQuery = false
    now += 15_000
    catchUpFn()
    for (let i = 0; i < 10; i++) await tick()
    assert.equal(queries.length, 3)
    assert.equal(queries[2].after, cursor - 5 * 60_000 - 1, 'recovery after dropped connection uses 5-min overlap')
    await gw.replies('any;-;+15551234567#reply:parent-1').reply('after reconnect')
    assert.equal(serverInfoCalls, 2, 'server/info refreshed after reconnect')

    // 5. App sleep (> 45s gap) triggers 5-min wide overlap
    now += 120_000
    catchUpFn()
    for (let i = 0; i < 10; i++) await tick()
    assert.equal(queries.length, 4)
    assert.equal(queries[3].after, cursor - 5 * 60_000 - 1, 'wake after sleep uses 5-min overlap')

    // 5b. Healthy periodic sweep every WEBHOOK_CHECK_TICKS (20) widens to 5-min overlap for late-delivered texts
    for (let step = 0; step < 17; step++) {
      now += 15_000
      catchUpFn()
      for (let i = 0; i < 10; i++) await tick()
    }
    assert.equal(queries.at(-2).after, cursor - 60_000 - 1, 'tick 19 stays on 60s steady-state overlap')
    assert.equal(queries.at(-1).after, cursor - 5 * 60_000 - 1, 'tick 20 widens to 5-min overlap')

    // 5c. Cached server/info refreshes after TTL expires even while catch-up stays healthy
    await gw.replies('any;-;+15551234567#reply:parent-1').reply('after ttl')
    assert.equal(serverInfoCalls, 3, 'server/info refreshes after 5-min TTL even without reconnect')

    // 6. config:changed env invalidates bbConfig cache
    envPass = 'pass-2'
    bus.emit('config:changed', 'env')
    now += 15_000
    catchUpFn()
    for (let i = 0; i < 10; i++) await tick()
    assert.equal(envReads, 2, 'env change re-reads .env once')
    assert.equal(seenPasswords.at(-1), 'pass-2')
  } finally {
    if (gw) await gw.stop()
    Date.now = origNow
    globalThis.fetch = origFetch
    globalThis.setInterval = origSetInterval
    globalThis.clearInterval = origClearInterval
  }
})

test('property: pollChatDb delivers every inbound message exactly once across interleaved traffic, late/out-of-order commits, edits, cursor regress, and restarts', async () => {
  const { mkdtempSync, mkdirSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const Database = (await import('better-sqlite3')).default
  const { tick } = await import('./load-module.mjs')

  // Deterministic PRNG (Mulberry32) so failures are 100% reproducible
  let seed = 0x10_4a_5e_01
  const rand = () => {
    seed = (seed + 0x6D2B79F5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const randInt = (n) => Math.floor(rand() * n)

  const dir = mkdtempSync(join(tmpdir(), 'jarvis-imessage-prop-chatdb-'))
  mkdirSync(join(dir, 'Library/Messages'), { recursive: true })
  const chatDbPath = join(dir, 'Library/Messages/chat.db')
  const setupDb = new Database(chatDbPath)
  setupDb.exec(`
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT NOT NULL);
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT NOT NULL);
    CREATE TABLE message (
      ROWID INTEGER PRIMARY KEY,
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
    CREATE TABLE chat_message_join (chat_id INTEGER NOT NULL, message_id INTEGER NOT NULL);
  `)
  setupDb.prepare('INSERT INTO handle (ROWID, id) VALUES (1, ?)').run('+15551234567')
  setupDb.prepare('INSERT INTO chat (ROWID, guid) VALUES (1, ?)').run('iMessage;-;+15551234567')
  const insMsg = setupDb.prepare('INSERT INTO message (ROWID, guid, text, handle_id, is_from_me, item_type, associated_message_type) VALUES (?, ?, ?, 1, ?, ?, ?)')
  const insJoin = setupDb.prepare('INSERT INTO chat_message_join (chat_id, message_id) VALUES (1, ?)')
  const updText = setupDb.prepare('UPDATE message SET text = ? WHERE ROWID = ?')

  const kv = new Map([['imessage:lastRowid', 0]])
  const delivered = []
  const expectedInbound = new Set()
  const deliveredGuids = []
  const latePending = [] // { rowid, guid, text, needsJoin, readyAt }
  const reservedGaps = [] // explicit lower ROWIDs to fill out-of-order later
  let nextRowid = 1
  let seq = 0

  let pollFn = null
  const origSetInterval = globalThis.setInterval
  const origClearInterval = globalThis.clearInterval
  globalThis.setInterval = (fn) => { pollFn = fn; return { unref() {} } }
  globalThis.clearInterval = () => {}

  const loadGw = async () => {
    const m = await loadModule('src/main/gateways/imessage.ts', {
      'node:os': { homedir: () => dir, tmpdir },
      '../config': { cfg: () => ({ gateways: { imessage: { backend: 'messages', pollMs: 1000 } } }) },
      '../env': { readEnvFile: () => ({}) },
      '../db': { kvGet: k => kv.get(k) ?? null, kvSet: (k, v) => kv.set(k, v) },
      './commands': { handleInbound: async msg => { delivered.push(msg.messageId) } }
    })
    const g = m.createIMessage(() => {})
    await g.start()
    return g
  }

  let gw = null
  try {
    gw = await loadGw()
    for (let step = 0; step < 120; step++) {
      // Finalize any late-committed rows whose delay expired
      for (let i = latePending.length - 1; i >= 0; i--) {
        if (latePending[i].readyAt <= step) {
          const item = latePending.splice(i, 1)[0]
          updText.run(item.text, item.rowid)
          if (item.needsJoin) insJoin.run(item.rowid)
          expectedInbound.add(item.guid)
        }
      }

      // Generate 0..6 random events per step
      const events = randInt(7)
      for (let e = 0; e < events; e++) {
        const roll = rand()
        if (roll < 0.30) {
          // Normal inbound message
          const guid = `in-${++seq}`
          const rid = nextRowid++
          insMsg.run(rid, guid, `msg ${seq}`, 0, 0, 0)
          insJoin.run(rid)
          expectedInbound.add(guid)
          deliveredGuids.push({ rowid: rid, guid })
        } else if (roll < 0.55) {
          // Outgoing message (must never deliver)
          const rid = nextRowid++
          insMsg.run(rid, `out-${++seq}`, `out ${seq}`, 1, 0, 0)
          insJoin.run(rid)
        } else if (roll < 0.70) {
          // Tapback / reaction or group item (must never deliver)
          const rid = nextRowid++
          const isTapback = rand() < 0.7
          insMsg.run(rid, `react-${++seq}`, 'Liked', 0, isTapback ? 0 : 1, isTapback ? 2000 : 0)
          insJoin.run(rid)
        } else if (roll < 0.80) {
          // Late-committed inbound row (null text and/or missing chat_message_join initially)
          const guid = `late-${++seq}`
          const rid = nextRowid++
          const needsJoin = rand() < 0.5
          insMsg.run(rid, guid, null, 0, 0, 0)
          if (!needsJoin) insJoin.run(rid)
          latePending.push({ rowid: rid, guid, text: `late msg ${seq}`, needsJoin, readyAt: step + 1 + randInt(3) })
        } else if (roll < 0.88) {
          // Reserve a ROWID gap to insert an out-of-order inbound row after higher ROWIDs commit
          const gapRowid = nextRowid++
          const higherRowid = nextRowid++
          insMsg.run(higherRowid, `out-ahead-${++seq}`, 'ahead', 1, 0, 0)
          insJoin.run(higherRowid)
          reservedGaps.push(gapRowid)
        } else if (roll < 0.94 && reservedGaps.length) {
          // Commit an out-of-order inbound row into a recent gap within the overlap window
          const gapRowid = reservedGaps.pop()
          if (nextRowid - gapRowid <= 40) {
            const guid = `ooo-${++seq}`
            insMsg.run(gapRowid, guid, `ooo msg ${seq}`, 0, 0, 0)
            insJoin.run(gapRowid)
            expectedInbound.add(guid)
          }
        } else if (deliveredGuids.length) {
          // Edit an existing delivered message (same GUID — must not double-deliver)
          const target = deliveredGuids[randInt(deliveredGuids.length)]
          updText.run(`edited ${++seq}`, target.rowid)
        }
      }

      // Periodically inject cursor regress or restart/crash
      if (step === 40) {
        // Cursor anomaly: lastRowid jumps ahead of MAX(ROWID) (simulating DB restore/regress)
        kv.set('imessage:lastRowid', nextRowid + 500)
      } else if (step === 75) {
        // Restart + simulated crash rewinding lastRowid by 15 rows
        await gw.stop()
        kv.set('imessage:lastRowid', Math.max(0, (kv.get('imessage:lastRowid') ?? 0) - 15))
        gw = await loadGw()
      }

      await pollFn()
      await tick()
    }

    // Flush any remaining late-committed rows and drain with idle overlap ticks
    for (const item of latePending.splice(0)) {
      updText.run(item.text, item.rowid)
      if (item.needsJoin) insJoin.run(item.rowid)
      expectedInbound.add(item.guid)
    }
    for (let i = 0; i < 15; i++) {
      await pollFn()
      await tick()
    }

    const counts = new Map()
    for (const id of delivered) counts.set(id, (counts.get(id) ?? 0) + 1)
    const duplicates = [...counts.entries()].filter(([, c]) => c > 1)
    const missing = [...expectedInbound].filter(id => !counts.has(id))
    const unexpected = [...counts.keys()].filter(id => !expectedInbound.has(id))
    assert.deepEqual(duplicates, [], 'no inbound message delivered more than once')
    assert.deepEqual(missing, [], 'no inbound message skipped')
    assert.deepEqual(unexpected, [], 'no non-inbound message delivered')
    assert.ok(expectedInbound.size >= 50, `expected substantial inbound volume, got ${expectedInbound.size}`)
  } finally {
    if (gw) await gw.stop()
    globalThis.setInterval = origSetInterval
    globalThis.clearInterval = origClearInterval
    setupDb.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('property: BlueBubbles catch-up delivers every inbound message exactly once across interleaved traffic, late texts, edits/reactions, dropped connections, cursor anomalies, and restarts', async () => {
  const { EventEmitter } = await import('node:events')
  const { tick } = await import('./load-module.mjs')

  let seed = 0x20_bb_ca_7c
  const rand = () => {
    seed = (seed + 0x6D2B79F5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const randInt = (n) => Math.floor(rand() * n)

  let now = 1_700_000_000_000
  const origNow = Date.now
  Date.now = () => now

  const kv = new Map([['imessage:bb:lastTs', now]])
  const serverRecords = []
  const expectedInbound = new Set()
  const delivered = []
  let failQuery = false
  let seq = 0
  let webhook = null
  let catchUpFn = null

  const origFetch = globalThis.fetch
  const origSetInterval = globalThis.setInterval
  const origClearInterval = globalThis.clearInterval
  globalThis.setInterval = (fn) => { catchUpFn = fn; return { unref() {} } }
  globalThis.clearInterval = () => {}
  globalThis.fetch = async (url, opts) => {
    const u = new URL(url)
    if (u.pathname === '/api/v1/server/info') {
      return { ok: true, json: async () => ({ data: { server_version: '1.9', private_api: true, helper_connected: true } }) }
    }
    if (u.pathname === '/api/v1/message/query') {
      if (failQuery) throw new Error('ECONNRESET')
      const body = JSON.parse(opts.body)
      const matched = serverRecords.filter(r => r.dateCreated > body.after)
      const page = matched.slice(body.offset, body.offset + body.limit)
      return { ok: true, json: async () => ({ data: page }) }
    }
    return { ok: true, json: async () => ({ data: [] }) }
  }

  const bus = new EventEmitter()
  const loadGw = async () => {
    const m = await loadModule('src/main/gateways/imessage.ts', {
      'node:http': {
        createServer: (handler) => {
          webhook = handler
          const srv = new EventEmitter()
          srv.listen = (_p, _h, cb) => cb()
          srv.close = srv.closeIdleConnections = () => {}
          return srv
        }
      },
      '../bus': { bus },
      '../config': { cfg: () => ({ gateways: { imessage: { backend: 'bluebubbles', webhookHost: '127.0.0.1', webhookPort: 1234, webhookPath: '/hook' } } }) },
      '../env': { readEnvFile: () => ({ BLUEBUBBLES_PASSWORD: 'test' }) },
      '../db': { IMESSAGE_OUTBOX: 'imessage:outbox', kvGet: k => kv.get(k) ?? null, kvSet: (k, v) => kv.set(k, v) },
      './commands': { handleInbound: async msg => { delivered.push(msg.messageId) } },
      'better-sqlite3': { default: class {} }
    })
    const g = m.createIMessage(() => {})
    await g.start()
    for (let i = 0; i < 10; i++) await tick()
    return g
  }

  const sendWebhook = (rec, type = 'new-message') => {
    const req = Object.assign(new EventEmitter(), { method: 'POST', url: '/hook?password=test' })
    webhook(req, { writeHead() { return this }, end() {} })
    req.emit('data', Buffer.from(JSON.stringify({ type, data: rec })))
    req.emit('end')
  }

  let gw = null
  try {
    gw = await loadGw()
    const inboundHistory = []
    for (let step = 0; step < 80; step++) {
      // Advance clock (occasional sleep jump > 45s)
      now += rand() < 0.08 ? 90_000 : 15_000

      const events = randInt(6)
      for (let e = 0; e < events; e++) {
        const roll = rand()
        if (roll < 0.35) {
          // Normal inbound message; 50% chance webhook is dropped
          const guid = `bb-in-${++seq}`
          const rec = { guid, isFromMe: false, text: `hi ${seq}`, dateCreated: now - randInt(5000), handle: { address: '+15551234567' }, chatGuid: 'any;-;+15551234567', chats: [{ guid: 'any;-;+15551234567' }] }
          serverRecords.push(rec)
          expectedInbound.add(guid)
          inboundHistory.push(rec)
          if (rand() < 0.5) sendWebhook(rec)
        } else if (roll < 0.55) {
          // Outgoing isFromMe record
          const rec = { guid: `bb-out-${++seq}`, isFromMe: true, text: `out ${seq}`, dateCreated: now, dateDelivered: now }
          serverRecords.push(rec)
          if (rand() < 0.5) sendWebhook(rec, 'updated-message')
        } else if (roll < 0.70) {
          // Reaction / tapback (must never deliver)
          const rec = { guid: `bb-react-${++seq}`, isFromMe: false, text: 'Liked', associatedMessageType: 2000, dateCreated: now, handle: { address: '+15551234567' }, chatGuid: 'any;-;+15551234567' }
          serverRecords.push(rec)
          sendWebhook(rec)
        } else if (roll < 0.85) {
          // Late-delivered inbound message (timestamp trails cursor by 45s..4min, webhook dropped)
          const guid = `bb-late-${++seq}`
          const lag = 45_000 + randInt(180_000)
          const rec = { guid, isFromMe: false, text: `late ${seq}`, dateCreated: Math.max(now - lag, 1), handle: { address: '+15551234567' }, chatGuid: 'any;-;+15551234567', chats: [{ guid: 'any;-;+15551234567' }] }
          serverRecords.push(rec)
          expectedInbound.add(guid)
        } else if (inboundHistory.length) {
          // Edit of an existing inbound message (same GUID, updated-message — must not double-deliver)
          const orig = inboundHistory[randInt(inboundHistory.length)]
          sendWebhook({ ...orig, text: `${orig.text} (edited)` }, 'updated-message')
        }
      }

      // Inject dropped BlueBubbles connections, cursor anomalies, and restarts
      failQuery = rand() < 0.15
      if (step === 30) kv.set('imessage:bb:lastTs', now + 600_000) // future cursor anomaly
      if (step === 50) kv.set('imessage:bb:lastTs', Math.max(1, (kv.get('imessage:bb:lastTs') ?? now) - 120_000)) // cursor regress
      if (step === 60) {
        failQuery = false
        await gw.stop()
        gw = await loadGw()
      }

      catchUpFn()
      for (let i = 0; i < 10; i++) await tick()
    }

    // Final healthy ticks to cover any dropped connection + periodic 5-min wide sweep
    failQuery = false
    for (let i = 0; i < 22; i++) {
      now += 15_000
      catchUpFn()
      for (let j = 0; j < 10; j++) await tick()
    }

    const counts = new Map()
    for (const id of delivered) counts.set(id, (counts.get(id) ?? 0) + 1)
    const duplicates = [...counts.entries()].filter(([, c]) => c > 1)
    const missing = [...expectedInbound].filter(id => !counts.has(id))
    const unexpected = [...counts.keys()].filter(id => !expectedInbound.has(id))
    assert.deepEqual(duplicates, [], 'no BlueBubbles inbound message delivered more than once')
    assert.deepEqual(missing, [], 'no BlueBubbles inbound message skipped')
    assert.deepEqual(unexpected, [], 'no non-inbound BlueBubbles message delivered')
    assert.ok(expectedInbound.size >= 50, `expected substantial inbound volume, got ${expectedInbound.size}`)
  } finally {
    if (gw) await gw.stop()
    Date.now = origNow
    globalThis.fetch = origFetch
    globalThis.setInterval = origSetInterval
    globalThis.clearInterval = origClearInterval
  }
})
