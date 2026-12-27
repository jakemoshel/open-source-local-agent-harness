import { useEffect, useLayoutEffect, useState, type RefObject } from 'react'

export const DEFAULT_VIEWPORT_HEIGHT = 800

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

export interface VirtualWindow {
  start: number
  end: number
  topPad: number
  bottomPad: number
}

/**
 * Pure window calculation for fixed-height flow-spacer virtualization.
 * Guarantees topPad + (end - start) * rowHeight + bottomPad === total * rowHeight.
 */
export function computeVirtualWindow(
  total: number,
  scrollOffset: number,
  viewportHeight: number,
  rowHeight: number,
  overscan = 10
): VirtualWindow {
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

export function findScrollParent(el: HTMLElement | null): HTMLElement | null {
  let node = el?.parentElement ?? null
  while (node) {
    const oy = getComputedStyle(node).overflowY
    if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') return node
    node = node.parentElement
  }
  return null
}

export interface UseVirtualWindowOptions {
  rowHeight: number
  overscan?: number
  padTop?: number
  /** True when containerRef itself is the scroll container (e.g. a sidebar with overflow-y-auto). */
  selfScroll?: boolean
  defaultViewportHeight?: number
}

/**
 * Tracks scroll offset and viewport height for a flow-spacer virtualized list.
 * Quantizes offset to whole rows so sub-row scroll deltas skip React re-renders.
 * Note: browser Find-in-Page (Cmd/Ctrl+F) only searches currently mounted rows.
 */
export function useVirtualWindow(
  containerRef: RefObject<HTMLElement | null>,
  total: number,
  opts: UseVirtualWindowOptions
): VirtualWindow {
  const { rowHeight, overscan = 10, padTop = 0, selfScroll = false, defaultViewportHeight = DEFAULT_VIEWPORT_HEIGHT } = opts
  const [viewport, setViewport] = useState(() => ({
    offset: 0,
    height: typeof window !== 'undefined' ? window.innerHeight || defaultViewportHeight : defaultViewportHeight
  }))

  useIsomorphicLayoutEffect(() => {
    const container = containerRef.current
    if (!container) return
    const scroller = selfScroll ? container : findScrollParent(container)

    const measure = () => {
      let height: number
      let offset: number
      if (selfScroll) {
        height = container.clientHeight || defaultViewportHeight
        offset = container.scrollTop - padTop
      } else {
        const containerTop = container.getBoundingClientRect().top
        const scrollerTop = scroller ? scroller.getBoundingClientRect().top : 0
        height = scroller ? scroller.clientHeight || window.innerHeight || defaultViewportHeight : window.innerHeight || defaultViewportHeight
        offset = scrollerTop - containerTop - padTop
      }
      setViewport((prev) => {
        const prevRow = Math.floor(prev.offset / rowHeight)
        const nextRow = Math.floor(offset / rowHeight)
        if (prevRow === nextRow && Math.abs(prev.height - height) < rowHeight) return prev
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
  }, [containerRef, rowHeight, padTop, selfScroll, defaultViewportHeight])

  return computeVirtualWindow(total, viewport.offset, viewport.height, rowHeight, overscan)
}

/** Scroll a self-scrolling virtualized container so row `index` is visible. */
export function scrollVirtualRowIntoView(
  container: HTMLElement | null,
  index: number,
  rowHeight: number,
  padTop = 0
): void {
  if (!container || index < 0) return
  const rowTop = padTop + index * rowHeight
  const rowBottom = rowTop + rowHeight
  const viewTop = container.scrollTop
  const viewBottom = viewTop + container.clientHeight
  if (rowTop < viewTop) {
    container.scrollTop = rowTop
  } else if (rowBottom > viewBottom) {
    container.scrollTop = Math.max(0, rowBottom - container.clientHeight)
  }
}
