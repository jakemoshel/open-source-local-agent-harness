import type { AuthStatus, ProviderId } from '@shared/types'
import * as auth from './auth'
import { bus } from './bus'
import { audit, kvGet, kvSet } from './db'
import { deliver } from './gateways'
import { ownerPhone } from './gateways/sender-auth'

/**
 * Keeps the owner's subscription status fresh and says so when one is lost: a logout used to surface only as a failed
 * reply. Only a definite answer counts (an unreadable check is not a logout), and each change is announced once.
 */
const WATCH_MS = 5 * 60_000
const FULL_CHECK_MS = 2 * 60 * 60_000
const UNKNOWN_BACKOFF_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000, FULL_CHECK_MS]
const NAMES: Record<ProviderId, string> = { claude: 'Claude', codex: 'ChatGPT (Codex)' }
let timer: NodeJS.Timeout | null = null
let checking = false
let nextFullCheckAt = 0
let lastFingerprint: string | null = null
let unknownFailures = 0

function fingerprint(): string | null {
  return typeof auth.authFileFingerprint === 'function' ? auth.authFileFingerprint() : null
}

function nextUnknownDelay(): number {
  const delay = UNKNOWN_BACKOFF_MS[Math.min(unknownFailures, UNKNOWN_BACKOFF_MS.length - 1)]
  unknownFailures = Math.min(unknownFailures + 1, UNKNOWN_BACKOFF_MS.length - 1)
  return delay
}

export function authChanges(previous: Partial<Record<ProviderId, boolean>>, status: AuthStatus): { provider: ProviderId; ok: boolean; detail: string }[] {
  return (['claude', 'codex'] as const).flatMap((p) => {
    const s = status[p]
    if (!s.installed || s.unknown || previous[p] === undefined || previous[p] === s.ok) return []
    return [{ provider: p, ok: s.ok, detail: s.detail }]
  })
}

async function check(): Promise<void> {
  if (checking) return
  checking = true
  try {
    const status = await auth.authStatus(true)
    lastFingerprint = fingerprint()
    const anyUnknown = (['claude', 'codex'] as const).some((p) => status[p].installed && status[p].unknown)
    if (anyUnknown) {
      nextFullCheckAt = Date.now() + nextUnknownDelay()
    } else {
      unknownFailures = 0
      nextFullCheckAt = Date.now() + FULL_CHECK_MS
    }
    const previous = kvGet<Partial<Record<ProviderId, boolean>>>('auth:watch') ?? {}
    const changes = authChanges(previous, status)
    const next = { ...previous }
    for (const p of ['claude', 'codex'] as const) {
      if (!status[p].installed || status[p].unknown) continue
      next[p] = status[p].ok
      if (previous[p] !== status[p].ok) bus.emit('auth:changed', { provider: p, ok: status[p].ok })
    }
    kvSet('auth:watch', next)
    for (const c of changes) {
      const text = c.ok
        ? `✅ ${NAMES[c.provider]} is signed in on this Mac again.`
        : `⚠️ ${NAMES[c.provider]} is signed out on this Mac (${c.detail.slice(0, 200)}). Jarvis is using the other subscription for now. Send /connect ${c.provider} to sign it back in.`
      audit('system', 'auth', text)
      const phone = ownerPhone()
      if (phone) void deliver('imessage', phone, text).catch(() => undefined)
    }
  } catch {
    nextFullCheckAt = Date.now() + nextUnknownDelay()
  } finally {
    checking = false
  }
}

function tick(): void {
  if (checking) return
  const fp = fingerprint()
  const changed = fp !== null && lastFingerprint !== null && fp !== lastFingerprint
  if (changed) unknownFailures = 0
  if (!changed && Date.now() < nextFullCheckAt) return
  void check()
}

export function startAuthWatch(): void {
  stopAuthWatch()
  nextFullCheckAt = 0
  lastFingerprint = null
  unknownFailures = 0
  void check()
  timer = setInterval(tick, WATCH_MS)
  timer.unref()
}

export function stopAuthWatch(): void {
  if (timer) clearInterval(timer)
  timer = null
  nextFullCheckAt = 0
  lastFingerprint = null
  unknownFailures = 0
}
