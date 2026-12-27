import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { McpServer as Server } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const PORT = 18765
const secret = () => randomBytes(32).toString('base64url')
const code = () => randomBytes(8).toString('hex')
const digest = (value: string) => createHash('sha256').update(value).digest()
const credential = /^[A-Za-z0-9_-]{43}$/
const plain = /^[^\p{C}\p{Zl}\p{Zp}]+$/u

type Access = 'guest' | 'owner'
type SessionOptions = { provider?: 'claude' | 'codex'; model?: string; cwd?: string }
type SessionInput = SessionOptions & { prompt: string; conversationKey: string }
type RunOutcome = { runId: string; status: string; reply: string | null }

interface RemoteDeps {
  notify: (message: string) => Promise<void>
  execute: (prompt: string) => Promise<RunOutcome>
  runSession: (input: SessionInput) => Promise<RunOutcome>
  calendarSnapshot: (range: { start: string; end: string }) => Promise<unknown>
}

type Job = {
  owner: string; prompt: string; expires: number
  status: 'pending' | 'denied' | 'running' | 'done' | 'unavailable'
  result?: RunOutcome
  conversationKey?: string
  clientRequestId?: string
  requestHash?: string
}

const datetime = z.iso.datetime({ offset: true })
const snapshotSchema = z.object({
  truncated: z.literal(false),
  events: z.array(z.object({ start: datetime, end: datetime, isFree: z.boolean() }))
})

const page = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Connect to Jarvis</title><main>
<h1>Connect to Jarvis</h1>
<p>Use the invitation the owner sent you. They’ll get a text to approve your connection.</p>
<form method="post" action="/pair">
<p><label>Invitation <input name="invite" required maxlength="43" autocomplete="off" spellcheck="false"></label></p>
<p><label>Password <input type="password" name="password" required maxlength="128" autocomplete="off"></label></p>
<button>Request access or check approval</button>
</form></main></html>`

function send(res: ServerResponse, status: number, body: string, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'content-type': type }).end(body)
}

async function readBody(req: IncomingMessage) {
  const parts: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 16_384) throw new Error('Request too large')
    parts.push(chunk)
  }
  return Buffer.concat(parts).toString('utf8')
}

export function createRemoteMcp(origin: string, password: string, deps: RemoteDeps) {
  const publicUrl = new URL(origin)
  if (publicUrl.protocol !== 'https:' || publicUrl.origin !== origin || !password) {
    throw new Error('Set an HTTPS origin and a pairing password to enable remote MCP.')
  }
  const invites = new Map<string, { expires: number; state: 'new' | 'pending' | 'approved' | 'unavailable'; code: string; access: Access }>()
  const agents = new Map<string, { expires: number; access: Access; sessions: Map<string, SessionOptions> }>()
  const jobs = new Map<string, Job>()
  const passwordHash = digest(password)
  let nextTaskNotice = 0
  let checkingCalendar = false

  function prune() {
    const now = Date.now()
    for (const [key, invite] of invites) if (invite.expires <= now) invites.delete(key)
    for (const [key, agent] of agents) if (agent.expires <= now) agents.delete(key)
    for (const [key, job] of jobs) {
      if (!agents.has(job.owner) || (job.status !== 'running' && job.expires <= now)) jobs.delete(key)
    }
  }

  function runJob(job: Job, execute: () => Promise<RunOutcome>) {
    job.status = 'running'
    void Promise.resolve().then(execute).then(
      result => { job.status = 'done'; job.result = result },
      () => { job.status = 'unavailable' }
    ).finally(() => { job.expires = Date.now() + 60 * MINUTE })
  }

  function ownerText(text: string): string | undefined {
    const command = /^JARVIS MCP (INVITE OWNER|INVITE|RESET|ALLOW|DENY)(?: ([a-f0-9]{16}))?$/i.exec(text.trim())
    if (!command) return undefined
    const action = command[1].toUpperCase()
    const approval = command[2]?.toLowerCase()
    prune()
    if (action === 'RESET' && !approval) {
      invites.clear()
      agents.clear()
      jobs.clear()
      return 'Remote Jarvis MCP access revoked. Previously approved runs may finish.'
    }
    if ((action === 'INVITE' || action === 'INVITE OWNER') && !approval) {
      const access = action === 'INVITE OWNER' ? 'owner' : 'guest'
      if (invites.size >= 5) return 'Five invitations are active. Wait for one to expire or text JARVIS MCP RESET.'
      const invite = secret()
      invites.set(digest(invite).toString('hex'), { expires: Date.now() + 30 * MINUTE, state: 'new', code: code(), access })
      const intro = access === 'owner' ? 'Owner invite. Use this only to pair your own agent.' : 'Guest invite. You can share this code.'
      return `${intro}\n${origin}\n${invite}\nIt expires in 30 minutes.`
    }
    if (!approval || (action !== 'ALLOW' && action !== 'DENY')) return 'Use JARVIS MCP ALLOW or DENY followed by the approval code.'
    for (const [key, invite] of invites) {
      if (invite.code !== approval || invite.state !== 'pending') continue
      if (action === 'DENY') invites.delete(key)
      else invite.state = 'approved'
      return action === 'DENY' ? 'Agent connection denied.' : 'Agent connection approved. They can claim their MCP credential.'
    }
    const job = jobs.get(approval)
    if (!job || job.status !== 'pending') return 'No pending Jarvis MCP request for that code.'
    if (action === 'DENY') {
      job.status = 'denied'
      return 'Agent task denied.'
    }
    runJob(job, () => deps.execute(job.prompt))
    return 'Agent task approved. Jarvis will send the reply to the requesting agent.'
  }

  async function pair(req: IncomingMessage, res: ServerResponse) {
    if (req.headers.origin !== origin || !/^application\/x-www-form-urlencoded(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
      return send(res, 403, 'Open the Jarvis invitation page to continue.')
    }
    const form = new URLSearchParams(await readBody(req))
    const token = form.get('invite') ?? ''
    const pass = form.get('password') ?? ''
    if (!credential.test(token) || !timingSafeEqual(digest(pass), passwordHash)) {
      return send(res, 403, 'Invalid invitation or password.')
    }
    const key = digest(token).toString('hex')
    const invite = invites.get(key)
    if (!invite) return send(res, 403, 'Invalid invitation or password.')
    if (invite.state === 'approved') {
      if (agents.size >= 20) return send(res, 429, 'Too many active connections. Ask the owner for help.')
      invites.delete(key)
      const bearer = secret()
      agents.set(digest(bearer).toString('hex'), { expires: Date.now() + DAY, access: invite.access, sessions: new Map() })
      return send(res, 200, `Jarvis ${invite.access} access approved. Add this Streamable HTTP server to your agent:\n${origin}/mcp\n\nAuthorization: Bearer ${bearer}\n\nSave the credential privately now. It expires in 24 hours.`)
    }
    if (invite.state === 'new') {
      invite.state = 'pending'
      const scope = invite.access === 'owner'
        ? 'Owner access lets this agent create and continue full Jarvis GUI sessions using your tools and connected accounts for 24 hours. Session prompts run without individual text approval.'
        : 'Guest access shares busy times for 24 hours. Calendar details still require a separate approval.'
      void deps.notify(
        `Someone tried to connect to your Jarvis MCP.\n\n${scope}\n\nReply JARVIS MCP ALLOW ${invite.code} or JARVIS MCP DENY ${invite.code}.`
      ).catch(error => {
        if (invite.state === 'pending' && !error?.noRetry) invite.state = 'unavailable'
      })
    }
    if (invite.state === 'unavailable') return send(res, 503, 'Jarvis could not send an approval text. Ask the owner for a new invitation.')
    return send(res, 202, 'Waiting for the owner to approve by text. Go back and submit the form again after they approve.')
  }

  function mcp(server: Server, owner: string) {
    const reply = (value: Record<string, unknown>) => ({
      content: [{ type: 'text' as const, text: JSON.stringify(value) }], structuredContent: value
    })
    if (agents.get(owner)?.access === 'owner') {
      server.registerTool('start_session', {
        description: 'Create a full Jarvis GUI session or send a follow-up to one created with this credential. Poll jarvis_result before sending another turn in the same session. Use a unique clientRequestId per turn and reuse it on retry.',
        inputSchema: {
          prompt: z.string().trim().min(1).max(10000),
          conversationKey: z.templateLiteral(['ui:', z.uuid()]).optional(),
          provider: z.enum(['claude', 'codex']).optional(),
          model: z.string().trim().min(1).max(100).optional(),
          cwd: z.string().trim().min(1).max(1000).optional(),
          clientRequestId: z.uuid()
        }
      }, async ({ clientRequestId, conversationKey, prompt, ...selection }) => {
        prune()
        const agent = agents.get(owner)
        if (agent?.access !== 'owner') return reply({ status: 'revoked' })
        const requestHash = digest(JSON.stringify([prompt, conversationKey, selection.provider, selection.model, selection.cwd])).toString('hex')
        const existing = [...jobs.entries()].find(([, job]) => job.owner === owner && job.clientRequestId === clientRequestId)
        if (existing) {
          const [requestId, job] = existing
          if (job.requestHash !== requestHash) return reply({ status: 'conflict', message: 'This clientRequestId belongs to a different turn.' })
          return reply({ requestId, status: job.status, conversationKey: job.conversationKey })
        }
        if (conversationKey && !agent.sessions.has(conversationKey)) return reply({ status: 'unknown_session' })
        if (conversationKey && [...jobs.values()].some(job =>
          job.owner === owner && job.conversationKey === conversationKey && job.status === 'running'
        )) return reply({ status: 'busy', message: 'Wait for the current turn to finish, then retry with the same clientRequestId.' })
        if (jobs.size >= 60 || (!conversationKey && agent.sessions.size >= 60)) return reply({ status: 'busy' })
        const key = conversationKey ?? `ui:${randomUUID()}`
        const options = { ...agent.sessions.get(key), ...selection }
        agent.sessions.set(key, options)
        const requestId = code()
        const job: Job = { owner, prompt, conversationKey: key, clientRequestId, requestHash, expires: 0, status: 'running' }
        jobs.set(requestId, job)
        runJob(job, () => deps.runSession({ ...options, conversationKey: key, prompt }))
        return reply({ requestId, status: 'running', conversationKey: key })
      })
    } else {
      server.registerTool('check_availability', {
        description: 'Check busy time ranges on the Jarvis calendar without a separate approval. Only time ranges are shared.',
        inputSchema: { start: datetime, end: datetime }
      }, async (range) => {
        const now = Date.now()
        const start = Date.parse(range.start)
        const end = Date.parse(range.end)
        if (start < now - DAY || end > now + 30 * DAY || end <= start || end - start > 7 * DAY) {
          return reply({ status: 'invalid', message: 'Choose up to seven days within the next 30 days.' })
        }
        if (checkingCalendar) return reply({ status: 'busy', message: 'Another calendar lookup is running.' })
        checkingCalendar = true
        try {
          const snapshot = snapshotSchema.safeParse(await deps.calendarSnapshot(range))
          prune()
          if (!agents.has(owner)) return reply({ status: 'revoked' })
          if (!snapshot.success) return reply({ status: 'unavailable', message: 'A complete calendar snapshot is unavailable.' })
          const busy = snapshot.data.events
            .filter(event => !event.isFree)
            .map(event => ({ start: Math.max(start, Date.parse(event.start)), end: Math.min(end, Date.parse(event.end)) }))
            .filter(block => block.start < block.end)
            .sort((a, b) => a.start - b.start)
          const merged: typeof busy = []
          for (const block of busy) {
            const previous = merged.at(-1)
            if (previous && block.start <= previous.end) previous.end = Math.max(previous.end, block.end)
            else merged.push(block)
          }
          return reply({
            status: 'done',
            busy: merged.map(block => ({ start: new Date(block.start).toISOString(), end: new Date(block.end).toISOString() }))
          })
        } catch {
          return reply({ status: 'unavailable', message: 'Could not read the Jarvis calendar.' })
        } finally {
          checkingCalendar = false
        }
      })
      server.registerTool('ask_jarvis', {
        description: 'Request a read-only calendar task from Jarvis. The owner must approve the exact request by text. Use jarvis_result to check the outcome.',
        inputSchema: { prompt: z.string().trim().min(1).max(500) }
      }, async ({ prompt }) => {
        if (!plain.test(prompt)) return reply({ status: 'invalid', message: 'Use a single line of plain text.' })
        if (!agents.has(owner)) return reply({ status: 'revoked' })
        const existing = [...jobs.entries()].find(([, job]) => job.owner === owner && !job.conversationKey && job.prompt === prompt)
        if (existing) return reply({ requestId: existing[0], status: existing[1].status })
        if ([...jobs.values()].some(job => job.owner === owner && ['running', 'pending'].includes(job.status)) ||
            jobs.size >= 60 || Date.now() < nextTaskNotice) return reply({ status: 'busy', message: 'Try again in a minute.' })
        const requestId = code()
        nextTaskNotice = Date.now() + MINUTE
        const job: Job = { owner, prompt, expires: Date.now() + 10 * MINUTE, status: 'pending' }
        jobs.set(requestId, job)
        void deps.notify(
          `A connected agent requested this Jarvis task. The reply will go to that agent.\n\n${prompt}\n\nReply JARVIS MCP ALLOW ${requestId} or JARVIS MCP DENY ${requestId}.`
        ).catch(error => {
          if (job.status === 'pending' && !error?.noRetry) job.status = 'unavailable'
        })
        return reply({ requestId, status: 'pending' })
      })
    }
    server.registerTool('jarvis_result', {
      description: 'Check the status and reply for your Jarvis request.',
      inputSchema: { requestId: z.string().regex(/^[a-f0-9]{16}$/) }
    }, async ({ requestId }) => {
      const job = jobs.get(requestId)
      if (job?.owner !== owner || !agents.has(owner)) return reply({ status: 'unknown' })
      return reply({
        status: job.status,
        ...(job.conversationKey && { conversationKey: job.conversationKey }),
        ...(job.result && { runId: job.result.runId, runStatus: job.result.status, reply: job.result.reply })
      })
    })
  }

  const listener = createServer({ requestTimeout: 10_000, headersTimeout: 5000, maxHeaderSize: 8192 }, (req, res) => {
    res.setHeader('cache-control', 'no-store')
    res.setHeader('referrer-policy', 'no-referrer')
    res.setHeader('x-content-type-options', 'nosniff')
    res.setHeader('content-security-policy', "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
    void (async () => {
      if (req.headers.host !== publicUrl.host || (req.headers.origin !== undefined && req.headers.origin !== origin)) {
        return send(res, 403, 'Invalid origin.')
      }
      prune()
      if (req.method === 'GET' && req.url === '/') return send(res, 200, page, 'text/html; charset=utf-8')
      if (req.method === 'POST' && req.url === '/pair') return pair(req, res)
      if (req.url !== '/mcp') return send(res, 404, 'Not found.')
      const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '')?.[1]
      const owner = bearer ? digest(bearer).toString('hex') : ''
      if (!agents.has(owner)) {
        res.setHeader('www-authenticate', 'Bearer realm="Jarvis"')
        return send(res, 401, 'Pair on the Jarvis invitation page first.')
      }
      if (req.method !== 'POST') { res.setHeader('allow', 'POST'); return send(res, 405, 'Use POST.') }
      if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) return send(res, 415, 'Use JSON.')
      const body = JSON.parse(await readBody(req))
      if (!agents.has(owner)) return send(res, 401, 'Pair on the Jarvis invitation page first.')
      const [{ McpServer }, { StreamableHTTPServerTransport }] = await Promise.all([
        import('@modelcontextprotocol/sdk/server/mcp.js'),
        import('@modelcontextprotocol/sdk/server/streamableHttp.js')
      ])
      const server = new McpServer({ name: 'jarvis', version: '0.1.0' })
      mcp(server, owner)
      const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true })
      res.once('close', () => void server.close().catch(() => undefined))
      await server.connect(transport)
      await transport.handleRequest(req, res, body)
    })().catch(() => {
      if (!res.headersSent) send(res, 400, 'Could not process request.')
      else res.end()
    })
  })
  listener.setTimeout(12_000, socket => socket.destroy())
  listener.maxConnections = 64
  return { listener, ownerText }
}

let active: ReturnType<typeof createRemoteMcp> | undefined

export function startRemoteMcp(origin: string, password: string, deps: RemoteDeps): Promise<void> {
  if (!origin) return Promise.resolve()
  const service = createRemoteMcp(origin, password, deps)
  return new Promise((resolve, reject) => {
    service.listener.once('error', reject)
    service.listener.listen(PORT, '127.0.0.1', () => { active = service; resolve() })
  })
}

export function stopRemoteMcp() {
  active?.listener.close()
  active?.listener.closeAllConnections()
  active = undefined
}

export function remoteMcpOwnerText(text: string) {
  return active?.ownerText(text)
}
