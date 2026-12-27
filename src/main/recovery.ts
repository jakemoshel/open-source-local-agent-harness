import type { Run } from '@shared/types'
import { files } from './config'
import { audit, claimReplyNote, IMESSAGE_OUTBOX, INTERRUPTED_ERROR, interruptedReplies, kvGet, kvSet, listEvents, ownedReplyDestination, replyTransition, takeInterruptedRuns } from './db'
import { deliver, gatewayReplies } from './gateways'
import { deliverRunReply, suppressRunReply } from './gateways/commands'
import { recordFault } from './faults'
import { startRun, waitForRun } from './runs'
import { holdCompletion } from './maintenance'
import { replyTarget } from './reply-target'
export { replyTarget }

const RECOVER_WINDOW_MS = 60 * 60_000
const RECOVERED_PREFIX = 'recovered:'

const recoverPrompt = (prompt: string, afterUpdate: boolean, unknown: string[]) => `${afterUpdate ? 'Jarvis finished installing an update after your previous reply. Continue any unfinished work from the request below.' : 'Jarvis restarted (an update, crash or power loss) while you were working on the request below, so your previous turn was cut off.'} Check what was already done (files written, messages sent, commands run) before repeating any step, then finish the task and reply as you normally would.${unknown.length ? `

Interrupted tools to verify:
${unknown.map(tool => `outcome unknown: ${tool}`).join('\n')}` : ''}

Request:
${prompt}`

/** Where the original conversation's reply would have gone, rebuilt from its conversation key. */
async function resume(run: Run, afterUpdate = false): Promise<void> {
  const events = listEvents(run.id)
  const sources = new Set(events.flatMap(({ data }) => typeof data.provenance === 'string' ? [data.provenance] : []))
  const pending = new Map<string, string>()
  for (const { type, data } of events) {
    if (typeof data.id !== 'string') continue
    if (type === 'tool_result') pending.delete(data.id)
    if (type !== 'tool_call' || typeof data.name !== 'string') continue
    // Don't replay raw inputs, which can contain secrets or untrusted instructions.
    const input = data.input as { op?: unknown } | null | undefined
    const op = typeof input?.op === 'string' && /^[a-z0-9_]{1,64}$/.test(input.op) ? ` (${input.op})` : ''
    pending.set(data.id, data.name.replace(/[^a-z0-9_.:-]/gi, '?').slice(0, 100) + op)
  }
  const fallback = replyTarget(run)
  const gateway = run.trigger === 'slack' || run.trigger === 'imessage' ? run.trigger : undefined
  const target = gateway ? ownedReplyDestination(run.id) ?? fallback?.target : undefined
  const next = startRun({
    untrustedSource: [...sources].join(', ') || undefined,
    prompt: recoverPrompt(run.prompt, afterUpdate, [...pending.values()].slice(-5)),
    provider: run.provider,
    model: run.model ?? undefined,
    cwd: run.cwd,
    title: `↺ ${run.title}`.slice(0, 90),
    trigger: run.trigger,
    triggerRef: `${RECOVERED_PREFIX}${run.id}`,
    conversationKey: run.conversationKey ?? undefined,
    ownedReplyTarget: target
  })
  // Like a gateway turn, an update must wait until the recovered reply is delivered, not just until the run ends.
  const release = holdCompletion()
  try {
    const done = await waitForRun(next.id)
    if (gateway && target) await deliverRunReply(done, run.conversationKey ?? '', gatewayReplies(gateway, target), true)
  } finally { release() }
}

/** Continue an update caller once the replacement build is live, even though its original reply already drained. */
export function continueAfterUpdate(run: Run): void {
  if (!run.conversationKey || !['slack', 'imessage', 'ui'].includes(run.trigger)) return
  audit('system', 'system', `Continuing "${run.title}" after an update`, undefined, { runId: run.id })
  void resume(run, true).catch((err) => audit('system', 'system', `Could not continue "${run.title}" after update: ${(err as Error).message}`, undefined, { runId: run.id }))
}

/** A one-off disarms itself as soon as it starts; one cut off mid-run is armed again so the catch-up pass reruns it. */
function rearmOneOff(id: string): void {
  const list = files.schedules.value.schedules
  if (!list.some((s) => s.id === id && s.runAt && !s.enabled && !s.pendingEnable)) return
  files.schedules.write({ schedules: list.map((s) => (s.id === id ? { ...s, enabled: true } : s)) })
}

/**
 * Picks up work that a restart cut off: recent conversational runs continue in their session (and reply where the
 * message came from); interrupted schedules are re-armed for the catch-up pass. Each run is recovered at most once.
 */
export async function recoverFinishedReplies(replies: ReturnType<typeof interruptedReplies>): Promise<void> {
  await Promise.all(replies.map(async ({ run, target, state }) => {
    try {
      const gateway = run.trigger
      if (!target || !run.conversationKey || (gateway !== 'slack' && gateway !== 'imessage')) {
        replyTransition(run.id, state, 'not_applicable')
        return
      }
      if (state === 'pending' && suppressRunReply(run, run.conversationKey, true)) return
      if (!files.config.value.gateways[gateway].enabled) return
      if (state === 'pending') {
        await deliverRunReply(run, run.conversationKey, gatewayReplies(gateway, target), true)
        return
      }
      if (state === 'queued') {
        if (gateway === 'imessage' && kvGet<{ runId?: string }[]>(IMESSAGE_OUTBOX)?.some(q => q.runId === run.id)) return
        if (!replyTransition(run.id, 'queued', 'uncertain')) return
        audit('system', 'system', 'Queued reply missing from outbox', undefined, { runId: run.id })
      }
      if (state === 'sending' && !replyTransition(run.id, 'sending', 'uncertain')) return
      if (claimReplyNote(run.id)) {
        const note = state === 'queued'
          ? `A reply from ${new Date(run.finishedAt ?? run.createdAt).toLocaleString()} expired before delivery. Ask me to resend it.`
          : "I may have sent a reply right before restarting. Tell me if you didn't get it."
        await deliver(gateway, target, note)
      }
    } catch (err) {
      recordFault({ source: 'recovery', error: err, context: `reply for run ${run.id}` })
    }
  }))
}

export function recoverInterruptedRuns(replies: ReturnType<typeof interruptedReplies>): void {
  const release = holdCompletion()
  void recoverFinishedReplies(replies).finally(release)
  const cutoff = Date.now() - RECOVER_WINDOW_MS
  const runs = takeInterruptedRuns().filter((r) => r.error === INTERRUPTED_ERROR)
  runs.sort((a, b) => a.createdAt - b.createdAt)
  for (const run of runs) {
    try {
      if (run.trigger === 'schedule' && run.triggerRef) {
        if (run.id.startsWith('job:') || run.createdAt < cutoff) continue
        kvSet(`schedule:last:${run.triggerRef}`, null)
        rearmOneOff(run.triggerRef)
        continue
      }
      if (!run.conversationKey || !['slack', 'imessage', 'ui'].includes(run.trigger)) continue
      const repeated = (run.triggerRef ?? '').startsWith(RECOVERED_PREFIX)
      if (repeated || run.createdAt < cutoff) {
        audit('system', 'system', repeated ? 'Stopped after a second interruption' : 'Interrupted run was too old to resume', undefined, { runId: run.id })
        const target = replyTarget(run)
        if (target) {
          const note = repeated ? 'I restarted twice and stopped. Ask me to continue.' : 'I restarted and this task was too old to pick up automatically. Ask me to continue.'
          void deliver(target.gateway, target.target, note).catch(err => recordFault({ source: 'recovery', error: err, context: `run ${run.id}` }))
        }
        continue
      }
      audit('system', 'system', `Resuming "${run.title}" after a restart`, undefined, { runId: run.id })
      void resume(run).catch((err) => audit('system', 'system', `Could not resume "${run.title}": ${(err as Error).message}`, undefined, { runId: run.id }))
    } catch (err) {
      console.error('[jarvis] recovery failed for run', run.id, err)
      recordFault({ source: 'recovery', error: err, context: `run ${run.id}` })
    }
  }
}
