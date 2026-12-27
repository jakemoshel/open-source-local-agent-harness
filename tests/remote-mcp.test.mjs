import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, request as forward } from 'node:http'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { deferred, loadModule } from './load-module.mjs'

test('remote Jarvis requires an invite, password, owner approvals and the paired bearer', async (t) => {
  const origin = 'https://jarvis.example.test'
  const password = 'fixture-password'
  const notices = []
  const runs = []
  const sessions = []
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  let calendarWait
  let truncated = false
  const slowSession = deferred()
  const start = new Date(Date.now() + 60_000).toISOString()
  const middle = new Date(Date.now() + 120_000).toISOString()
  const end = new Date(Date.now() + 240_000).toISOString()
  const { createRemoteMcp } = await loadModule('src/main/remote-mcp.ts')
  const { listener, ownerText } = createRemoteMcp(origin, password, {
    async notify(text) { notices.push(text) },
    async execute(prompt) {
      runs.push(prompt)
      return { runId: 'calendar-1', status: 'succeeded', reply: '9 AM' }
    },
    async runSession(input) {
      sessions.push(input)
      if (input.prompt === 'Run a longer task') await slowSession.promise
      return { runId: 'owner-run', status: 'succeeded', reply: 'Session reply' }
    },
    async calendarSnapshot() {
      calendarWait?.started.resolve()
      await calendarWait?.finish.promise
      return { truncated, events: [
        { start, end: middle, isFree: false, title: 'Private appointment' },
        { start: middle, end, isFree: false, location: 'Private location' },
        { start, end, isFree: true }
      ] }
    }
  })
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const host = new URL(origin).host
  // Match the HTTPS proxy's forwarded Host without relying on fetch's Host override support.
  const proxy = createServer((req, res) => {
    const upstream = forward({
      hostname: '127.0.0.1', port: listener.address().port, path: req.url, method: req.method,
      headers: { ...req.headers, host: req.headers['x-fixture-host'] ?? host }
    }, response => {
      res.writeHead(response.statusCode, response.headers)
      response.pipe(res)
    })
    req.pipe(upstream)
  }).listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  const url = new URL(`http://127.0.0.1:${proxy.address().port}`)
  t.after(() => {
    proxy.close(); proxy.closeAllConnections()
    listener.close(); listener.closeAllConnections()
  })
  const pair = (invite, pass = password, source = origin) => fetch(new URL('/pair', url), {
    method: 'POST', headers: { host, origin: source },
    body: new URLSearchParams({ invite, password: pass })
  })
  const invite = ownerText('JARVIS MCP INVITE').match(/[A-Za-z0-9_-]{43}/)[0]
  assert.equal((await fetch(url, { headers: { 'x-fixture-host': 'other.example' } })).status, 403)
  assert.equal((await pair('a'.repeat(43))).status, 403)
  assert.equal((await pair(invite, 'wrong')).status, 403)
  assert.equal((await pair(invite, password, 'https://other.example')).status, 403)
  assert.equal(notices.length, 0)
  assert.equal((await pair(invite)).status, 202)
  assert.equal((await pair(invite)).status, 202)
  assert.equal(notices.length, 1)
  assert.match(notices[0], /^Someone tried to connect/)
  assert.equal((await fetch(new URL('/mcp', url), {
    method: 'POST', headers: { host, authorization: `Bearer ${invite}` }
  })).status, 401)

  const approval = notices[0].match(/ALLOW ([a-f0-9]{16})/)[1]
  assert.match(ownerText(`JARVIS MCP ALLOW ${approval}`), /approved/)
  const claim = await pair(invite)
  assert.equal(claim.status, 200)
  const bearer = (await claim.text()).match(/Bearer ([A-Za-z0-9_-]{43})/)[1]
  assert.notEqual(bearer, invite)
  assert.equal((await pair(invite)).status, 403)

  const client = new Client({ name: 'test-agent', version: '1.0.0' })
  t.after(() => client.close())
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', url), {
    requestInit: { headers: { host, authorization: `Bearer ${bearer}` } }
  }))
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['check_availability', 'ask_jarvis', 'jarvis_result'])
  const availability = await client.callTool({ name: 'check_availability', arguments: { start, end } })
  assert.deepEqual(availability.structuredContent, { status: 'done', busy: [{ start, end }] })
  assert.equal(notices.length, 1)
  truncated = true
  assert.equal((await client.callTool({ name: 'check_availability', arguments: { start, end } })).structuredContent.status, 'unavailable')
  truncated = false
  const prompt = 'When is the first meeting tomorrow?'
  const ask = async () => (await client.callTool({ name: 'ask_jarvis', arguments: { prompt } })).structuredContent
  const request = await ask()
  assert.equal(request.status, 'pending')
  assert.deepEqual(await ask(), request)
  assert.equal(notices.length, 2)
  assert.ok(notices[1].includes(prompt))
  assert.deepEqual(runs, [])
  const result = async () => (await client.callTool({
    name: 'jarvis_result', arguments: { requestId: request.requestId }
  })).structuredContent
  assert.deepEqual(await result(), { status: 'pending' })
  assert.match(ownerText('JARVIS MCP ALLOW 0000000000000000'), /No pending/)
  assert.match(ownerText(`JARVIS MCP ALLOW ${request.requestId}`), /task approved/)
  assert.deepEqual(await result(), { status: 'done', runId: 'calendar-1', runStatus: 'succeeded', reply: '9 AM' })
  assert.deepEqual(runs, [prompt])
  assert.match(ownerText(`JARVIS MCP ALLOW ${request.requestId}`), /No pending/)

  now += 61_000
  const denied = (await client.callTool({ name: 'ask_jarvis', arguments: { prompt: 'Where is the meeting?' } })).structuredContent
  assert.match(ownerText(`JARVIS MCP DENY ${denied.requestId}`), /denied/)
  assert.match(ownerText(`JARVIS MCP ALLOW ${denied.requestId}`), /No pending/)
  assert.deepEqual(runs, [prompt])

  const ownerInvite = ownerText('JARVIS MCP INVITE OWNER').match(/[A-Za-z0-9_-]{43}/)[0]
  assert.equal((await pair(ownerInvite)).status, 202)
  assert.match(notices.at(-1), /full Jarvis GUI sessions/)
  ownerText(`JARVIS MCP ALLOW ${notices.at(-1).match(/ALLOW ([a-f0-9]{16})/)[1]}`)
  const ownerBearer = (await (await pair(ownerInvite)).text()).match(/Bearer ([A-Za-z0-9_-]{43})/)[1]
  const owner = new Client({ name: 'owner-agent', version: '1.0.0' })
  t.after(() => owner.close())
  await owner.connect(new StreamableHTTPClientTransport(new URL('/mcp', url), {
    requestInit: { headers: { host, authorization: `Bearer ${ownerBearer}` } }
  }))
  const open = async (args) => (await owner.callTool({ name: 'start_session', arguments: args })).structuredContent
  assert.deepEqual((await owner.listTools()).tools.map(tool => tool.name), ['start_session', 'jarvis_result'])
  const args = { prompt: 'Start working', clientRequestId: randomUUID(), provider: 'codex' }
  const opened = await open(args)
  assert.match(opened.conversationKey, /^ui:/)
  assert.equal((await open(args)).requestId, opened.requestId)
  assert.equal((await open({ ...args, prompt: 'Changed prompt' })).status, 'conflict')
  const ownerResult = await owner.callTool({ name: 'jarvis_result', arguments: { requestId: opened.requestId } })
  assert.deepEqual(ownerResult.structuredContent, {
    status: 'done', conversationKey: opened.conversationKey, runId: 'owner-run', runStatus: 'succeeded', reply: 'Session reply'
  })
  assert.deepEqual((await client.callTool({ name: 'jarvis_result', arguments: { requestId: opened.requestId } })).structuredContent, { status: 'unknown' })
  const followup = await open({ prompt: 'Keep going', conversationKey: opened.conversationKey, clientRequestId: randomUUID() })
  assert.equal(followup.conversationKey, opened.conversationKey)
  assert.deepEqual(sessions.map(session => session.conversationKey), [opened.conversationKey, opened.conversationKey])
  assert.deepEqual(sessions.map(session => session.prompt), ['Start working', 'Keep going'])
  assert.deepEqual(sessions.map(session => session.provider), ['codex', 'codex'])
  const slowArgs = { prompt: 'Run a longer task', clientRequestId: randomUUID() }
  const slow = await open(slowArgs)
  const nextArgs = { prompt: 'After the long task', conversationKey: slow.conversationKey, clientRequestId: randomUUID() }
  assert.equal((await open(nextArgs)).status, 'busy')
  assert.equal(sessions.some(session => session.prompt === nextArgs.prompt), false)
  now += 65 * 60_000
  assert.equal((await open(slowArgs)).requestId, slow.requestId)
  slowSession.resolve()
  const slowResult = await owner.callTool({ name: 'jarvis_result', arguments: { requestId: slow.requestId } })
  assert.equal(slowResult.structuredContent.status, 'done')
  assert.equal((await open(nextArgs)).conversationKey, slow.conversationKey)
  assert.equal(notices.length, 4)

  calendarWait = { started: deferred(), finish: deferred() }
  const inFlight = client.callTool({ name: 'check_availability', arguments: {
    start: new Date(now - 120_000).toISOString(), end: new Date(now + 120_000).toISOString()
  } })
  await calendarWait.started.promise
  ownerText('JARVIS MCP RESET')
  calendarWait.finish.resolve()
  assert.deepEqual((await inFlight).structuredContent, { status: 'revoked' })
  assert.equal((await fetch(new URL('/mcp', url), {
    method: 'POST', headers: { host, authorization: `Bearer ${bearer}` }
  })).status, 401)
})

test('remote task policy exposes read-only calendar and excludes shell, other accounts and settings', async () => {
  const { KIND_POLICY, harnessOpAllowed } = await loadModule('src/main/run-kinds.ts')
  const policy = KIND_POLICY['remote-mcp']
  assert.equal(policy.fullTools, false)
  assert.equal(policy.envFile, false)
  assert.equal(harnessOpAllowed('remote-mcp', 'calendar_view'), true)
  for (const op of ['calendar_create', 'env_set', 'send_to_user', 'memory_search', 'start_run']) {
    assert.equal(harnessOpAllowed('remote-mcp', op), false)
  }
  assert.equal(policy.toolAllowed('Bash', { command: 'whoami' }), false)
})
