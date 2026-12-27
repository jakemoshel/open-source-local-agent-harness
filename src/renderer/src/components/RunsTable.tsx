import { memo, useCallback, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { Archive, Bot, Calendar, Gauge, Hash, MessageSquare, MonitorSmartphone } from 'lucide-react'
import type { Run, RunTrigger } from '@shared/types'
import { ago, duration, shortPath, tokens } from '@/lib/format'
import { cx } from '@/lib/cx'
import { useVirtualWindow } from '@/lib/virtual-list'
import { ClaudeMark, CodexMark } from './NewRun'
import { Status } from './ui'

export const RUN_ROW_HEIGHT = 64

const triggerIcon: Record<RunTrigger, React.ReactNode> = {
  ui: <MonitorSmartphone className="size-3.5" />,
  schedule: <Calendar className="size-3.5" />,
  slack: <Hash className="size-3.5" />,
  imessage: <MessageSquare className="size-3.5" />,
  agent: <Bot className="size-3.5" />,
  mcp: <Bot className="size-3.5" />,
  imported: <Archive className="size-3.5" />,
  bench: <Gauge className="size-3.5" />,
  webhook: <Hash className="size-3.5" />
}

const triggerLabel: Record<RunTrigger, string> = { ui: 'App', schedule: 'Schedule', slack: 'Slack', imessage: 'iMessage', agent: 'Agent', imported: 'Hermes', bench: 'Benchmark', webhook: 'Webhook', mcp: 'Agent via MCP' }

export function TriggerLabel({ trigger }: { trigger: RunTrigger }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-fg-2">
      {triggerIcon[trigger]}
      {triggerLabel[trigger]}
    </span>
  )
}

export const RunRow = memo(function RunRow({
  run: r,
  compact,
  bordered,
  onOpen
}: {
  run: Run
  compact?: boolean
  bordered: boolean
  onOpen: (id: string) => void
}) {
  return (
    <div
      role="listitem"
      tabIndex={0}
      data-run-row=""
      data-compact={compact}
      onClick={() => onOpen(r.id)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onOpen(r.id)
        }
      }}
      className={cx(
        'grid h-16 cursor-default grid-cols-[minmax(0,1fr)_130px_110px_90px] items-center gap-4 px-4 py-3 text-[13px] outline-none hover:bg-bg-2 focus-visible:bg-bg-2 data-[compact=true]:grid-cols-[minmax(0,1fr)_120px_90px]',
        bordered && 'border-t border-line'
      )}
    >
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          {r.trigger === 'imported' ? null : r.provider === 'claude' ? <ClaudeMark /> : <CodexMark />}
          <span className="truncate text-sm font-medium">{r.title}</span>
        </div>
        <div className="mt-0.5 flex items-center gap-3 text-xs text-fg-3">
          <TriggerLabel trigger={r.trigger} />
          {!compact && <span className="truncate font-mono">{shortPath(r.cwd)}</span>}
          {!compact && r.model && <span className="font-mono">{r.model}</span>}
        </div>
      </div>
      <Status status={r.status} />
      {!compact && (
        <div className="text-fg-2">
          <div>{duration(r.startedAt, r.finishedAt)}</div>
          <div className="text-xs text-fg-3">{tokens(r.usage ? r.usage.inputTokens + r.usage.outputTokens : 0)} tok</div>
        </div>
      )}
      <div className="text-right text-fg-2">{ago(r.createdAt)}</div>
    </div>
  )
})

/**
 * Virtualized RunsTable using flow spacers.
 * Note: browser Find-in-Page (Cmd/Ctrl+F) only searches currently mounted rows.
 */
export function RunsTable({ runs, compact }: { runs: Run[]; compact?: boolean }) {
  const navigate = useNavigate()
  const containerRef = useRef<HTMLDivElement>(null)
  const win = useVirtualWindow(containerRef, runs.length, {
    rowHeight: RUN_ROW_HEIGHT,
    overscan: 12
  })
  const handleOpen = useCallback((id: string) => navigate(`/runs/${id}`), [navigate])
  const visible = runs.slice(win.start, win.end)

  return (
    <div ref={containerRef} role="list">
      {win.topPad > 0 && <div aria-hidden="true" className="select-none" style={{ height: win.topPad }} />}
      {visible.map((r, idx) => (
        <RunRow key={r.id} run={r} compact={compact} bordered={win.start + idx > 0} onOpen={handleOpen} />
      ))}
      {win.bottomPad > 0 && <div aria-hidden="true" className="select-none" style={{ height: win.bottomPad }} />}
    </div>
  )
}
