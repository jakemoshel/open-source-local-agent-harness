import type { McpServerEntry } from '@shared/types'

/**
 * Lightweight reachability circuit breaker for remote (HTTP/SSE) MCP servers.
 *
 * A cold CLI session waits for every configured MCP server during `system:init`.
 * When a remote server is unreachable or blackholed, that stalls every cold turn
 * for the CLI's full connect timeout (~30s). Tracking transport failures here lets
 * `mcpServersFor()` skip recently-failed remote servers for a short backoff window
 * while a background probe watches for recovery and re-includes them as soon as
 * they answer. Any HTTP response (including 401/403/405/3xx) counts as reachable
 * so healthy OAuth or method-restricted servers are never dropped.
 */

function positiveMs(raw: string | undefined, fallback: number): number {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

const PROBE_TIMEOUT_MS = positiveMs(process.env.JARVIS_MCP_PROBE_TIMEOUT_MS, 2_500)
const BACKOFF_BASE_MS = positiveMs(process.env.JARVIS_MCP_BACKOFF_MS, 30_000)
const BACKOFF_MAX_MS = positiveMs(process.env.JARVIS_MCP_BACKOFF_MAX_MS, 5 * 60_000)
const REPROBE_MS = positiveMs(process.env.JARVIS_MCP_REPROBE_MS, 15_000)
const PROBE_CONCURRENCY = 6

export interface UnavailableMcpServer {
  name: string
  url: string
  reason: string
  retryAt: number
}

export interface McpHealthEntry {
  name: string
  url: string
  healthy: boolean
  failures: number
  openUntil: number
  lastError: string
}

interface HealthRecord {
  key: string
  name: string
  url: string
  headers?: Record<string, string>
  failures: number
  openUntil: number
  lastError: string
  lastProbedAt: number
  probing: Promise<boolean> | null
  reprobeTimer?: NodeJS.Timeout
}

const records = new Map<string, HealthRecord>()
const inflightAborts = new Set<AbortController>()
let generation = 0

export function isRemoteMcpServer(entry: McpServerEntry): boolean {
  return !!entry.url && (entry.type === 'http' || entry.type === 'sse' || !entry.command)
}

function recordKey(name: string, url: string): string {
  return `${name}\0${url}`
}

function getOrCreate(name: string, entry: McpServerEntry): HealthRecord {
  const url = entry.url!
  const key = recordKey(name, url)
  let rec = records.get(key)
  if (!rec) {
    rec = { key, name, url, headers: entry.headers, failures: 0, openUntil: 0, lastError: '', lastProbedAt: 0, probing: null }
    records.set(key, rec)
  } else {
    rec.headers = entry.headers
  }
  return rec
}

function clearTimer(rec: HealthRecord): void {
  if (rec.reprobeTimer) {
    clearTimeout(rec.reprobeTimer)
    rec.reprobeTimer = undefined
  }
}

function markHealthy(rec: HealthRecord): void {
  rec.failures = 0
  rec.openUntil = 0
  rec.lastError = ''
  clearTimer(rec)
}

function markFailure(rec: HealthRecord, reason: string, gen: number): void {
  if (gen !== generation || records.get(rec.key) !== rec) return
  rec.failures++
  const backoff = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(rec.failures - 1, 6))
  rec.openUntil = Date.now() + backoff
  rec.lastError = reason
  scheduleReprobe(rec, Math.min(REPROBE_MS, backoff), gen)
}

function scheduleReprobe(rec: HealthRecord, delayMs: number, gen: number): void {
  clearTimer(rec)
  if (gen !== generation || records.get(rec.key) !== rec) return
  const timer = setTimeout(() => {
    rec.reprobeTimer = undefined
    if (gen !== generation || records.get(rec.key) !== rec) return
    void probeRecord(rec)
  }, Math.max(10, delayMs))
  timer.unref()
  rec.reprobeTimer = timer
}

function formatProbeError(err: unknown, timedOut: boolean): string {
  if (timedOut) return `connect timed out after ${PROBE_TIMEOUT_MS}ms`
  if (err instanceof Error) {
    const cause = (err as Error & { cause?: { code?: string; message?: string } }).cause
    if (cause?.code) return cause.code
    if (cause?.message) return cause.message
    return err.message
  }
  return String(err)
}

async function probeUrl(url: string, headers: Record<string, string> | undefined): Promise<{ ok: true } | { ok: false; reason: string }> {
  const abort = new AbortController()
  inflightAborts.add(abort)
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    abort.abort()
  }, PROBE_TIMEOUT_MS)
  timer.unref()
  try {
    const res = await fetch(url, {
      method: 'HEAD',
      headers,
      redirect: 'manual',
      signal: abort.signal
    })
    void res.body?.cancel().catch(() => undefined)
    // Any HTTP response proves the server accepted TCP/TLS and answered; never drop healthy servers.
    return { ok: true }
  } catch (err) {
    return { ok: false, reason: formatProbeError(err, timedOut) }
  } finally {
    clearTimeout(timer)
    inflightAborts.delete(abort)
  }
}

function probeRecord(rec: HealthRecord): Promise<boolean> {
  if (rec.probing) return rec.probing
  const gen = generation
  const run = probeUrl(rec.url, rec.headers).then((result) => {
    if (gen !== generation || records.get(rec.key) !== rec) return false
    rec.lastProbedAt = Date.now()
    if (result.ok) {
      markHealthy(rec)
      return true
    }
    markFailure(rec, result.reason, gen)
    return false
  }).finally(() => {
    if (rec.probing === run) rec.probing = null
  })
  rec.probing = run
  return run
}

/** Reconcile tracked remote servers against current config and probe them in the background with bounded concurrency. */
export async function probeRemoteMcpServers(servers: Record<string, McpServerEntry>): Promise<void> {
  const gen = generation
  const activeKeys = new Set<string>()
  const targets: HealthRecord[] = []
  for (const [name, entry] of Object.entries(servers)) {
    if (entry.enabled === false || !isRemoteMcpServer(entry)) continue
    const rec = getOrCreate(name, entry)
    activeKeys.add(rec.key)
    targets.push(rec)
  }
  for (const [key, rec] of records) {
    if (!activeKeys.has(key)) {
      clearTimer(rec)
      records.delete(key)
    }
  }
  if (!targets.length) return
  let idx = 0
  const workers = Array.from({ length: Math.min(PROBE_CONCURRENCY, targets.length) }, async () => {
    while (idx < targets.length && gen === generation) {
      const rec = targets[idx++]
      await probeRecord(rec)
    }
  })
  await Promise.allSettled(workers)
}

/**
 * Synchronously partitions `servers` into active entries and temporarily-unavailable remote entries.
 * Healthy or unknown servers are always included; only remote servers inside an active failure
 * backoff window are omitted.
 */
export function filterHealthyRemoteMcpServers(
  servers: Record<string, McpServerEntry>
): { active: Record<string, McpServerEntry>; skipped: UnavailableMcpServer[] } {
  const active: Record<string, McpServerEntry> = {}
  const skipped: UnavailableMcpServer[] = []
  const now = Date.now()
  const gen = generation
  for (const [name, entry] of Object.entries(servers)) {
    if (!isRemoteMcpServer(entry)) {
      active[name] = entry
      continue
    }
    const rec = records.get(recordKey(name, entry.url!))
    if (rec && rec.openUntil > now) {
      skipped.push({
        name,
        url: entry.url!,
        reason: rec.lastError || 'connection failed',
        retryAt: rec.openUntil
      })
      if (!rec.reprobeTimer && !rec.probing) scheduleReprobe(rec, Math.min(REPROBE_MS, rec.openUntil - now), gen)
    } else {
      active[name] = entry
    }
  }
  return { active, skipped }
}

/** Records MCP server connection outcomes reported by a provider's `system:init` event. */
export function recordMcpInitStatus(servers: Record<string, McpServerEntry>, statuses: unknown): void {
  if (!Array.isArray(statuses)) return
  const gen = generation
  for (const item of statuses) {
    if (!item || typeof item !== 'object') continue
    const { name, status } = item as { name?: unknown; status?: unknown }
    if (typeof name !== 'string' || typeof status !== 'string') continue
    const entry = servers[name]
    if (!entry || !isRemoteMcpServer(entry)) continue
    if (status === 'connected' || status === 'needs-auth') {
      const rec = records.get(recordKey(name, entry.url!))
      if (rec) {
        rec.lastProbedAt = Date.now()
        markHealthy(rec)
      }
    } else if (status === 'failed') {
      const rec = getOrCreate(name, entry)
      rec.lastProbedAt = Date.now()
      markFailure(rec, 'MCP init failed', gen)
    }
  }
}

/**
 * Triggers non-blocking background probes for remote servers whose last health check is older
 * than `REPROBE_MS`. Used for providers (like Codex) that do not report per-server MCP init status
 * so post-startup outages still trip the circuit breaker for subsequent cold turns.
 */
export function refreshStaleRemoteMcpServers(servers: Record<string, McpServerEntry>): void {
  const now = Date.now()
  const gen = generation
  for (const [name, entry] of Object.entries(servers)) {
    if (gen !== generation) return
    if (entry.enabled === false || !isRemoteMcpServer(entry)) continue
    // Only refresh currently tracked servers so a stale turn snapshot never resurrects a removed connector.
    const rec = records.get(recordKey(name, entry.url!))
    if (!rec || rec.probing || rec.openUntil > now || now - rec.lastProbedAt < REPROBE_MS) continue
    void probeRecord(rec)
  }
}

/** Immediately re-probes any open circuits (e.g. after system wake from sleep). */
export function reprobeUnavailableMcpServers(): void {
  const gen = generation
  for (const rec of records.values()) {
    if (gen !== generation) return
    if (rec.openUntil > 0 && !rec.probing) {
      clearTimer(rec)
      void probeRecord(rec)
    }
  }
}

export function mcpHealthStatus(): McpHealthEntry[] {
  const now = Date.now()
  return [...records.values()].map((r) => ({
    name: r.name,
    url: r.url,
    healthy: r.openUntil <= now,
    failures: r.failures,
    openUntil: r.openUntil,
    lastError: r.lastError
  }))
}

export function stopMcpHealth(): void {
  generation++
  for (const rec of records.values()) clearTimer(rec)
  records.clear()
  for (const abort of inflightAborts) abort.abort()
  inflightAborts.clear()
}
