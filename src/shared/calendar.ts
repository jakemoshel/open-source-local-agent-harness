export interface CalendarInfo {
  id: string; title: string; source: string; sourceId: string; sourceType: string
  writable: boolean; localOnly: boolean; color: number[]
}
export interface CalendarEvent {
  id: string; title: string; start: string; end: string; allDay: boolean
  calendarId: string; calendar: string
}
export interface CalendarView {
  start: string; end: string; fetchedAt: string; calendars: CalendarInfo[]
  events: CalendarEvent[]; truncated: boolean
  connection: { state: string; writeTarget: { calendarId: string; sourceId: string } | null; cloudSyncVerified: boolean }
}

/** Calendar days, not 24-hour durations: midnight ranges survive DST transitions. */
export function localDateKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
export function dateFromKey(key: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) throw new Error('Invalid calendar date')
  const [y, m, d] = key.split('-').map(Number)
  const result = new Date(y, m - 1, d)
  if (localDateKey(result) !== key) throw new Error('Invalid calendar date')
  return result
}
export function shiftDate(key: string, days: number): string {
  const d = dateFromKey(key)
  d.setDate(d.getDate() + days)
  return localDateKey(d)
}
export function weekRange(key: string) {
  const start = dateFromKey(key), end = dateFromKey(shiftDate(key, 7))
  return { start: start.toISOString(), end: end.toISOString() }
}
export function eventsForDay(events: CalendarEvent[], key: string): CalendarEvent[] {
  const start = dateFromKey(key).getTime(), end = dateFromKey(shiftDate(key, 1)).getTime()
  return events.filter(e => Date.parse(e.start) < end && Date.parse(e.end) > start)
    .sort((a, b) => Number(b.allDay) - Number(a.allDay) || Date.parse(a.start) - Date.parse(b.start) || a.title.localeCompare(b.title))
}
export function calendarColor(color: number[]): string {
  const rgb = [0, 1, 2].map(i => Math.round(Math.max(0, Math.min(1, Number.isFinite(color[i]) ? color[i] : .5)) * 255))
  return `rgb(${rgb.join(',')})`
}
