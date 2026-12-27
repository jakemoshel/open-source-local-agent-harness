import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { loadModule } from './load-module.mjs'

/**
 * Reproducible benchmark for src/main/mcp-share.ts and shareConnections():
 *   1. 300 runs on 1 stdio MCP server (25 tools) without HTTP DELETE (simulating CLI exit)
 *   2. 100 runs across 4 stdio MCP servers (25 tools each)
 *   3. Huge account: 100 runs on a 250-tool server (10x catalog) + 20-server shareConnections env reads
 *   4. Slow upstream (50ms listTools delay) across 50 runs + dropped upstream reconnect
 *   5. Concurrent runs (20 overlapping, half finishing while half stay active)
 *
 * Usage:
 *   node --expose-gc tests/mcp-share.bench.mjs
 *   taskset -c 0 nice -n 19 node --expose-gc tests/mcp-share.bench.mjs
 */

const tmpDir = mkdtempSync(join(tmpdir(), 'jarvis-mcp-share-bench-'))
const serverPath = join(tmpDir, 'bench-mcp.mjs')

const sdkServerUrl = import.meta.resolve('@modelcontextprotocol/sdk/server/index.js')
const sdkStdioUrl = import.meta.resolve('@modelcontextprotocol/sdk/server/stdio.js')
const sdkTypesUrl = import.meta.resolve('@modelcontextprotocol/sdk/types.js')

const serverCode = `
import { Server } from ${JSON.stringify(sdkServerUrl)}
import { StdioServerTransport } from ${JSON.stringify(sdkStdioUrl)}
import { CallToolRequestSchema, ListToolsRequestSchema } from ${JSON.stringify(sdkTypesUrl)}
import { setTimeout as delay } from 'node:timers/promises'

const toolCount = Number(process.env.BENCH_TOOLS || 25)
const listDelayMs = Number(process.env.BENCH_LIST_DELAY_MS || 0)
let listToolsCalls = 0

const tools = Array.from({ length: toolCount }, (_, i) => ({
  name: 'tool_' + i,
  description: 'Benchmark tool ' + i + ' with realistic schema description for measuring MCP session memory retention.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Primary query string for tool ' + i },
      limit: { type: 'number', description: 'Maximum results to return' },
      filters: {
        type: 'object',
        properties: {
          tag: { type: 'string' },
          since: { type: 'string' },
          includeArchived: { type: 'boolean' }
        }
      }
    },
    required: ['query']
  }
}))

const server = new Server(
  { name: 'bench-mcp', version: '1.0.0' },
  { capabilities: { tools: { listChanged: true } } }
)

server.setRequestHandler(ListToolsRequestSchema, async () => {
  listToolsCalls++
  if (listDelayMs > 0) await delay(listDelayMs)
  return { tools }
})

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (req.params.name === 'tool_0' && req.params.arguments?.query === '__stats__') {
    return { content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, listToolsCalls }) }] }
  }
  if (req.params.name === 'tool_0' && req.params.arguments?.query === '__crash__') {
    process.exit(1)
  }
  return { content: [{ type: 'text', text: 'ok:' + req.params.name }] }
})

await server.connect(new StdioServerTransport())
`
writeFileSync(serverPath, serverCode, 'utf8')

function gc() {
  if (typeof global.gc === 'function') {
    global.gc()
    global.gc()
  }
}

function memMb() {
  gc()
  const m = process.memoryUsage()
  return { heapMb: +(m.heapUsed / (1024 * 1024)).toFixed(2), rssMb: +(m.rss / (1024 * 1024)).toFixed(2) }
}

async function rpcPost(url, headers, body, sessionId) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      ...headers,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'mcp-session-id': sessionId } : {})
    },
    body: JSON.stringify(body)
  })
  const sid = res.headers.get('mcp-session-id') ?? sessionId
  const text = await res.text()
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`)
  // Parse either JSON or SSE data line
  let payload
  if (res.headers.get('content-type')?.includes('text/event-stream')) {
    const line = text.split('\n').find(l => l.startsWith('data: '))
    payload = line ? JSON.parse(line.slice(6)) : null
  } else {
    payload = text ? JSON.parse(text) : null
  }
  return { sid, payload }
}

/** Simulates a CLI run connecting, listing tools, calling a tool, and exiting WITHOUT HTTP DELETE. */
async function simulateCliRun(entry, { callTool = true } = {}) {
  const init = await rpcPost(entry.url, entry.headers, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'bench-cli', version: '1.0' } }
  })
  const sid = init.sid
  await rpcPost(entry.url, entry.headers, { jsonrpc: '2.0', method: 'notifications/initialized' }, sid)
  const list = await rpcPost(entry.url, entry.headers, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, sid)
  let callResult = null
  if (callTool) {
    callResult = await rpcPost(entry.url, entry.headers, {
      jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'tool_0', arguments: { query: 'hello' } }
    }, sid)
  }
  return { sid, toolCount: list.payload?.result?.tools?.length ?? 0, callResult }
}

async function getServerStats(entry) {
  const init = await rpcPost(entry.url, entry.headers, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'stats', version: '1.0' } }
  })
  const sid = init.sid
  await rpcPost(entry.url, entry.headers, { jsonrpc: '2.0', method: 'notifications/initialized' }, sid)
  const res = await rpcPost(entry.url, entry.headers, {
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tool_0', arguments: { query: '__stats__' } }
  }, sid)
  // Close stats session cleanly
  await fetch(entry.url, { method: 'DELETE', headers: { ...entry.headers, 'mcp-session-id': sid } }).catch(() => {})
  return JSON.parse(res.payload.result.content[0].text)
}

async function benchRuns({ label, runs, serverCount, toolsPerServer, listDelayMs = 0, warmPoolCap = 0 }) {
  const share = await loadModule('src/main/mcp-share.ts')
  const env = { PATH: process.env.PATH ?? '' }
  try {
    // Warm up upstream(s) and HTTP/V8 JIT first so baseline memory excludes stdio spawn + one-time warmup
    const baseEntries = []
    for (let s = 0; s < serverCount; s++) {
      const cfg = {
        command: process.execPath,
        args: [serverPath],
        env: { BENCH_TOOLS: String(toolsPerServer), BENCH_LIST_DELAY_MS: String(listDelayMs), BENCH_SERVER_IDX: String(s) }
      }
      for (let w = 0; w < 5; w++) {
        const wId = `warmup-${s}-${w}`
        const e = await share.sharedEntry(`srv-${s}`, cfg, env, process.cwd(), wId)
        await simulateCliRun(e)
        share.releaseRunSessions?.(wId)
        if (w === 0) baseEntries.push({ name: `srv-${s}`, cfg, entry: e })
      }
    }
    const before = memMb()
    const statsBefore = await Promise.all(baseEntries.map(b => getServerStats(b.entry)))
    const warmPool = []
    const t0 = performance.now()
    for (let i = 0; i < runs; i++) {
      const runId = `run-${i}`
      for (const b of baseEntries) {
        const e = await share.sharedEntry(b.name, b.cfg, env, process.cwd(), runId)
        await simulateCliRun(e)
      }
      if (warmPoolCap > 0) {
        // Simulate parking this run's CLI in the LRU warm pool (WARM_POOL_MAX = 6):
        // retain its MCP sessions while parked, and evict the oldest parked client when over cap.
        share.retainRunSessions?.(runId)
        warmPool.push(runId)
        while (warmPool.length > warmPoolCap) {
          const evicted = warmPool.shift()
          share.releaseWarmRunSessions?.(evicted)
        }
      }
      share.releaseRunSessions?.(runId)
    }
    const elapsedMs = +(performance.now() - t0).toFixed(1)
    const after = memMb()
    const status = share.mcpShareStatus()
    const statsAfter = await Promise.all(baseEntries.map(b => getServerStats(b.entry)))
    const listToolsRpcs = statsAfter.reduce((sum, st, idx) => sum + (st.listToolsCalls - statsBefore[idx].listToolsCalls), 0)
    const pinnedSessions = status.reduce((sum, st) => sum + st.sessions, 0)
    return {
      label,
      runs,
      serverCount,
      toolsPerServer,
      listDelayMs,
      warmPoolCap,
      heapDeltaMb: +(after.heapMb - before.heapMb).toFixed(2),
      rssDeltaMb: +(after.rssMb - before.rssMb).toFixed(2),
      pinnedSessions,
      listToolsRpcs,
      elapsedMs
    }
  } finally {
    share.stopMcpShare()
  }
}

async function benchConcurrent() {
  const share = await loadModule('src/main/mcp-share.ts')
  const env = { PATH: process.env.PATH ?? '' }
  const cfg = { command: process.execPath, args: [serverPath], env: { BENCH_TOOLS: '25' } }
  try {
    const warm = await share.sharedEntry('conc', cfg, env, process.cwd(), 'warmup')
    await simulateCliRun(warm)
    share.releaseRunSessions?.('warmup')
    const before = memMb()
    const t0 = performance.now()
    // Start 20 concurrent runs
    const active = await Promise.all(Array.from({ length: 20 }, async (_, i) => {
      const runId = `conc-${i}`
      const e = await share.sharedEntry('conc', cfg, env, process.cwd(), runId)
      const { sid } = await simulateCliRun(e)
      return { runId, e, sid }
    }))
    // Finish the first 10 runs while the other 10 are still running
    for (let i = 0; i < 10; i++) share.releaseRunSessions?.(active[i].runId)
    // Verify the remaining 10 active runs can still call tools!
    let activeOk = 0
    for (let i = 10; i < 20; i++) {
      const res = await rpcPost(active[i].e.url, active[i].e.headers, {
        jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'tool_0', arguments: { query: 'still-alive' } }
      }, active[i].sid)
      if (res.payload?.result?.content?.[0]?.text === 'ok:tool_0') activeOk++
    }
    const midSessions = share.mcpShareStatus().reduce((s, u) => s + u.sessions, 0)
    // Finish remaining 10
    for (let i = 10; i < 20; i++) share.releaseRunSessions?.(active[i].runId)
    const endSessions = share.mcpShareStatus().reduce((s, u) => s + u.sessions, 0)
    const after = memMb()
    return {
      label: 'concurrent-20 (10 finish mid-flight, 10 stay active)',
      activeOk,
      midSessions,
      endSessions,
      heapDeltaMb: +(after.heapMb - before.heapMb).toFixed(2),
      elapsedMs: +(performance.now() - t0).toFixed(1)
    }
  } finally {
    share.stopMcpShare()
  }
}

async function benchDroppedUpstream() {
  const share = await loadModule('src/main/mcp-share.ts')
  const env = { PATH: process.env.PATH ?? '' }
  const cfg = { command: process.execPath, args: [serverPath], env: { BENCH_TOOLS: '25' } }
  try {
    const e1 = await share.sharedEntry('drop', cfg, env, process.cwd(), 'drop-1')
    const r1 = await simulateCliRun(e1)
    // Crash the upstream stdio child
    const crashRes = await rpcPost(e1.url, e1.headers, {
      jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'tool_0', arguments: { query: '__crash__' } }
    }, r1.sid)
    const gotErrorRecovery = crashRes.payload?.result?.isError === true
    share.releaseRunSessions?.('drop-1')
    // Next run reconnects and should transparently respawn upstream and succeed
    const t0 = performance.now()
    const e2 = await share.sharedEntry('drop', cfg, env, process.cwd(), 'drop-2')
    const r2 = await simulateCliRun(e2)
    share.releaseRunSessions?.('drop-2')
    const elapsedMs = +(performance.now() - t0).toFixed(1)
    return {
      label: 'dropped-upstream-recovery',
      gotErrorRecovery,
      reconnectedTools: r2.toolCount,
      elapsedMs
    }
  } finally {
    share.stopMcpShare()
  }
}

async function benchEnvHoist() {
  // Measure how many times agentEnv() is invoked when sharing 20 servers across 50 runs
  let envCalls = 0
  const { readFileSync } = await import('node:fs')
  const src = readFileSync('src/main/runs.ts', 'utf8')
  const shareFnMatch = src.match(/async function shareConnections[\s\S]*?\n\}/)
  const shareFn = shareFnMatch?.[0] ?? ''
  const envInsideLoop = /for\s*\([\s\S]*?agentEnv\s*\(/.test(shareFn)
  // Simulate the exact loop cost with real agentEnv() (warm up one-time loginEnv() cache first)
  const envMod = await loadModule('src/main/env.ts')
  const origAgentEnv = envMod.agentEnv
  origAgentEnv()
  const t0 = performance.now()
  const servers = 20
  const runs = 50
  for (let r = 0; r < runs; r++) {
    if (envInsideLoop) {
      for (let s = 0; s < servers; s++) { envCalls++; origAgentEnv() }
    } else {
      envCalls++
      origAgentEnv()
    }
  }
  const elapsedMs = +(performance.now() - t0).toFixed(2)
  return {
    label: 'shareConnections-agentEnv (20 servers x 50 runs)',
    envInsideLoop,
    envCalls,
    elapsedMs
  }
}

try {
  const results = []
  results.push(await benchRuns({ label: 'normal-300x1 (25 tools)', runs: 300, serverCount: 1, toolsPerServer: 25 }))
  results.push(await benchRuns({ label: 'warm-cap6-300x1 (25 tools)', runs: 300, serverCount: 1, toolsPerServer: 25, warmPoolCap: 6 }))
  results.push(await benchRuns({ label: 'multi-100x4 (25 tools)', runs: 100, serverCount: 4, toolsPerServer: 25 }))
  results.push(await benchRuns({ label: 'warm-cap6-100x4 (25 tools)', runs: 100, serverCount: 4, toolsPerServer: 25, warmPoolCap: 6 }))
  results.push(await benchRuns({ label: 'huge-100x1 (250 tools, 10x)', runs: 100, serverCount: 1, toolsPerServer: 250 }))
  results.push(await benchRuns({ label: 'slow-upstream-50x1 (50ms listTools)', runs: 50, serverCount: 1, toolsPerServer: 25, listDelayMs: 50 }))
  results.push(await benchConcurrent())
  results.push(await benchDroppedUpstream())
  results.push(await benchEnvHoist())
  console.log(JSON.stringify(results, null, 2))
} finally {
  rmSync(tmpDir, { recursive: true, force: true })
}
