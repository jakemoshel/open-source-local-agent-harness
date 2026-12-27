import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { query } from '@anthropic-ai/claude-agent-sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import { loadModule } from './load-module.mjs'

/**
 * Reproducible benchmark for:
 *   1. Remote HTTP/SSE MCP server cold-start sysInit / first-API latency using the real
 *      bundled Claude CLI + @anthropic-ai/claude-agent-sdk (healthy, 200ms/500ms RTT,
 *      blackholed server, recovering server, huge account).
 *   2. mcp-share stdio upstream cold start (after boot and after IDLE_MS expiry) vs eager
 *      background pre-warming.
 *
 * Usage:
 *   node tests/mcp-cold-startup.bench.mjs
 *   taskset -c 0 nice -n 19 node tests/mcp-cold-startup.bench.mjs
 *   BENCH_SKIP_BLACKHOLE_BASELINE=1 node tests/mcp-cold-startup.bench.mjs
 */

const STDIO_COLD_MS = Number(process.env.BENCH_STDIO_COLD_MS ?? 1200)
const SKIP_BLACKHOLE_BASELINE = process.env.BENCH_SKIP_BLACKHOLE_BASELINE === '1'
const ONLY = process.env.BENCH_ONLY ?? ''

function startFakeAnthropicApi() {
  let firstMessageAt = null
  const server = createHttpServer((req, res) => {
    const isMessages = (req.url ?? '').startsWith('/v1/messages') && req.method === 'POST'
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      if (isMessages) {
        const body = Buffer.concat(chunks).toString('utf8')
        if (firstMessageAt === null && body.includes('Reply with ok') && body.includes('"stream":true')) firstMessageAt = performance.now()
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(
          'event: message_start\n' +
          'data: {"type":"message_start","message":{"id":"m1","type":"message","role":"assistant","content":[],"model":"claude-sonnet-4-6","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":10,"output_tokens":1}}}\n\n' +
          'event: content_block_start\n' +
          'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
          'event: content_block_delta\n' +
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n' +
          'event: content_block_stop\n' +
          'data: {"type":"content_block_stop","index":0}\n\n' +
          'event: message_delta\n' +
          'data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":1}}\n\n' +
          'event: message_stop\n' +
          'data: {"type":"message_stop"}\n\n'
        )
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
    })
  })
  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => {
      resolvePromise({
        url: `http://127.0.0.1:${server.address().port}`,
        reset: () => { firstMessageAt = null },
        firstMessageAt: () => firstMessageAt,
        close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r) })
      })
    })
  })
}

async function startHttpMcpServer({ name = 'healthy', rttMs = 0, blackhole = false } = {}) {
  let isBlackholed = blackhole
  const sockets = new Set()
  const server = createHttpServer(async (req, res) => {
    if (isBlackholed) return // accept TCP, never reply
    if (rttMs > 0) await delay(rttMs)
    if (req.method === 'HEAD') {
      res.writeHead(405).end()
      return
    }
    if (req.method === 'GET' || req.method === 'DELETE') {
      res.writeHead(405).end()
      return
    }
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined
    const mcp = new McpServer({ name, version: '1.0.0' })
    mcp.registerTool(`${name}_ping`, { description: 'Ping', inputSchema: { x: z.string().optional() } }, async () => ({
      content: [{ type: 'text', text: 'pong' }]
    }))
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    await mcp.connect(transport)
    await transport.handleRequest(req, res, body)
    res.on('close', () => { void transport.close().catch(() => undefined); void mcp.close().catch(() => undefined) })
  })
  server.on('connection', (s) => { sockets.add(s); s.on('error', () => {}); s.on('close', () => sockets.delete(s)) })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    setBlackhole: (v) => { isBlackholed = v },
    close: () => new Promise((r) => {
      for (const s of sockets) s.destroy()
      server.closeAllConnections?.()
      server.close(r)
    })
  }
}

async function startBlackholeTcpServer() {
  const sockets = new Set()
  const server = createNetServer((s) => {
    sockets.add(s)
    s.on('error', () => {})
    s.on('close', () => sockets.delete(s))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    close: () => new Promise((r) => {
      for (const s of sockets) s.destroy()
      server.close(r)
    })
  }
}

async function runClaudeColdSession(api, mcpServers) {
  api.reset()
  const t0 = performance.now()
  let sysInitMs = null
  let mcpStatus = []
  const abort = new AbortController()
  const q = query({
    prompt: 'Reply with ok',
    options: {
      abortController: abort,
      cwd: process.cwd(),
      settingSources: [],
      strictMcpConfig: true,
      mcpServers,
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      env: { ...process.env, ANTHROPIC_BASE_URL: api.url, ANTHROPIC_API_KEY: 'bench-key' }
    }
  })
  try {
    for await (const msg of q) {
      if (msg.type === 'system' && msg.subtype === 'init') {
        sysInitMs = Math.round(performance.now() - t0)
        mcpStatus = msg.mcp_servers ?? []
      }
      if (msg.type === 'result') break
    }
  } finally {
    q.close()
  }
  const firstApi = api.firstMessageAt()
  return {
    sysInitMs,
    firstApiMs: firstApi !== null ? Math.round(firstApi - t0) : null,
    totalMs: Math.round(performance.now() - t0),
    connected: mcpStatus.filter((s) => s.status === 'connected').map((s) => s.name),
    failed: mcpStatus.filter((s) => s.status !== 'connected').map((s) => `${s.name}:${s.status}`)
  }
}

async function measureStdioConnect(entry) {
  const t0 = performance.now()
  const client = new Client({ name: 'bench', version: '0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: entry.headers } }))
  const tools = await client.listTools()
  const ms = Number((performance.now() - t0).toFixed(1))
  await client.close()
  return { ms, tools: tools.tools.length }
}

const tmpDir = mkdtempSync(join(tmpdir(), 'jarvis-mcp-bench-'))
const sdkMcp = resolve('node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js')
const sdkStdio = resolve('node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js')
const zodPath = resolve('node_modules/zod/index.js')
const slowStdioScript = join(tmpDir, 'slow-stdio-mcp.mjs')
writeFileSync(slowStdioScript, `
import { McpServer } from ${JSON.stringify(sdkMcp)}
import { StdioServerTransport } from ${JSON.stringify(sdkStdio)}
import { z } from ${JSON.stringify(zodPath)}
import { setTimeout as delay } from 'node:timers/promises'
const delayMs = Number(process.env.BENCH_DELAY_MS ?? 0)
if (delayMs > 0) await delay(delayMs)
const server = new McpServer({ name: 'slow-stdio', version: '1.0.0' })
server.registerTool('echo', { description: 'Echo', inputSchema: { text: z.string() } }, async ({ text }) => ({
  content: [{ type: 'text', text: text + ':' + process.pid }]
}))
await server.connect(new StdioServerTransport())
`)

const hasHealthModule = existsSync(resolve('src/main/mcp-health.ts'))

async function main() {
  const api = await startFakeAnthropicApi()
  const cleanups = [() => api.close()]
  try {
    console.log(`=== MCP Cold Startup Benchmark (hasHealth=${hasHealthModule}, stdioColdMs=${STDIO_COLD_MS}) ===`)

    const healthyA = await startHttpMcpServer({ name: 'healthyA' })
    const healthyB = await startHttpMcpServer({ name: 'healthyB' })
    const rtt200 = await startHttpMcpServer({ name: 'rtt200', rttMs: 200 })
    const rtt500 = await startHttpMcpServer({ name: 'rtt500', rttMs: 500 })
    const blackhole = await startBlackholeTcpServer()
    const flaky = await startHttpMcpServer({ name: 'flaky', blackhole: true })
    cleanups.push(() => healthyA.close(), () => healthyB.close(), () => rtt200.close(), () => rtt500.close(), () => blackhole.close(), () => flaky.close())

    let healthMod = null
    if (hasHealthModule) {
      process.env.JARVIS_MCP_PROBE_TIMEOUT_MS = '1500'
      process.env.JARVIS_MCP_BACKOFF_MS = '30000'
      process.env.JARVIS_MCP_REPROBE_MS = '300'
      healthMod = await loadModule('src/main/mcp-health.ts')
      cleanups.push(() => healthMod.stopMcpHealth())
    }

    const filterWithHealth = (servers) => {
      if (!healthMod) return { active: servers, skipped: [] }
      return healthMod.filterHealthyRemoteMcpServers(servers)
    }

    if (!ONLY || ONLY === 'remote') {
      // Warm up the Claude binary OS page cache with one no-MCP run (not reported)
      await runClaudeColdSession(api, {})

      // 1. Healthy servers
      const healthyCfg = {
        healthyA: { type: 'http', url: healthyA.url },
        healthyB: { type: 'http', url: healthyB.url }
      }
      if (healthMod) await healthMod.probeRemoteMcpServers(healthyCfg)
      const rHealthy = await runClaudeColdSession(api, filterWithHealth(healthyCfg).active)
      console.log('1. Healthy (2 HTTP MCP):', JSON.stringify(rHealthy))

      // 2. 200ms RTT server
      const rtt200Cfg = { rtt200: { type: 'http', url: rtt200.url } }
      if (healthMod) await healthMod.probeRemoteMcpServers(rtt200Cfg)
      const f200 = filterWithHealth(rtt200Cfg)
      const r200 = await runClaudeColdSession(api, f200.active)
      console.log('2. Slow 200ms RTT:', JSON.stringify({ ...r200, skipped: f200.skipped.length }))

      // 3. 500ms RTT server
      const rtt500Cfg = { rtt500: { type: 'http', url: rtt500.url } }
      if (healthMod) await healthMod.probeRemoteMcpServers(rtt500Cfg)
      const f500 = filterWithHealth(rtt500Cfg)
      const r500 = await runClaudeColdSession(api, f500.active)
      console.log('3. Slow 500ms RTT:', JSON.stringify({ ...r500, skipped: f500.skipped.length }))

      // 4. One blackholed server + one healthy server
      const bhCfg = {
        healthyA: { type: 'http', url: healthyA.url },
        blackholed: { type: 'http', url: blackhole.url }
      }
      if (healthMod) {
        const p0 = performance.now()
        await healthMod.probeRemoteMcpServers(bhCfg)
        const probeMs = Math.round(performance.now() - p0)
        const fBh = filterWithHealth(bhCfg)
        const rBh = await runClaudeColdSession(api, fBh.active)
        console.log('4. Blackholed (circuit-broken):', JSON.stringify({ ...rBh, probeMs, skipped: fBh.skipped.map(s => s.name) }))
      } else if (!SKIP_BLACKHOLE_BASELINE) {
        const rBh = await runClaudeColdSession(api, bhCfg)
        console.log('4. Blackholed (baseline):', JSON.stringify(rBh))
      }

      // 5. Recovering server
      if (healthMod) {
        const recCfg = {
          healthyA: { type: 'http', url: healthyA.url },
          flaky: { type: 'http', url: flaky.url }
        }
        await healthMod.probeRemoteMcpServers(recCfg)
        const fDown = filterWithHealth(recCfg)
        const rDown = await runClaudeColdSession(api, fDown.active)
        flaky.setBlackhole(false)
        // Wait for background re-probe (REPROBE_MS = 300ms) to mark it healthy again
        let recovered = false
        for (let i = 0; i < 30; i++) {
          await delay(100)
          if (filterWithHealth(recCfg).skipped.length === 0) { recovered = true; break }
        }
        const fUp = filterWithHealth(recCfg)
        const rUp = await runClaudeColdSession(api, fUp.active)
        console.log('5. Recovering server:', JSON.stringify({ downSysInitMs: rDown.sysInitMs, downSkipped: fDown.skipped.map(s => s.name), recovered, upSysInitMs: rUp.sysInitMs, upConnected: rUp.connected }))
      }

      // 6. Huge account (10 healthy + 2 blackholed)
      if (healthMod) {
        const hugeServers = []
        const hugeCfg = { bh1: { type: 'http', url: blackhole.url }, bh2: { type: 'http', url: blackhole.url } }
        for (let i = 0; i < 10; i++) {
          const s = await startHttpMcpServer({ name: `h${i}` })
          hugeServers.push(s)
          hugeCfg[`h${i}`] = { type: 'http', url: s.url }
        }
        cleanups.push(...hugeServers.map(s => () => s.close()))
        const p0 = performance.now()
        await healthMod.probeRemoteMcpServers(hugeCfg)
        const probeMs = Math.round(performance.now() - p0)
        const fHuge = filterWithHealth(hugeCfg)
        const rHuge = await runClaudeColdSession(api, fHuge.active)
        console.log('6. Huge account (10 healthy + 2 blackholed):', JSON.stringify({ ...rHuge, probeMs, connectedCount: rHuge.connected.length, skipped: fHuge.skipped.map(s => s.name) }))
      }
    }

    if (!ONLY || ONLY === 'stdio') {
      // 7. mcp-share stdio cold start vs pre-warm (boot + idle-expiry)
      const share = await loadModule('src/main/mcp-share.ts')
      cleanups.push(() => share.stopMcpShare())
      const stdioEntry = { command: process.execPath, args: [slowStdioScript], env: { BENCH_DELAY_MS: String(STDIO_COLD_MS) } }
      const env = { PATH: process.env.PATH ?? '' }
      const cwd = process.cwd()

      // Cold baseline (never pre-warmed)
      const coldHttp = await share.sharedEntry('cold-npx', stdioEntry, env, cwd)
      const rCold = await measureStdioConnect(coldHttp)
      console.log('7a. mcp-share stdio cold (after boot):', JSON.stringify(rCold))
      share.stopMcpShare()

      if (typeof share.prewarmMcpShare === 'function') {
        // Pre-warmed after boot
        const pre0 = performance.now()
        await share.prewarmMcpShare({ 'warm-npx': stdioEntry }, env, cwd)
        const prewarmBgMs = Number((performance.now() - pre0).toFixed(1))
        const warmHttp = await share.sharedEntry('warm-npx', stdioEntry, env, cwd)
        const rWarm = await measureStdioConnect(warmHttp)
        console.log('7b. mcp-share stdio pre-warmed (after boot):', JSON.stringify({ ...rWarm, prewarmBgMs }))
        share.stopMcpShare()

        // After IDLE_MS expiry with auto-rewarm
        process.env.JARVIS_MCP_SHARE_IDLE_MS = '300'
        process.env.JARVIS_MCP_SHARE_REWARM_DELAY_MS = '20'
        const shareIdle = await loadModule('src/main/mcp-share.ts')
        cleanups.push(() => shareIdle.stopMcpShare())
        await shareIdle.prewarmMcpShare({ 'idle-npx': stdioEntry }, env, cwd)
        let sawStopped = false
        for (let i = 0; i < 60; i++) {
          await delay(100)
          const running = shareIdle.mcpShareStatus().find((s) => s.name === 'idle-npx')?.running
          if (!running) sawStopped = true
          else if (sawStopped) break
        }
        const afterIdleHttp = await shareIdle.sharedEntry('idle-npx', stdioEntry, env, cwd)
        const rAfterIdle = await measureStdioConnect(afterIdleHttp)
        // Concurrent 5-client burst against the pre-warmed upstream
        const c0 = performance.now()
        const burst = await Promise.all(Array.from({ length: 5 }, () => measureStdioConnect(afterIdleHttp)))
        const burstWallMs = Number((performance.now() - c0).toFixed(1))
        console.log('7c. mcp-share stdio after IDLE_MS recycle+rewarm:', JSON.stringify({ ...rAfterIdle, burst5WallMs: burstWallMs, burstTools: burst.map(b => b.tools) }))
        shareIdle.stopMcpShare()
        delete process.env.JARVIS_MCP_SHARE_IDLE_MS
        delete process.env.JARVIS_MCP_SHARE_REWARM_DELAY_MS
      }
    }
  } finally {
    for (const fn of cleanups.reverse()) {
      try { await fn() } catch {}
    }
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

await main()
