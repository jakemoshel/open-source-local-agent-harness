import type { Schedule } from '@shared/types'
import { cfg } from './config'

/** Scan actual instants, rather than adding 24h to local dates, so DST mornings stay correct. */
export function nextWakingTime(now: number, timezone: string, tomorrow = false): number {
  const { start, end } = cfg().wakingHours ?? { start: 8, end: 24 }
  const format = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: 'numeric', hourCycle: 'h23' })
  const local = (at: number) => {
    const parts = format.formatToParts(at)
    return { day: parts.filter(p => ['year', 'month', 'day'].includes(p.type)).map(p => p.value).join('-'), hour: Number(parts.find(p => p.type === 'hour')!.value) }
  }
  const initial = local(now)
  if (!tomorrow && initial.hour >= start && initial.hour < end) return now
  for (let at = Math.ceil((now + 1) / 60_000) * 60_000; at <= now + 49 * 3600_000; at += 60_000) {
    const current = local(at)
    if ((!tomorrow || current.day !== initial.day) && current.hour >= start && current.hour < end) return at
  }
  throw new Error('No waking time found in this timezone')
}

export function scheduleDispatchAt(s: Schedule, now = Date.now()): number {
  const window = (s.windowMinutes ?? 0) * 60_000
  const at = now + Math.floor(Math.random() * (window + 1))
  return (s.wakingHoursOnly ?? (s.kind === 'reminder' || s.kind === 'loop')) ? nextWakingTime(at, s.timezone || cfg().timezone) : at
}
