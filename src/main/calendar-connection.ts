import { UsageError } from './errors'

export interface CalendarRow {
  id: string; title: string; source: string; sourceId: string; sourceType: string
  writable: boolean; color: number[]
}
export interface CalendarWriteTarget { calendarId: string; sourceId: string }

/** Writes require a separately pinned writable cloud (non-local) calendar and account id. */
export function eligibleCalendar(c: CalendarRow): boolean {
  return !!c.id && !!c.sourceId && c.writable === true && c.sourceType !== 'local'
}
export function assertWriteTarget(target: CalendarWriteTarget | undefined, id: string, calendars: CalendarRow[]): CalendarWriteTarget {
  if (!target) throw new UsageError('No cloud calendar write target is bound. Run calendar_connection, connect a cloud calendar account in macOS Calendar, then run calendar_bind with the verified calendar id. Local-only calendars are not a substitute.')
  if (id !== target.calendarId) throw new UsageError('Writes are restricted to the bound cloud calendar id')
  const c = calendars.find(c => c.id === id && c.sourceId === target.sourceId)
  if (!c || !eligibleCalendar(c)) throw new UsageError('The bound cloud calendar is no longer available or eligible. Reconnect the existing calendar account; do not fall back to a local calendar.')
  return target
}
export function connectionStatus(target: CalendarWriteTarget | undefined, calendars: CalendarRow[]) {
  const candidates = calendars.filter(eligibleCalendar)
  const bound = target && candidates.find(c => c.id === target.calendarId && c.sourceId === target.sourceId)
  const sources = new Map<string, { source: string; sourceType: string; calendarIds: string[] }>()
  for (const c of calendars) {
    const source = sources.get(c.sourceId) ?? { source: c.source, sourceType: c.sourceType, calendarIds: [] }
    source.calendarIds.push(c.id)
    sources.set(c.sourceId, source)
  }
  return {
    state: bound ? 'cloud-bound' : target ? 'bound-calendar-unavailable' : candidates.length ? 'binding-required' : 'cloud-calendar-missing',
    writeTarget: bound ? target : null, candidates,
    localCalendars: calendars.filter(c => c.sourceType === 'local'),
    sources: Array.from(sources, ([sourceId, source]) => ({ sourceId, ...source, accountEmail: null })),
    accountIdentityNote: 'EventKit exposes source ids and labels, not the authenticated account email or a verified provider identity. These sources have visible calendars; this is not a list of all configured accounts. Do not infer the receiving account from a calendar title, owner email or source label. Verify it in Calendar > Settings > Accounts on this Mac.',
    googleCalendarSetup: {
      helpUrl: 'https://support.google.com/calendar/answer/99358?hl=en',
      syncSelectionUrl: 'https://www.google.com/calendar/syncselect',
      steps: [
        'On this Mac, open Calendar > Settings > Accounts and verify the receiving Google account email. If absent, add an account with Google > Continue and enable Calendars. The owner must complete sign-in and consent; do not change accounts without authorization.',
        'In Google Calendar on the web, use that same verified account to check the shared calendars and accept/add any existing invitation. Do not guess a recipient or re-share calendars unless missing access is confirmed.',
        'With the same verified Google account selected, open syncSelectionUrl, select the shared calendars, click Save, then refresh Apple Calendar. If previously using Calendar Accounts > Delegation, follow helpUrl to migrate to Calendar sync.',
        'Run calendar_list again, then calendar_view for a known event range to verify the calendar ids and expected events. If missing only from the unified view, check Jarvis Calendar aggregation exclusions. EventKit-backed writes are limited to the bound writable cloud calendar. calendar_invite uses Apple Calendar scripting to add attendees to the bound event, using the account already configured in Calendar. Local visibility does not prove cloud sync.'
      ]
    },
    cloudSyncVerified: false,
    note: 'The connection state describes the bound cloud write target. Local source identity is not proof of server delivery. Verify a real event on the provider website or another device before claiming cross-device sync.'
  }
}
