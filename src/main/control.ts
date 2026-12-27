import { chmodSync, existsSync, unlinkSync } from 'node:fs'
import { dialog, type BrowserWindow } from 'electron'
import { createServer, type Server, type Socket } from 'node:net'
import { HARNESS_TOOL_DEFS, runHarnessTool } from './harness-tools'
import { paths } from './paths'
import { effort as effortSchema } from './ops/define'
import { LineFramer } from '@shared/jsonl'
import type { Effort, ProviderId } from '@shared/types'
import { assertRunCapability, runGate, runKind, startRun, waitForRun } from './runs'

let server: Server | null = null
/** server.close() only stops new connections; a client mid-call would otherwise wait for a reply that never comes. */
const clients = new Set<Socket>()
let listening = false
let retry: NodeJS.Timeout | null = null
let retryDelay = 2000
/** One request per line; anything longer is not a harness call. */
const MAX_LINE = 1_048_576
type ApprovalWindow = () => BrowserWindow

export function controlListening(): boolean {
  return listening
}

export function startControlServer(approvalWindow: ApprovalWindow): void {
  if (retry) clearTimeout(retry)
  retry = null
  try {
    if (existsSync(paths.socket)) unlinkSync(paths.socket)
  } catch (err) {
    console.error(`[jarvis] could not remove stale control socket: ${(err as Error).message}`)
  }
  server = createServer((sock) => {
    clients.add(sock)
    sock.once('close', () => clients.delete(sock))
    const client = new AbortController()
    sock.once('end', () => client.abort())
    sock.once('close', () => client.abort())
    const framer = new LineFramer()
    sock.setEncoding('utf8')
    sock.on('data', (chunk: string) => {
      for (const line of framer.push(chunk)) {
        // A complete line is held to the same bound as an unfinished one.
        if (line.length > MAX_LINE) { sock.destroy(); return }
        if (!line.trim()) continue
        void handle(line, client.signal, approvalWindow)
          .then((out) => {
            let text: string
            try {
              text = JSON.stringify(out)
            } catch (err) {
              text = JSON.stringify({ id: out.id, error: `Result could not be serialized: ${(err as Error).message}` })
            }
            if (sock.writable) sock.write(text + '\n')
          })
          .catch(() => sock.destroy())
      }
      // Bound only the unfinished line: a burst of many complete requests is not an oversized one.
      if (framer.pendingLength > MAX_LINE) sock.destroy()
    })
    sock.on('error', () => undefined)
  })
  server.on('error', (err) => {
    listening = false
    console.error(`[jarvis] control socket unavailable (Codex harness calls will fail): ${err.message}; retrying`)
    server?.close()
    server = null
    // Retry with backoff: a stale socket or a slow previous instance must not leave Codex without harness tools.
    retry = setTimeout(() => startControlServer(approvalWindow), retryDelay)
    retry.unref()
    retryDelay = Math.min(retryDelay * 2, 60_000)
  })
  server.listen(paths.socket, () => {
    try { chmodSync(paths.socket, 0o600) } catch { /* listening already; permissions come from the 0700 home */ }
    listening = true
    retryDelay = 2000
  })
}

/** One on-screen decision per app session; concurrent requests share it and a denial sticks, so nothing can nag. */
let benchDecision: Promise<boolean> | null = null
function benchAllowed(): Promise<boolean> {
  return (benchDecision ??= dialog.showMessageBox({
    type: 'warning', buttons: ['Deny', 'Allow until Jarvis restarts'], defaultId: 0, cancelId: 0,
    message: 'Allow the benchmark script to start agent runs?',
    detail: 'Something on this Mac asked to run benchmark tasks as you (scripts/bench.mjs). Deny unless you just started npm run bench.'
  }).then((r) => r.response === 1, () => false))
}

let delegationPending = false

async function delegate(prompt: unknown, signal: AbortSignal, approvalWindow: ApprovalWindow) {
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 1200 ||
      prompt.split('\n').length > 12 || /[\p{Cf}\p{Zl}\p{Zp}\x00-\x09\x0b-\x1f\x7f-\x9f]/u.test(prompt)) {
    throw new Error('Provide a plain-text request with up to 1200 characters and 12 lines.')
  }
  signal.throwIfAborted()
  if (delegationPending) throw new Error('Another agent request is awaiting approval on the Mac mini.')
  delegationPending = true
  try {
    const { response } = await dialog.showMessageBox(approvalWindow(), {
      type: 'warning', buttons: ['Deny', 'Run and share reply'], defaultId: 0, cancelId: 0,
      title: 'Jarvis Agent Request',
      message: 'Run this request from another agent?',
      detail: 'Jarvis can use your connected accounts to carry out this request. The requesting agent will receive the reply.\n\n' + prompt,
      signal
    })
    signal.throwIfAborted()
    if (response !== 1) throw new Error('Request declined on the Mac mini.')
  } finally {
    delegationPending = false
  }
  const { id } = startRun({ prompt, trigger: 'mcp', title: 'Agent request via MCP', maxMinutes: 8 })
  const run = await waitForRun(id)
  return { runId: id, status: run.status, reply: run.status === 'succeeded' ? run.result : null }
}

async function handle(line: string, signal: AbortSignal, approvalWindow: ApprovalWindow): Promise<{ id: unknown; result?: unknown; error?: string }> {
  let msg: { id?: unknown; op?: string; tool?: string; args?: Record<string, unknown>; runId?: string; token?: string }
  try {
    msg = JSON.parse(line)
  } catch {
    return { id: null, error: 'Invalid JSON' }
  }
  // `null`, a number or an array parse fine but are not requests; reading .op on null would drop the connection.
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return { id: null, error: 'Invalid request' }
  try {
    if (msg.op === '__delegate') {
      if (msg.runId || msg.token) return { id: msg.id, error: 'Use the standalone Jarvis MCP bridge' }
      return { id: msg.id, result: await delegate(msg.args?.prompt, signal, approvalWindow) }
    }
    if (msg.op === '__tools') return { id: msg.id, result: HARNESS_TOOL_DEFS }
    if (msg.op === '__doctor') {
      if (msg.runId || msg.token) return { id: msg.id, error: 'Use the gated doctor operation' }
      const { formatDoctor, runDoctor } = await import('./doctor')
      const report = await runDoctor({ fix: !!msg.args?.fix })
      return { id: msg.id, result: msg.args?.json ? report : formatDoctor(report) }
    }
    if (msg.op === '__corrections') {
      if (msg.runId || msg.token || !(await benchAllowed())) return { id: msg.id, error: 'Correction replay was not allowed in Jarvis' }
      const { correctionCases, correctionFixture, replayCorrection } = await import('./correction-evals')
      const a = msg.args ?? {}
      if (a.action === 'list') return { id: msg.id, result: correctionCases() }
      const caseId = a.caseId
      if (typeof caseId !== 'number' || !Number.isSafeInteger(caseId) || caseId < 1) return { id: msg.id, error: 'A valid correction case ID is required' }
      if (a.action === 'export') return { id: msg.id, result: correctionFixture(caseId) }
      if (a.action !== 'replay') return { id: msg.id, error: 'Unknown correction action' }
      const provider = a.provider === 'codex' || a.provider === 'claude' ? a.provider : undefined
      const model = typeof a.model === 'string' ? a.model : undefined
      const effort = effortSchema.safeParse(a.effort).data
      return { id: msg.id, result: await replayCorrection(caseId, { provider, model, effort }) }
    }
    if (msg.op === '__bench') {
      // Any same-user process can reach this socket, agent shells included, and omitting a run token proves nothing.
      // So a person must allow benchmarking on screen once per app session, and bench runs carry their own trigger:
      // never mistaken for the user speaking by memory capture or reflection.
      if (msg.runId || msg.token || !(await benchAllowed())) return { id: msg.id, error: 'Benchmark runs were not allowed in Jarvis' }
      const a = msg.args ?? {}
      if (typeof a.prompt !== 'string' || !a.prompt.trim()) return { id: msg.id, error: 'prompt is required' }
      const pick = (k: string) => (typeof a[k] === 'string' && a[k] ? (a[k] as string) : undefined)
      const run = startRun({
        prompt: a.prompt, cwd: pick('cwd'), title: pick('title'), model: pick('model'),
        provider: pick('provider') as ProviderId | undefined, effort: pick('effort') as Effort | undefined, trigger: 'bench'
      })
      return { id: msg.id, result: await waitForRun(run.id) }
    }
    if (msg.op === '__call') {
      const runId = assertRunCapability(msg.runId, msg.token)
      const tool = String(msg.tool)
      const args = msg.args ?? {}
      if (tool === 'harness_ops' && runKind(runId) === 'task') return { id: msg.id, result: await runHarnessTool(tool, args, runId) }
      // Codex reaches harness tools through this socket, bypassing the provider hook, so gate here.
      const g = runGate(runId)
      if (!g) return { id: msg.id, error: 'No active Jarvis run for this call. Start a new run and verify the previous action before repeating it.' }
      const decision = await g.gate(`mcp__harness__${tool}`, args, g.signal)
      if (!decision.allow) return { id: msg.id, error: decision.message ?? 'Denied by run contract' }
      return { id: msg.id, result: await runHarnessTool(tool, args, runId) }
    }
    return { id: msg.id, error: 'Unknown request' }
  } catch (err) {
    return { id: msg.id, error: err instanceof Error ? err.message : String(err) }
  }
}

export function stopControlServer(): void {
  listening = false
  if (retry) clearTimeout(retry)
  retry = null
  server?.close()
  server = null
  // Replies already written still flush before each socket closes.
  for (const sock of clients) sock.destroySoon()
  try {
    if (existsSync(paths.socket)) unlinkSync(paths.socket)
  } catch {
    // Removed on next start.
  }
}
