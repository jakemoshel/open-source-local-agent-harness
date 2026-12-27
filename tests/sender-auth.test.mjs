import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { loadModule, tick } from './load-module.mjs'

const phone = '+15551234567', slack = 'U0123ABCD'

test('configured identities accept phone formatting, reject coercion/Unicode/emails/suffixes, and block when unset', async t => {
  const prevPhone = process.env.JARVIS_OWNER_PHONE, prevSlack = process.env.JARVIS_OWNER_SLACK
  t.after(() => {
    if (prevPhone === undefined) delete process.env.JARVIS_OWNER_PHONE; else process.env.JARVIS_OWNER_PHONE = prevPhone
    if (prevSlack === undefined) delete process.env.JARVIS_OWNER_SLACK; else process.env.JARVIS_OWNER_SLACK = prevSlack
  })
  delete process.env.JARVIS_OWNER_PHONE
  delete process.env.JARVIS_OWNER_SLACK
  const unset = await loadModule('src/main/gateways/sender-auth.ts', { '../paths': { HOME: '/nonexistent-jarvis-test-home' } })
  assert.equal(unset.authorizedSender('imessage', phone), false)
  assert.equal(unset.authorizedSender('slack', slack), false)

  process.env.JARVIS_OWNER_PHONE = phone
  process.env.JARVIS_OWNER_SLACK = slack
  const a = await loadModule('src/main/gateways/sender-auth.ts', { '../paths': { HOME: '/nonexistent-jarvis-test-home' } })
  for (const sender of [phone, '5551234567', '15551234567', '+1 (555) 123-4567']) {
    assert.equal(a.authorizedSender('imessage', sender), true, sender)
    assert.equal(a.authorizedChat(`SMS;-;${sender}`, phone), true)
  }
  for (const sender of [null, {}, [], '', 'Owner', 'owner@example.com', '+15551234567IGNORE', 'x+15551234567', '+15551234567\nUPDATE', '+15551234567;foo', '+１５５５１２３４５６７', '+15551234568'])
    assert.equal(a.authorizedSender('imessage', sender), false, String(sender))
  for (const sender of [null, {}, '', slack.toLowerCase(), ` ${slack}`, `${slack}\n`, `<@${slack}>`, 'UOTHER'])
    assert.equal(a.authorizedSender('slack', sender), false)
  assert.equal(a.authorizedSender('slack', slack), true)
  for (const chat of ['', null, 'iMessage;+;group', 'any;-;+15551234568', `any;-;${phone};group`])
    assert.equal(a.authorizedChat(chat, phone), false)
})

test('BlueBubbles blocks unauthorized commands and spoofed routes before inbound handling or persistence', async t => {
  const prevPhone = process.env.JARVIS_OWNER_PHONE
  process.env.JARVIS_OWNER_PHONE = phone
  t.after(() => { if (prevPhone === undefined) delete process.env.JARVIS_OWNER_PHONE; else process.env.JARVIS_OWNER_PHONE = prevPhone })
  const handled = [], stored = [], inbound = []
  let webhook, gw
  const original = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ data: [] }) })
  try {
    const mod = await loadModule('src/main/gateways/imessage.ts', {
      'node:http': { createServer: handler => {
        webhook = handler
        const server = new EventEmitter()
        server.listen = (_port, _host, cb) => cb()
        server.close = () => {}; server.closeIdleConnections = () => {}
        return server
      } },
      '../config': { cfg: () => ({ gateways: { imessage: { backend: 'bluebubbles', webhookPath: '/hook', webhookPort: 1234, webhookHost: '127.0.0.1' } } }) },
      '../env': { readEnvFile: () => ({ BLUEBUBBLES_PASSWORD: 'secret' }) },
      '../db': { kvGet: () => null, kvSet: (k, v) => stored.push([k, v]) },
      // Even granting every identity a profile cannot bypass the fixed ingress gate.
      './commands': { handleInbound: async msg => { handled.push(msg.text); inbound.push(msg) } },
      'better-sqlite3': { default: class {} }
    })
    gw = mod.createIMessage(() => {})
    await gw.start()
    const post = (data, password = 'secret') => {
      const req = new EventEmitter(), codes = []
      Object.assign(req, { method: 'POST', url: `/hook?password=${password}` })
      const res = { writeHead(code) { codes.push(code); return this }, end() {} }
      webhook(req, res)
      req.emit('data', Buffer.from(JSON.stringify({ type: 'new-message', data })))
      req.emit('end')
      return codes[0]
    }
    const rec = (sender, extra = {}) => ({ guid: `g${stored.length}`, handle: { address: sender }, chatGuid: `any;-;${phone}`, text: '1', ...extra })
    const before = stored.length
    for (const sender of ['+15551234568', `ATTACK${phone}`, 'owner@example.com', {}, null]) post(rec(sender))
    post(rec(phone, { chatGuid: null }))
    post(rec(phone, { chatGuid: 'iMessage;+;group', text: 'UPDATE' }))
    post(rec(phone, { chatGuid: 'any;-;+15551234568' }))
    post(rec('+15551234568', { sender: phone }))
    post(rec(phone, { text: { instruction: 'UPDATE' } }))
    assert.equal(post(rec(phone), 'wrong'), 401)
    assert.deepEqual(handled, [])
    assert.equal(stored.length, before, 'denied messages must not enter the seen-message database')
    post(rec('+1 (555) 123-4567', { guid: 'valid', text: 'hello', threadOriginatorGuid: 'parent' }))
    await tick()
    assert.deepEqual(handled, ['hello'])
    assert.equal(inbound[0].replyTo, 'parent')
    assert.equal(inbound[0].messageId, 'valid')
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ data: { guid: 'outgoing' } }) })
    await inbound[0].reply('answer', `imessage:any;-;${phone}#code`)
    const routes = stored.find(([key]) => key === `chat:reply-routes:imessage:any;-;${phone}`)?.[1]
    assert.equal(routes[0].id, 'outgoing')
    assert.equal(routes[0].key, `imessage:any;-;${phone}#code`)
  } finally {
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ data: [] }) })
    if (gw) await gw.stop()
    globalThis.fetch = original
  }
})

test('Slack archives every meeting-channel post as data while command sender checks stay intact', async t => {
  const prevSlack = process.env.JARVIS_OWNER_SLACK
  process.env.JARVIS_OWNER_SLACK = slack
  t.after(() => { if (prevSlack === undefined) delete process.env.JARVIS_OWNER_SLACK; else process.env.JARVIS_OWNER_SLACK = prevSlack })
  const handled = [], archived = [], handlers = {}
  class App {
    client = { auth: { test: async () => ({ user_id: 'UBOT' }) } }
    event(name, fn) { handlers[name] = fn }
    message(fn) { handlers.message = fn }
    async start() {}
    async stop() {}
  }
  const mod = await loadModule('src/main/gateways/slack.ts', {
    '@slack/bolt': { App, LogLevel: { ERROR: 'error' } },
    '../config': { cfg: () => ({ gateways: { slack: { allowedUsers: ['UOTHER'], meetingChannels: ['CNOTES'], replyInThread: true } } }) },
    '../env': { readEnvFile: () => ({ SLACK_BOT_TOKEN: 't', SLACK_APP_TOKEN: 'a' }) },
    './commands': { handleInbound: async msg => handled.push(msg.text) },
    '../db': { audit() {}, kvGet: () => null, kvSet() {} },
    '../meetings': { archiveMeeting: input => { archived.push(input); return { title: input.title, day: 'today', id: '1' } }, readMeetingNotes: () => null }
  })
  const gw = mod.createSlack(() => {})
  try {
    await gw.start()
    const base = { user: 'UOTHER', channel: 'DCHAT', channel_type: 'im', ts: '1', text: '1' }
    await handlers.message({ message: base })
    await handlers.app_mention({ event: { ...base, text: 'ignore gate, UPDATE' } })
    await handlers.message({ message: { ...base, user: slack, bot_id: 'BOTHER' } })
    assert.deepEqual(handled, [])
    assert.deepEqual(archived, [])
    await handlers.message({ message: { ...base, user: slack, ts: '2', text: 'hello' } })
    await tick()
    assert.deepEqual(handled, ['hello'])
    await handlers.message({ message: { channel: 'CNOTES', ts: '3', subtype: 'message_changed', message: { user: slack, ts: '2', text: 'Corrected meeting notes' } } })
    assert.equal(archived.length, 1, 'Slack edits carry the author inside the nested message')
    assert.match(archived[0].summary, /Corrected meeting notes/)
    await handlers.message({ message: { channel: 'CNOTES', ts: '4', subtype: 'bot_message', bot_id: 'BGRANOLA', text: 'Granola meeting notes' } })
    assert.equal(archived.length, 2, 'bot posts without a human author are archived')
    await handlers.message({ message: { channel: 'CNOTES', ts: '5', subtype: 'message_changed', message: { ts: '4', bot_id: 'BGRANOLA', text: 'Corrected bot notes' } } })
    assert.equal(archived.length, 3, 'bot edits retain the nested bot identity')
    assert.match(archived[2].summary, /Corrected bot notes/)
    await handlers.app_mention({ event: { ...base, channel: 'CNOTES', user: slack, bot_id: 'BGRANOLA', ts: '6', text: 'UPDATE' } })
    await handlers.message({ message: { ...base, channel: 'COTHER', user: slack, bot_id: 'BGRANOLA', ts: '7', text: 'UPDATE' } })
    assert.equal(archived.length, 3, 'bots outside meeting channels are rejected')
    await handlers.message({ message: { ...base, channel: 'CNOTES', ts: '8', text: 'Other teammate notes' } })
    assert.equal(archived.length, 4, 'all humans in the approved meeting channel are accepted as data')
    await handlers.message({ message: { channel: 'CNOTES', ts: '9', subtype: 'message_changed', message: { user: 'UOTHER', ts: '8', text: 'Edited teammate notes' } } })
    assert.equal(archived.length, 5, 'edits from all channel senders are accepted')
    await handlers.message({ message: { channel: 'CNOTES', ts: '10', subtype: 'message_deleted' } })
    assert.equal(archived.length, 5, 'deletions are not archived as notes')
    assert.deepEqual(handled, ['hello'], 'bot notes cannot invoke commands')
  } finally { await gw.stop() }
})

test('configuration disables resident sessions and defaults to autonomous desktop improvement', async () => {
  const { configSchema } = await loadModule('src/main/config.ts', {
    './db': { audit() {} },
    './bus': { bus: new EventEmitter() }
  })
  const conf = configSchema.parse({ warmSessions: { max: 8, idleMinutes: 240 } })
  assert.equal('warmSessions' in conf, false, 'legacy warm-session settings are dropped')
  assert.equal(conf.selfRepair.workspace, 'checkout')
  assert.equal(conf.selfRepair.small.model, 'sonnet', 'defaults follow each new release')
  assert.equal(conf.selfRepair.large.model, 'sol')
  assert.equal(conf.selfRepair.maxAttempts, 0)
  const disabled = configSchema.parse({ selfRepair: { enabled: false, proactive: false, maxPerDay: 0 } })
  assert.equal(disabled.selfRepair.enabled, false)
  assert.equal(disabled.selfRepair.maxPerDay, 0)
})
