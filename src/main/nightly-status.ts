import { setTimeout as delay } from 'node:timers/promises'
import { Cron } from 'croner'
import type { Schedule } from '@shared/types'
import { cfg, files } from './config'
import { kvGet, listRuns } from './db'
import { completedMaintenanceReport } from './schedule-policy'

const JOBS = [
  ['memory-ingest', 'memory ingestion'],
  ['memory-review', 'weekly memory review'],
  ['memory-backup', 'backup']
] as const

function localDay(at: number, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: 'numeric', day: 'numeric' }).format(at)
}

export function nightlyIssues(schedules: Schedule[], anchor: number, now: number, timezone: string) {
  const issues: string[] = []
  let pending = false
  for (const [id, label] of JOBS) {
    const job = schedules.find(s => s.id === id && s.enabled)
    if (!job) continue
    const tz = job.timezone || timezone
    const dates: number[] = []
    if (job.runAt) {
      const at = Date.parse(job.runAt)
      if (at <= anchor && localDay(at, tz) === localDay(anchor, tz)) dates.push(at)
    } else {
      const cron = new Cron(job.cron, { paused: true, timezone: tz })
      for (const date of cron.previousRuns(100, new Date(anchor + 1))) {
        const at = date.getTime()
        if (localDay(at, tz) !== localDay(anchor, tz)) break
        dates.unshift(at)
      }
      cron.stop()
    }
    let partial = false
    for (const [index, at] of dates.entries()) {
      const before = dates[index + 1] ?? now + 1
      const name = dates.length > 1 ? `${label} pass ${index + 1}` : label
      const recent = listRuns({ trigger: 'schedule', triggerRef: id, since: at, before, limit: 1 })[0]
      // A batch may still be occupying the writer when the second ingestion slot arrives.
      const overlapping = !recent && id === 'memory-ingest' && index > 0
        ? listRuns({ trigger: 'schedule', triggerRef: id, since: dates[index - 1], before: at, limit: 1 })[0]
        : undefined
      const run = recent || (overlapping && (overlapping.finishedAt == null || overlapping.finishedAt >= at) ? overlapping : undefined)
      const checkpoint = run && kvGet<string>(`context:run-checkpoint:${run.id}`)
      const rawSkips = !run && id === 'memory-ingest' ? kvGet<number | number[]>(`schedule:idle-skip:${id}`) : null
      const skips = Array.isArray(rawSkips) ? rawSkips : typeof rawSkips === 'number' ? [rawSkips] : []
      if (!run && skips.some(t => typeof t === 'number' && t >= at && t < before)) continue
      if (!run || !run.finishedAt) {
        pending = true
        issues.push(`${name} ${run ? 'still running or waiting' : 'missing'}`)
      } else if (run.status !== 'succeeded') {
        issues.push(`${name} ${run.status}`)
      } else if (id === 'memory-ingest') {
        if (checkpoint === 'complete' || checkpoint === 'partial') partial = checkpoint === 'partial' || !!kvGet<boolean>(`context:run-more-transcripts:${run.id}`)
        else issues.push(`${name} has no verified checkpoint`)
      } else if (id === 'memory-review' && (!checkpoint || !completedMaintenanceReport(run.result))) {
        issues.push(`${name} incomplete or unverified`)
      }
    }
    if (partial) issues.push('memory ingestion still has a backlog')
  }
  const curation = listRuns({ trigger: 'agent', q: '↻ Curate memory & skills', since: anchor - 26 * 3600_000, before: now + 1, limit: 20 })
    .find(run => run.title === '↻ Curate memory & skills' && localDay(run.createdAt, timezone) === localDay(anchor, timezone))
  if (curation) {
    if (!curation.finishedAt) {
      pending = true
      issues.push('skill and memory curation still running or waiting')
    } else if (curation.status !== 'succeeded') {
      issues.push(`skill and memory curation ${curation.status}`)
    } else if (!completedMaintenanceReport(curation.result)) {
      issues.push('skill and memory curation incomplete or unverified')
    }
  }
  return { issues, pending }
}

export async function nightlyStatus(anchor: number, signal?: AbortSignal): Promise<string> {
  const deadline = Date.now() + 15 * 60_000
  for (;;) {
    const { issues, pending } = nightlyIssues(files.schedules.value.schedules, anchor, Date.now(), cfg().timezone)
    if (!pending || Date.now() >= deadline) return issues.length ? issues.join(', ') : 'everything was good'
    await delay(30_000, undefined, { signal })
  }
}
