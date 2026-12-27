import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { homedir } from 'node:os'
import type { McpServerConfig, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { McpServerEntry, ProviderId } from '@shared/types'
import { claudeBinary, codexBinary } from './auth'
import { files } from './config'
import { agentEnv } from './env'
import { loadLoginEnv } from './paths'
import { AsyncQueue } from './providers/steering'
import { UsageError } from './errors'

/**
 * OAuth for remote MCP connections (calendars, mail, Linear, Granola…), done the way /connect claude is: each CLI starts
 * its own sign-in headlessly, the person opens the link on any device, and either the CLI's localhost listener catches
 * the redirect (approved on the Mac itself) or the person sends back the redirect URL that failed to load on their phone.
 * Claude and Codex keep separate token stores, so a server both use gets one link per CLI.
 */

export type McpLoginState = 'waiting' | 'connected' | 'failed' | 'expired' | 'cancelled'
export interface McpLogin { server: string; provider: ProviderId; state: McpLoginState; url: string | null; detail: string; expiresAt: number }
type Listener = (info: McpLogin) => void

interface Flow {
  info: McpLogin
  oauthState: string | null
  submit: (callbackUrl: string) => Promise<void>
  close: () => void
  timer: NodeJS.Timeout
  listeners: Listener[]
}

const TTL_MS = 10 * 60_000
const flows = new Map<string, Flow>()
const key = (server: string, provider: ProviderId) => `${provider}:${server}`
const live = (f: Flow | undefined): f is Flow => f?.info.state === 'waiting'

function finish(flow: Flow, state: McpLoginState, detail: string): void {
  if (!live(flow)) return
  clearTimeout(flow.timer)
  flow.info = { ...flow.info, state, detail }
  flow.close()
  for (const fn of flow.listeners.splice(0)) try { fn({ ...flow.info }) } catch { /* one failed notice must not stop the rest */ }
}

function remote(name: string): McpServerEntry {
  const entry = files.mcp.value.mcpServers[name]
  if (!entry) throw new UsageError(`No MCP server named "${name}". Add it under Settings → Integrations first.`)
  if (!entry.url || entry.type === 'stdio') throw new UsageError(`${name} is a local (stdio) server; it signs in through its own command, not OAuth.`)
  if (entry.enabled === false) throw new UsageError(`${name} is turned off under Integrations.`)
  return entry
}

/** The providers that will actually load this server in runs. */
function providersFor(entry: McpServerEntry): ProviderId[] {
  return (['claude', 'codex'] as const).filter((p) => !entry.providers || entry.providers.includes(p)).filter((p) => (p === 'claude' ? claudeBinary() : codexBinary()))
}

/** A started sign-in. `poll` (Claude) or `exited` (Codex) reports completion that needed no pasted URL. */
interface Started {
  url: string | null
  connected: boolean
  oauthState: string | null
  submit: (callbackUrl: string) => Promise<void>
  close: () => void
  poll?: () => Promise<boolean>
  exited?: Promise<number | null>
}

const stateOf = (url: string): string | null => { try { return new URL(url).searchParams.get('state') } catch { return null } }

let claudeSdkPromise: Promise<typeof import('@anthropic-ai/claude-agent-sdk')> | null = null
function loadClaudeSdk(): Promise<typeof import('@anthropic-ai/claude-agent-sdk')> {
  return (claudeSdkPromise ??= import('@anthropic-ai/claude-agent-sdk').catch((err) => {
    claudeSdkPromise = null
    throw err
  }))
}

async function claudeFlow(name: string, entry: McpServerEntry): Promise<Started> {
  const binary = claudeBinary()
  if (!binary) throw new UsageError('Claude Code is not installed')
  const { query } = await loadClaudeSdk()
  const server: McpServerConfig = { type: entry.type === 'sse' ? 'sse' : 'http', url: entry.url!, headers: entry.headers }
  const input = new AsyncQueue<SDKUserMessage>()
  // No prompt is ever sent: this session only connects the server, so it costs no model request.
  const q: Query = query({ prompt: input, options: {
    pathToClaudeCodeExecutable: binary, env: { ...agentEnv(), ENABLE_CLAUDEAI_MCP_SERVERS: 'false' },
    settingSources: [], strictMcpConfig: true, persistSession: false, systemPrompt: '', mcpServers: { [name]: server }, cwd: homedir()
  } })
  let closed = false
  // End of input lets the CLI save the new tokens and exit; it is only closed hard if it lingers.
  const close = () => { if (closed) return; closed = true; input.end(); setTimeout(() => q.close(), 15_000).unref() }
  const control = q as unknown as {
    mcpAuthenticate(server: string, redirectUri?: string): Promise<{ authUrl?: string; requiresUserAction?: boolean; state?: string }>
    mcpSubmitOAuthCallbackUrl(server: string, url: string): Promise<unknown>
  }
  try {
    await q.initializationResult()
    const status = async () => (await q.mcpServerStatus()).find((s) => s.name === name)
    let s = await status()
    for (let i = 0; i < 30 && s?.status === 'pending'; i++) { await new Promise((r) => setTimeout(r, 1000)); s = await status() }
    if (s?.status === 'connected') { close(); return { url: null, connected: true, oauthState: null, submit: async () => undefined, close } }
    if (s?.status !== 'needs-auth') throw new UsageError(`${name} did not connect (${s?.status ?? 'unknown'}${s?.error ? `: ${s.error}` : ''})`)
    if (typeof control.mcpAuthenticate !== 'function') throw new UsageError('This Claude Code version cannot sign in to MCP servers headlessly; update the CLIs (clis_update) and try again')
    const auth = await control.mcpAuthenticate(name)
    if (!auth.requiresUserAction || !auth.authUrl) { close(); return { url: null, connected: true, oauthState: null, submit: async () => undefined, close } }
    return {
      url: auth.authUrl, connected: false, oauthState: auth.state ?? stateOf(auth.authUrl), close,
      submit: async (callbackUrl) => { await control.mcpSubmitOAuthCallbackUrl(name, callbackUrl) },
      // Approval on the Mac itself reaches the CLI's own localhost listener; polling notices it.
      poll: async () => (await status())?.status === 'connected'
    }
  } catch (err) {
    close()
    throw err
  }
}

function codexFlow(name: string, entry: McpServerEntry): Promise<Started> {
  const binary = codexBinary()
  if (!binary) throw new UsageError('Codex is not installed')
  // Runs pass servers to Codex under this sanitized key (see providers/codex), so the tokens must be stored under it too.
  const wire = name.replace(/[^A-Za-z0-9_-]/g, '_')
  const child: ChildProcessWithoutNullStreams = spawn(binary, ['mcp', 'login', wire, '--no-browser', '-c', `mcp_servers.${wire}.url=${JSON.stringify(entry.url)}`], { env: agentEnv(), cwd: homedir(), stdio: 'pipe' })
  let output = ''
  const exited = new Promise<number | null>((resolve) => { child.on('exit', (code) => resolve(code)); child.on('error', () => resolve(-1)) })
  const close = () => { try { child.stdin.end() } catch { /* gone */ } setTimeout(() => { if (child.exitCode === null) child.kill('SIGTERM') }, 15_000).unref() }
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { close(); reject(new UsageError(`Codex did not start the ${name} sign-in: ${output.trim().split('\n').pop() ?? ''}`)) }, 30_000)
    const onData = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-16_000)
      const url = /https:\/\/\S+/.exec(output)?.[0]
      if (!url) return
      clearTimeout(timeout)
      child.stdout.off('data', onData)
      resolve({ url, connected: false, oauthState: stateOf(url), close, exited, submit: async (callbackUrl) => { child.stdin.write(`${callbackUrl}\n`) } })
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', (c: Buffer) => { output = (output + c.toString()).slice(-16_000) })
    void exited.then((code) => { clearTimeout(timeout); if (code === 0 && !/https:\/\//.test(output)) resolve({ url: null, connected: true, oauthState: null, close, exited, submit: async () => undefined }); else reject(new UsageError(`Codex sign-in for ${name} ended: ${output.trim().split('\n').pop() ?? code}`)) })
  })
}

/**
 * Starts (or returns the waiting) sign-in for each provider that uses this server. `listen` hears each one end.
 * Only the owner's connections exist; members never reach this.
 */
export async function startMcpLogin(name: string, listen?: Listener): Promise<McpLogin[]> {
  const entry = remote(name)
  await loadLoginEnv()
  const providers = providersFor(entry)
  if (!providers.length) throw new UsageError(`No installed CLI uses ${name}; check its providers setting`)
  const out: McpLogin[] = []
  for (const provider of providers) {
    const k = key(name, provider)
    const existing = flows.get(k)
    if (live(existing)) { if (listen) existing.listeners.push(listen); out.push({ ...existing.info }); continue }
    let flow: Flow
    try {
      const started = provider === 'claude' ? await claudeFlow(name, entry) : await codexFlow(name, entry)
      const info: McpLogin = { server: name, provider, state: started.connected ? 'connected' : 'waiting', url: started.url, detail: started.connected ? 'Already connected' : 'Waiting for approval', expiresAt: Date.now() + TTL_MS }
      flow = { info, oauthState: started.oauthState, submit: started.submit, close: started.close, listeners: listen ? [listen] : [], timer: setTimeout(() => finish(flow, 'expired', 'The sign-in link expired. Send /connect again for a new one.'), TTL_MS) }
      flow.timer.unref()
      flows.set(k, flow)
      if (!started.connected) {
        const { poll, exited } = started
        if (poll) {
          // Claude: approval on the Mac completes inside the CLI without a pasted URL.
          const tick = setInterval(() => { if (!live(flow)) return clearInterval(tick); void poll().then((ok) => { if (ok) { clearInterval(tick); finish(flow, 'connected', `${name} is connected for Claude`) } }, () => undefined) }, 3000)
          tick.unref()
        }
        if (exited) void exited.then((code) => finish(flow, code === 0 ? 'connected' : 'failed', code === 0 ? `${name} is connected for Codex` : `Codex could not finish the ${name} sign-in`))
      }
    } catch (err) {
      out.push({ server: name, provider, state: 'failed', url: null, detail: (err as Error).message, expiresAt: Date.now() })
      continue
    }
    out.push({ ...flow.info })
  }
  return out
}

/** A localhost OAuth redirect pasted into a chat: it carries an authorization code, so it never reaches a model. */
export function looksLikeOAuthCallback(text: string): boolean {
  const t = text.trim()
  return /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\/\S*[?&]code=/.test(t) && !/\s/.test(t)
}

/** Hands a pasted redirect URL to the sign-in it belongs to (matched by its OAuth state) and waits for the outcome. */
export async function submitMcpCallback(text: string): Promise<McpLogin> {
  const url = text.trim()
  const state = stateOf(url)
  const flow = [...flows.values()].find((f) => live(f) && f.oauthState && f.oauthState === state)
  if (!flow) throw new UsageError('That link belongs to no waiting connection sign-in (it may have expired). Send /connect <server> for a new link.')
  try {
    await flow.submit(url)
  } catch (err) {
    finish(flow, 'failed', (err as Error).message)
    return { ...flow.info }
  }
  if (flow.info.provider === 'claude') finish(flow, 'connected', `${flow.info.server} is connected for Claude`)
  else {
    // Codex exits once it has stored the tokens; give it a moment before reporting.
    for (let i = 0; i < 20 && live(flow); i++) await new Promise((r) => setTimeout(r, 500))
  }
  return { ...flow.info }
}

export function mcpLogins(): McpLogin[] {
  return [...flows.values()].map((f) => ({ ...f.info }))
}

export function cancelMcpLogins(): number {
  let n = 0
  for (const f of flows.values()) if (live(f)) { finish(f, 'cancelled', 'Sign-in cancelled'); n++ }
  return n
}

export function mcpLoginText(logins: McpLogin[]): string {
  const waiting = logins.filter((l) => l.state === 'waiting' && l.url)
  const lines = logins.filter((l) => l.state !== 'waiting').map((l) => `${l.provider === 'claude' ? 'Claude' : 'Codex'}: ${l.state === 'connected' ? `✅ ${l.detail}` : `⚠️ ${l.detail}`}`)
  if (waiting.length) {
    lines.push(`To connect ${waiting[0].server}, open ${waiting.length > 1 ? 'each link' : 'this link'} and approve access:`)
    for (const l of waiting) lines.push(`${l.provider === 'claude' ? 'Claude' : 'Codex'}: ${l.url}`)
    lines.push('If you approve on another device, the last page will fail to load (it points at the Mac). Copy that page’s full address and send it here. Links expire in 10 minutes.')
  }
  return lines.join('\n')
}

export function stopMcpLogins(): void {
  for (const f of flows.values()) { f.listeners.length = 0; finish(f, 'cancelled', 'Jarvis quit') }
}
