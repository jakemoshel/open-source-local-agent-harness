import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { Server } from '@modelcontextprotocol/sdk/server/index.js'
import type { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js'
import type { ListToolsResult, ServerCapabilities } from '@modelcontextprotocol/sdk/types.js'
import type { McpServerEntry } from '@shared/types'

type McpSdk = {
  Client: typeof import('@modelcontextprotocol/sdk/client/index.js').Client
  StdioClientTransport: typeof import('@modelcontextprotocol/sdk/client/stdio.js').StdioClientTransport
  Server: typeof import('@modelcontextprotocol/sdk/server/index.js').Server
  StreamableHTTPServerTransport: typeof import('@modelcontextprotocol/sdk/server/streamableHttp.js').StreamableHTTPServerTransport
  types: typeof import('@modelcontextprotocol/sdk/types.js')
}
let mcpSdkPromise: Promise<McpSdk> | null = null
function loadMcpSdk(): Promise<McpSdk> {
  return (mcpSdkPromise ??= Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),
    import('@modelcontextprotocol/sdk/client/stdio.js'),
    import('@modelcontextprotocol/sdk/server/index.js'),
    import('@modelcontextprotocol/sdk/server/streamableHttp.js'),
    import('@modelcontextprotocol/sdk/types.js')
  ]).then(([client, stdio, server, http, types]) => ({
    Client: client.Client,
    StdioClientTransport: stdio.StdioClientTransport,
    Server: server.Server,
    StreamableHTTPServerTransport: http.StreamableHTTPServerTransport,
    types
  })).catch((err) => {
    mcpSdkPromise = null
    throw err
  }))
}

/**
 * Stdio MCP servers run once inside Jarvis instead of once per agent process. Each run's CLI connects to
 * http://127.0.0.1/mcp/<name>; every connection gets its own MCP session, and all of them forward to the one
 * long-lived server process. A run no longer pays that server's startup (often an `npx` resolve) before its
 * first token. Localhost only, behind a bearer token that lives as long as the app.
 */

/** Tool calls may legitimately run long (a big search, a slow API); the CLI's own timeout still applies. */
const CALL_TIMEOUT_MS = 30 * 60_000
/** A server nobody has called for this long is stopped; the next call starts it again. */
const IDLE_MS = Number(process.env.JARVIS_MCP_SHARE_IDLE_MS ?? 60 * 60_000)
const REWARM_DELAY_MS = (() => {
  const n = Number(process.env.JARVIS_MCP_SHARE_REWARM_DELAY_MS ?? 50)
  return Number.isFinite(n) && n >= 0 ? n : 50
})()
const PREWARM_CONCURRENCY = 4
const MAX_BODY = 10 * 1024 * 1024

interface Session { transport: StreamableHTTPServerTransport; server: Server; seen: number; inFlight: number; runId?: string }
const RUN_ID_HEADER = 'X-Jarvis-Run-Id'
/** CLIs rarely close their MCP session on exit; a session unused this long is pruned even without run-finish eviction. */
const SESSION_TTL_MS = (() => {
  const ms = Number(process.env.JARVIS_MCP_SHARE_SESSION_TTL_MS ?? 35 * 60_000)
  return Number.isFinite(ms) && ms > 0 ? ms : 35 * 60_000
})()
const PRUNE_INTERVAL_MS = (() => {
  const ms = Number(process.env.JARVIS_MCP_SHARE_PRUNE_MS ?? 60_000)
  return Number.isFinite(ms) && ms > 0 ? ms : 60_000
})()
/** Upper bound on cached upstream listTools pages when no list_changed notification arrives. */
const TOOL_CACHE_TTL_MS = (() => {
  const ms = Number(process.env.JARVIS_MCP_SHARE_TOOL_CACHE_TTL_MS ?? 5 * 60_000)
  return Number.isFinite(ms) && ms > 0 ? ms : 5 * 60_000
})()
const TOOL_CACHE_UNNOTIFIED_TTL_MS = Math.min(TOOL_CACHE_TTL_MS, 30_000)

interface CachedToolPage { promise: Promise<ListToolsResult>; expiresAt: number }

class Upstream {
  private client: Client | null = null
  private connecting: Promise<Client> | null = null
  private starting: Client | null = null
  private generation = 0
  private idle?: NodeJS.Timeout
  private rewarmTimer?: NodeJS.Timeout
  private autoRewarm = false
  private closed = false
  private stderrTail = ''
  private toolPages = new Map<string | undefined, CachedToolPage>()
  readonly sessions = new Map<string, Session>()

  constructor(readonly name: string, private entry: McpServerEntry, private env: Record<string, string>, private cwd: string) {}

  get running(): boolean { return !!this.client }

  enableAutoRewarm(): void {
    this.autoRewarm = true
  }

  disableAutoRewarm(): void {
    this.autoRewarm = false
    clearTimeout(this.rewarmTimer)
    this.rewarmTimer = undefined
  }

  ensure(): Promise<Client> {
    if (this.client) {
      this.touch()
      return Promise.resolve(this.client)
    }
    return (this.connecting ??= this.connect().finally(() => { this.connecting = null }))
  }

  private async connect(): Promise<Client> {
    const generation = this.generation
    this.stderrTail = ''
    const { Client, StdioClientTransport, types: { ResourceListChangedNotificationSchema, PromptListChangedNotificationSchema, ToolListChangedNotificationSchema } } = await loadMcpSdk()
    if (generation !== this.generation) throw new Error('Server stopped during startup')
    const transport = new StdioClientTransport({
      command: this.entry.command!, args: this.entry.args ?? [], env: { ...this.env, ...this.entry.env }, cwd: this.cwd, stderr: 'pipe'
    })
    transport.stderr?.on('data', (chunk: Buffer) => { this.stderrTail = (this.stderrTail + chunk.toString()).slice(-1000) })
    const client = new Client({ name: 'jarvis', version: '0.1.0' }, { capabilities: {} })
    this.starting = client
    client.onclose = () => {
      if (this.client === client) {
        this.client = null
        this.toolPages.clear()
      }
    }
    const forward = (send: (s: Server) => Promise<void>) => () => {
      for (const { server } of this.sessions.values()) void send(server).catch(() => undefined)
    }
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => { this.toolPages.clear() })
    client.setNotificationHandler(ResourceListChangedNotificationSchema, forward((s) => s.sendResourceListChanged()))
    client.setNotificationHandler(PromptListChangedNotificationSchema, forward((s) => s.sendPromptListChanged()))
    try {
      await client.connect(transport, { timeout: 60_000 })
      // The SDK dispatches notifications in a microtask but handles responses immediately.
      // Preserve a microtask boundary between stdio messages so a response in the same
      // chunk cannot delete a progress handler before the preceding notification runs.
      const receive = transport.onmessage!
      let incoming = Promise.resolve()
      transport.onmessage = (message) => {
        incoming = incoming.then(() => receive(message)).catch(err => client.onerror?.(err))
      }
      if (generation !== this.generation) {
        await client.close()
        throw new Error('Server stopped during startup')
      }
    } catch (err) {
      clearTimeout(this.idle)
      this.idle = undefined
      void client.close().catch(() => undefined)
      const tail = this.stderrTail.trim().split('\n').slice(-3).join(' | ')
      throw new Error(`MCP server "${this.name}" did not start: ${(err as Error).message}${tail ? ` (${tail.slice(-400)})` : ''}`)
    } finally {
      if (this.starting === client) this.starting = null
    }
    this.client = client
    this.touch()
    return client
  }

  private touch(): void {
    clearTimeout(this.idle)
    this.idle = setTimeout(() => this.onIdle(), IDLE_MS)
    this.idle.unref()
  }

  private onIdle(): void {
    const shouldRewarm = this.autoRewarm && !this.closed
    this.stop()
    if (!shouldRewarm || this.closed) return
    const gen = this.generation
    // Recycle the idle process to shed memory/stale state, then re-warm in the background.
    this.rewarmTimer = setTimeout(() => {
      this.rewarmTimer = undefined
      if (this.closed || gen !== this.generation || this.client || this.connecting) return
      void this.ensure().catch(() => undefined)
    }, REWARM_DELAY_MS)
    this.rewarmTimer.unref()
  }

  /** Stops the server process; open sessions stay valid and start it again on their next request. */
  stop(): void {
    this.generation++
    clearTimeout(this.idle)
    this.idle = undefined
    clearTimeout(this.rewarmTimer)
    this.rewarmTimer = undefined
    this.toolPages.clear()
    const client = this.client
    this.client = null
    void client?.close().catch(() => undefined)
    void this.starting?.close().catch(() => undefined)
  }

  pruneStale(now = Date.now()): void {
    const stale = now - SESSION_TTL_MS
    for (const [id, s] of this.sessions) {
      if (s.inFlight === 0 && !(s.runId && retainedRuns.has(s.runId)) && s.seen < stale) {
        this.sessions.delete(id)
        void s.transport.close().catch(() => undefined)
      }
    }
  }

  releaseRun(runId: string): void {
    for (const [id, s] of this.sessions) {
      if (s.runId === runId) {
        this.sessions.delete(id)
        void s.transport.close().catch(() => undefined)
      }
    }
  }

  private listTools(cursor: string | undefined, signal: AbortSignal): Promise<ListToolsResult> {
    const now = Date.now()
    const existing = this.toolPages.get(cursor)
    let entry = existing && existing.expiresAt > now ? existing : undefined
    if (!entry) {
      const generation = this.generation
      const ttl = this.client?.getServerCapabilities()?.tools?.listChanged ? TOOL_CACHE_TTL_MS : TOOL_CACHE_UNNOTIFIED_TTL_MS
      const promise = this.ensure()
        .then((c) => c.listTools(cursor !== undefined ? { cursor } : undefined, { timeout: CALL_TIMEOUT_MS, resetTimeoutOnProgress: true }))
        .catch((err) => {
          if (this.toolPages.get(cursor)?.promise === promise) this.toolPages.delete(cursor)
          throw err
        })
      entry = { promise, expiresAt: now + ttl }
      if (generation === this.generation) this.toolPages.set(cursor, entry)
    }
    const pending = entry.promise
    if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'))
    return new Promise<ListToolsResult>((resolve, reject) => {
      const onAbort = () => reject(signal.reason ?? new Error('Aborted'))
      signal.addEventListener('abort', onAbort, { once: true })
      pending.then(
        (res) => { signal.removeEventListener('abort', onAbort); resolve(res) },
        (err) => { signal.removeEventListener('abort', onAbort); reject(err) }
      )
    })
  }

  close(): void {
    this.closed = true
    this.stop()
    for (const { transport } of this.sessions.values()) void transport.close().catch(() => undefined)
    this.sessions.clear()
  }

  /** A per-connection MCP server that mirrors the shared server's capabilities and forwards every request. */
  async session(runId?: string): Promise<Session> {
    this.pruneStale()
    const generation = this.generation
    const [upstream, { Server, StreamableHTTPServerTransport, types }] = await Promise.all([this.ensure(), loadMcpSdk()])
    const {
      CallToolRequestSchema, CompleteRequestSchema, GetPromptRequestSchema, ListPromptsRequestSchema,
      ListResourcesRequestSchema, ListResourceTemplatesRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema
    } = types
    if (generation !== this.generation) throw new Error('MCP server stopped during initialization')
    const caps = upstream.getServerCapabilities() ?? {}
    const capabilities: ServerCapabilities = {}
    for (const k of ['tools', 'resources', 'prompts', 'completions'] as const) if (caps[k]) capabilities[k] = caps[k] as never
    if (capabilities.tools) capabilities.tools = { ...capabilities.tools, listChanged: false }
    // Subscriptions cannot be shared safely across independent client sessions yet.
    if (capabilities.resources) capabilities.resources = { ...capabilities.resources, subscribe: false }
    const server = new Server(upstream.getServerVersion() ?? { name: this.name, version: '0' }, { capabilities, instructions: upstream.getInstructions() })
    const opts = (signal: AbortSignal): RequestOptions => ({ signal, timeout: CALL_TIMEOUT_MS, resetTimeoutOnProgress: true })
    const via = <T>(fn: (c: Client) => Promise<T>) => this.ensure().then(fn)
    if (caps.tools) {
      // Each agent session pins a reference to the shared ListToolsResult page it first advertised,
      // keeping its catalog stable across restarts without duplicating schemas or upstream RPCs.
      const sessionPages = new Map<string | undefined, ListToolsResult>()
      server.setRequestHandler(ListToolsRequestSchema, async (req, x) => {
        const cursor = req.params?.cursor
        const pinned = sessionPages.get(cursor)
        if (pinned) return pinned
        const result = await this.listTools(cursor, x.signal)
        if (!sessionPages.has(cursor)) sessionPages.set(cursor, result)
        return sessionPages.get(cursor)!
      })
      server.setRequestHandler(CallToolRequestSchema, async (req, x) => {
        let forwarding = Promise.resolve()
        const result = await via((c) => c.callTool(req.params, undefined, {
          ...opts(x.signal),
          ...(x._meta?.progressToken !== undefined ? {
            onprogress: (progress) => {
              forwarding = forwarding.then(() => x.sendNotification({ method: 'notifications/progress', params: { ...progress, progressToken: x._meta!.progressToken! } })).catch(() => undefined)
            }
          } : {})
        })).catch((error: unknown) => {
          if (x.signal.aborted) throw error
          return { isError: true, content: [{ type: 'text' as const, text: `Connector "${this.name}" could not confirm ${req.params.name}: ${String(error)}. Check the connector in Jarvis Settings and verify whether the action already happened before retrying.` }] }
        })
        // A result must not close the request stream before its progress has been forwarded.
        await forwarding
        return result
      })
    }
    if (caps.resources) {
      server.setRequestHandler(ListResourcesRequestSchema, (req, x) => via((c) => c.listResources(req.params, opts(x.signal))))
      server.setRequestHandler(ListResourceTemplatesRequestSchema, (req, x) => via((c) => c.listResourceTemplates(req.params, opts(x.signal))))
      server.setRequestHandler(ReadResourceRequestSchema, (req, x) => via((c) => c.readResource(req.params, opts(x.signal))))
    }
    if (caps.prompts) {
      server.setRequestHandler(ListPromptsRequestSchema, (req, x) => via((c) => c.listPrompts(req.params, opts(x.signal))))
      server.setRequestHandler(GetPromptRequestSchema, (req, x) => via((c) => c.getPrompt(req.params, opts(x.signal))))
    }
    if (caps.completions) server.setRequestHandler(CompleteRequestSchema, (req, x) => via((c) => c.complete(req.params, opts(x.signal))))
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => { this.sessions.set(id, session) }
    })
    transport.onclose = () => { if (transport.sessionId) this.sessions.delete(transport.sessionId) }
    const session: Session = { transport, server, seen: Date.now(), inFlight: 0, runId }
    await server.connect(transport)
    return session
  }
}

const upstreams = new Map<string, Upstream>()
/** Spawning run IDs currently owned by live parked/reused warm CLI clients. */
const retainedRuns = new Set<string>()
const token = randomBytes(32).toString('hex')
let http: HttpServer | null = null
let listening: Promise<string> | null = null
let pruneTimer: NodeJS.Timeout | null = null
let generation = 0

function authorized(req: IncomingMessage): boolean {
  const got = Buffer.from(req.headers.authorization ?? '')
  const want = Buffer.from(`Bearer ${token}`)
  return got.length === want.length && timingSafeEqual(got, want)
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY) { reject(new Error('Request too large')); req.destroy() } else chunks.push(c)
    })
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined) } catch (err) { reject(err) }
    })
    req.on('error', reject)
  })
}

function fail(res: ServerResponse, status: number, message: string, code = -32000): void {
  if (res.headersSent) return void res.end()
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }))
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const reqGen = generation
  const match = /^\/mcp\/([^/?]+)(?:\?.*)?$/.exec(req.url ?? '')
  const id = match ? decodeURIComponent(match[1]) : undefined
  const up = id ? upstreams.get(id) : undefined
  if (!authorized(req)) return fail(res, 401, 'Unauthorized')
  if (!up) return fail(res, 404, 'Unknown MCP server')
  const body = req.method === 'POST' ? await readBody(req) : undefined
  if (reqGen !== generation || upstreams.get(id!) !== up) return fail(res, 503, 'MCP sharing stopped')
  const sessionId = req.headers['mcp-session-id']
  let session = typeof sessionId === 'string' ? up.sessions.get(sessionId) : undefined
  if (!session) {
    if (sessionId) return fail(res, 404, 'Session not found', -32001)
    const { types: { isInitializeRequest } } = await loadMcpSdk()
    if (reqGen !== generation || upstreams.get(id!) !== up) return fail(res, 503, 'MCP sharing stopped')
    if (req.method !== 'POST' || !isInitializeRequest(body)) return fail(res, 400, 'Initialize first')
    const rawRunId = req.headers['x-jarvis-run-id']
    const runId = typeof rawRunId === 'string' && rawRunId ? rawRunId : undefined
    session = await up.session(runId)
    if (reqGen !== generation || upstreams.get(id!) !== up) {
      void session.transport.close().catch(() => undefined)
      return fail(res, 503, 'MCP sharing stopped')
    }
  }
  session.seen = Date.now()
  const activeRpc = req.method === 'POST'
  if (activeRpc) session.inFlight++
  try {
    await session.transport.handleRequest(req, res, body)
  } finally {
    if (activeRpc) session.inFlight = Math.max(0, session.inFlight - 1)
    session.seen = Date.now()
  }
}

function startPruner(): void {
  if (pruneTimer) return
  pruneTimer = setInterval(() => {
    const now = Date.now()
    for (const up of upstreams.values()) up.pruneStale(now)
  }, PRUNE_INTERVAL_MS)
  pruneTimer.unref()
}

function listen(): Promise<string> {
  return (listening ??= new Promise<string>((resolve, reject) => {
    const server = createServer((req, res) => {
      handle(req, res).catch((err) => fail(res, 502, err instanceof Error ? err.message : String(err)))
    })
    http = server
    server.once('error', (err) => {
      if (http === server) { http = null; listening = null }
      reject(err)
    })
    server.once('close', () => reject(new Error('MCP sharing stopped during startup')))
    server.listen(0, '127.0.0.1', () => {
      if (http !== server) {
        server.close()
        return reject(new Error('MCP sharing stopped during startup'))
      }
      startPruner()
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
    })
  }))
}

/** Whether a configured server runs shared: stdio ones only, unless the entry opts out with `shared: false`. */
export function shareable(entry: McpServerEntry): boolean {
  return !!entry.command && entry.type !== 'http' && entry.type !== 'sse' && entry.shared !== false
}

function upstreamId(name: string, entry: McpServerEntry, env: Record<string, string>, cwd: string): string {
  const fingerprint = createHash('sha256').update(JSON.stringify([entry.command, entry.args, entry.env, env, cwd])).digest('hex')
  return `${name}:${fingerprint}`
}

/** The localhost HTTP entry that replaces a stdio server in a run's MCP config. */
export async function sharedEntry(name: string, entry: McpServerEntry, env: Record<string, string>, cwd: string, runId?: string): Promise<McpServerEntry> {
  const started = generation
  const base = await listen()
  if (started !== generation) throw new Error('MCP sharing stopped during startup')
  // Keep existing runs attached to their original configuration when another run changes it.
  const id = upstreamId(name, entry, env, cwd)
  if (!upstreams.has(id)) upstreams.set(id, new Upstream(name, entry, env, cwd))
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, ...(runId ? { [RUN_ID_HEADER]: runId } : {}) }
  return { type: 'http', url: `${base}/mcp/${encodeURIComponent(id)}`, headers, providers: entry.providers }
}

/** Keeps a spawning run's shared MCP sessions alive while a warm CLI client owns them. */
export function retainRunSessions(runId: string): void {
  if (runId) retainedRuns.add(runId)
}

/** Closes all shared MCP HTTP sessions associated with a finished run unless a warm CLI client retains them. */
export function releaseRunSessions(runId: string): void {
  if (!runId || retainedRuns.has(runId)) return
  for (const up of upstreams.values()) up.releaseRun(runId)
}

/** Releases a warm CLI client's retention hold and immediately closes its shared MCP HTTP sessions. */
export function releaseWarmRunSessions(runId: string): void {
  if (!runId || !retainedRuns.delete(runId)) return
  for (const up of upstreams.values()) up.releaseRun(runId)
}

/**
 * Eagerly starts configured shareable stdio MCP servers in the background (with bounded concurrency)
 * so the first turn after boot or idle-expiry does not pay cold `npx`/process startup latency.
 * Never throws; returns immediately without loading the MCP SDK if no shareable servers exist.
 */
export async function prewarmMcpShare(
  servers: Record<string, McpServerEntry>,
  env: Record<string, string>,
  cwd: string
): Promise<void> {
  const targets = Object.entries(servers).filter(([, entry]) => entry.enabled !== false && shareable(entry))
  const activeIds = new Set(targets.map(([name, entry]) => upstreamId(name, entry, env, cwd)))
  // Stop re-warming any previously pre-warmed upstream that was disabled, removed, or reconfigured.
  for (const [id, up] of upstreams) {
    if (!activeIds.has(id)) up.disableAutoRewarm()
  }
  if (!targets.length) return
  const started = generation
  let idx = 0
  const workers = Array.from({ length: Math.min(PREWARM_CONCURRENCY, targets.length) }, async () => {
    while (idx < targets.length && started === generation) {
      const [name, entry] = targets[idx++]
      try {
        await sharedEntry(name, entry, env, cwd)
        if (started !== generation) return
        const up = upstreams.get(upstreamId(name, entry, env, cwd))
        if (!up) continue
        up.enableAutoRewarm()
        await up.ensure()
      } catch {
        // Background pre-warm is best-effort; a real run will still surface startup errors if needed.
      }
    }
  })
  await Promise.allSettled(workers)
}

export function mcpShareStatus(): { name: string; running: boolean; sessions: number }[] {
  return [...upstreams.values()].map((u) => ({ name: u.name, running: u.running, sessions: u.sessions.size }))
}

export function stopMcpShare(): void {
  generation++
  if (pruneTimer) { clearInterval(pruneTimer); pruneTimer = null }
  retainedRuns.clear()
  for (const up of upstreams.values()) up.close()
  upstreams.clear()
  http?.close()
  http?.closeAllConnections()
  http = null
  listening = null
}
