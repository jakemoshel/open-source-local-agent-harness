import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { ProviderId } from '@shared/types'
import { authStatus, claudeBinary, codexBinary } from './auth'
import { cfg } from './config'
import { audit, kvGet, kvSet } from './db'
import { agentEnv } from './env'
import { recordFault } from './faults'
import { loginsBusyForUpdate } from './provider-login'
import { activeRunIds, pauseRunAdmissions, resumeRunAdmissions } from './runs'
import { HOME, clearWhichCache, loadLoginEnv, which } from './paths'
import { publishCliUpdates, type CliUpdate } from './late-bound'

/**
 * Jarvis only runs the CLIs non-interactively, where their own auto-updaters never run, so without this they stay on the
 * version installed on day one. Once a day, while nothing is running, each CLI is updated the way it was installed.
 */
const run = promisify(execFile)
const CHECK_MS = 60 * 60_000
const DUE_MS = 24 * 3600_000
const RETRY_MS = 15 * 60_000
const LAST = 'cli:update:last'
const cliPrefix = join(HOME, 'cli')
const CLI_PAUSE = 'Jarvis is updating its Claude and Codex CLIs. Please resend in a minute.'
const PACKAGES: Record<ProviderId, string> = { claude: '@anthropic-ai/claude-code', codex: '@openai/codex' }

/** Not an update failure: the pass is abandoned unrecorded and retried after RETRY_MS. */
class BusyError extends Error {}

let timer: NodeJS.Timeout | null = null
let updating: Promise<CliUpdate[]> | null = null

async function version(bin: string | null): Promise<string | null> {
  if (!bin) return null
  try { return (await run(bin, ['--version'], { env: agentEnv(), timeout: 30_000 })).stdout.trim().split('\n')[0] || null } catch { return null }
}

function realPath(bin: string): string {
  try { return realpathSync(bin) } catch { return bin }
}

async function updateOne(provider: ProviderId): Promise<CliUpdate> {
  await loadLoginEnv()
  const bin = provider === 'claude' ? claudeBinary() : codexBinary()
  const before = await version(bin)
  if (!bin || !before) return { provider, path: bin, method: 'none', before, after: before, ok: false, detail: 'Not installed or does not start; use Settings → Install missing CLIs' }
  // Installed into Jarvis's own npm prefix: the CLI's `update` would target the global npm prefix instead.
  const npm = realPath(bin).startsWith(cliPrefix + '/')
  const env = { ...agentEnv(), npm_config_update_notifier: 'false' }
  let detail: string
  try {
    if (npm) {
      const npmBin = which('npm')
      if (!npmBin) throw new Error('npm is not on PATH')
      // npm rewrites the package in place; no run may start this CLI until it is done.
      // A run that started since the idle check: throw so the whole pass retries soon instead of being recorded as today's.
      if (!pauseRunAdmissions(CLI_PAUSE)) throw new BusyError('A run started; the CLIs update when Jarvis is idle')
      try {
        detail = (await run(npmBin, ['install', '--global', '--prefix', cliPrefix, `${PACKAGES[provider]}@latest`], { env, timeout: 10 * 60_000, maxBuffer: 4 * 1024 * 1024 })).stdout.trim().split('\n').slice(-2).join(' ')
      } finally {
        clearWhichCache()
        resumeRunAdmissions(CLI_PAUSE)
      }
    } else {
      const out = await run(bin, ['update'], { env, timeout: 10 * 60_000, maxBuffer: 4 * 1024 * 1024 })
      clearWhichCache()
      detail = `${out.stdout}\n${out.stderr}`.trim().split('\n').filter(Boolean).slice(-2).join(' ')
    }
  } catch (err) {
    if (err instanceof BusyError) throw err
    const e = err as Error & { stderr?: string; stdout?: string }
    detail = `${e.stderr || e.stdout || e.message}`.trim().split('\n').filter(Boolean).slice(-3).join(' ').slice(0, 500)
    const after = await version(bin)
    return { provider, path: bin, method: npm ? 'npm' : 'self', before, after, ok: after === before ? false : !!after, detail }
  }
  const after = await version(bin)
  return { provider, path: bin, method: npm ? 'npm' : 'self', before, after, ok: !!after, detail: detail.slice(0, 500) }
}

/** Updates both CLIs now (or reports why not). `force` skips the once-a-day check, not the idle requirement. */
export function updateClis(force = false): Promise<CliUpdate[]> {
  if (updating) return updating
  updating = (async () => {
    const last = kvGet<{ at: number }>(LAST)
    if (!force && last && Date.now() - last.at < DUE_MS) return []
    // Replacing a CLI under a running agent or a waiting sign-in could break either.
    if (activeRunIds().length || loginsBusyForUpdate()) throw new BusyError('Runs or sign-ins are active; the CLIs update when Jarvis is idle')
    const results: CliUpdate[] = []
    for (const provider of ['claude', 'codex'] as const) results.push(await updateOne(provider))
    kvSet(LAST, { at: Date.now(), results })
    for (const r of results) {
      if (r.before !== r.after) audit('system', 'system', `Updated ${r.provider} CLI: ${r.before ?? 'none'} → ${r.after ?? 'broken'}`, r.before, r.after)
      if (r.method !== 'none' && !r.after) recordFault({ source: 'cli-update', error: new Error(`${r.provider} CLI stopped starting after an update: ${r.detail}`) })
    }
    if (results.some((r) => r.before !== r.after)) void authStatus(true).catch(() => undefined)
    return results
  })().finally(() => { updating = null })
  return updating
}

function cliUpdateStatus(): { enabled: boolean; last: { at: number; results: CliUpdate[] } | null } {
  return { enabled: cfg().cliAutoUpdate !== false, last: kvGet<{ at: number; results: CliUpdate[] }>(LAST) }
}

export function startCliUpdates(): void {
  stopCliUpdates()
  publishCliUpdates({ update: updateClis, status: cliUpdateStatus })
  const tick = (delay: number) => {
    timer = setTimeout(() => {
      if (cfg().cliAutoUpdate === false) return tick(CHECK_MS)
      void updateClis().then(() => tick(CHECK_MS), () => tick(RETRY_MS))
    }, delay)
    timer.unref()
  }
  // Not at boot: recovered runs and gateway catch-up come first.
  tick(10 * 60_000)
}

export function stopCliUpdates(): void {
  if (timer) clearTimeout(timer)
  timer = null
}
