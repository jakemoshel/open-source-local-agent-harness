import { createHash } from 'node:crypto'
import type { GatewayStatus } from '@shared/types'
import { bus } from './bus'
import { cfg } from './config'
import { readCodexUsage } from './codex-resets'
import { audit, kvGet, kvSet } from './db'
import { deliver } from './gateways'
import { ownerPhone } from './gateways/sender-auth'

const KEY = 'codex:reset-reminders'
const MINUTE = 60_000
const LEADS = [MINUTE, 60 * MINUTE, 24 * 60 * MINUTE]
const POLL = 6 * 60 * MINUTE
const BACKOFF_MS = [30_000, MINUTE, 2 * MINUTE, 5 * MINUTE, 15 * MINUTE, 30 * MINUTE]
type CreditEntry = { id?: string; status?: string; resetType?: string; expiresAt?: number | null }
let timer: NodeJS.Timeout | undefined
let running = false
let checking = false
let failures = 0
let recheckRequested = false
let listening = false
const gatewayStates = new Map<GatewayStatus['name'], GatewayStatus['state']>()

function nextBackoff(): number {
  const delay = BACKOFF_MS[Math.min(failures, BACKOFF_MS.length - 1)]
  failures = Math.min(failures + 1, BACKOFF_MS.length - 1)
  return delay
}

function onAuthChanged(event: { provider?: string; ok?: boolean }): void {
  if (running && event?.provider === 'codex' && event.ok) void checkResetReminders()
}

function onGatewayUpdate(statuses: GatewayStatus[]): void {
  if (!Array.isArray(statuses)) return
  let recovered = false
  for (const s of statuses) {
    if (!s?.name || !s.state) continue
    const prev = gatewayStates.get(s.name)
    gatewayStates.set(s.name, s.state)
    if (prev && prev !== 'running' && s.state === 'running') recovered = true
  }
  if (running && recovered && failures > 0) void checkResetReminders()
}

function onConfigChanged(kind: string): void {
  if (running && kind === 'env' && failures > 0) void checkResetReminders()
}

function applyCredits(credits: CreditEntry[]): number {
  const now = Date.now()
  const sent = kvGet<Record<string, number>>(KEY) ?? {}
  let changed = false
  for (const [key, expires] of Object.entries(sent)) {
    if (expires <= now) { delete sent[key]; changed = true }
  }
  const pending: { expiry: number; lead: number }[] = []
  let next = now + POLL
  for (const credit of credits) {
    if (!credit.id || credit.status !== 'available' || credit.resetType !== 'codexRateLimits'
      || typeof credit.expiresAt !== 'number' || !Number.isFinite(credit.expiresAt)) continue
    const expiry = credit.expiresAt * 1000
    if (expiry <= now) continue
    const id = createHash('sha256').update(credit.id).digest('hex')
    for (const lead of LEADS) {
      const at = expiry - lead
      if (at > now) { next = Math.min(next, at); continue }
      const key = `${id}:${expiry}:${lead}`
      // If we discovered it late or just woke up, only send the most urgent crossed reminder.
      if (!sent[key]) {
        sent[key] = expiry
        changed = true
        pending.push({ expiry, lead })
      }
      break
    }
  }
  // Claim before dispatch, so a crash during an ambiguous send cannot text twice.
  if (changed) kvSet(KEY, sent)
  for (const { expiry, lead } of pending) {
    const time = new Intl.DateTimeFormat('en-US', {
      timeZone: cfg().timezone || 'UTC', month: 'short', day: 'numeric',
      hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short'
    }).format(expiry)
    const prefix = lead === MINUTE ? 'Last call' : lead === 60 * MINUTE ? '1-hour heads-up' : '24-hour heads-up'
    const action = lead === MINUTE ? ' Automatic redemption is unavailable.' : ''
    const phone = ownerPhone()
    if (phone) {
      void deliver('imessage', phone, `${prefix}: a banked Codex reset expires at ${time}.${action} Text VIEW RESETS to see how to use it.`)
        .catch(() => audit('system', 'codex', 'Could not confirm delivery of a banked reset expiry reminder.'))
    }
  }
  return Math.max(0, next - Date.now())
}

function onRateLimits(snapshot: unknown): void {
  if (!running || checking || !snapshot || typeof snapshot !== 'object') return
  const credits = (snapshot as { rateLimitResetCredits?: { credits?: CreditEntry[] | null } | null }).rateLimitResetCredits?.credits
  if (!Array.isArray(credits)) return
  failures = 0
  const delay = applyCredits(credits)
  if (timer) { clearTimeout(timer); timer = undefined }
  if (running) timer = setTimeout(() => void runCheck(), delay).unref()
}

async function check(): Promise<number> {
  const usage = await readCodexUsage()
  if (!running) return POLL
  if (!usage.available) return nextBackoff()
  const credits = usage.rateLimitResetCredits?.credits
  if (!Array.isArray(credits)) return nextBackoff()
  failures = 0
  return applyCredits(credits)
}

async function runCheck(): Promise<void> {
  if (!running || checking) return
  if (timer) { clearTimeout(timer); timer = undefined }
  checking = true
  let delay = BACKOFF_MS[0]
  try { delay = await check() }
  catch {
    audit('system', 'codex', 'Could not check banked reset expiry reminders.')
    delay = nextBackoff()
  } finally {
    checking = false
    if (running) {
      if (recheckRequested) {
        recheckRequested = false
        failures = 0
        timer = setTimeout(() => void runCheck(), 0).unref()
      } else {
        timer = setTimeout(() => void runCheck(), delay).unref()
      }
    }
  }
}

export async function checkResetReminders(): Promise<void> {
  if (!running) return
  failures = 0
  if (checking) {
    recheckRequested = true
    return
  }
  await runCheck()
}

export function startResetReminders(): void {
  running = true
  failures = 0
  recheckRequested = false
  if (!listening) {
    listening = true
    bus.on('auth:changed', onAuthChanged)
    bus.on('gateway:update', onGatewayUpdate)
    bus.on('config:changed', onConfigChanged)
    bus.on('codex:rateLimits', onRateLimits)
  }
  void runCheck()
}

export function stopResetReminders(): void {
  running = false
  failures = 0
  recheckRequested = false
  gatewayStates.clear()
  if (listening) {
    listening = false
    bus.off('auth:changed', onAuthChanged)
    bus.off('gateway:update', onGatewayUpdate)
    bus.off('config:changed', onConfigChanged)
    bus.off('codex:rateLimits', onRateLimits)
  }
  if (timer) clearTimeout(timer)
  timer = undefined
}
