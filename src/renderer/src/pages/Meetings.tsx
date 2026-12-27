import { useEffect, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { Download, FolderOpen } from 'lucide-react'
import { call, ea, useOp } from '@/lib/api'
import { shortPath } from '@/lib/format'
import { Button, Empty, ErrorNote, Input, Modal, PageHeader } from '@/components/ui'
import { useAction } from '@/components/toast'

type Meeting = { id: string; title: string; date: string; attendees: string[]; source: string; transcriptStatus: string }
type MeetingDetail = Meeting & { summary: string; transcript: string }
const PAGE_SIZE = 50

export function Meetings() {
  const [params, setParams] = useSearchParams()
  const query = params.get('q') ?? ''
  const rawPage = Number(params.get('page') ?? '0')
  const page = Number.isSafeInteger(rawPage) && rawPage >= 0 ? rawPage : 0
  const [search, setSearch] = useState(query)
  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(query.trim()), 300)
    return () => window.clearTimeout(timer)
  }, [query])
  const { data: status } = useOp<{ path: string; count: number; syncEnabled: boolean }>('meetings_status', {}, { refreshOn: ['audit:new'] })
  const { data, loading, error, reload } = useOp<Meeting[]>('meetings_list', { query: search, limit: PAGE_SIZE + 1, offset: page * PAGE_SIZE }, { refreshOn: ['audit:new'] })
  const [selected, setSelected] = useState<MeetingDetail | null>(null)
  const [opening, setOpening] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const act = useAction()
  const navigate = useNavigate()
  const waiting = loading || search !== query.trim()
  const go = (next: number) => setParams({ ...(query ? { q: query } : {}), ...(next ? { page: String(next) } : {}) })
  const sync = async () => {
    setSyncing(true)
    const started = await act(() => call<{ runId: string }>('meetings_sync_now'))
    setSyncing(false)
    if (started) navigate(`/runs/${started.runId}`)
  }
  const open = async (meeting: Meeting) => {
    setOpening(true)
    await act(async () => setSelected(await call<MeetingDetail>('meetings_read', { id: meeting.id })))
    setOpening(false)
  }
  return <>
    <PageHeader title="Meetings" description={status ? `${status.count.toLocaleString()} archived on this Mac · ${shortPath(status.path)}` : 'Your local meeting archive.'}
      actions={<div className="flex gap-2">
        <Button loading={syncing} onClick={sync}><Download className="size-3.5" /> Sync Granola</Button>
        {status && <Button onClick={() => act(() => ea.open(status.path))}><FolderOpen className="size-3.5" /> Open folder</Button>}
      </div>} />
    <label className="mb-2 block text-sm font-medium" htmlFor="meeting-search">Search meetings</label>
    <Input id="meeting-search" type="search" value={query} onChange={(e) => setParams(e.target.value ? { q: e.target.value } : {}, { replace: true })} placeholder="Title, date, attendee, notes or transcript" />
    <div className="mt-4"><ErrorNote error={error} />{error && <Button onClick={reload}>Try again</Button>}</div>
    {waiting ? <div role="status" className="py-8 text-sm text-fg-3">Searching meetings…</div> : data?.length ? <div aria-busy={opening}>
      {data.slice(0, PAGE_SIZE).map((meeting) => <button key={meeting.id} disabled={opening} onClick={() => open(meeting)} className="flex min-h-14 w-full items-center gap-4 border-b border-line py-3 text-left hover:bg-bg-2 disabled:opacity-50">
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium" title={meeting.title}>{meeting.title}</div>
          <div className="mt-1 text-xs text-fg-3">{meeting.date.slice(0, 10)}{meeting.attendees.length ? ` · ${meeting.attendees.join(', ')}` : ''}</div>
        </div>
        <span className="shrink-0 text-xs text-fg-3">{meeting.transcriptStatus === 'available' ? 'Notes + transcript' : 'Notes only'}</span>
      </button>)}
    </div> : !error && <Empty title={query ? 'No meetings match' : 'No archived meetings'} description={query ? `No results for “${query}”. Try another name, date or phrase.` : 'Sync Granola to add meetings to the local archive.'} action={query ? <Button onClick={() => setParams({})}>Clear search</Button> : <Button loading={syncing} onClick={sync}>Sync Granola</Button>} />}
    {(page > 0 || (data?.length ?? 0) > PAGE_SIZE) && <div className="mt-4 flex items-center justify-between">
      <Button disabled={page === 0 || waiting} onClick={() => go(page - 1)}>Previous</Button>
      <span className="text-xs text-fg-3">Page {page + 1}</span>
      <Button disabled={(data?.length ?? 0) <= PAGE_SIZE || waiting} onClick={() => go(page + 1)}>Next</Button>
    </div>}
    {opening && <div role="status" className="mt-3 text-sm text-fg-3">Opening meeting…</div>}
    <Modal open={!!selected} onClose={() => setSelected(null)} title={selected?.title ?? ''} wide>
      {selected && <div className="space-y-4">
        <div className="text-xs text-fg-3">{selected.date} · {selected.attendees.join(', ') || 'No attendees listed'}</div>
        <div><h2 className="mb-1 text-sm font-medium">Notes</h2><pre className="selectable max-h-[35vh] overflow-auto whitespace-pre-wrap rounded-md bg-bg-2 p-3 text-sm">{selected.summary}</pre></div>
        {selected.transcriptStatus === 'available' && <div><h2 className="mb-1 text-sm font-medium">Transcript</h2><pre className="selectable max-h-[35vh] overflow-auto whitespace-pre-wrap rounded-md bg-bg-2 p-3 text-sm">{selected.transcript}</pre></div>}
      </div>}
    </Modal>
  </>
}
