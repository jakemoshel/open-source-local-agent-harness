import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { loadModule } from './load-module.mjs'

async function startServer(handler) {
  const sockets = new Set()
  const server = createHttpServer(handler)
  server.on('connection', (s) => { sockets.add(s); s.on('error', () => {}); s.on('close', () => sockets.delete(s)) })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    close: () => new Promise((r) => {
      for (const s of sockets) s.destroy()
      server.closeAllConnections?.()
      server.close(r)
    })
  }
}

async function startBlackhole() {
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

test('healthy remote MCP servers (200, 401 OAuth, 405, 302, slow RTT) are never dropped', async (t) => {
  const ok200 = await startServer((_req, res) => res.writeHead(200).end())
  const oauth401 = await startServer((_req, res) => res.writeHead(401, { 'www-authenticate': 'Bearer' }).end())
  const method405 = await startServer((_req, res) => res.writeHead(405).end())
  const redir302 = await startServer((_req, res) => res.writeHead(302, { location: 'https://example.invalid/login' }).end())
  const slow250 = await startServer(async (_req, res) => { await delay(250); res.writeHead(200).end() })
  t.after(async () => { await Promise.all([ok200.close(), oauth401.close(), method405.close(), redir302.close(), slow250.close()]) })

  process.env.JARVIS_MCP_PROBE_TIMEOUT_MS = '1200'
  process.env.JARVIS_MCP_BACKOFF_MS = '30000'
  process.env.JARVIS_MCP_REPROBE_MS = '200'
  const health = await loadModule('src/main/mcp-health.ts')
  t.after(() => health.stopMcpHealth())

  const servers = {
    ok200: { type: 'http', url: ok200.url },
    oauth401: { type: 'http', url: oauth401.url },
    method405: { type: 'sse', url: method405.url },
    redir302: { type: 'http', url: redir302.url },
    slow250: { type: 'http', url: slow250.url },
    localStdio: { type: 'stdio', command: process.execPath, args: ['-v'] }
  }
  await health.probeRemoteMcpServers(servers)
  const { active, skipped } = health.filterHealthyRemoteMcpServers(servers)
  assert.deepEqual(skipped, [])
  assert.deepEqual(Object.keys(active).sort(), Object.keys(servers).sort())
  assert.ok(health.mcpHealthStatus().every((s) => s.healthy))
})

test('blackholed remote MCP server trips circuit breaker and re-includes automatically on recovery', async (t) => {
  let blackholed = true
  const flaky = await startServer((_req, res) => {
    if (blackholed) return
    res.writeHead(200).end()
  })
  const healthy = await startServer((_req, res) => res.writeHead(200).end())
  t.after(async () => { await Promise.all([flaky.close(), healthy.close()]) })

  process.env.JARVIS_MCP_PROBE_TIMEOUT_MS = '250'
  process.env.JARVIS_MCP_BACKOFF_MS = '30000'
  process.env.JARVIS_MCP_REPROBE_MS = '100'
  const health = await loadModule('src/main/mcp-health.ts')
  t.after(() => health.stopMcpHealth())

  const servers = {
    healthy: { type: 'http', url: healthy.url },
    flaky: { type: 'http', url: flaky.url }
  }
  await health.probeRemoteMcpServers(servers)
  const down = health.filterHealthyRemoteMcpServers(servers)
  assert.deepEqual(Object.keys(down.active), ['healthy'])
  assert.equal(down.skipped.length, 1)
  assert.equal(down.skipped[0].name, 'flaky')
  assert.match(down.skipped[0].reason, /timed out/i)

  // Server recovers; background re-probe re-includes it well before the 30s backoff expires.
  blackholed = false
  let recovered = false
  for (let i = 0; i < 30; i++) {
    await delay(50)
    const cur = health.filterHealthyRemoteMcpServers(servers)
    if (cur.skipped.length === 0 && cur.active.flaky) { recovered = true; break }
  }
  assert.equal(recovered, true, 'background re-probe should re-include recovered server')
  assert.equal(health.mcpHealthStatus().find((s) => s.name === 'flaky')?.healthy, true)
})

test('stopMcpHealth aborts in-flight probes cleanly and URL changes reset circuit state', async (t) => {
  const bh = await startBlackhole()
  const ok = await startServer((_req, res) => res.writeHead(200).end())
  t.after(async () => { await Promise.all([bh.close(), ok.close()]) })

  process.env.JARVIS_MCP_PROBE_TIMEOUT_MS = '300'
  process.env.JARVIS_MCP_BACKOFF_MS = '30000'
  process.env.JARVIS_MCP_REPROBE_MS = '150'
  const health = await loadModule('src/main/mcp-health.ts')
  t.after(() => health.stopMcpHealth())

  await health.probeRemoteMcpServers({ api: { type: 'http', url: bh.url } })
  assert.equal(health.filterHealthyRemoteMcpServers({ api: { type: 'http', url: bh.url } }).skipped.length, 1)

  // Editing the server URL in Settings must not inherit the old URL's open circuit.
  assert.equal(health.filterHealthyRemoteMcpServers({ api: { type: 'http', url: ok.url } }).skipped.length, 0)

  // Stopping while a probe is in flight resolves cleanly with empty state.
  const inflight = health.probeRemoteMcpServers({ api: { type: 'http', url: bh.url } })
  health.stopMcpHealth()
  await inflight
  assert.deepEqual(health.mcpHealthStatus(), [])
})

test('runs.ts omits failed remote MCP server on next turn, notifies the model, and re-includes after recovery', async (t) => {
  let blackholed = true
  const flaky = await startServer((_req, res) => {
    if (blackholed) return
    res.writeHead(200).end()
  })
  const healthy = await startServer((_req, res) => res.writeHead(200).end())
  t.after(async () => { await Promise.all([flaky.close(), healthy.close()]) })

  process.env.JARVIS_MCP_PROBE_TIMEOUT_MS = '200'
  process.env.JARVIS_MCP_BACKOFF_MS = '30000'
  process.env.JARVIS_MCP_REPROBE_MS = '100'
  const health = await loadModule('src/main/mcp-health.ts')
  t.after(() => health.stopMcpHealth())

  const runsMap = new Map()
  const events = []
  const seenTurns = []
  const provider = {
    async *run(opts) {
      opts.steering.register(async () => {})
      seenTurns.push({ mcpNames: Object.keys(opts.mcpServers).sort(), prompt: opts.prompt })
      yield {
        type: 'system',
        data: {
          mcp: Object.keys(opts.mcpServers).map((name) => ({
            name,
            status: name === 'flaky' && blackholed ? 'failed' : 'connected'
          }))
        }
      }
      yield { type: 'result', text: 'ok', isError: false }
    }
  }
  const mcpConfig = {
    healthy: { type: 'http', url: healthy.url },
    flaky: { type: 'http', url: flaky.url }
  }
  const api = await loadModule('src/main/runs.ts', {
    './mcp-health': health,
    './auth': { assertSubscription: async () => {}, BillingGuardError: class extends Error {} },
    './bus': { bus: new EventEmitter() },
    './db': {
      kvGet: () => null,
      getRun: (id) => runsMap.get(id) ?? null,
      insertRun: (r) => { runsMap.set(r.id, { ...r }); return r },
      updateRun: (id, patch) => { const r = { ...runsMap.get(id), ...patch }; runsMap.set(id, r); return r },
      appendEvent: (id, type, data) => events.push({ id, type, data }),
      forgetSeq() {},
      getConversation: () => null,
      listRuns: () => [],
      upsertConversation() {},
      insertApproval() {}
    },
    './config': {
      cfg: () => ({ defaultProvider: 'claude', providers: { claude: {}, codex: {} }, maxConcurrentRuns: 1, maxRunMinutes: 5, failover: false, mcpSharing: false }),
      defaultCwd: () => process.cwd(),
      DIRECT_OPS: new Set(),
      files: { mcp: { value: { mcpServers: mcpConfig } } }
    },
    './env': { agentEnv: () => ({}) },
    './memory': { buildContext: () => '', refreshContextMemory: (context) => ({ context, update: '' }) },
    './context': { memoryHints: () => [] },
    './models': { resolveModel: async (_p, ref) => ref ?? undefined },
    './faults': { recordFault: () => null },
    './skills': { skillHints: () => ({ text: '', names: [] }) },
    './skill-usage': { recordSkill() {} },
    './task-preparation': { prepareTask: async () => '' },
    './paths': { expandHome: (x) => x, paths: { socket: '/unused' } },
    './providers/claude': { claudeProvider: provider },
    './providers/codex': { codexProvider: provider },
    './ops': { invoke: async () => 'ok' }
  })

  // Turn 1: unknown server is included (never drop before failure), reports status: 'failed'
  const r1 = api.startRun({ prompt: 'turn 1', trigger: 'ui' })
  await api.waitForRun(r1.id)
  assert.deepEqual(seenTurns[0].mcpNames, ['flaky', 'healthy'])
  assert.doesNotMatch(seenTurns[0].prompt, /temporarily unavailable/i)

  // Turn 2: circuit is open -> flaky omitted, healthy kept, model notified, system event emitted
  const r2 = api.startRun({ prompt: 'turn 2', trigger: 'ui' })
  await api.waitForRun(r2.id)
  assert.deepEqual(seenTurns[1].mcpNames, ['healthy'])
  assert.match(seenTurns[1].prompt, /Remote MCP server temporarily unavailable.*flaky/i)
  assert.ok(events.some((e) => e.id === r2.id && e.type === 'system' && Array.isArray(e.data.mcpUnavailable) && e.data.mcpUnavailable[0].name === 'flaky'))

  // Server recovers -> background re-probe closes circuit -> Turn 3 re-includes flaky without notice
  blackholed = false
  for (let i = 0; i < 30; i++) {
    await delay(50)
    if (health.filterHealthyRemoteMcpServers(mcpConfig).skipped.length === 0) break
  }
  const r3 = api.startRun({ prompt: 'turn 3', trigger: 'ui' })
  await api.waitForRun(r3.id)
  assert.deepEqual(seenTurns[2].mcpNames, ['flaky', 'healthy'])
  assert.doesNotMatch(seenTurns[2].prompt, /temporarily unavailable/i)
})

test('Codex cold turns refresh stale remote MCP health in background and back off on post-startup outages', async (t) => {
  let blackholed = false
  const flaky = await startServer((_req, res) => {
    if (blackholed) return
    res.writeHead(200).end()
  })
  const healthy = await startServer((_req, res) => res.writeHead(200).end())
  t.after(async () => { await Promise.all([flaky.close(), healthy.close()]) })

  process.env.JARVIS_MCP_PROBE_TIMEOUT_MS = '150'
  process.env.JARVIS_MCP_BACKOFF_MS = '30000'
  process.env.JARVIS_MCP_REPROBE_MS = '80'
  const health = await loadModule('src/main/mcp-health.ts')
  t.after(() => health.stopMcpHealth())

  const mcpConfig = {
    healthy: { type: 'http', url: healthy.url },
    flaky: { type: 'http', url: flaky.url }
  }
  // Healthy at boot
  await health.probeRemoteMcpServers(mcpConfig)
  assert.equal(health.filterHealthyRemoteMcpServers(mcpConfig).skipped.length, 0)

  const runsMap = new Map()
  const seenTurns = []
  const codexProvider = {
    async *run(opts) {
      opts.steering.register(async () => {})
      seenTurns.push({ mcpNames: Object.keys(opts.mcpServers).filter((n) => n !== 'harness').sort(), prompt: opts.prompt })
      // Codex emits provider:'codex' without per-server mcp status
      yield { type: 'system', data: { provider: 'codex', model: 'default' } }
      yield { type: 'result', text: 'ok', isError: false }
    }
  }
  const api = await loadModule('src/main/runs.ts', {
    './mcp-health': health,
    './auth': { assertSubscription: async () => {}, BillingGuardError: class extends Error {} },
    './bus': { bus: new EventEmitter() },
    './db': {
      kvGet: () => null,
      getRun: (id) => runsMap.get(id) ?? null,
      insertRun: (r) => { runsMap.set(r.id, { ...r }); return r },
      updateRun: (id, patch) => { const r = { ...runsMap.get(id), ...patch }; runsMap.set(id, r); return r },
      appendEvent() {},
      forgetSeq() {},
      getConversation: () => null,
      listRuns: () => [],
      upsertConversation() {},
      insertApproval() {}
    },
    './config': {
      cfg: () => ({ defaultProvider: 'codex', providers: { claude: {}, codex: {} }, maxConcurrentRuns: 1, maxRunMinutes: 5, failover: false, mcpSharing: false }),
      defaultCwd: () => process.cwd(),
      DIRECT_OPS: new Set(),
      files: { mcp: { value: { mcpServers: mcpConfig } } }
    },
    './env': { agentEnv: () => ({}) },
    './memory': { buildContext: () => '', refreshContextMemory: (context) => ({ context, update: '' }) },
    './context': { memoryHints: () => [] },
    './models': { resolveModel: async (_p, ref) => ref ?? undefined },
    './faults': { recordFault: () => null },
    './skills': { skillHints: () => ({ text: '', names: [] }) },
    './skill-usage': { recordSkill() {} },
    './task-preparation': { prepareTask: async () => '' },
    './paths': { expandHome: (x) => x, paths: { socket: '/unused' } },
    './providers/claude': { claudeProvider: codexProvider },
    './providers/codex': { codexProvider },
    './ops': { invoke: async () => 'ok' }
  })

  // Connector goes offline after boot; wait past REPROBE_MS so boot probe is stale
  blackholed = true
  await delay(100)
  const r1 = api.startRun({ prompt: 'codex turn 1', trigger: 'ui', provider: 'codex' })
  await api.waitForRun(r1.id)
  assert.deepEqual(seenTurns[0].mcpNames, ['flaky', 'healthy'])

  // Wait for the background stale-refresh probe triggered by codex turn 1 to trip the circuit
  let tripped = false
  for (let i = 0; i < 30; i++) {
    await delay(50)
    if (health.filterHealthyRemoteMcpServers(mcpConfig).skipped.some((s) => s.name === 'flaky')) {
      tripped = true
      break
    }
  }
  assert.equal(tripped, true, 'cold Codex turn should trigger background refresh and trip circuit on offline server')

  // Next cold Codex turn skips flaky and notifies the model
  const r2 = api.startRun({ prompt: 'codex turn 2', trigger: 'ui', provider: 'codex' })
  await api.waitForRun(r2.id)
  assert.deepEqual(seenTurns[1].mcpNames, ['healthy'])
  assert.match(seenTurns[1].prompt, /Remote MCP server temporarily unavailable.*flaky/i)

  // Removing a connector clears its record; a stale turn snapshot must not resurrect or re-probe it
  await health.probeRemoteMcpServers({ healthy: mcpConfig.healthy })
  assert.equal(health.mcpHealthStatus().some((s) => s.name === 'flaky'), false)
  health.refreshStaleRemoteMcpServers(mcpConfig)
  await delay(100)
  assert.equal(health.mcpHealthStatus().some((s) => s.name === 'flaky'), false, 'removed connector must not be recreated by stale snapshot')
})
