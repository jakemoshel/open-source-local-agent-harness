import { memo, useCallback, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { CalendarClock, Pencil, Play, Plus, Trash2 } from 'lucide-react'
import type { HarnessConfig, Run, Schedule } from '@shared/types'
import { call, useOp } from '@/lib/api'
import { ago, cronText, shortDateTime, until } from '@/lib/format'
import { cx } from '@/lib/cx'
import { useVirtualWindow } from '@/lib/virtual-list'
import { ProviderLabel } from '@/components/NewRun'
import { EffortSelect, ModelSelect, effortLabel } from '@/components/ModelPicker'
import { Badge, Button, Card, Empty, ErrorNote, Field, Input, Modal, PageHeader, Select, Switch, Textarea } from '@/components/ui'
import { useAction } from '@/components/toast'

export const SCHEDULE_ROW_HEIGHT = 64

export type ScheduleRowData = Schedule & { next: number[]; lastFiredAt: number | null; cronError: string | null }

/** Only refetch schedules on config changes, bulk/null run updates, or schedule-triggered runs. */
export function shouldRefreshSchedules(channel: string, payload: unknown): boolean {
  if (channel !== 'run:update') return true
  if (!payload || typeof payload !== 'object') return true
  return (payload as Partial<Run>).trigger === 'schedule'
}

const PRESETS = [
  { label: 'Every weekday at 8:00', cron: '0 8 * * 1-5' },
  { label: 'Every day at 9:00', cron: '0 9 * * *' },
  { label: 'Every hour', cron: '0 * * * *' },
  { label: 'Every 15 minutes', cron: '*/15 * * * *' },
  { label: 'Mondays at 9:00', cron: '0 9 * * 1' }
]

function Editor({ value, onClose }: { value: Partial<Schedule> | null; onClose: () => void }) {
  const [s, setS] = useState<Partial<Schedule>>(value ?? {})
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const set = (patch: Partial<Schedule>) => setS((x) => ({ ...x, ...patch }))
  const { data: config } = useOp<HarnessConfig>('config_get', {}, { refreshOn: ['config:changed'] })
  const agent = s.provider ?? config?.defaultProvider ?? 'claude'
  if (!value) return null
  const save = async () => {
    setBusy(true)
    setError(null)
    try {
      // null resets a field to the default; an omitted field would keep the saved value.
      await call('schedules_upsert', {
        ...s,
        // A fired one-off is paused; giving it a new time re-arms it.
        ...(s.runAt && s.runAt !== value.runAt ? { enabled: true } : {}),
        provider: s.provider ?? null, model: s.model ?? null, effort: s.effort ?? null,
        timezone: s.timezone ?? null, cwd: s.cwd ?? null, deliver: s.deliver?.target ? s.deliver : null
      })
      onClose()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={value.id ? 'Edit schedule' : 'New schedule'}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy} onClick={save} disabled={!s.name || (!s.cron && !s.runAt) || (!s.prompt && !s.op)}>
            Save
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={error} />
        <div className="grid grid-cols-2 gap-3">
          <Field label="Name">
            <Input value={s.name ?? ''} onChange={(e) => set({ name: e.target.value })} placeholder="Morning brief" />
          </Field>
          {s.runAt !== undefined ? (
            <Field label="Run once at" hint="ISO 8601 time with offset; a new time re-arms a fired reminder">
              <Input mono value={s.runAt} onChange={(e) => set({ runAt: e.target.value })} placeholder="2026-10-10T17:00:00-04:00" />
            </Field>
          ) : (
          <Field label="Schedule (cron, local time)" hint={s.cron ? cronText(s.cron) : 'minute hour day month weekday'}>
            <div className="flex gap-2">
              <Input mono value={s.cron ?? ''} onChange={(e) => set({ cron: e.target.value })} placeholder="0 8 * * 1-5" />
              <Select value="" onChange={(e) => e.target.value && set({ cron: e.target.value })} className="w-28">
                <option value="">Presets</option>
                {PRESETS.map((p) => (
                  <option key={p.cron} value={p.cron}>
                    {p.label}
                  </option>
                ))}
              </Select>
            </div>
          </Field>
          )}
        </div>
        {s.op ? (
          <div className="rounded-md border border-line bg-bg-2 px-3 py-2.5 text-[13px] text-fg-2">
            Runs the harness operation <code className="font-mono text-fg">{s.op}</code> directly — no model call, no tokens.
          </div>
        ) : (
          <Field label="Prompt">
            <Textarea rows={6} value={s.prompt ?? ''} onChange={(e) => set({ prompt: e.target.value })} placeholder="What should the agent do each time?" />
          </Field>
        )}
        <Field label="Timezone" hint="Blank = default">
          <Input mono value={s.timezone ?? ''} onChange={(e) => set({ timezone: e.target.value || undefined })} placeholder="America/New_York" />
        </Field>
        {!s.op && (
          <div className="grid grid-cols-3 gap-3">
            <Field label="Agent">
              <Select value={s.provider ?? ''} onChange={(e) => set({ provider: (e.target.value || undefined) as Schedule['provider'], model: undefined, effort: undefined })} className="w-full">
                <option value="">Default ({config?.defaultProvider === 'codex' ? 'Codex' : 'Claude Code'})</option>
                <option value="claude">Claude Code</option>
                <option value="codex">Codex</option>
              </Select>
            </Field>
            <Field label="Model">
              <ModelSelect provider={agent} value={s.model ?? ''} onChange={(v) => set({ model: v || undefined })} defaultLabel="Default (Settings)" />
            </Field>
            <Field label="Thinking">
              <EffortSelect provider={agent} model={s.model ?? ''} value={s.effort ?? ''} onChange={(v) => set({ effort: (v || undefined) as Schedule['effort'] })} defaultLabel="Default (Settings)" />
            </Field>
          </div>
        )}
        <Field label="Working directory">
          <Input mono value={s.cwd ?? ''} onChange={(e) => set({ cwd: e.target.value || undefined })} placeholder="~" />
        </Field>
        <div className="grid grid-cols-[140px_1fr] gap-3">
          <Field label="Deliver result to">
            <Select
              value={s.deliver?.gateway ?? ''}
              onChange={(e) => set({ deliver: e.target.value ? { gateway: e.target.value as 'slack' | 'imessage', target: s.deliver?.target ?? '' } : undefined })}
              className="w-full"
            >
              <option value="">Nowhere</option>
              <option value="slack">Slack</option>
              <option value="imessage">iMessage</option>
            </Select>
          </Field>
          <Field label="Target" hint={s.deliver?.gateway === 'slack' ? 'Channel ID, optionally CHANNEL:THREAD_TS' : s.deliver?.gateway === 'imessage' ? 'Phone, email or chat GUID' : undefined}>
            <Input mono disabled={!s.deliver} value={s.deliver?.target ?? ''} onChange={(e) => set({ deliver: { gateway: s.deliver!.gateway, target: e.target.value } })} />
          </Field>
        </div>
        <label className="flex items-center gap-3 text-[13px]">
          <Switch checked={!!s.persistentConversation} onChange={(v) => set({ persistentConversation: v })} />
          Keep one continuing conversation across runs (the agent remembers earlier runs of this schedule)
        </label>
      </div>
    </Modal>
  )
}

const ScheduleRow = memo(function ScheduleRow({
  schedule: s,
  bordered,
  onToggle,
  onRunNow,
  onEdit,
  onDelete
}: {
  schedule: ScheduleRowData
  bordered: boolean
  onToggle: (s: ScheduleRowData, enabled: boolean) => void
  onRunNow: (id: string) => void
  onEdit: (s: ScheduleRowData) => void
  onDelete: (s: ScheduleRowData) => void
}) {
  return (
    <div
      role="listitem"
      data-schedule-row=""
      className={cx(
        'grid h-16 grid-cols-[minmax(0,1fr)_200px_140px_auto] items-center gap-4 px-4 py-3',
        bordered && 'border-t border-line'
      )}
    >
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <span className="truncate text-sm font-medium">{s.name}</span>
          {s.source === 'hermes' && <Badge>from Hermes</Badge>}
          {s.op && <Badge tone="green">no model</Badge>}
          {s.deliver && <Badge tone="blue">→ {s.deliver.gateway}</Badge>}
        </div>
        <div className="mt-0.5 truncate text-xs text-fg-3">{s.op ? `harness op ${s.op}` : s.prompt}</div>
      </div>
      <div className="min-w-0 text-[13px]">
        <div className="truncate">{s.runAt ? 'Once' : cronText(s.cron)}</div>
        <div className="truncate font-mono text-xs text-fg-3">
          {s.cronError ? (
            <span className="text-red">{s.cronError}</span>
          ) : (
            `${s.runAt ? shortDateTime(s.runAt) : s.cron}${s.timezone ? ` · ${s.timezone.split('/').pop()?.replace('_', ' ')}` : ''}`
          )}
        </div>
      </div>
      <div className="min-w-0 text-[13px] text-fg-2">
        <div className="truncate">{s.enabled ? `Next ${until(s.next[0])}` : 'Paused'}</div>
        <div className="truncate text-xs text-fg-3">
          {s.provider ? <ProviderLabel id={s.provider} /> : 'Default agent'}{s.model ? ` · ${s.model}` : ''}{s.effort ? ` · ${effortLabel(s.effort)}` : ''} · last {ago(s.lastFiredAt)}
        </div>
      </div>
      <div className="flex items-center gap-1">
        <Switch checked={s.enabled} onChange={(v) => onToggle(s, v)} />
        <Button variant="ghost" size="sm" title="Run now" onClick={() => onRunNow(s.id)}>
          <Play className="size-3.5" />
        </Button>
        <Button variant="ghost" size="sm" title="Edit" onClick={() => onEdit(s)}>
          <Pencil className="size-3.5" />
        </Button>
        <Button variant="ghost" size="sm" title="Delete" onClick={() => onDelete(s)}>
          <Trash2 className="size-3.5" />
        </Button>
      </div>
    </div>
  )
})

/**
 * Virtualized Schedules list using flow spacers.
 * Note: browser Find-in-Page (Cmd/Ctrl+F) only searches currently mounted rows.
 */
export const SchedulesList = memo(function SchedulesList({
  rows,
  onToggle,
  onRunNow,
  onEdit,
  onDelete
}: {
  rows: ScheduleRowData[]
  onToggle: (s: ScheduleRowData, enabled: boolean) => void
  onRunNow: (id: string) => void
  onEdit: (s: ScheduleRowData) => void
  onDelete: (s: ScheduleRowData) => void
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const win = useVirtualWindow(containerRef, rows.length, {
    rowHeight: SCHEDULE_ROW_HEIGHT,
    overscan: 10
  })
  const visible = rows.slice(win.start, win.end)

  return (
    <div ref={containerRef} role="list">
      {win.topPad > 0 && <div aria-hidden="true" className="select-none" style={{ height: win.topPad }} />}
      {visible.map((s, idx) => (
        <ScheduleRow
          key={s.id}
          schedule={s}
          bordered={win.start + idx > 0}
          onToggle={onToggle}
          onRunNow={onRunNow}
          onEdit={onEdit}
          onDelete={onDelete}
        />
      ))}
      {win.bottomPad > 0 && <div aria-hidden="true" className="select-none" style={{ height: win.bottomPad }} />}
    </div>
  )
})

export function Schedules() {
  const { data } = useOp<ScheduleRowData[]>('schedules_list', {}, {
    refreshOn: ['config:changed', 'run:update'],
    throttleMs: 800,
    refreshWhen: shouldRefreshSchedules
  })
  const [editing, setEditing] = useState<Partial<Schedule> | null>(null)
  const act = useAction()

  const handleToggle = useCallback(
    (s: ScheduleRowData, v: boolean) => {
      void act(() => call('schedules_upsert', { ...s, enabled: v }), v ? 'Schedule enabled' : 'Schedule paused')
    },
    [act]
  )
  const handleRunNow = useCallback(
    (id: string) => {
      void act(() => call('schedules_run_now', { id }), 'Started')
    },
    [act]
  )
  const handleEdit = useCallback((s: ScheduleRowData) => setEditing(s), [])
  const handleDelete = useCallback(
    (s: ScheduleRowData) => {
      if (confirm(`Delete "${s.name}"?`)) void act(() => call('schedules_delete', { id: s.id }), 'Deleted')
    },
    [act]
  )

  return (
    <>
      <PageHeader
        title="Schedules"
        description="Recurring runs."
        actions={
          <Button variant="primary" icon={<Plus className="size-3.5" />} onClick={() => setEditing({ enabled: true })}>
            New schedule
          </Button>
        }
      />
      <Card>
        {data?.length ? (
          <SchedulesList
            rows={data}
            onToggle={handleToggle}
            onRunNow={handleRunNow}
            onEdit={handleEdit}
            onDelete={handleDelete}
          />
        ) : (
          <Empty
            icon={<CalendarClock className="size-4" />}
            title="No schedules"
            description={
              <>
                Create one here, ask an agent to set one up, or <Link to="/import" className="text-accent">import your Hermes cron jobs</Link>.
              </>
            }
          />
        )}
      </Card>
      {editing && <Editor key={editing.id ?? 'new'} value={editing} onClose={() => setEditing(null)} />}
    </>
  )
}
