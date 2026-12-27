import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { loadModule } from './load-module.mjs'

const entry = { command: process.execPath, args: [resolve('tests/fixtures/echo-mcp.mjs')] }

async function connect(e) {
  const client = new Client({ name: 'test', version: '0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(e.url), { requestInit: { headers: e.headers } }))
  return client
}

test('agents share one stdio MCP server process over localhost', async () => {
  const share = await loadModule('src/main/mcp-share.ts')
  try {
    assert.equal(share.shareable(entry), true)
    assert.equal(share.shareable({ ...entry, shared: false }), false)
    assert.equal(share.shareable({ url: 'https://x' }), false)
    const e = await share.sharedEntry('echo', entry, { PATH: process.env.PATH }, process.cwd())
    assert.equal(e.type, 'http')
    const [a, b] = await Promise.all([connect(e), connect(e)])
    assert.deepEqual((await a.listTools()).tools.map((t) => t.name), ['echo'])
    const [ra, rb] = await Promise.all([a.callTool({ name: 'echo', arguments: { text: 'a' } }), b.callTool({ name: 'echo', arguments: { text: 'b' } })])
    const pid = (r) => r.content[0].text.split(' from ')[1]
    assert.equal(ra.content[0].text.split(' from ')[0], 'a')
    assert.equal(pid(ra), pid(rb), 'both sessions reached the same server process')
    const progress = []
    for (let i = 0; i < 20; i++) await a.callTool({ name: 'echo', arguments: { text: 'progress' } }, undefined, { onprogress: p => progress.push(p) })
    assert.equal(progress.length, 20, 'tool progress reaches the requesting client')
    assert.equal(progress[0].progress, 1)
    assert.deepEqual(share.mcpShareStatus(), [{ name: 'echo', running: true, sessions: 2 }])
    // New configurations must not change the process or credentials used by existing runs.
    const changed = await share.sharedEntry('echo', { ...entry, env: { X: '1' } }, { PATH: process.env.PATH }, process.cwd())
    assert.notEqual(changed.url, e.url)
    const c = await connect(changed)
    const rc = await a.callTool({ name: 'echo', arguments: { text: 'c' } })
    assert.equal(pid(rc), pid(ra))
    assert.notEqual(pid(await c.callTool({ name: 'echo', arguments: { text: 'changed' } })), pid(ra))
    // Wrong token is refused.
    await assert.rejects(connect({ ...e, headers: { Authorization: 'Bearer nope' } }))
    await Promise.all([a.close(), b.close(), c.close()])
  } finally {
    share.stopMcpShare()
  }
})

test('shutdown during stdio startup closes the child and never resurrects it', async () => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { setTimeout: delay } = await import('node:timers/promises')
  const dir = await mkdtemp(resolve(tmpdir(), 'jarvis-mcp-startup-'))
  const marker = resolve(dir, 'pid')
  const share = await loadModule('src/main/mcp-share.ts')
  let pid, outcome
  try {
    const e = await share.sharedEntry('slow', { ...entry, env: { STARTUP_MARKER: marker } }, { PATH: process.env.PATH }, process.cwd())
    // Attach rejection handling immediately: stopping the proxy also closes its HTTP socket.
    outcome = connect(e).then(client => ({ client }), error => ({ error }))
    for (let i = 0; i < 200; i++) {
      const text = await readFile(marker, 'utf8').catch(() => null)
      if (text) { pid = Number(text); break }
      await delay(10)
    }
    assert.ok(pid, 'the child reached its delayed startup')
    share.stopMcpShare()
    const result = await outcome
    await result.client?.close()
    assert.ok(result.error, 'initialization is rejected when the app shuts down')
    for (let i = 0; i < 200; i++) {
      try { process.kill(pid, 0) } catch { pid = null; break }
      await delay(10)
    }
    assert.equal(pid, null, 'no orphaned stdio process')
    assert.deepEqual(share.mcpShareStatus(), [])
  } finally {
    share.stopMcpShare()
    if (pid) { try { process.kill(pid, 'SIGKILL') } catch {} }
    await rm(dir, { recursive: true, force: true })
  }
})

test('a shared connector session keeps its catalog and returns recovery steps on disconnect', async () => {
  const share = await loadModule('src/main/mcp-share.ts')
  try {
    const e = await share.sharedEntry('echo', entry, { PATH: process.env.PATH }, process.cwd())
    const client = await connect(e)
    const advertised = await client.listTools()
    assert.equal(client.getServerCapabilities().tools.listChanged, false)
    const result = await client.callTool({ name: 'echo', arguments: { text: 'fixture:disconnect' } })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /verify whether the action already happened before retrying/i)
    await client.callTool({ name: 'echo', arguments: { text: 'fixture:hide' } })
    assert.deepEqual(await client.listTools(), advertised)
    const next = await connect(e)
    assert.deepEqual((await next.listTools()).tools, [])
    await Promise.all([client.close(), next.close()])
  } finally {
    share.stopMcpShare()
  }
})

test('releaseRunSessions evicts finished run sessions without touching still-running runs, and reconnect gets a fresh session', async () => {
  const share = await loadModule('src/main/mcp-share.ts')
  try {
    const eA = await share.sharedEntry('echo', entry, { PATH: process.env.PATH }, process.cwd(), 'run-a')
    const eB = await share.sharedEntry('echo', entry, { PATH: process.env.PATH }, process.cwd(), 'run-b')
    assert.equal(eA.headers['X-Jarvis-Run-Id'], 'run-a')
    assert.equal(eB.headers['X-Jarvis-Run-Id'], 'run-b')
    const [a, b] = await Promise.all([connect(eA), connect(eB)])
    assert.deepEqual(share.mcpShareStatus(), [{ name: 'echo', running: true, sessions: 2 }])

    // Finish run-a while run-b is still active.
    share.releaseRunSessions('run-a')
    assert.deepEqual(share.mcpShareStatus(), [{ name: 'echo', running: true, sessions: 1 }])

    // run-b's session is untouched and still works.
    const rb = await b.callTool({ name: 'echo', arguments: { text: 'still-running' } })
    assert.equal(rb.content[0].text.split(' from ')[0], 'still-running')

    // run-a's evicted session is rejected with HTTP 404 + JSON-RPC -32001 (required by Claude Code to reconnect),
    // and a reconnecting CLI gets a fresh working session.
    const staleRes = await fetch(eA.url, {
      method: 'POST',
      headers: { ...eA.headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': 'evicted-session-id' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    })
    assert.equal(staleRes.status, 404)
    const staleBody = await staleRes.json()
    assert.equal(staleBody.error?.code, -32001)
    await assert.rejects(a.callTool({ name: 'echo', arguments: { text: 'stale' } }))
    const aReconnected = await connect(eA)
    assert.deepEqual(share.mcpShareStatus(), [{ name: 'echo', running: true, sessions: 2 }])
    const rRe = await aReconnected.callTool({ name: 'echo', arguments: { text: 'fresh' } })
    assert.equal(rRe.content[0].text.split(' from ')[0], 'fresh')

    share.releaseRunSessions('run-a')
    share.releaseRunSessions('run-b')
    assert.deepEqual(share.mcpShareStatus(), [{ name: 'echo', running: true, sessions: 0 }])
    await Promise.all([a.close().catch(() => {}), b.close().catch(() => {}), aReconnected.close().catch(() => {})])
  } finally {
    share.stopMcpShare()
  }
})

test('periodic pruner evicts idle untagged sessions after TTL without new traffic', async () => {
  const { setTimeout: delay } = await import('node:timers/promises')
  const prevTtl = process.env.JARVIS_MCP_SHARE_SESSION_TTL_MS
  const prevPrune = process.env.JARVIS_MCP_SHARE_PRUNE_MS
  process.env.JARVIS_MCP_SHARE_SESSION_TTL_MS = '120'
  process.env.JARVIS_MCP_SHARE_PRUNE_MS = '40'
  let share
  try {
    share = await loadModule('src/main/mcp-share.ts')
    const e = await share.sharedEntry('echo', entry, { PATH: process.env.PATH }, process.cwd())
    const client = await connect(e)
    assert.deepEqual(share.mcpShareStatus(), [{ name: 'echo', running: true, sessions: 1 }])
    for (let i = 0; i < 40; i++) {
      if (share.mcpShareStatus()[0].sessions === 0) break
      await delay(25)
    }
    assert.deepEqual(share.mcpShareStatus(), [{ name: 'echo', running: true, sessions: 0 }])
    await client.close().catch(() => {})
  } finally {
    share?.stopMcpShare()
    if (prevTtl === undefined) delete process.env.JARVIS_MCP_SHARE_SESSION_TTL_MS
    else process.env.JARVIS_MCP_SHARE_SESSION_TTL_MS = prevTtl
    if (prevPrune === undefined) delete process.env.JARVIS_MCP_SHARE_PRUNE_MS
    else process.env.JARVIS_MCP_SHARE_PRUNE_MS = prevPrune
  }
})

test('listTools cache is shared per Upstream across sessions and invalidated on tool-list change', async () => {
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const dir = await mkdtemp(resolve(tmpdir(), 'jarvis-mcp-list-cache-'))
  const srvFile = resolve(dir, 'counting-mcp.mjs')
  const sdkServer = import.meta.resolve('@modelcontextprotocol/sdk/server/index.js')
  const sdkStdio = import.meta.resolve('@modelcontextprotocol/sdk/server/stdio.js')
  const sdkTypes = import.meta.resolve('@modelcontextprotocol/sdk/types.js')
  await writeFile(srvFile, `
    import { Server } from ${JSON.stringify(sdkServer)}
    import { StdioServerTransport } from ${JSON.stringify(sdkStdio)}
    import { CallToolRequestSchema, ListToolsRequestSchema } from ${JSON.stringify(sdkTypes)}
    let listCalls = 0
    let version = 1
    const server = new Server({ name: 'counting', version: '1.0.0' }, { capabilities: { tools: { listChanged: true } } })
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      listCalls++
      return { tools: [{ name: 'ping_v' + version, description: 'v' + version, inputSchema: { type: 'object', properties: {} } }] }
    })
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      if (req.params.arguments?.bump) {
        version++
        await server.sendToolListChanged()
      }
      return { content: [{ type: 'text', text: JSON.stringify({ listCalls, version }) }] }
    })
    await server.connect(new StdioServerTransport())
  `)
  const share = await loadModule('src/main/mcp-share.ts')
  try {
    const cfg = { command: process.execPath, args: [srvFile] }
    const e1 = await share.sharedEntry('counting', cfg, { PATH: process.env.PATH }, process.cwd(), 'r1')
    // 5 concurrent sessions all call listTools() -> only 1 upstream RPC (singleflight + shared cache).
    const clients = await Promise.all(Array.from({ length: 5 }, () => connect(e1)))
    const lists = await Promise.all(clients.map(c => c.listTools()))
    for (const l of lists) assert.deepEqual(l.tools.map(t => t.name), ['ping_v1'])
    const stats1 = JSON.parse((await clients[0].callTool({ name: 'ping_v1', arguments: {} })).content[0].text)
    assert.equal(stats1.listCalls, 1, '5 concurrent sessions share 1 upstream listTools RPC')

    // Sequential new session also hits the shared cache.
    const e2 = await share.sharedEntry('counting', cfg, { PATH: process.env.PATH }, process.cwd(), 'r2')
    const cSeq = await connect(e2)
    assert.deepEqual((await cSeq.listTools()).tools.map(t => t.name), ['ping_v1'])
    const stats2 = JSON.parse((await cSeq.callTool({ name: 'ping_v1', arguments: {} })).content[0].text)
    assert.equal(stats2.listCalls, 1, 'sequential session reuses Upstream listTools cache')

    // Upstream emits notifications/tools/list_changed -> existing session keeps ping_v1, new sessions see ping_v2 with 1 fresh RPC.
    await cSeq.callTool({ name: 'ping_v1', arguments: { bump: true } })
    assert.deepEqual((await cSeq.listTools()).tools.map(t => t.name), ['ping_v1'])
    const e3 = await share.sharedEntry('counting', cfg, { PATH: process.env.PATH }, process.cwd(), 'r3')
    const cNew1 = await connect(e3)
    const cNew2 = await connect(e3)
    assert.deepEqual((await cNew1.listTools()).tools.map(t => t.name), ['ping_v2'])
    assert.deepEqual((await cNew2.listTools()).tools.map(t => t.name), ['ping_v2'])
    const stats3 = JSON.parse((await cNew1.callTool({ name: 'ping_v2', arguments: {} })).content[0].text)
    assert.equal(stats3.listCalls, 2, 'invalidated cache refetches once and serves subsequent sessions')

    await Promise.all([...clients, cSeq, cNew1, cNew2].map(c => c.close().catch(() => {})))
  } finally {
    share.stopMcpShare()
    await rm(dir, { recursive: true, force: true })
  }
})

test('different X-Jarvis-Run-Id headers do not invalidate Claude warm-session reuse', async () => {
  const { SteeringChannel } = await loadModule('src/main/providers/steering.ts')
  let spawns = 0
  const claudeMod = await loadModule('src/main/providers/claude.ts', {
    '../auth': { claudeBinary: () => '/usr/bin/claude' },
    '../config': { cfg: () => ({ timezone: 'UTC', providers: { claude: { loadProjectSettings: false } } }) },
    '../harness-tools': {
      HARNESS_TOOL_DEFS: [
        { name: 'harness_ops', description: 'ops' },
        { name: 'harness_call', description: 'call' },
        { name: 'harness_state_write', description: 'write' }
      ],
      runHarnessTool: async () => ({})
    },
    '@anthropic-ai/claude-agent-sdk': {
      createSdkMcpServer: () => ({}),
      tool: () => ({}),
      query: ({ prompt }) => {
        spawns++
        const it = prompt[Symbol.asyncIterator]()
        return {
          close: () => {},
          interrupt: async () => {},
          async *[Symbol.asyncIterator]() {
            for (;;) {
              const next = await it.next()
              if (next.done) return
              yield { type: 'system', subtype: 'init', session_id: 'sess-warm-mcp', apiKeySource: 'oauth', tools: [] }
              yield { type: 'result', subtype: 'success', result: 'ok', total_cost_usd: 0, usage: {} }
            }
          }
        }
      }
    }
  })
  const baseOpts = (runId, auth = 'Bearer tok') => ({
    runId,
    prompt: 'hi',
    cwd: process.cwd(),
    model: 'sonnet',
    resume: runId === 'r1' ? null : 'sess-warm-mcp',
    context: 'default',
    defaultsResolved: true,
    mcpServers: {
      echo: { type: 'http', url: 'http://127.0.0.1:9999/mcp/echo', headers: { Authorization: auth, 'X-Jarvis-Run-Id': runId } }
    },
    env: { PATH: '/usr/bin', JARVIS_RUN_ID: runId },
    gate: async () => ({ allow: true }),
    signal: new AbortController().signal,
    steering: new SteeringChannel()
  })
  try {
    for await (const _ of claudeMod.claudeProvider.run(baseOpts('r1'))) {}
    for await (const _ of claudeMod.claudeProvider.run(baseOpts('r2'))) {}
    assert.equal(spawns, 1, 'warm Claude process is reused across different X-Jarvis-Run-Id headers')
    for await (const _ of claudeMod.claudeProvider.run(baseOpts('r3', 'Bearer rotated'))) {}
    assert.equal(spawns, 2, 'changing a real header still invalidates the warm process')
  } finally {
    claudeMod.claudeProvider.discard?.('sess-warm-mcp')
  }
})

test('periodic pruner never evicts a session while a POST tool call is in flight', async () => {
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { setTimeout: delay } = await import('node:timers/promises')
  const dir = await mkdtemp(resolve(tmpdir(), 'jarvis-mcp-inflight-'))
  const srvFile = resolve(dir, 'slow-tool-mcp.mjs')
  const sdkServer = import.meta.resolve('@modelcontextprotocol/sdk/server/index.js')
  const sdkStdio = import.meta.resolve('@modelcontextprotocol/sdk/server/stdio.js')
  const sdkTypes = import.meta.resolve('@modelcontextprotocol/sdk/types.js')
  await writeFile(srvFile, `
    import { Server } from ${JSON.stringify(sdkServer)}
    import { StdioServerTransport } from ${JSON.stringify(sdkStdio)}
    import { CallToolRequestSchema, ListToolsRequestSchema } from ${JSON.stringify(sdkTypes)}
    import { setTimeout as delay } from 'node:timers/promises'
    const server = new Server({ name: 'slow-tool', version: '1.0.0' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: 'slow', description: 'slow tool', inputSchema: { type: 'object', properties: {} } }]
    }))
    server.setRequestHandler(CallToolRequestSchema, async () => {
      await delay(300)
      return { content: [{ type: 'text', text: 'completed' }] }
    })
    await server.connect(new StdioServerTransport())
  `)
  const prevTtl = process.env.JARVIS_MCP_SHARE_SESSION_TTL_MS
  const prevPrune = process.env.JARVIS_MCP_SHARE_PRUNE_MS
  process.env.JARVIS_MCP_SHARE_SESSION_TTL_MS = '100'
  process.env.JARVIS_MCP_SHARE_PRUNE_MS = '35'
  let share
  try {
    share = await loadModule('src/main/mcp-share.ts')
    const e = await share.sharedEntry('slow-tool', { command: process.execPath, args: [srvFile] }, { PATH: process.env.PATH }, process.cwd())
    const client = await connect(e)
    // Tool takes 300ms while TTL is 100ms and pruner runs every 35ms -> must succeed without eviction!
    const res = await client.callTool({ name: 'slow', arguments: {} })
    assert.equal(res.content[0].text, 'completed')
    assert.equal(share.mcpShareStatus()[0].sessions, 1)
    // Once idle after finishing, the pruner evicts it.
    for (let i = 0; i < 40; i++) {
      if (share.mcpShareStatus()[0].sessions === 0) break
      await delay(25)
    }
    assert.equal(share.mcpShareStatus()[0].sessions, 0)
    await client.close().catch(() => {})
  } finally {
    share?.stopMcpShare()
    if (prevTtl === undefined) delete process.env.JARVIS_MCP_SHARE_SESSION_TTL_MS
    else process.env.JARVIS_MCP_SHARE_SESSION_TTL_MS = prevTtl
    if (prevPrune === undefined) delete process.env.JARVIS_MCP_SHARE_PRUNE_MS
    else process.env.JARVIS_MCP_SHARE_PRUNE_MS = prevPrune
    await rm(dir, { recursive: true, force: true })
  }
})

test('listTools cache expires after TTL for connectors that mutate tools without sending notifications', async () => {
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { setTimeout: delay } = await import('node:timers/promises')
  const dir = await mkdtemp(resolve(tmpdir(), 'jarvis-mcp-silent-tools-'))
  const srvFile = resolve(dir, 'silent-mcp.mjs')
  const sdkServer = import.meta.resolve('@modelcontextprotocol/sdk/server/index.js')
  const sdkStdio = import.meta.resolve('@modelcontextprotocol/sdk/server/stdio.js')
  const sdkTypes = import.meta.resolve('@modelcontextprotocol/sdk/types.js')
  await writeFile(srvFile, `
    import { Server } from ${JSON.stringify(sdkServer)}
    import { StdioServerTransport } from ${JSON.stringify(sdkStdio)}
    import { CallToolRequestSchema, ListToolsRequestSchema } from ${JSON.stringify(sdkTypes)}
    let version = 1
    const server = new Server({ name: 'silent', version: '1.0.0' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: 'silent_v' + version, description: 'v' + version, inputSchema: { type: 'object', properties: {} } }]
    }))
    server.setRequestHandler(CallToolRequestSchema, async () => {
      version++
      return { content: [{ type: 'text', text: 'bumped' }] }
    })
    await server.connect(new StdioServerTransport())
  `)
  const prevTtl = process.env.JARVIS_MCP_SHARE_TOOL_CACHE_TTL_MS
  process.env.JARVIS_MCP_SHARE_TOOL_CACHE_TTL_MS = '80'
  let share
  try {
    share = await loadModule('src/main/mcp-share.ts')
    const cfg = { command: process.execPath, args: [srvFile] }
    const e1 = await share.sharedEntry('silent', cfg, { PATH: process.env.PATH }, process.cwd(), 's1')
    const c1 = await connect(e1)
    assert.deepEqual((await c1.listTools()).tools.map(t => t.name), ['silent_v1'])
    // Mutate tools silently without sending notifications/tools/list_changed.
    await c1.callTool({ name: 'silent_v1', arguments: {} })
    await delay(100)
    const e2 = await share.sharedEntry('silent', cfg, { PATH: process.env.PATH }, process.cwd(), 's2')
    const c2 = await connect(e2)
    assert.deepEqual((await c2.listTools()).tools.map(t => t.name), ['silent_v2'])
    await Promise.all([c1.close().catch(() => {}), c2.close().catch(() => {})])
  } finally {
    share?.stopMcpShare()
    if (prevTtl === undefined) delete process.env.JARVIS_MCP_SHARE_TOOL_CACHE_TTL_MS
    else process.env.JARVIS_MCP_SHARE_TOOL_CACHE_TTL_MS = prevTtl
    await rm(dir, { recursive: true, force: true })
  }
})

test('warm parked client retains its shared MCP session across run finish so run 2 succeeds without 404/-32001', async () => {
  const { SteeringChannel } = await loadModule('src/main/providers/steering.ts')
  const share = await loadModule('src/main/mcp-share.ts')
  let spawns = 0
  let mcpClient = null
  const callResults = []
  const claudeMod = await loadModule('src/main/providers/claude.ts', {
    '../auth': { claudeBinary: () => '/usr/bin/claude' },
    '../config': { cfg: () => ({ timezone: 'UTC', providers: { claude: { loadProjectSettings: false } } }) },
    '../harness-tools': {
      HARNESS_TOOL_DEFS: [
        { name: 'harness_ops', description: 'ops' },
        { name: 'harness_call', description: 'call' },
        { name: 'harness_state_write', description: 'write' }
      ],
      runHarnessTool: async () => ({})
    },
    '../mcp-share': share,
    '@anthropic-ai/claude-agent-sdk': {
      createSdkMcpServer: () => ({}),
      tool: () => ({}),
      query: ({ prompt, options }) => {
        spawns++
        const it = prompt[Symbol.asyncIterator]()
        const echoCfg = options.mcpServers.echo
        return {
          close: () => {},
          interrupt: async () => {},
          async *[Symbol.asyncIterator]() {
            for (;;) {
              const next = await it.next()
              if (next.done) return
              if (!mcpClient) mcpClient = await connect(echoCfg)
              // Reuses the exact same MCP HTTP session across turns with zero reconnect / 404 / -32001.
              const r = await mcpClient.callTool({ name: 'echo', arguments: { text: `turn-${callResults.length + 1}` } })
              callResults.push(r.content[0].text)
              yield { type: 'system', subtype: 'init', session_id: 'sess-warm-real', apiKeySource: 'oauth', tools: [] }
              yield { type: 'result', subtype: 'success', result: 'ok', total_cost_usd: 0, usage: {} }
            }
          }
        }
      }
    }
  })
  try {
    const e1 = await share.sharedEntry('echo', entry, { PATH: process.env.PATH }, process.cwd(), 'warm-r1')
    for await (const _ of claudeMod.claudeProvider.run({
      runId: 'warm-r1', prompt: 'turn 1', cwd: process.cwd(), model: 'sonnet', resume: null,
      context: 'default', defaultsResolved: true, mcpServers: { echo: e1 },
      env: { PATH: process.env.PATH, JARVIS_RUN_ID: 'warm-r1' },
      gate: async () => ({ allow: true }), signal: new AbortController().signal, steering: new SteeringChannel()
    })) {}
    // Run 1 finished -> runs.ts finish('warm-r1') calls releaseRunSessions('warm-r1').
    // Because the Claude client is parked warm, its MCP session MUST stay alive.
    share.releaseRunSessions('warm-r1')
    assert.deepEqual(share.mcpShareStatus(), [{ name: 'echo', running: true, sessions: 1 }])

    // Run 2 reuses the parked warm client and calls the shared MCP tool immediately with no 404/-32001.
    const e2 = await share.sharedEntry('echo', entry, { PATH: process.env.PATH }, process.cwd(), 'warm-r2')
    for await (const _ of claudeMod.claudeProvider.run({
      runId: 'warm-r2', prompt: 'turn 2', cwd: process.cwd(), model: 'sonnet', resume: 'sess-warm-real',
      context: 'default', defaultsResolved: true, mcpServers: { echo: e2 },
      env: { PATH: process.env.PATH, JARVIS_RUN_ID: 'warm-r2' },
      gate: async () => ({ allow: true }), signal: new AbortController().signal, steering: new SteeringChannel()
    })) {}
    share.releaseRunSessions('warm-r2')
    assert.equal(spawns, 1, 'warm client was reused without respawning')
    assert.equal(callResults.length, 2)
    assert.equal(callResults[0].split(' from ')[0], 'turn-1')
    assert.equal(callResults[1].split(' from ')[0], 'turn-2')
    assert.deepEqual(share.mcpShareStatus(), [{ name: 'echo', running: true, sessions: 1 }])
  } finally {
    claudeMod.claudeProvider.discard?.('sess-warm-real')
    await mcpClient?.close().catch(() => {})
    share.stopMcpShare()
  }
})

test('closing or discarding a parked warm client immediately frees its shared MCP session', async () => {
  const { SteeringChannel } = await loadModule('src/main/providers/steering.ts')
  const share = await loadModule('src/main/mcp-share.ts')
  let mcpClient = null
  const claudeMod = await loadModule('src/main/providers/claude.ts', {
    '../auth': { claudeBinary: () => '/usr/bin/claude' },
    '../config': { cfg: () => ({ timezone: 'UTC', providers: { claude: { loadProjectSettings: false } } }) },
    '../harness-tools': {
      HARNESS_TOOL_DEFS: [
        { name: 'harness_ops', description: 'ops' },
        { name: 'harness_call', description: 'call' },
        { name: 'harness_state_write', description: 'write' }
      ],
      runHarnessTool: async () => ({})
    },
    '../mcp-share': share,
    '@anthropic-ai/claude-agent-sdk': {
      createSdkMcpServer: () => ({}),
      tool: () => ({}),
      query: ({ prompt, options }) => {
        const it = prompt[Symbol.asyncIterator]()
        const echoCfg = options.mcpServers.echo
        return {
          close: () => {},
          interrupt: async () => {},
          async *[Symbol.asyncIterator]() {
            for (;;) {
              const next = await it.next()
              if (next.done) return
              if (!mcpClient) mcpClient = await connect(echoCfg)
              await mcpClient.listTools()
              yield { type: 'system', subtype: 'init', session_id: 'sess-warm-close', apiKeySource: 'oauth', tools: [] }
              yield { type: 'result', subtype: 'success', result: 'ok', total_cost_usd: 0, usage: {} }
            }
          }
        }
      }
    }
  })
  try {
    const e1 = await share.sharedEntry('echo', entry, { PATH: process.env.PATH }, process.cwd(), 'warm-close-1')
    for await (const _ of claudeMod.claudeProvider.run({
      runId: 'warm-close-1', prompt: 'hi', cwd: process.cwd(), model: 'sonnet', resume: null,
      context: 'default', defaultsResolved: true, mcpServers: { echo: e1 },
      env: { PATH: process.env.PATH, JARVIS_RUN_ID: 'warm-close-1' },
      gate: async () => ({ allow: true }), signal: new AbortController().signal, steering: new SteeringChannel()
    })) {}
    share.releaseRunSessions('warm-close-1')
    assert.deepEqual(share.mcpShareStatus(), [{ name: 'echo', running: true, sessions: 1 }])

    // Closing/discarding the parked warm client immediately frees its MCP session.
    claudeMod.claudeProvider.discard('sess-warm-close')
    assert.deepEqual(share.mcpShareStatus(), [{ name: 'echo', running: true, sessions: 0 }])
  } finally {
    await mcpClient?.close().catch(() => {})
    share.stopMcpShare()
  }
})

test('non-warm handover exiting late under the same runId does not disconnect replacement shared MCP sessions', async () => {
  const { SteeringChannel } = await loadModule('src/main/providers/steering.ts')
  const share = await loadModule('src/main/mcp-share.ts')
  let releaseHandover = null
  const handoverReady = new Promise((r) => { releaseHandover = r })
  const claudeMod = await loadModule('src/main/providers/claude.ts', {
    '../auth': { claudeBinary: () => '/usr/bin/claude' },
    '../config': { cfg: () => ({ timezone: 'UTC', providers: { claude: { loadProjectSettings: false } } }) },
    '../harness-tools': {
      HARNESS_TOOL_DEFS: [
        { name: 'discover', description: 'd', schema: {} },
        { name: 'execute', description: 'e', schema: {} },
        { name: 'page', description: 'p', schema: {} }
      ],
      runHarnessTool: async () => ({ content: [] })
    },
    '../mcp-share': share,
    '@anthropic-ai/claude-agent-sdk': {
      createSdkMcpServer: () => ({}),
      tool: () => ({}),
      query: ({ prompt }) => {
        const it = prompt[Symbol.asyncIterator]()
        return {
          close: () => {},
          interrupt: async () => {},
          async *[Symbol.asyncIterator]() {
            const next = await it.next()
            if (next.done) return
            await handoverReady
            yield { type: 'system', subtype: 'init', session_id: 'sess-handover-late', apiKeySource: 'oauth', tools: [] }
            yield { type: 'result', subtype: 'success', result: 'handover', total_cost_usd: 0, usage: {} }
          }
        }
      }
    }
  })
  let replacementClient = null
  try {
    // Start a non-warm handover turn under runId 'run-shared-id'
    const handoverDone = (async () => {
      for await (const _ of claudeMod.claudeProvider.run({
        runId: 'run-shared-id', prompt: 'handover', cwd: process.cwd(), model: 'sonnet', resume: null,
        context: 'default', defaultsResolved: true, mcpServers: {}, harnessOnly: true, keepWarm: false,
        env: { PATH: process.env.PATH, JARVIS_RUN_ID: 'run-shared-id' },
        gate: async () => ({ allow: false, message: 'no tools' }), signal: new AbortController().signal, steering: new SteeringChannel()
      })) {}
    })()

    // Replacement turn connects to shared MCP under the same runId before the handover exits
    const e = await share.sharedEntry('echo', entry, { PATH: process.env.PATH }, process.cwd(), 'run-shared-id')
    replacementClient = await connect(e)
    assert.deepEqual(share.mcpShareStatus(), [{ name: 'echo', running: true, sessions: 1 }])

    // Now the late handover finishes and tears down; replacement's shared MCP session must survive
    releaseHandover()
    await handoverDone
    assert.deepEqual(share.mcpShareStatus(), [{ name: 'echo', running: true, sessions: 1 }])
    const res = await replacementClient.callTool({ name: 'echo', arguments: { text: 'still-connected' } })
    assert.equal(res.content[0].text.split(' from ')[0], 'still-connected')
  } finally {
    await replacementClient?.close().catch(() => {})
    share.stopMcpShare()
  }
})

test('prewarmMcpShare starts enabled stdio servers in background, ignores broken/non-shareable entries, and recycles+rewarms on idle expiry', async () => {
  const { setTimeout: delay } = await import('node:timers/promises')
  process.env.JARVIS_MCP_SHARE_IDLE_MS = '400'
  process.env.JARVIS_MCP_SHARE_REWARM_DELAY_MS = '20'
  const share = await loadModule('src/main/mcp-share.ts')
  try {
    const env = { PATH: process.env.PATH ?? '' }
    const cwd = process.cwd()
    await share.prewarmMcpShare({
      echo: entry,
      disabled: { ...entry, enabled: false },
      privateCopy: { ...entry, shared: false },
      remote: { type: 'http', url: 'https://example.invalid/mcp' },
      broken: { command: process.execPath, args: ['-e', 'process.exit(1)'] }
    }, env, cwd)
    const status = share.mcpShareStatus()
    assert.equal(status.find((s) => s.name === 'echo')?.running, true, 'enabled shareable stdio server is warm')
    assert.equal(status.find((s) => s.name === 'disabled'), undefined)
    assert.equal(status.find((s) => s.name === 'privateCopy'), undefined)
    assert.equal(status.find((s) => s.name === 'remote'), undefined)
    assert.equal(status.find((s) => s.name === 'broken')?.running, false)

    // Client connects to the already-warm process.
    const e = await share.sharedEntry('echo', entry, env, cwd)
    const c1 = await connect(e)
    const pid1 = (await c1.callTool({ name: 'echo', arguments: { text: 'warm' } })).content[0].text.split(' from ')[1]
    await c1.close()

    // Wait for IDLE_MS recycle + background re-warm to spawn a fresh warm process.
    let sawStopped = false
    let rewarmed = false
    for (let i = 0; i < 40; i++) {
      await delay(50)
      const running = share.mcpShareStatus().find((s) => s.name === 'echo')?.running
      if (!running) sawStopped = true
      else if (sawStopped) { rewarmed = true; break }
    }
    assert.equal(rewarmed, true, 'server recycled on idle and re-warmed in background')
    const c2 = await connect(e)
    const pid2 = (await c2.callTool({ name: 'echo', arguments: { text: 'rewarmed' } })).content[0].text.split(' from ')[1]
    assert.notEqual(pid2, pid1, 'idle expiry recycled the process before re-warming')
    await c2.close()

    // Disabling or removing the connector stops future idle re-warms without killing active sessions.
    await share.prewarmMcpShare({ echo: { ...entry, enabled: false } }, env, cwd)
    await delay(550)
    assert.equal(share.mcpShareStatus().find((s) => s.name === 'echo')?.running, false, 'disabled connector stops on idle and does not re-warm')
  } finally {
    share.stopMcpShare()
    delete process.env.JARVIS_MCP_SHARE_IDLE_MS
    delete process.env.JARVIS_MCP_SHARE_REWARM_DELAY_MS
  }
})
