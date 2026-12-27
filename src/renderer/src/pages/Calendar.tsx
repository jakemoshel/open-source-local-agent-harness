import { useEffect, useState } from 'react'
import { calendarColor, dateFromKey, eventsForDay, localDateKey, shiftDate, weekRange, type CalendarView } from '@shared/calendar'
import { useOp } from '@/lib/api'
import { Button, Card, ErrorNote, PageHeader } from '@/components/ui'

const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
const dayLabel = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'short', day: 'numeric' })

export function Calendar() {
  const [day, setDay] = useState(() => localDateKey(new Date()))
  const [hidden, setHidden] = useState<Set<string>>(() => new Set())
  const range = weekRange(day)
  const { data, error, loading, reload } = useOp<CalendarView>('calendar_view', range, { refreshOn: ['config:changed'] })
  useEffect(() => {
    const refresh = () => void reload()
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [reload])
  // Do not show yesterday's data under a new date or claim a failed refresh is current.
  const snapshot = data?.start === range.start && data.end === range.end && !error ? data : null
  const visible = snapshot?.events.filter(e => !hidden.has(e.calendarId)) ?? []
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const toggle = (id: string) => setHidden(previous => {
    const next = new Set(previous)
    if (next.has(id)) next.delete(id); else next.add(id)
    return next
  })
  return <div className="space-y-5 p-6">
    <PageHeader title="Calendar" description={`Live Apple Calendar sources · ${zone} · writes restricted to red`} actions={<Button disabled={loading} onClick={() => void reload()}>Refresh</Button>} />
    <div className="flex flex-wrap items-center gap-2">
      <Button onClick={() => setDay(shiftDate(day, -7))}>Previous</Button>
      <Button onClick={() => setDay(localDateKey(new Date()))}>Today</Button>
      <Button onClick={() => setDay(shiftDate(day, 7))}>Next</Button>
      <input aria-label="First calendar day" type="date" value={day} className="rounded border border-line bg-bg px-3 py-1.5 text-sm" onChange={e => {
        try { dateFromKey(e.target.value); setDay(e.target.value) } catch { /* Clearing an input must not crash the view. */ }
      }} />
    </div>
    <ErrorNote error={error} />
    {loading && <p role="status" className="text-sm text-fg-2">Loading calendars…</p>}
    {snapshot && <>
      <Card className="space-y-3 p-4">
        <p className="text-sm text-fg-2">Read all connected sources. {snapshot.connection.state === 'cloud-bound' ? 'Cloud calendar write target bound.' : 'Cloud write target unavailable. No fallback writes.'} Local readback is not proof of cloud sync.</p>
        <div className="flex flex-wrap gap-3">
          {snapshot.calendars.map(c => <label key={c.id} className="flex items-center gap-2 text-sm" title={`${c.source} · ${c.sourceType} · ${c.id}`}>
            <input type="checkbox" checked={!hidden.has(c.id)} onChange={() => toggle(c.id)} />
            <span className="size-2.5 rounded-full" style={{ backgroundColor: calendarColor(c.color) }} />
            {c.title} <span className="text-xs text-fg-3">{c.source}{c.localOnly ? ' · local only' : ''}{c.id === snapshot.connection.writeTarget?.calendarId ? ' · write target' : ' · read only in Jarvis'}</span>
          </label>)}
        </div>
        <p className="text-xs text-fg-3">Read at {new Date(snapshot.fetchedAt).toLocaleTimeString()}. Missing calendars must be connected in Apple Calendar; an empty day does not prove availability.</p>
      </Card>
      {snapshot.truncated && <p role="alert" className="text-sm text-red">More than 1,000 events. This view is incomplete; use a narrower range through calendar_view before planning.</p>}
      <div className="grid gap-3 lg:grid-cols-2">
        {Array.from({ length: 7 }, (_, i) => shiftDate(day, i)).map(key => {
          const events = eventsForDay(visible, key)
          return <Card key={key} className="p-4">
            <h2 className="mb-3 text-sm font-semibold">{dayLabel.format(dateFromKey(key))}</h2>
            {!events.length && <p className="text-sm text-fg-3">No visible events</p>}
            <ul className="space-y-2">{events.map(e => {
              const c = snapshot.calendars.find(c => c.id === e.calendarId)
              return <li key={`${e.calendarId}:${e.id}:${e.start}`} className="border-l-2 pl-3 text-sm" style={{ borderColor: calendarColor(c?.color ?? []) }}>
                <p className="font-medium break-words">{e.title || '(untitled)'}</p>
                <p className="text-fg-2">{e.allDay ? 'All day' : `${localDateKey(new Date(e.start)) !== key ? dayLabel.format(new Date(e.start)) + ' ' : ''}${time.format(new Date(e.start))} → ${localDateKey(new Date(e.end)) !== key ? dayLabel.format(new Date(e.end)) + ' ' : ''}${time.format(new Date(e.end))}`} · {e.calendar}</p>
              </li>
            })}</ul>
          </Card>
        })}
      </div>
    </>}
  </div>
}
