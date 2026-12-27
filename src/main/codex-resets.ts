import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { agentEnv } from './env'
import { codexBinary } from './auth'
import { bus } from './bus'
import { loadLoginEnv } from './paths'
import { cfg } from './config'
import { CodexRpc } from './providers/codex-rpc'

type ResetCredit = { id: string; status: string; resetType?: string; title?: string | null; description?: string | null; expiresAt?: number | null }
type Limits = {
  rateLimits?: { limitId?: string; primary?: Window | null; secondary?: Window | null } | null
  rateLimitsByLimitId?: Record<string, { limitId?: string; primary?: Window | null; secondary?: Window | null }>
  rateLimitResetCredits?: { availableCount: number; credits?: ResetCredit[] | null } | null
  accountId?: string | null
}
type Window = { usedPercent?: number; windowDurationMins?: number | null; resetsAt?: number | null }
type Account = { account?: { type?: string } | null }
type Selection = { accountId: string | null; credits: ResetCredit[]; at: number; idempotencyKeys: Map<string, string> }

const selections = new Map<string, Selection>()

async function withAccount<T>(fn: (rpc: CodexRpc, accountId: string | null, limits: Limits) => Promise<T>): Promise<T> {
  await loadLoginEnv()
  const bin = codexBinary()
  if (!bin) throw new Error('Codex CLI is not installed.')
  const rpc = new CodexRpc(bin, agentEnv(), homedir())
  try {
    await rpc.request('initialize', { clientInfo: { name: 'jarvis', title: 'Jarvis', version: '0.1.0' } })
    rpc.notify('initialized', {})
    const { account } = await rpc.request<Account>('account/read', { refreshToken: false })
    if (account?.type !== 'chatgpt') throw new Error('Codex is not signed in with a ChatGPT subscription.')
    const limits = await rpc.request<Limits>('account/rateLimits/read', {})
    bus.emit('codex:rateLimits', limits)
    return await fn(rpc, limits.accountId ?? null, limits)
  } finally {
    rpc.close()
  }
}

function zone(): string { return cfg().timezone || 'UTC' }
function date(timestamp?: number | null): string {
  if (!timestamp || !Number.isFinite(timestamp)) return 'time unavailable'
  return new Intl.DateTimeFormat('en-US', { timeZone: zone(), year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(timestamp * 1000))
}
function duration(minutes?: number | null): string {
  if (!minutes) return 'usage'
  if (minutes === 300) return '5-hour'
  if (minutes === 10080) return 'weekly'
  if (minutes % 1440 === 0) return `${minutes / 1440}-day`
  return `${minutes}-minute`
}

function displayWindow(id: string, w: Window | null | undefined): string | null {
  if (!w) return null
  return `• ${id} ${duration(w.windowDurationMins)}: ${w.usedPercent ?? '?'}% used; refreshes ${date(w.resetsAt)}`
}

/** Read-only snapshot: absent provider fields are unknown, not zero. */
export async function readCodexUsage() {
  try {
    return await withAccount(async (_rpc, _accountId, snapshot) => ({
      available: true as const,
      rateLimits: snapshot.rateLimits ?? null,
      rateLimitsByLimitId: snapshot.rateLimitsByLimitId ?? null,
      rateLimitResetCredits: snapshot.rateLimitResetCredits ?? null
    }))
  } catch (err) {
    return { available: false as const, reason: (err as Error).message }
  }
}

export async function viewResets(key: string): Promise<string> {
  try {
    return await withAccount(async (_rpc, accountId, snapshot) => {
      // Pin the numbered choice to these exact provider-issued IDs for this chat.
      const now = Date.now() / 1000
      const credits = snapshot.rateLimitResetCredits?.credits?.filter(c => c.status === 'available' && c.resetType === 'codexRateLimits' && (!c.expiresAt || c.expiresAt > now)) ?? []
      credits.sort((a, b) => (a.expiresAt ?? Number.MAX_SAFE_INTEGER) - (b.expiresAt ?? Number.MAX_SAFE_INTEGER) || a.id.localeCompare(b.id))
      const prior = selections.get(key)
      const selectedAccount = snapshot.accountId ?? accountId
      const availableIds = new Set(credits.map(c => c.id))
      const idempotencyKeys = new Map([...(prior?.accountId === selectedAccount ? prior.idempotencyKeys : [])].filter(([id]) => availableIds.has(id)))
      selections.set(key, { accountId: selectedAccount, credits, at: Date.now(), idempotencyKeys })
      const buckets = snapshot.rateLimitsByLimitId ?? (snapshot.rateLimits ? { codex: snapshot.rateLimits } : {})
      const windows = Object.entries(buckets).flatMap(([id, bucket]) => [
        displayWindow(id, bucket.primary), displayWindow(id, bucket.secondary)
      ]).filter((line): line is string => !!line)
      const summary = snapshot.rateLimitResetCredits
      const resets = summary === null || summary === undefined
        ? 'Banked reset credits: unavailable from Codex right now; not confirmed as zero.'
          : summary.credits === null || summary.credits === undefined
          ? `Banked reset credits: ${summary.availableCount} available; individual expiry details unavailable. Open Codex /usage to review them.`
          : credits.length
            ? `Banked Codex resets (${summary.availableCount} available, earliest expiry first):\n${credits.map((c, i) => `  ${i + 1}. ${c.title || 'Codex reset'}; expires ${date(c.expiresAt)}`).join('\n')}${summary.availableCount > credits.length ? `\n  ${summary.availableCount - credits.length} more reset(s) are not individually detailed here.` : ''}\nReply CODEX RESET <number> to redeem that listed reset.`
            : summary.availableCount
              ? `Codex reports ${summary.availableCount} reset(s), but no individually redeemable Codex entries were returned. Open Codex /usage to review them.`
              : 'Banked Codex resets: none available.'
      return [
        'Codex:', ...(windows.length ? windows : ['• usage windows unavailable']), resets,
        'Claude Code: its normal usage window refreshes automatically; Jarvis cannot read its live countdown or redeem Claude reset credits yet. Type /usage in Claude Code to see its usage details.'
      ].join('\n')
    })
  } catch (err) {
    return `Couldn't read Codex resets: ${(err as Error).message}`
  }
}

export async function redeemCodexReset(key: string, index: number): Promise<string> {
  const previous = selections.get(key)
  if (!previous || Date.now() - previous.at > 30 * 60_000) return 'Send VIEW RESETS first; reset numbers expire after 30 minutes.'
  const credit = previous.credits[index - 1]
  if (!Number.isInteger(index) || index < 1 || !credit) return 'That number was not in your latest VIEW RESETS list.'
  if (credit.expiresAt && credit.expiresAt <= Date.now() / 1000) return 'That reset has expired. Send VIEW RESETS for the current list.'
  try {
    return await withAccount(async (rpc, accountId, latest) => {
      if (previous.accountId && previous.accountId !== accountId) return 'Codex account changed or could not be verified since VIEW RESETS. Send VIEW RESETS again.'
      const current = latest.rateLimitResetCredits?.credits?.find(c => c.id === credit.id && c.status === 'available')
      if (!current) {
        selections.delete(key)
        return 'That reset is no longer available. Send VIEW RESETS for the current list.'
      }
      let idempotencyKey = previous.idempotencyKeys.get(credit.id)
      if (!idempotencyKey) {
        idempotencyKey = randomUUID()
        previous.idempotencyKeys.set(credit.id, idempotencyKey)
      }
      const result = await rpc.request<{ outcome: string }>('account/rateLimitResetCredit/consume', { creditId: credit.id, idempotencyKey })
      selections.delete(key)
      if (result.outcome === 'reset') return `Codex reset ${index} redeemed. Check VIEW RESETS for the updated usage and refresh times.`
      if (result.outcome === 'nothingToReset') return `Codex says no covered limit is eligible yet. Reset ${index} was not used.`
      if (result.outcome === 'noCredit') return 'Codex reports no available reset credits; none was used.'
      if (result.outcome === 'alreadyRedeemed') return 'Codex reports this reset was already redeemed.'
      return `Codex returned an unrecognized reset result (${result.outcome}); check VIEW RESETS before trying again.`
    })
  } catch (err) {
    return `Reset result is uncertain: ${(err as Error).message}. Send VIEW RESETS before retrying.`
  }
}
