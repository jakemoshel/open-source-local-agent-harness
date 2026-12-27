import { freemem, totalmem } from 'node:os'

const RUN_ENV_KEYS = new Set(['JARVIS_RUN_ID', 'JARVIS_RUN_TOKEN'])

function positiveEnvMs(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined) return fallback
  const ms = Number(raw)
  return Number.isFinite(ms) && ms > 0 ? ms : fallback
}

/** Idle delay after the last active run ends before spawning a background standby process. */
export function standbyReplenishDelayMs(): number {
  return positiveEnvMs('JARVIS_STANDBY_REPLENISH_MS', 1_500)
}

/** Maximum time an unused standby process stays alive before closing gracefully. */
export function standbyIdleMs(): number {
  return positiveEnvMs('JARVIS_STANDBY_IDLE_MS', 5 * 60_000)
}

/** Only replenish configurations observed within this window. */
export function standbyRecipeTtlMs(): number {
  return positiveEnvMs('JARVIS_STANDBY_RECIPE_TTL_MS', 30 * 60_000)
}

/** Periodic memory-pressure check interval while a standby process is parked. */
export function standbyMemoryCheckMs(): number {
  return positiveEnvMs('JARVIS_STANDBY_MEM_CHECK_MS', 30_000)
}

/**
 * True when free system RAM is too low to justify keeping an idle standby process alive.
 * Defaults to < 512 MB free or < 5% of total RAM; overridable via JARVIS_STANDBY_MIN_FREE_MB.
 */
export function isMemoryUnderPressure(freeBytes = freemem(), totalBytes = totalmem()): boolean {
  const raw = process.env.JARVIS_STANDBY_MIN_FREE_MB
  const minMb = raw !== undefined && Number.isFinite(Number(raw)) && Number(raw) >= 0 ? Number(raw) : 512
  if (freeBytes < minMb * 1024 * 1024) return true
  if (totalBytes > 0 && freeBytes / totalBytes < 0.05) return true
  return false
}

/** Copy an env map without per-run identity/capability variables so a standby never carries another run's ID or token. */
export function stripRunEnv(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) {
    if (!RUN_ENV_KEYS.has(k)) out[k] = v
  }
  return out
}
