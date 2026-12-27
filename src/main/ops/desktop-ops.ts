import { z } from 'zod'
import { audit } from '../db'
import { cfg, files } from '../config'
import { assertWriteTarget, connectionStatus, eligibleCalendar, type CalendarRow } from '../calendar-connection'
import { setTaskTabDisposable, openTaskTab } from '../browser-closeout'
import { UsageError } from '../errors'
import { desktopCapture, desktopNative, requestDesktopPermissions } from '../desktop'
import { filterCalendarAggregation } from '../calendar-aggregation'
import { createCalendarInvite } from '../calendar-invite'
import { none, op, type Ops } from './define'

const point = { x: z.number().finite(), y: z.number().finite() }
const action = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list_apps') }),
  z.object({ action: z.literal('focus_app'), app: z.string().min(1) }),
  z.object({ action: z.literal('ax_tree'), app: z.string().min(1) }),
  z.object({ action: z.literal('click'), ...point, button: z.enum(['left', 'right']).default('left'), count: z.number().int().min(1).max(2).default(1) }),
  z.object({ action: z.literal('move'), ...point }),
  z.object({ action: z.literal('drag'), ...point, toX: z.number().finite(), toY: z.number().finite() }),
  z.object({ action: z.literal('type'), text: z.string().min(1).max(4000) }),
  z.object({ action: z.literal('key'), key: z.string().min(1), modifiers: z.array(z.enum(['command', 'shift', 'option', 'control'])).max(4).default([]) }),
  z.object({ action: z.literal('scroll'), dx: z.number().int().min(-5000).max(5000).default(0), dy: z.number().int().min(-5000).max(5000) })
])
const iso = z.string().datetime({ offset: true })
export const desktopOps = {
  browser_task_tab: op({
    description: 'Open one protected BrowserOS tab owned by this run. Use done only after all work in it is complete and verified, including any requested post. Done makes it eligible for automatic cleanup after 15 quiet minutes following a successful chat task, or at task end otherwise. Leave drafts, pending work and handoffs protected; keep revokes done.',
    agent: true,
    input: z.discriminatedUnion('action', [
      z.object({ action: z.literal('open'), url: z.url().refine(url => /^https?:\/\//i.test(url) || url === 'about:blank') }),
      z.object({ action: z.literal('keep') }),
      z.object({ action: z.literal('done') })
    ]),
    handler: async (a, ctx) => {
      if (!ctx.runId) throw new UsageError('Task tabs require an active run.')
      ctx.signal?.throwIfAborted()
      if (a.action === 'keep') return { kept: setTaskTabDisposable(ctx.runId, false) }
      if (a.action === 'done') return { disposable: setTaskTabDisposable(ctx.runId, true) }
      return {
        page: await openTaskTab(ctx.runId, files.mcp.value.mcpServers.browseros, a.url)
      }
    }
  }),
  permissions_request: op({
    description: 'Request macOS Accessibility, Screen Recording, Calendar full access and Automation for the actual Jarvis app/native driver. The owner must approve dialogs. Optional microphone only when needed; no camera/location request. Does not bypass TCC.',
    agent: true, input: z.object({ calendar: z.boolean().default(true), automation: z.boolean().default(true), microphone: z.boolean().default(false) }),
    handler: async (a, ctx) => { audit(ctx.actor, 'system', 'Requested desktop/calendar permissions', undefined, a); return requestDesktopPermissions(a) }
  }),
  desktop_status: op({ description: 'Check native desktop driver Accessibility, Screen Recording and EventKit calendar authorization (raw EKAuthorizationStatus). Separate from main-app permissions_status.', agent: true, input: none, handler: () => desktopNative({ action: 'status' }) }),
  desktop_capture: op({ description: 'Capture an authorized screen to a private local PNG. Read the returned path with your image-view tool, then act and capture again to verify. Global logical point bounds are returned. Foreground desktop capture, not background-only control.', agent: true, input: z.object({ displayId: z.string().optional() }), handler: ({ displayId }) => desktopCapture(displayId) }),
  desktop_action: op({
    description: 'Native macOS app list/focus/AX tree, click/double/right click, move, drag, Unicode type, key chord and scroll. Input moves the real cursor and affects the foreground app. Capture first and verify after. Never approve permission dialogs yourself. Browser tasks still use BrowserOS.',
    agent: true, input: action,
    handler: async (a, ctx) => { if (!['list_apps', 'ax_tree'].includes(a.action)) audit(ctx.actor, 'desktop', `Desktop ${a.action}`); return desktopNative(a) }
  }),
  app_quit: op({
    description: 'Gracefully quit an app this agent opened after finishing with it; target by visible app name or bundle id. Never force quit or close an app that was already open before the task. Reports whether it actually exited.',
    agent: true, input: z.object({ name: z.string().trim().min(1).max(255) }),
    handler: async ({ name }, ctx) => {
      const result = await desktopNative({ action: 'quit_app', app: name })
      audit(ctx.actor, 'desktop', `Requested graceful quit for app ${name}`)
      return result
    }
  }),
  calendar_list: op({ description: 'Read actual EventKit calendar ids, sourceId/sourceType, localOnly, colors and writable flags. Source labels are not verified account emails. For account identity limits and shared Google calendar setup, use calendar_connection. Local lookalikes are not shared cloud calendars. Listing is not proof of server sync.', agent: true, input: none, handler: () => desktopNative({ action: 'calendar_list' }) }),
  calendar_connection: op({
    description: 'Diagnose visible calendar sources, account identity limits and shared Google calendar connection/setup via macOS Calendar, plus the pinned cloud write target. Does not expose signed-in account emails or change accounts. Reports local-only calendars separately; local readback never proves cloud sync.',
    agent: true, input: none,
    handler: async () => connectionStatus(cfg().calendar?.writeTarget, await desktopNative({ action: 'calendar_list' }))
  }),
  calendar_bind: op({
    description: 'Pin a verified writable cloud (non-local) calendar and account by exact ids. Never accepts a local-only or read-only substitute. Only for owner-authorized calendar setup. Does not change calendar accounts or verify server sync.',
    agent: true, input: z.object({ calendarId: z.string().min(1) }),
    handler: async ({ calendarId }, ctx) => {
      const calendars: CalendarRow[] = await desktopNative({ action: 'calendar_list' })
      const c = calendars.find(c => c.id === calendarId)
      if (!c || !eligibleCalendar(c)) throw new UsageError('Only a verified writable cloud (non-local) calendar can be bound. Connect a cloud calendar account first; local calendars are not eligible.')
      const writeTarget = { calendarId: c.id, sourceId: c.sourceId }
      files.config.write({ ...cfg(), calendar: { writeTarget } })
      audit(ctx.actor, 'calendar', 'Bound cloud calendar and account identity', undefined, writeTarget)
      return connectionStatus(cfg().calendar?.writeTarget, calendars)
    }
  }),
  calendar_events: op({ description: 'Read events across aggregated calendars in a timezone-qualified ISO 8601 range (max 31 days, max 1000 events). Excludes calendars omitted from the unified Calendar aggregation.', agent: true, input: z.object({ start: iso, end: iso }), handler: async a => {
    const result = await desktopNative({ action: 'calendar_events', ...a })
    return filterCalendarAggregation(result, cfg().calendar?.excludedAggregationCalendarIds ?? [], cfg().calendar?.excludedAggregationCalendarNames ?? [])
  } }),
  calendar_view: op({
    description: 'Read the same unified live EventKit calendar snapshot used by the Jarvis Calendar tab: included sources, sorted events, exact ids, bound cloud write target and explicit truncation. Calendars excluded from the aggregation are omitted. Read-only; no second calendar database or model daemon. Max 31 days. Does not prove cloud sync.',
    agent: true,
    input: z.object({ start: iso, end: iso }).refine(a => Date.parse(a.end) > Date.parse(a.start) && Date.parse(a.end) - Date.parse(a.start) <= 31 * 86400000, 'Date range must be positive and at most 31 days'),
    handler: async a => {
      const rawSnapshot = await desktopNative({ action: 'calendar_snapshot', ...a })
      const snapshot = filterCalendarAggregation(rawSnapshot, cfg().calendar?.excludedAggregationCalendarIds ?? [], cfg().calendar?.excludedAggregationCalendarNames ?? [])
      return { ...snapshot, connection: connectionStatus(cfg().calendar?.writeTarget, rawSnapshot.calendars) }
    }
  }),
  calendar_create: op({
    description: 'Create and locally read-back verify an authorized event ONLY in the explicitly bound cloud calendar/account; optional location is supported. Refuses local-only lookalikes and unbound calendars. Local save is not proof of cloud sync. Existing events cannot be edited/deleted. Exact duplicates are reused and timed busy conflicts rejected; check calendar_events including all-day commitments first.',
    agent: true, input: z.object({ calendarId: z.string().min(1), title: z.string().min(1).max(200), start: iso, end: iso, location: z.string().trim().min(1).max(500).optional() }),
    handler: async (a, ctx) => {
      const target = assertWriteTarget(cfg().calendar?.writeTarget, a.calendarId, await desktopNative({ action: 'calendar_list' }))
      const r = await desktopNative({ action: 'calendar_create', ...a, sourceId: target.sourceId })
      audit(ctx.actor, 'calendar', 'Created or reused locally verified cloud-calendar event; server sync unverified', undefined, r)
      return { ...r, savedLocally: true, cloudSyncVerified: false }
    }
  }),
  calendar_invite: op({
    description: 'Create or reuse an exact-time event in the explicitly bound cloud calendar and add attendees through Apple Calendar scripting, which sends invitations through that calendar account. Uses the existing Calendar login; requires macOS Automation permission.',
    agent: true,
    input: z.object({
      summary: z.string().trim().min(1).max(200), start: iso, end: iso,
      attendees: z.array(z.string().email()).min(1).max(50),
    }).refine(a => Date.parse(a.end) > Date.parse(a.start) && Date.parse(a.end) - Date.parse(a.start) <= 24 * 3600_000, 'Event duration must be positive and at most 24h'),
    handler: async (a, ctx) => {
      const calendars: CalendarRow[] = await desktopNative({ action: 'calendar_list' })
      const writeTarget = cfg().calendar?.writeTarget
      if (!writeTarget) throw new UsageError('No cloud calendar write target is bound.')
      const verifiedTarget = assertWriteTarget(writeTarget, writeTarget.calendarId, calendars)
      const target = calendars.find(c => c.id === verifiedTarget.calendarId)
      if (!target) throw new UsageError('The bound cloud calendar is no longer available.')
      if (calendars.filter(c => c.title === target.title).length !== 1) throw new UsageError('Multiple calendars have the same name; Calendar scripting cannot safely select the bound calendar. Rename the duplicate calendar before inviting.')
      const events = await desktopNative({ action: 'calendar_events', start: a.start, end: a.end }) as Array<{ title?: string; start?: string; end?: string; calendarId?: string; allDay?: boolean; isFree?: boolean }>
      const exactMatch = (e: typeof events[number]) => e.title === a.summary && e.calendarId === target.id && Date.parse(e.start ?? '') === Date.parse(a.start) && Date.parse(e.end ?? '') === Date.parse(a.end)
      const overlaps = events.find(e => {
        if (exactMatch(e) || e.allDay || e.isFree || !e.start || !e.end) return false
        return Date.parse(e.start) < Date.parse(a.end) && Date.parse(e.end) > Date.parse(a.start)
      })
      if (overlaps) throw new UsageError(`Calendar conflict: “${overlaps.title ?? 'Untitled event'}” already overlaps this time.`)
      const result = await createCalendarInvite({ calendarName: target.title, summary: a.summary, start: a.start, end: a.end, attendees: a.attendees })
      audit(ctx.actor, 'calendar', 'Created/reused Apple Calendar event and added invitees; remote delivery not independently verified', undefined, { id: result.id, calendarId: target.id, attendees: a.attendees })
      return { ...result, calendarId: target.id, title: a.summary, start: a.start, end: a.end, attendees: a.attendees, invitationsRequested: true }
    }
  }),
  calendar_replace: op({
    description: 'Replace a specific event in the explicitly bound cloud calendar with the same title and time plus a location. Creates and verifies the replacement before removing the original; other timed conflicts are rejected except an exact same-title/time copy on a read-only calendar. Local save is not proof of cloud sync.',
    agent: true, input: z.object({ calendarId: z.string().min(1), eventId: z.string().min(1), title: z.string().min(1).max(200), start: iso, end: iso, location: z.string().trim().min(1).max(500) }),
    handler: async (a, ctx) => {
      const target = assertWriteTarget(cfg().calendar?.writeTarget, a.calendarId, await desktopNative({ action: 'calendar_list' }))
      const r = await desktopNative({ action: 'calendar_replace', ...a, sourceId: target.sourceId })
      audit(ctx.actor, 'calendar', 'Replaced locally verified cloud-calendar event; server sync unverified', undefined, r)
      return { ...r, savedLocally: true, cloudSyncVerified: false }
    }
  })
} satisfies Ops
