import { actionContext, recordAction } from './action-log'
import { Notification } from 'electron'
import type { Run, Schedule } from '@shared/types'
import { cfg, files } from './config'
import { audit, getRun, kvGet, kvSet, scheduledRunsSince } from './db'
import { jobForRun, MAX_JOB_ATTEMPTS } from './durable-jobs'
import { deliver } from './gateways'
import { holdCompletion } from './maintenance'
import { ownerPhone } from './gateways/sender-auth'

interface Delivery { gateway: 'slack' | 'imessage'; target: string; text: string; state?: 'sending' | 'sent' | 'failed' | 'uncertain'; retryAt?: number; attempts?: number }
interface Notice { desktop: boolean; deliveries: Delivery[] }
const inFlight = new Set<string>()
/** Runs with nothing left to notify, by finish time. Only a cache: after a restart the stored notices rebuild it. */
const settled = new Map<string, number>()
const MAX_DELIVERY_ATTEMPTS = 5
const finalDelivery = (d: Delivery) => d.state === 'sent' || d.state === 'uncertain' || (d.attempts ?? 0) >= MAX_DELIVERY_ATTEMPTS
let timer: NodeJS.Timeout | null = null
let openRun: (id: string) => void = () => undefined
const terminal = (r: Pick<Run, 'status' | 'finishedAt'>) => r.finishedAt != null && ['succeeded', 'failed', 'cancelled'].includes(r.status)
function completionText(name: string, run: Run): string {
  if (run.status === 'succeeded') return `${name} completed.${/^\s*NO_DIGEST\s*$/.test(run.result ?? '') ? ' No new items to report.' : ''}`
  return `${name} ${run.status}.${run.error ? ` ${run.error.slice(0, 600)}` : ''}`
}
export async function notifyScheduledRun(schedule: Pick<Schedule, 'name' | 'deliver'> & Partial<Schedule>, run: Run): Promise<void> {
  if (!terminal(run)) return
  const key = `schedule:completion:${run.id}`
  if (inFlight.has(run.id)) return
  inFlight.add(run.id)
  const release = holdCompletion()
  try {
    const output = run.result?.trim() ?? ''
    const quiet = !output || /^NO_DIGEST$/.test(output)
    const healthKey = `schedule:health:${schedule.id ?? run.triggerRef ?? run.id}`
    const previous = kvGet<{ at: number; failureId?: string }>(healthKey)
    const repeatedFailure = run.status === 'failed' && !!previous && (previous.at > run.finishedAt! || (!!previous.failureId && previous.failureId !== run.id))
    const failureId = run.status === 'failed' ? previous?.failureId ?? run.id : undefined
    if (!previous || previous.at < run.finishedAt! || (previous.at === run.finishedAt && previous.failureId !== failureId)) kvSet(healthKey, { at: run.finishedAt!, ...(failureId ? { failureId } : {}) })
    const backgroundIngest = run.status === 'succeeded' && schedule.id === 'memory-ingest'
      && schedule.source === 'default' && !schedule.op && !schedule.deliver && !schedule.heartbeat
    const text = backgroundIngest || repeatedFailure ? '' : run.status === 'failed' ? `${completionText(schedule.name, run)} ${schedule.enabled !== false && !schedule.runAt ? 'I’ll retry at the next scheduled check.' : 'No automatic retry is scheduled.'}`
      : run.status === 'cancelled' ? '' : quiet ? (schedule.heartbeat ? `${schedule.name}: nothing changed.` : '') : run.result!
    let notice = kvGet<Notice>(key)
    if (!notice) {
      const deliveries: Delivery[] = []
      const config = cfg().notifications
      const target = config?.imessageTarget || ownerPhone()
      if (text && schedule.deliver) deliveries.push({ ...schedule.deliver, text })
      else if (text && target && config?.scheduleCompletions !== false) deliveries.push({ gateway: 'imessage', target, text })
      notice = { desktop: false, deliveries }
      kvSet(key, notice)
    }
    if (backgroundIngest && !notice.desktop) { notice.desktop = true; kvSet(key, notice) }
    if (!notice.desktop) {
      const notification = new Notification({ title: run.status === 'succeeded' ? 'Scheduled task completed' : `Scheduled task ${run.status}`, body: completionText(schedule.name, run), silent: false })
      notification.on('click', () => openRun(run.id))
      notification.show(); notice.desktop = true; kvSet(key, notice)
      if (schedule.kind === 'reminder') recordAction('reminder', 'desktop', run.status, run.error, run.id, output)
    }
    // Re-evaluate old pending notices after an upgrade so queued status chatter cannot escape.
    if (!text && notice.deliveries.length) { notice.deliveries = []; kvSet(key, notice) }
    for (const d of notice.deliveries) {
      d.text = text
      if (finalDelivery(d) || (d.retryAt ?? 0) > Date.now()) continue
      if (d.state === 'sending') {
        recordAction('send', `${d.gateway}:${d.target}`, 'unconfirmed', 'Interrupted before delivery was confirmed', run.id, d.text)
        d.state = 'uncertain'; kvSet(key, notice); continue
      }
      d.state = 'sending'; d.attempts = (d.attempts ?? 0) + 1; kvSet(key, notice)
      try { await actionContext.run(run.id, () => deliver(d.gateway, d.target, d.text)); d.state = 'sent' }
      catch (err) {
        d.state = (err as { noRetry?: boolean }).noRetry ? 'uncertain' : 'failed'
        d.retryAt = Date.now() + 60000
        audit('system', 'schedule', `Completion notification ${d.state} for ${schedule.name}`, undefined, { runId: run.id })
      }
      kvSet(key, notice)
    }
    if (notice.deliveries.every(finalDelivery)) settled.set(run.id, run.finishedAt!)
  } finally { release(); inFlight.delete(run.id) }
}
/** Deliveries give up after 5 attempts a minute apart; older runs are settled and need no re-checking every 30s. */
const RECONCILE_WINDOW_MS = 24 * 3600_000
function reconcileScheduleNotifications(): void {
  let since = kvGet<number>('schedule:notificationsSince')
  if (since === null) { since = Date.now(); kvSet('schedule:notificationsSince', since) }
  since = Math.max(since, Date.now() - RECONCILE_WINDOW_MS)
  // Newest first; a run created before since minus the longest allowed run cannot have finished inside the window.
  const oldestCreated = since - 24 * 3600_000
  const recent = scheduledRunsSince(oldestCreated, 500)
  const ids = new Set(recent.map(r => r.id))
  for (const id of settled.keys()) if (!ids.has(id)) settled.delete(id)
  for (const state of recent) {
    if (state.status === 'cancelled' || !terminal(state) || state.finishedAt! < since || settled.get(state.id) === state.finishedAt || inFlight.has(state.id)) continue
    const job = jobForRun(state.id)
    if (state.id.startsWith('job:') && (!job || (job.status !== 'done' && !(job.status === 'failed' && job.attempts >= MAX_JOB_ATTEMPTS)))) continue
    const run = getRun(state.id)
    if (!run) continue
    const schedule = job ? JSON.parse(job.payload) as Schedule : files.schedules.value.schedules.find(s => s.id === run.triggerRef) ?? { name: run.title.replace(/^⏱\s*/, '') }
    void notifyScheduledRun(schedule, job?.status === 'failed' ? { ...run, status: 'failed', error: job.last_error } : run).catch(error => audit('system', 'schedule', `Completion notification error: ${String(error)}`, undefined, { runId: run.id }))
  }
}
export function startScheduleNotifications(onOpen: (id: string) => void): void {
  openRun = onOpen
  reconcileScheduleNotifications()
  timer = setInterval(reconcileScheduleNotifications, 30000); timer.unref()
}
export function stopScheduleNotifications(): void { if (timer) clearInterval(timer); timer = null }
