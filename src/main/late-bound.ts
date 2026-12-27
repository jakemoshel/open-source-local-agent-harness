/**
 * Services that start with the app and publish themselves here, so ops and doctor reach them without importing them (and
 * everything they import). Until a service starts, its entry reports that it is not running.
 */

/** Self-repair's live state. */
export interface SelfRepairStatus {
  enabled: boolean
  reason: string | null
  started: boolean
  activity: { kind: 'repair' | 'discovery' | 'revert' | 'cleanup'; fingerprint?: string; since: number; minutes: number } | null
  startedToday: number
  maxPerDay: number
  capped: boolean
  nextDue: { fingerprint: string; message: string; attempts: number } | null
  discovery: { last: number | null; nextAt: number; emptyStreak: number; lastOutcome: { at: number; outcome: string } | null } | null
}

let source: (() => SelfRepairStatus) | null = null
export function publishSelfRepairStatus(fn: () => SelfRepairStatus): void { source = fn }
export function selfRepairStatus(): SelfRepairStatus {
  return source?.() ?? { enabled: false, reason: 'Self-repair has not started', started: false, activity: null, startedToday: 0, maxPerDay: 0, capped: false, nextDue: null, discovery: null }
}

export interface CliUpdate { provider: 'claude' | 'codex'; path: string | null; method: 'self' | 'npm' | 'none'; before: string | null; after: string | null; ok: boolean; detail: string }
export interface CliUpdates {
  update: (force: boolean) => Promise<CliUpdate[]>
  status: () => { enabled: boolean; last: { at: number; results: CliUpdate[] } | null }
}
let cli: CliUpdates | null = null
export function publishCliUpdates(service: CliUpdates): void { cli = service }
export function cliUpdates(): CliUpdates {
  if (!cli) throw new Error('The CLI updater has not started')
  return cli
}
