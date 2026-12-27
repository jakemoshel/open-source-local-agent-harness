process.env.JARVIS_OWNER_PHONE ??= '+15551234567'
process.env.JARVIS_OWNER_SLACK ??= 'U0123ABCD'
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'
import { loadModule } from './load-module.mjs'

const { PhoneService } = await loadModule('src/main/phone-service.ts')
const { UsageError } = await loadModule('src/main/errors.ts')
const { write, digest } = await loadModule('src/main/phone-storage.ts')

async function listener(t, remote) {
  const root = mkdtempSync(join(tmpdir(), 'remote-test-')), home = join(root, 'notes'), legacy = join(root, 'legacy')
  write(join(legacy, 'tokens.json'), { owner: digest('a'.repeat(40)) })
  const service = new PhoneService({ home, legacy, remote })
  await service.start(0)
  t.after(() => { service.stop(); rmSync(root, { recursive: true, force: true }) })
  const base = `http://127.0.0.1:${service.server.address().port}`
  const request = async (path, { method = 'GET', body, token = 'a'.repeat(40), headers = {} } = {}) => {
    const res = await fetch(base + path, { method, body, headers: { Authorization: 'Bearer ' + token, ...headers } })
    return { status: res.status, data: await res.json() }
  }
  return { service, request }
}

test('phone chat API preserves the phone token and error handling', async t => {
  const calls = []
  const f = await listener(t, async (method, url, body) => {
    if (url.pathname === '/v1/jarvis/fail') throw Object.assign(new Error('This action is not available from the phone'), { status: 403 })
    if (url.pathname === '/v1/jarvis/crash') throw new Error('ENOENT /Users/tester/.jarvis/data/harness.db')
    if (url.pathname === '/v1/jarvis/status500') throw Object.assign(new Error('internal detail'), { status: 500 })
    calls.push({ method, path: url.pathname, body: method === 'POST' ? await body() : null })
    return { ok: true }
  })
  assert.equal((await f.request('/v1/jarvis/status', { token: 'b'.repeat(40) })).status, 401)
  assert.deepEqual((await f.request('/v1/jarvis/status')).data, { ok: true })
  assert.equal((await f.request('/v1/jarvis/send', { method: 'POST', body: '{"text":"NEW"}' })).status, 200)
  assert.equal((await f.request('/v1/jarvis/chats', { headers: { 'X-Jarvis-Profile': 'alice' } })).status, 200, 'an older phone’s profile header is ignored')
  assert.deepEqual(calls.map(c => [c.method, c.path]), [['GET', '/v1/jarvis/status'], ['POST', '/v1/jarvis/send'], ['GET', '/v1/jarvis/chats']])
  assert.deepEqual(calls[1].body, { text: 'NEW' })
  assert.deepEqual(await f.request('/v1/jarvis/fail'), { status: 403, data: { detail: 'This action is not available from the phone' } })
  // Unexpected failures never reach the phone verbatim, even with a status attached.
  for (const path of ['/v1/jarvis/crash', '/v1/jarvis/status500']) {
    const crash = await f.request(path)
    assert.equal(crash.status, 503)
    assert.ok(!JSON.stringify(crash.data).includes('/Users/') && !JSON.stringify(crash.data).includes('internal detail'))
  }
  assert.equal((await f.request('/v1/jarvis/send', { method: 'POST', body: '[1]' })).status, 422)
  assert.equal((await f.request('/v1/jarvis/status', { headers: { Origin: 'https://evil.example' } })).status, 403)
  for (const path of ['/v1/health', '/v1/uploads', '/v1/uploads/123/complete', '/v1/ask']) {
    assert.equal((await f.request(path, { method: 'POST', body: '{}' })).status, 404)
  }
  const token = f.service.pair()
  assert.equal((await f.request('/v1/jarvis/status')).status, 401)
  assert.equal((await f.request('/v1/jarvis/status', { token })).status, 200)
})

test('phone default chat shares the iMessage thread; explicit and separate chats stay independent', async () => {
  const invoked = [], chat = 'imessage:any;-;+15551234567', selected = `${chat}#selected`
  let enabled = true
  const { remote } = await loadModule('src/main/remote.ts', {
    './bus': { bus: new EventEmitter() },
    './db': { getRun() {}, listEvents: () => [], listThreadEvents: () => [] },
    './gateways': { gatewayStatuses: () => [{ name: 'imessage', enabled }] },
    './gateways/commands': { currentThread: key => { assert.equal(key, chat); return selected } },
    './ops': { invoke: async (op, args) => { invoked.push({ op, args }); return { run: { id: 'r' } } } },
    './errors': { UsageError }
  })
  const send = (body) => remote('POST', new URL('http://x/v1/jarvis/send'), async () => body, new AbortController().signal)
  assert.equal((await send({ text: 'hello from iOS' })).conversationKey, selected)
  assert.equal(invoked.at(-1).args.conversationKey, selected)
  assert.equal((await send({ text: 'hello', key: 'ui:chosen' })).conversationKey, 'ui:chosen')
  assert.match((await send({ text: 'hello', separate: true })).conversationKey, /^ui:/)
  enabled = false
  assert.match((await send({ text: 'hello' })).conversationKey, /^ui:/)
  await assert.rejects(send({ text: 'hello', separate: 'false' }), { status: 422 })
})

test('remote API routes commands through chat_send, compacts threads and wakes long polls', async t => {
  const bus = new EventEmitter()
  const runs = new Map()
  const events = { r1: [
    { type: 'user', data: { text: 'ls' } },
    { type: 'tool_call', data: { id: 't1', name: 'Bash', input: { command: 'ls -la' } } },
    { type: 'tool_result', data: { id: 't1', output: 'secret file listing', isError: false } },
    { type: 'thinking', data: { text: 'hidden' } },
    { type: 'text', data: { text: 'Two files.' } },
    { type: 'text', data: { text: 'Done.' } },
    { type: 'approval', data: { approvalId: 'a1', tool: 'Bash', input: { command: 'rm x' }, status: 'pending' } },
    { type: 'approval', data: { approvalId: 'a1', tool: 'Bash', status: 'approved' } }
  ] }
  const invoked = []
  const invoke = async (op, args, ctx) => {
    invoked.push({ op, args, ctx })
    if (op === 'chat_send') return { run: { id: 'r2' }, notice: args.prompt === 'NEW hi' ? 'New chat started.' : undefined, conversationKey: args.prompt === 'NEW hi' ? 'ui:next' : undefined }
    if (op === 'runs_list') return args.conversationKey ? [...runs.values()].filter(r => r.conversationKey === args.conversationKey).reverse() : []
    if (op === 'approvals_list') return []
    if (op === 'conversations_list') return [{ key: 'ui:1', title: 'ls', source: 'ui', lastStatus: 'succeeded', updatedAt: 1, turns: 1, provider: 'claude', startedAt: 0 }]
    if (op === 'runs_cancel' && !args.id) throw Object.assign(new Error('bad'), { name: 'ZodError', issues: [{ path: ['id'], message: 'Required' }] })
    if (op === 'runs_get') throw new UsageError('Run not found')
    if (op === 'skills_save') throw new Error('SKILL.md requires matching name')
    if (op === 'terminal_read') throw new Error("ENOENT: no such file or directory, open '/Users/tester/.jarvis/x'")
    if (op === 'approvals_resolve') { if (args.id === 'gone') throw new UsageError('Approval is no longer pending'); return { id: args.id, status: args.approve ? 'approved' : 'denied' } }
  }
  const { remote } = await loadModule('src/main/remote.ts', {
    './gateways/commands': { currentThread: key => key },
    './bus': { bus },
    './db': { getRun: id => runs.get(id) ?? null, listEvents: id => events[id] ?? [], listThreadEvents: id => events[id] ?? [] },
    './gateways': { gatewayStatuses: () => [{ name: 'imessage', enabled: true, state: 'running', detail: 'ok', lastMessageAt: 5 }] },
    './ops': { invoke },
    './errors': { UsageError }
  })
  const call = (path, method = 'GET', body = {}, signal = new AbortController().signal) => remote(method, new URL('http://x' + path), async () => body, signal)

  const sent = await call('/v1/jarvis/send', 'POST', { text: 'NEW hi', key: 'ui:1' })
  assert.deepEqual(sent, { conversationKey: 'ui:next', runId: 'r2', notice: 'New chat started.' })
  assert.deepEqual(invoked.at(-1), { op: 'chat_send', args: { prompt: 'NEW hi', conversationKey: 'ui:1' }, ctx: { actor: 'user' } })
  const fresh = await call('/v1/jarvis/send', 'POST', { text: 'hello', separate: true })
  assert.match(invoked.at(-1).args.conversationKey, /^ui:[0-9a-f-]{36}$/)
  assert.equal(fresh.conversationKey, invoked.at(-1).args.conversationKey)
  await assert.rejects(call('/v1/jarvis/send', 'POST', { text: '  ' }), { status: 422 })
  await assert.rejects(call('/v1/jarvis/thread?key=' + encodeURIComponent('a\nb')), { status: 422 })
  await assert.rejects(call('/v1/jarvis/nope'), { status: 404 })
  assert.deepEqual(await call('/v1/jarvis/approval', 'POST', { id: 'a1', approve: true }), { id: 'a1', status: 'approved' })
  // An op's UsageError is the caller's mistake and keeps its message.
  await assert.rejects(call('/v1/jarvis/approval', 'POST', { id: 'gone', approve: true }), { status: 422, message: 'Approval is no longer pending' })
  assert.equal((await call('/v1/jarvis/chats')).length, 1)

  // The phone's screens reach the desktop's ops through one allowlisted route, as the same user.
  await call('/v1/jarvis/op', 'POST', { op: 'meetings_list', args: { query: 'cobalt', limit: 51, offset: 200 } })
  assert.deepEqual(invoked.at(-1), { op: 'meetings_list', args: { query: 'cobalt', limit: 51, offset: 200 }, ctx: { actor: 'user' } })
  assert.deepEqual(await call('/v1/jarvis/op', 'POST', { op: 'approvals_list', args: { status: 'pending' } }), { result: [] })
  assert.deepEqual(invoked.at(-1), { op: 'approvals_list', args: { status: 'pending' }, ctx: { actor: 'user' } })
  await call('/v1/jarvis/op', 'POST', { op: 'app_quit', args: { name: 'Cua Installer' } })
  assert.deepEqual(invoked.at(-1), { op: 'app_quit', args: { name: 'Cua Installer' }, ctx: { actor: 'user' } })
  assert.deepEqual(await call('/v1/jarvis/op', 'POST', { op: 'schedules_delete', args: { id: 's1' } }), { result: null })
  await assert.rejects(call('/v1/jarvis/op', 'POST', { op: 'open_settings_pane', args: {} }), { status: 403 })
  await assert.rejects(call('/v1/jarvis/op', 'POST', { op: 'runs_list', args: [1] }), { status: 422 })
  await assert.rejects(call('/v1/jarvis/op', 'POST', { op: 'runs_cancel', args: {} }), { status: 422, message: 'id: Required' })
  await assert.rejects(call('/v1/jarvis/op', 'POST', { op: 'runs_get', args: { id: 'zz' } }), { status: 422, message: 'Run not found' })
  await assert.rejects(call('/v1/jarvis/op', 'POST', { op: 'skills_save', args: { name: 'x', content: '' } }), { status: 422, message: 'SKILL.md requires matching name' })
  await assert.rejects(call('/v1/jarvis/op', 'POST', { op: 'terminal_read', args: { id: 't' } }), (e) => !e.status && /ENOENT/.test(e.message))
  assert.deepEqual((await call('/v1/jarvis/status')).gateways.map(g => g.state), ['running'])

  runs.set('r1', { id: 'r1', status: 'running', conversationKey: 'ui:1', provider: 'claude', createdAt: 1 })
  const first = await call('/v1/jarvis/thread?key=ui:1')
  assert.deepEqual(first.runs[0].items, [
    { kind: 'user', text: 'ls' },
    { kind: 'tool', name: 'Bash', detail: 'ls -la', state: 'done' },
    { kind: 'text', text: 'Two files.\n\nDone.' },
    { kind: 'approval', id: 'a1', tool: 'Bash', detail: 'rm x', status: 'approved' }
  ])
  assert.ok(!JSON.stringify(first).includes('secret file listing') && !JSON.stringify(first).includes('hidden'))

  // A long poll returns once this chat streams text, and carries the streamed preview.
  const waiting = call(`/v1/jarvis/thread?key=ui:1&since=${first.version}`)
  let settled = false
  void waiting.then(() => { settled = true })
  await new Promise(r => setTimeout(r, 50))
  bus.emit('run:delta', { runId: 'r9', text: 'other chat' })
  await new Promise(r => setTimeout(r, 400))
  assert.equal(settled, false)
  bus.emit('run:delta', { runId: 'r1', text: 'Stream' })
  bus.emit('run:delta', { runId: 'r1', text: 'ing' })
  const next = await waiting
  assert.notEqual(next.version, first.version)
  assert.equal(next.runs[0].live, 'Streaming')
  // A stale version (e.g. from before a restart) answers immediately.
  assert.equal((await call('/v1/jarvis/thread?key=ui:1&since=old.1')).version, next.version)
  bus.emit('run:update', { ...runs.get('r1'), status: 'succeeded' })
  runs.set('r1', { ...runs.get('r1'), status: 'succeeded' })
  assert.equal((await call('/v1/jarvis/thread?key=ui:1')).runs[0].live, '')
})

test('long polls hold at most a quarter of the listener and release on disconnect', async () => {
  const bus = new EventEmitter()
  const { remote } = await loadModule('src/main/remote.ts', {
    './gateways/commands': { currentThread: key => key },
    './bus': { bus },
    './db': { getRun: () => null, listEvents: () => [], listThreadEvents: () => [] },
    './gateways': { gatewayStatuses: () => [] },
    './ops': { invoke: async () => [] }
  })
  const version = (await remote('GET', new URL('http://x/v1/jarvis/thread?key=k'), async () => ({}), new AbortController().signal)).version
  const open = (key) => {
    const c = new AbortController()
    return { c, p: remote('GET', new URL(`http://x/v1/jarvis/thread?key=${key}&since=${version.replace(/\.\d+$/, '.0')}`), async () => ({}), c.signal) }
  }
  const a = open('k1'), b = open('k2')
  // A third poll is refused instead of starving other phone requests.
  await assert.rejects(open('k3').p, { status: 429 })
  // A phone that disconnects frees its slot at once rather than after 25 s.
  a.c.abort()
  await a.p
  const c = open('k3')
  for (const w of [b, c]) w.c.abort()
  await Promise.all([b.p, c.p])
})

function rawHttpGet(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    req.end()
  })
}

/** Reference unoptimized item compaction (pre-optimization baseline) for equivalence checks. */
function referenceItems(events) {
  const clip = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s)
  const detail = (input) => {
    if (!input || typeof input !== 'object') return ''
    const v = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.query ?? input.url ?? input.description ?? input.op
    return clip(typeof v === 'string' ? v : JSON.stringify(input), 240)
  }
  const out = []
  const tools = new Map()
  const approvals = new Map()
  for (const ev of events) {
    const d = ev.data
    if (ev.type === 'user' || ev.type === 'text') {
      const text = String(d.text ?? '')
      const last = out.at(-1)
      if (ev.type === 'text' && last?.kind === 'text') last.text = clip(last.text + '\n\n' + text, 16_000)
      else if (text.trim()) out.push({ kind: ev.type, text: clip(text, 16_000) })
    } else if (ev.type === 'error') out.push({ kind: 'error', text: clip(String(d.message ?? 'Failed'), 2000) })
    else if (ev.type === 'tool_call') {
      const t = { kind: 'tool', name: String(d.name ?? 'tool'), detail: detail(d.input), state: 'running' }
      tools.set(String(d.id), t)
      out.push(t)
    } else if (ev.type === 'tool_result') {
      const t = tools.get(String(d.id))
      if (t) t.state = d.isError === true ? 'error' : 'done'
    } else if (ev.type === 'approval' && d.approvalId) {
      const id = String(d.approvalId)
      const known = approvals.get(id)
      if (known) known.status = String(d.status ?? known.status)
      else {
        const a = { kind: 'approval', id, tool: String(d.tool ?? 'tool'), detail: detail(d.input), status: String(d.status ?? 'pending') }
        approvals.set(id, a)
        out.push(a)
      }
    }
  }
  return out
}

test('thread() matches unoptimized output byte-for-byte across resumes, edits, deletes, pruning, errors and gzip', async t => {
  const root = mkdtempSync(join(tmpdir(), 'remote-equiv-'))
  const dbPath = join(root, 'harness.db')
  const phoneHome = join(root, 'phone')
  const token = 'c'.repeat(40)
  const bus = new EventEmitter()

  const db = await loadModule('src/main/db.ts', {
    './bus': { bus },
    './paths': { paths: { home: root, db: dbPath } },
    './meeting-privacy': { persistedMeetingEvent: (_t, d) => d }
  })
  db.openDb()
  const { remote } = await loadModule('src/main/remote.ts', {
    './bus': { bus },
    './db': db,
    './gateways': { gatewayStatuses: () => [] },
    './gateways/commands': { currentThread: (k) => k },
    './ops': { invoke: async (op, args) => op === 'runs_list' ? db.listRuns(args) : [] },
    './errors': { UsageError }
  })

  write(join(phoneHome, 'tokens.json'), { owner: digest(token) })
  const service = new PhoneService({ home: phoneHome, remote })
  await service.start(0)
  const port = service.server.address().port
  t.after(() => { service.stop(); db.getDb().close(); rmSync(root, { recursive: true, force: true }) })

  const key = 'ui:equiv'
  const baseTs = Date.now() - 40 * 86_400_000
  const mkRun = (id, status, offset, extra = {}) => ({
    id, title: id, provider: 'claude', model: 'claude-sonnet-4-6', status, trigger: 'ui', triggerRef: null,
    conversationKey: key, cwd: '/tmp', prompt: 'hi', sessionId: null, parentRunId: null, result: null, error: null,
    usage: null, createdAt: baseTs + offset, startedAt: baseTs + offset + 1,
    finishedAt: ['succeeded', 'failed', 'cancelled'].includes(status) ? baseTs + offset + 100 : null,
    ...extra
  })

  // Seed finished, failed, and active runs with diverse events including non-boolean isError and large outputs.
  db.insertRun(mkRun('r1', 'succeeded', 1000))
  db.appendEvent('r1', 'user', { text: 'check repo' })
  db.appendEvent('r1', 'thinking', { text: 'x'.repeat(4000) })
  db.appendEvent('r1', 'tool_call', { id: 'tc1', name: 'Bash', input: { command: 'git status' } })
  db.appendEvent('r1', 'tool_result', { id: 'tc1', output: 'y'.repeat(6000), isError: false })
  db.appendEvent('r1', 'tool_call', { id: 'tc2', name: 'Bash', input: { command: 'false' } })
  db.appendEvent('r1', 'tool_result', { id: 'tc2', output: 'boom', isError: true })
  db.appendEvent('r1', 'tool_call', { id: 'tc3', name: 'Read', input: { file_path: '/tmp/a' } })
  db.appendEvent('r1', 'tool_result', { id: 'tc3', output: 'ok', isError: 1 }) // non-boolean 1 must NOT be treated as error
  db.appendEvent('r1', 'approval', { approvalId: 'ap1', tool: 'Bash', input: { command: 'rm -rf' }, status: 'pending' })
  db.appendEvent('r1', 'approval', { approvalId: 'ap1', tool: 'Bash', status: 'denied' })
  db.appendEvent('r1', 'text', { text: 'First part.' })
  db.appendEvent('r1', 'text', { text: 'Second part.' })

  db.insertRun(mkRun('r2', 'failed', 2000, { error: 'Tool crashed' }))
  db.appendEvent('r2', 'user', { text: 'run failing job' })
  db.appendEvent('r2', 'error', { message: 'Process exited 1' })

  db.insertRun(mkRun('r3', 'running', 3000))
  db.appendEvent('r3', 'user', { text: 'live turn' })
  db.appendEvent('r3', 'text', { text: 'Working...' })

  const assertEquivalent = async (label) => {
    const auth = { Authorization: `Bearer ${token}` }
    const path = `/v1/jarvis/thread?key=${encodeURIComponent(key)}`
    const plain = await rawHttpGet(port, path, auth)
    assert.equal(plain.status, 200, label)
    assert.equal(plain.headers['content-encoding'], undefined, `${label}: no Accept-Encoding must not compress`)
    assert.equal(plain.headers['vary'], 'Accept-Encoding', label)

    const gz = await rawHttpGet(port, path, { ...auth, 'Accept-Encoding': 'gzip' })
    assert.equal(gz.status, 200, label)
    const bodyGz = gz.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(gz.raw) : gz.raw
    assert.equal(bodyGz.toString('utf8'), plain.raw.toString('utf8'), `${label}: gzip decompressed bytes must match plain JSON byte-for-byte`)

    const q0 = await rawHttpGet(port, path, { ...auth, 'Accept-Encoding': 'gzip;q=0' })
    assert.equal(q0.headers['content-encoding'], undefined, `${label}: gzip;q=0 must not compress`)

    const actual = JSON.parse(plain.raw.toString('utf8'))
    const runs = db.listRuns({ conversationKey: key, limit: 40 }).reverse()
    const expectedRuns = runs.map((r) => ({
      id: r.id, status: r.status, provider: r.provider, model: r.model, trigger: r.trigger,
      createdAt: r.createdAt, finishedAt: r.finishedAt, error: r.error,
      items: referenceItems(db.listEvents(r.id)),
      live: actual.runs.find((x) => x.id === r.id)?.live ?? ''
    }))
    assert.equal(JSON.stringify(actual.runs), JSON.stringify(expectedRuns), `${label}: runs payload must match unoptimized reference byte-for-byte`)
    return { actual, plain, gz }
  }

  // 1. Initial cold + warm cache hit
  await assertEquivalent('cold')
  await assertEquivalent('warm')

  // 2. Resume/continue a finished run after caching it
  db.updateRun('r1', { status: 'running', finishedAt: null })
  db.appendEvent('r1', 'text', { text: 'Continued after resume.' })
  await assertEquivalent('resumed-running')
  db.updateRun('r1', { status: 'succeeded', finishedAt: baseTs + 5000 })
  await assertEquivalent('resumed-finished')

  // 3. Edit a finished run's error/status
  db.updateRun('r2', { status: 'cancelled', error: 'Cancelled by user' })
  await assertEquivalent('edited-run')

  // 4. Delete a run
  db.getDb().prepare('DELETE FROM runs WHERE id = ?').run('r2')
  await assertEquivalent('deleted-run')

  // 5. Prune historical tool_call/tool_result events (must invalidate cache)
  const pruned = db.pruneEvents(7)
  assert.ok(pruned > 0, 'pruneEvents should delete old tool_call/tool_result rows')
  await assertEquivalent('after-prune')

  // 6. Verify large response actually uses gzip when Accept-Encoding: gzip is sent
  for (let i = 0; i < 20; i++) db.appendEvent('r3', 'text', { text: `Paragraph ${i}: ${'detail '.repeat(30)}` })
  const { plain, gz } = await assertEquivalent('large-gzip')
  assert.equal(gz.headers['content-encoding'], 'gzip')
  assert.ok(gz.raw.length < plain.raw.length / 3, `expected gzip (${gz.raw.length}) << plain (${plain.raw.length})`)
})

test('dropped connection mid-long-poll releases request slot and waiters without leaking', async t => {
  const bus = new EventEmitter()
  const { remote } = await loadModule('src/main/remote.ts', {
    './gateways/commands': { currentThread: key => key },
    './bus': { bus },
    './db': { getRun: () => null, listEvents: () => [], listThreadEvents: () => [] },
    './gateways': { gatewayStatuses: () => [] },
    './ops': { invoke: async () => [] }
  })
  const f = await listener(t, remote)
  const port = f.service.server.address().port
  const token = 'a'.repeat(40)
  const first = await f.request('/v1/jarvis/thread?key=ui:drop')
  assert.equal(first.status, 200)

  // Open and abruptly destroy 6 long-polls (more than MAX_WAITING=2 and approaching listener cap 8).
  for (let i = 0; i < 6; i++) {
    await new Promise((resolve) => {
      const req = http.request({
        host: '127.0.0.1', port, method: 'GET',
        path: `/v1/jarvis/thread?key=ui:drop&since=${encodeURIComponent(first.data.version)}`,
        headers: { Authorization: `Bearer ${token}` }
      })
      req.on('error', () => {})
      req.end()
      setTimeout(() => { req.destroy(); setTimeout(resolve, 40) }, 30)
    })
  }

  assert.equal(f.service.requests, 0, 'all aborted request slots must be released')
  // A fresh poll after the drops must still succeed (proving waitingTotal and waiters did not leak).
  const after = await f.request('/v1/jarvis/thread?key=ui:drop')
  assert.equal(after.status, 200)
})

async function slotFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'remote-slots-'))
  const bus = new EventEmitter()
  const db = await loadModule('src/main/db.ts', {
    './bus': { bus },
    './paths': { paths: { home: root, db: join(root, 'harness.db') } },
    './meeting-privacy': { persistedMeetingEvent: (_t, d) => d }
  })
  db.openDb()
  t.after(() => { db.getDb().close(); rmSync(root, { recursive: true, force: true }) })
  const reads = []
  const { remote } = await loadModule('src/main/remote.ts', {
    './bus': { bus },
    './db': { ...db, getRun: id => { reads.push(id); return db.getRun(id) } },
    './gateways': { gatewayStatuses: () => [] },
    './gateways/commands': { currentThread: k => k },
    './ops': { invoke: async (op, args) => op === 'runs_list' ? db.listRuns(args) : [] },
    './errors': { UsageError }
  })
  const thread = key => remote('GET', new URL(`http://x/v1/jarvis/thread?key=${key}`), async () => ({}), new AbortController().signal)
  await thread('ui:0')
  const run = (id, conversationKey, status = 'running') => ({
    id, title: id, provider: 'claude', model: null, status, trigger: 'ui', triggerRef: null, conversationKey, cwd: '/tmp', prompt: 'hi',
    sessionId: null, parentRunId: null, result: null, error: null, usage: null, createdAt: 1, startedAt: 1, finishedAt: null
  })
  return { bus, db, reads, thread, run }
}

test('a streaming run without a chat is looked up once, and again after it changes', async t => {
  const { bus, db, reads, thread, run } = await slotFixture(t)
  const stream = (id, n) => { for (let i = 0; i < n; i++) bus.emit('run:delta', { runId: id, text: 'x' }) }
  db.insertRun(run('solo', null))
  stream('solo', 100)
  for (let i = 0; i < 20; i++) db.appendEvent('solo', 'tool_call', { id: `t${i}`, name: 'Bash' })
  assert.deepEqual(reads, ['solo'])

  // The run joins a chat: the update that announces it, or a bulk import that names no run, drops the old answer.
  for (const [chat, announce] of [['ui:1', () => db.updateRun('solo', { title: 'joined' })], ['ui:2', () => bus.emit('run:update', null)]]) {
    db.getDb().prepare('UPDATE runs SET conversation_key = ? WHERE id = ?').run(chat, 'solo')
    announce()
    const before = (await thread(chat)).version
    stream('solo', 1)
    const after = await thread(chat)
    assert.notEqual(after.version, before)
    assert.match(after.runs[0].live, /x$/)
    db.getDb().prepare('UPDATE runs SET conversation_key = NULL WHERE id = ?').run('solo')
    db.updateRun('solo', { title: 'alone' })
    stream('solo', 1)
  }

  // Events seen before the row exists must not hide the chat it is then stored with.
  const missing = reads.length
  stream('late', 3)
  assert.equal(reads.length - missing, 3)
  db.getDb().prepare("INSERT INTO runs (id,title,provider,status,trigger,conversation_key,cwd,prompt,created_at) VALUES ('late','late','claude','running','ui','ui:late','/tmp','hi',1)").run()
  stream('late', 1)
  assert.equal((await thread('ui:late')).runs[0].live, 'x')
})

test('cached run lookups wake the same chats as reading every run from the database', async t => {
  const { bus, db, reads, thread, run } = await slotFixture(t)
  let seed = 20261225
  const pick = n => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor(seed / 2 ** 32 * n) }
  const chats = ['ui:0', 'ui:1', 'ui:2']
  // The uncached lookup this replaced: every event reads its run.
  const live = new Map(), touches = new Map(chats.map(c => [c, 0]))
  let total = 0
  const touch = key => { if (key) touches.set(key, ++total) }
  bus.on('run:update', r => {
    if (r?.conversationKey) { if (r.status !== 'running') live.delete(r.id); touch(r.conversationKey) }
  })
  bus.on('run:event', ev => {
    const key = db.getRun(ev.runId)?.conversationKey
    if (key && ['text', 'tool_call'].includes(ev.type)) live.delete(ev.runId)
    touch(key)
  })
  bus.on('run:delta', d => {
    const key = db.getRun(d.runId)?.conversationKey
    if (key) live.set(d.runId, (live.get(d.runId) ?? '') + d.text)
    touch(key)
  })
  bus.on('approval:update', a => touch(db.getRun(a.runId)?.conversationKey))

  const ids = []
  const start = reads.length
  let lookups = 0
  for (let step = 0; step < 6000; step++) {
    const op = pick(100)
    const id = ids.length && pick(50) ? ids[Math.max(0, ids.length - 1 - pick(12))] : `unknown-${pick(5)}`
    const known = ids.includes(id)
    if (op < 2 || !ids.length) {
      const next = `r${ids.length}`
      ids.push(next)
      db.insertRun(run(next, pick(2) ? chats[pick(3)] : null))
    } else if (op < 6) { if (known) db.updateRun(id, { status: pick(3) ? 'running' : 'succeeded' }) }
    else if (op < 7) bus.emit('run:update', null)
    else if (op < 9) { if (known) { db.getDb().prepare('UPDATE runs SET conversation_key = ? WHERE id = ? AND conversation_key IS NULL').run(chats[pick(3)], id); db.updateRun(id, { title: 'moved' }) } }
    else if (op < 20) { lookups++; bus.emit('run:event', { runId: id, type: ['text', 'tool_call', 'usage'][pick(3)], data: {} }) }
    else if (op < 23) { lookups++; bus.emit('approval:update', { runId: id }) }
    else { lookups++; bus.emit('run:delta', { runId: id, text: String(step % 10) }) }

    if (step % 25 === 0) for (const chat of chats) {
      const got = await thread(chat)
      assert.equal(Number(got.version.split('.')[1]), touches.get(chat), `${chat} at step ${step}`)
      for (const r of got.runs) assert.equal(r.live, r.status === 'running' ? live.get(r.id) ?? '' : '', `${r.id} at step ${step}`)
    }
  }
  assert.ok(reads.length - start < lookups / 2)
})
