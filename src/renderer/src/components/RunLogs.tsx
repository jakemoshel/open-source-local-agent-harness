import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { RunEvent } from '@shared/types'
import { cx } from '@/lib/cx'

export const LOG_ROW_HEIGHT = 24
export const LOG_OVERSCAN = 20
export const DEFAULT_VIEWPORT_HEIGHT = 800
const PAD_Y = 8

const TYPE_COLOR: Record<string, string> = {
  error: 'text-red',
  approval: 'text-purple',
  status: 'text-accent',
  tool_call: 'text-fg',
  tool_result: 'text-fg-2',
  text: 'text-fg',
  user: 'text-amber'
}

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

export interface LogWindow {
  start: number
  end: number
  topPad: number
  bottomPad: number
}

export interface FormattedLogRow {
  time: string
  line: string
}

const rowCache = new WeakMap<RunEvent, FormattedLogRow>()

function subjectOf(input: unknown): string {
  if (!input || typeof input !== 'object') return ''
  const i = input as Record<string, unknown>
  for (const k of ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'op', 'description']) {
    if (typeof i[k] === 'string') return (i[k] as string).replace(/[\r\n]+/g, ' ')
  }
  return JSON.stringify(input).slice(0, 140)
}

function formatToolResult(raw: string): string {
  const nl1 = raw.indexOf('\n')
  if (nl1 < 0 || nl1 >= 300) return raw.slice(0, 300)
  const nl2 = raw.indexOf('\n', nl1 + 1)
  if (nl2 < 0 || nl2 >= 300) return `${raw.slice(0, nl1)} ⏎ ${raw.slice(nl1 + 1, 300)}`.slice(0, 300)
  const nl3 = raw.indexOf('\n', nl2 + 1)
  const end3 = nl3 < 0 ? 300 : Math.min(nl3, 300)
  return `${raw.slice(0, nl1)} ⏎ ${raw.slice(nl1 + 1, nl2)} ⏎ ${raw.slice(nl2 + 1, end3)}`.slice(0, 300)
}

function formatCompactText(raw: string): string {
  if (raw.length <= 600) return raw.replace(/\s+/g, ' ').slice(0, 300)
  let out = ''
  let inSpace = false
  for (let i = 0; i < raw.length && out.length < 300; i++) {
    const ch = raw.charCodeAt(i)
    const ws = ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12 || ch === 11 || ch === 160
    if (ws) {
      if (!inSpace) {
        out += ' '
        inSpace = true
      }
    } else {
      out += raw[i]
      inSpace = false
    }
  }
  return out
}

export function formatLogLine(e: RunEvent): string {
  const d = e.data
  if (e.type === 'tool_call') return `${d.name} ${subjectOf(d.input)}`
  if (e.type === 'tool_result') return formatToolResult(String(d.output ?? ''))
  if (e.type === 'text' || e.type === 'user' || e.type === 'thinking') return formatCompactText(String(d.text ?? ''))
  return JSON.stringify(d)
}

function formatClockTime(ts: number): string {
  return Number.isFinite(ts) && Math.abs(ts) <= 8.64e15 ? timeFmt.format(ts) : 'Invalid Date'
}

export function formatLogRow(e: RunEvent): FormattedLogRow {
  const cached = rowCache.get(e)
  if (cached) return cached
  const row: FormattedLogRow = {
    time: formatClockTime(e.ts),
    line: formatLogLine(e)
  }
  rowCache.set(e, row)
  return row
}

export function computeLogWindow(
  total: number,
  scrollOffset: number,
  viewportHeight: number,
  rowHeight = LOG_ROW_HEIGHT,
  overscan = LOG_OVERSCAN
): LogWindow {
  if (total <= 0) return { start: 0, end: 0, topPad: 0, bottomPad: 0 }
  const height = Math.max(rowHeight, viewportHeight)
  const visibleStart = Math.max(0, Math.floor(scrollOffset / rowHeight))
  const visibleEnd = Math.min(total, Math.ceil((scrollOffset + height) / rowHeight))
  const start = Math.max(0, Math.min(total, visibleStart - overscan))
  const end = Math.max(start, Math.min(total, visibleEnd + overscan))
  return {
    start,
    end,
    topPad: start * rowHeight,
    bottomPad: (total - end) * rowHeight
  }
}

function findScrollParent(el: HTMLElement | null): HTMLElement | null {
  let node = el?.parentElement ?? null
  while (node) {
    const oy = getComputedStyle(node).overflowY
    if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') return node
    node = node.parentElement
  }
  return null
}

/**
 * Virtualized Logs view for RunDetail.
 * Uses flow spacers instead of absolute positioning so rows stay in document order
 * for text selection/copy and cannot overlap even under custom zoom/font scaling.
 * Note: browser Find-in-Page (Cmd/Ctrl+F) only searches currently mounted rows.
 */
export const Logs = memo(function Logs({ events, version: _version }: { events: RunEvent[]; version?: number }) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [viewport, setViewport] = useState(() => ({
    offset: 0,
    height: typeof window !== 'undefined' ? window.innerHeight || DEFAULT_VIEWPORT_HEIGHT : DEFAULT_VIEWPORT_HEIGHT
  }))

  useIsomorphicLayoutEffect(() => {
    const container = containerRef.current
    if (!container) return
    const scroller = findScrollParent(container)

    const measure = () => {
      const containerTop = container.getBoundingClientRect().top
      const scrollerTop = scroller ? scroller.getBoundingClientRect().top : 0
      const height = scroller ? scroller.clientHeight || window.innerHeight || DEFAULT_VIEWPORT_HEIGHT : window.innerHeight || DEFAULT_VIEWPORT_HEIGHT
      const offset = scrollerTop - containerTop - PAD_Y
      setViewport((prev) => {
        // Quantize offset to whole rows so sub-row scroll deltas skip React re-renders.
        const prevRow = Math.floor(prev.offset / LOG_ROW_HEIGHT)
        const nextRow = Math.floor(offset / LOG_ROW_HEIGHT)
        if (prevRow === nextRow && Math.abs(prev.height - height) < LOG_ROW_HEIGHT) return prev
        return { offset, height }
      })
    }

    measure()

    let raf = 0
    const onScroll = () => {
      if (raf) return
      raf = requestAnimationFrame(() => {
        raf = 0
        measure()
      })
    }

    const target: EventTarget = scroller ?? window
    target.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', onScroll, { passive: true })

    let ro: ResizeObserver | null = null
    if (scroller && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(onScroll)
      ro.observe(scroller)
    }

    return () => {
      if (raf) cancelAnimationFrame(raf)
      target.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', onScroll)
      ro?.disconnect()
    }
  }, [])

  const win = computeLogWindow(events.length, viewport.offset, viewport.height)
  const visible = events.slice(win.start, win.end)

  return (
    <div ref={containerRef} className="selectable overflow-x-auto rounded-md bg-bg py-2 font-mono text-[12.5px] leading-6">
      {win.topPad > 0 && <div aria-hidden="true" className="select-none" style={{ height: win.topPad }} />}
      {visible.map((e) => {
        const { time, line } = formatLogRow(e)
        return (
          <div key={e.seq} data-log-row="" className="flex h-6 gap-4 px-4 hover:bg-bg-2">
            <span className="w-16 shrink-0 whitespace-nowrap text-fg-3">{time}</span>
            <span className={cx('w-24 shrink-0 whitespace-nowrap', TYPE_COLOR[e.type] ?? 'text-fg-2')}>{e.type}</span>
            <span className="min-w-0 flex-1 truncate">{line}</span>
          </div>
        )
      })}
      {win.bottomPad > 0 && <div aria-hidden="true" className="select-none" style={{ height: win.bottomPad }} />}
    </div>
  )
})
