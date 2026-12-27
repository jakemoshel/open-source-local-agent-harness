import { randomUUID } from 'node:crypto'
import type { Approval, ConversationSummary, Run, RunEvent } from '@shared/types'
import { bus } from './bus'
import * as db from './db'
import { gatewayStatuses } from './gateways'
import { currentThread } from './gateways/commands'
import { UsageError } from './errors'
import { invoke } from './ops'
import { ownerPhone } from './gateways/sender-auth'

/**
 * The Jarvis iPhone app's API, served by the phone listener under /v1/jarvis/ so it shares that listener's private
 * Tailscale route and phone token. Requests arrive already authenticated; everything runs through the same ops as the
 * app's own chat, so every iMessage command (NEW, STOP, TERMINAL, UPDATE, model switches) works.
 */

const ACTIVE = new Set<Run['status']>(['queued', 'running', 'awaiting_approval'])
const TEXT_LIMIT = 16_000
const THREAD_RUNS = 40
const ITEM_CACHE_MAX = 500
const WAIT_MS = 25_000
/** Streamed text arrives a few words at a time; one answer per burst keeps a waiting phone from refetching per word. */
const COALESCE_MS = 250
/**
 * The phone listener serves 8 requests at a time. Waiting polls are capped so they
 * can never hold more than a quarter of those slots; a phone follows one chat at a time.
 */
const MAX_WAITING = 2

/**
 * What the desktop window can do, for the phone's screens. Desktop-only actions (System Settings panes, Hermes
 * migration, phone pairing) stay off.
 */
const PHONE_OPS = new Set([
  'app_info', 'app_quit', 'app_restart', 'auth_status', 'audit_list', 'approvals_list', 'approvals_resolve', 'config_get', 'config_update',
  'conversation_reset', 'doctor', 'env_delete', 'env_list', 'env_set', 'gateways_configure', 'gateways_restart',
  'gateways_status', 'harness_restart', 'learning_curate_now', 'login_cancel', 'login_code', 'login_start', 'login_status',
  'mcp_delete', 'mcp_list', 'mcp_upsert', 'meetings_list', 'meetings_read', 'meetings_status', 'meetings_sync_now',
  'memory_list', 'memory_write', 'models_list', 'models_set', 'permissions_status', 'runs_cancel', 'runs_get', 'runs_list', 'runs_start', 'runs_stats',
  'runs_steer', 'schedules_delete',
  'schedules_list', 'schedules_run_now', 'schedules_upsert', 'services_disable', 'services_enable', 'services_list',
  'services_restart', 'services_start', 'services_stop', 'session_search', 'skills_get', 'skills_list', 'skills_save',
  'skills_stats', 'soul_set', 'terminal_close', 'terminal_list', 'terminal_open', 'terminal_read', 'terminal_send',
  'update_apply', 'update_check', 'update_status'
])

const bad = (message: string, status = 422): never => { throw Object.assign(new Error(message), { status }) }
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s)
const user = { actor: 'user' as const }

function conversationKey(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 300 || /[\u0000-\u001f]/.test(value)) bad('Invalid chat')
  return value as string
}

/** One line a phone can show for a tool call or approval: the command, path or query rather than the whole input. */
function detail(input: unknown): string {
  if (!input || typeof input !== 'object') return ''
  const o = input as Record<string, unknown>
  const v = o.command ?? o.file_path ?? o.path ?? o.pattern ?? o.query ?? o.url ?? o.description ?? o.op
  return clip(typeof v === 'string' ? v : JSON.stringify(input), 240)
}

type Item =
  | { kind: 'user' | 'text' | 'error'; text: string }
  | { kind: 'tool'; name: string; detail: string; state: 'running' | 'done' | 'error' }
  | { kind: 'approval'; id: string; tool: string; detail: string; status: string }

/** A run's events as chat items: prose and tool calls without tool output, thinking, usage or status noise. */
function items(events: RunEvent[]): Item[] {
  const out: Item[] = []
  const tools = new Map<string, Item & { kind: 'tool' }>()
  const approvals = new Map<string, Item & { kind: 'approval' }>()
  for (const ev of events) {
    const d = ev.data
    if (ev.type === 'user' || ev.type === 'text') {
      const text = String(d.text ?? '')
      const last = out.at(-1)
      if (ev.type === 'text' && last?.kind === 'text') last.text = clip(last.text + '\n\n' + text, TEXT_LIMIT)
      else if (text.trim()) out.push({ kind: ev.type, text: clip(text, TEXT_LIMIT) })
    } else if (ev.type === 'error') out.push({ kind: 'error', text: clip(String(d.message ?? 'Failed'), 2000) })
    else if (ev.type === 'tool_call') {
      const t = { kind: 'tool' as const, name: String(d.name ?? 'tool'), detail: detail(d.input), state: 'running' as const }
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
        const a = { kind: 'approval' as const, id, tool: String(d.tool ?? 'tool'), detail: detail(d.input), status: String(d.status ?? 'pending') }
        approvals.set(id, a)
        out.push(a)
      }
    }
  }
  return out
}

// Change tracking for long polls. It starts with the first phone request, so a Mac no phone talks to pays nothing.
const epoch = randomUUID().slice(0, 8)
let counter = 0
const versions = new Map<string, number>()
/** The chat each run belongs to; null means the run exists and has none. */
const runSlots = new Map<string, string | null>()
const live = new Map<string, string>()
const waiters = new Map<string, Set<() => void>>()
const itemCache = new Map<string, { status: Run['status']; finishedAt: number | null; items: Item[] }>()
let listening = false
let waitingTotal = 0

const loadThreadEvents = (runId: string): RunEvent[] =>
  typeof db.listThreadEvents === 'function' ? db.listThreadEvents(runId) : db.listEvents(runId)

function cachedItems(r: Run): Item[] {
  if (ACTIVE.has(r.status)) {
    itemCache.delete(r.id)
    return items(loadThreadEvents(r.id))
  }
  const hit = itemCache.get(r.id)
  if (hit && hit.status === r.status && hit.finishedAt === r.finishedAt) {
    itemCache.delete(r.id)
    itemCache.set(r.id, hit)
    return hit.items
  }
  const computed = items(loadThreadEvents(r.id))
  itemCache.delete(r.id)
  itemCache.set(r.id, { status: r.status, finishedAt: r.finishedAt, items: computed })
  if (itemCache.size > ITEM_CACHE_MAX) itemCache.delete(itemCache.keys().next().value!)
  return computed
}

const version = (slot: string) => `${epoch}.${versions.get(slot) ?? 0}`

function touch(slot: string): void {
  versions.delete(slot)
  versions.set(slot, ++counter)
  if (versions.size > 500) versions.delete(versions.keys().next().value!)
  for (const wake of waiters.get(slot) ?? []) wake()
}

function slotOfRun(runId: string): string | null {
  let slot = runSlots.get(runId)
  if (slot === undefined) {
    const run = db.getRun(runId)
    // The row may still be on its way, so only a run that exists is remembered as having no chat.
    if (!run) return null
    slot = run.conversationKey || null
    if (runSlots.size > 1000) runSlots.clear()
    runSlots.set(runId, slot)
  }
  return slot
}

function listen(): void {
  if (listening) return
  listening = true
  bus.on('run:update', (run: Run | null) => {
    // A bulk import does not name its runs.
    if (!run) { runSlots.clear(); return }
    itemCache.delete(run.id)
    if (!run.conversationKey) { runSlots.delete(run.id); return }
    const slot = run.conversationKey
    if (ACTIVE.has(run.status)) runSlots.set(run.id, slot)
    else { runSlots.delete(run.id); live.delete(run.id) }
    touch(slot)
  })
  bus.on('run:event', (ev: RunEvent) => {
    itemCache.delete(ev.runId)
    const slot = slotOfRun(ev.runId)
    if (!slot) return
    // A finished text block or a tool call replaces the streamed preview, as in the app's chat.
    if (ev.type === 'text' || ev.type === 'tool_call') live.delete(ev.runId)
    touch(slot)
  })
  bus.on('run:delta', (d: { runId: string; text: string }) => {
    const slot = slotOfRun(d.runId)
    if (!slot) return
    live.set(d.runId, clip((live.get(d.runId) ?? '') + d.text, TEXT_LIMIT))
    touch(slot)
  })
  bus.on('approval:update', (a: Approval) => {
    itemCache.delete(a.runId)
    const slot = slotOfRun(a.runId)
    if (slot) touch(slot)
  })
  bus.on('events:pruned', () => {
    itemCache.clear()
  })
}

/** Resolves once the conversation changes from `since`, after WAIT_MS, or when the phone disconnects. */
function changed(slot: string, since: string, signal: AbortSignal): Promise<void> {
  if (version(slot) !== since || signal.aborted) return Promise.resolve()
  if (waitingTotal >= MAX_WAITING) bad('Too many chats are open on phones. Close one and try again.', 429)
  waitingTotal++
  return new Promise((resolve) => {
    const set = waiters.get(slot) ?? new Set()
    waiters.set(slot, set)
    let timer: NodeJS.Timeout
    let woken = false
    let finished = false
    const done = () => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      set.delete(wake)
      if (!set.size) waiters.delete(slot)
      waitingTotal--
      resolve()
    }
    // The first change answers after COALESCE_MS; later ones in that window ride along rather than postponing it.
    const wake = () => {
      if (woken) return
      woken = true
      clearTimeout(timer)
      timer = setTimeout(done, COALESCE_MS)
    }
    set.add(wake)
    timer = setTimeout(done, WAIT_MS)
    signal.addEventListener('abort', done, { once: true })
  })
}

async function thread(key: string, since: string | null, signal: AbortSignal) {
  if (since) await changed(key, since, signal)
  if (signal.aborted) return { key, version: version(key), runs: [] }
  // Read the version before the runs: a change landing in between makes the next wait return at once.
  const current = version(key)
  const runs = (await invoke('runs_list', { conversationKey: key, limit: THREAD_RUNS }, user) as Run[]).reverse()
  return {
    key,
    version: current,
    runs: runs.map((r) => ({
      id: r.id, status: r.status, provider: r.provider, model: r.model, trigger: r.trigger,
      createdAt: r.createdAt, finishedAt: r.finishedAt, error: r.error,
      items: cachedItems(r), live: ACTIVE.has(r.status) ? live.get(r.id) ?? '' : ''
    }))
  }
}

async function status() {
  const runs = (await Promise.all([...ACTIVE].map((s) => invoke('runs_list', { status: s, limit: 20 }, user) as Promise<Run[]>))).flat()
  const approvals = await invoke('approvals_list', { status: 'pending' }, user) as Approval[]
  return {
    gateways: gatewayStatuses().map(({ name, enabled, state, detail: text, lastMessageAt }) => ({ name, enabled, state, detail: text, lastMessageAt })),
    running: runs.filter((r) => !r.parentRunId).map((r) => ({ id: r.id, title: r.title, status: r.status, conversationKey: r.conversationKey, createdAt: r.createdAt })),
    approvals: approvals.map((a) => {
      const run = db.getRun(a.runId)
      return { id: a.id, tool: a.tool, detail: detail(a.input), runId: a.runId, title: run?.title ?? '', conversationKey: run?.conversationKey ?? null, createdAt: a.createdAt }
    })
  }
}

/**
 * Errors carrying a `status` reach the phone verbatim, so only the caller's mistakes get one: input checks here and
 * an op's UsageError. Anything else is reported generically by the listener and never leaks internal detail.
 */
export function remote(method: string, url: URL, body: () => Promise<Record<string, unknown>>, signal: AbortSignal): Promise<unknown> {
  return handle(method, url, body, signal).catch((err: unknown) => {
    if (err instanceof UsageError) bad(err.message)
    throw err
  })
}

async function handle(method: string, url: URL, body: () => Promise<Record<string, unknown>>, signal: AbortSignal): Promise<unknown> {
  listen()
  const route = `${method} ${url.pathname}`
  if (route === 'GET /v1/jarvis/status') return status()
  if (route === 'GET /v1/jarvis/chats') {
    const q = url.searchParams.get('q')?.trim().slice(0, 200) || undefined
    const chats = await invoke('conversations_list', { limit: 150, q }, user) as ConversationSummary[]
    return chats.map(({ key, title, source, lastStatus, updatedAt, turns, provider }) => ({ key, title, source, lastStatus, updatedAt, turns, provider }))
  }
  if (route === 'GET /v1/jarvis/thread') return thread(conversationKey(url.searchParams.get('key')), url.searchParams.get('since'), signal)
  if (route === 'POST /v1/jarvis/send') {
    const b = await body()
    if (typeof b.text !== 'string' || !b.text.trim() || b.text.length > 20_000) bad('Invalid message')
    if (b.separate !== undefined && typeof b.separate !== 'boolean') bad('Invalid separate chat option')
    // The phone composer and Messages share a thread, unless a specific/separate app chat was requested.
    const phone = ownerPhone()
    const shared = !b.separate && !!phone && gatewayStatuses().some(g => g.name === 'imessage' && g.enabled)
    const key = b.key == null ? shared ? currentThread(`imessage:any;-;${phone}`) : `ui:${randomUUID()}` : conversationKey(b.key)
    const sent = await invoke('chat_send', { prompt: b.text, conversationKey: key }, user) as { run: Run | null; notice?: string; conversationKey?: string }
    return { conversationKey: sent.conversationKey ?? key, runId: sent.run?.id ?? null, notice: sent.notice ?? null }
  }
  if (route === 'POST /v1/jarvis/op') {
    const b = await body()
    if (typeof b.op !== 'string' || !PHONE_OPS.has(b.op)) bad('This action is not available from the phone', 403)
    if (b.args != null && (typeof b.args !== 'object' || Array.isArray(b.args))) bad('Invalid arguments')
    // The same ops and audit trail as the desktop window; their bus events refresh the desktop.
    try {
      return { result: (await invoke(b.op as string, b.args ?? {}, user)) ?? null }
    } catch (err) {
      const e = err as Error & { issues?: { path: (string | number)[]; message: string }[] }
      if (e?.name === 'ZodError' && Array.isArray(e.issues)) bad(e.issues.slice(0, 3).map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; '))
      // Ops report plain mistakes ("Skill not found", "terminal has exited") as Errors; those help the phone. Anything
      // naming a path or a system error code stays generic.
      if (e instanceof Error && e.message.length < 300 && !/[/\\]|\b(E[A-Z]{3,}|SQLITE\w*)\b/.test(e.message)) bad(e.message)
      throw err
    }
  }
  if (route === 'POST /v1/jarvis/approval') {
    const b = await body()
    if (typeof b.id !== 'string' || typeof b.approve !== 'boolean') bad('Invalid approval')
    const a = await invoke('approvals_resolve', { id: b.id, approve: b.approve }, user) as Approval
    return { id: a.id, status: a.status }
  }
  return bad('Not found', 404)
}
