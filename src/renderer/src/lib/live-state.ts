import type { ConversationSummary, Run, RunStatus } from '@shared/types'

/**
 * Patch a status-filtered run list (e.g. Shell's active running runs) in memory from a run:update payload.
 * Returns the exact same array reference when nothing observable changed, avoiding unnecessary React re-renders.
 */
export function patchRunsByStatus(current: Run[] | null, run: Run, status: RunStatus, limit = 50): Run[] | null {
  if (!current) return null
  const idx = current.findIndex((r) => r.id === run.id)
  if (run.status === status) {
    if (idx >= 0) {
      const prev = current[idx]
      if (prev.status === run.status && prev.title === run.title && prev.startedAt === run.startedAt && prev.provider === run.provider) {
        return current
      }
      const next = current.slice()
      next[idx] = run
      return next
    }
    return [run, ...current].sort((a, b) => b.createdAt - a.createdAt).slice(0, limit)
  }
  if (idx >= 0) return current.filter((r) => r.id !== run.id)
  return current
}

/**
 * Patch Chat Sidebar's ConversationSummary[] list in memory from a run:update payload.
 * Mirrors listConversations() SQL semantics in src/main/db.ts:
 * - title/source come from the earliest run in the conversation (MIN createdAt)
 * - provider/lastStatus/updatedAt come from the latest run in the conversation (MAX createdAt)
 * - ordered by updatedAt DESC, capped at `limit`.
 */
export function patchConversationSummaries(
  current: ConversationSummary[] | null,
  run: Run,
  limit = 300
): ConversationSummary[] | null {
  if (!current || !run.conversationKey) return current
  const idx = current.findIndex((c) => c.key === run.conversationKey)

  if (idx >= 0) {
    const prev = current[idx]
    let nextItem: ConversationSummary | null = null

    if (run.createdAt > prev.updatedAt) {
      nextItem = {
        ...prev,
        provider: run.provider,
        lastStatus: run.status,
        updatedAt: run.createdAt,
        turns: prev.turns + 1
      }
    } else if (run.createdAt === prev.updatedAt) {
      const nextTitle = prev.turns === 1 ? run.title : prev.title
      if (prev.provider === run.provider && prev.lastStatus === run.status && prev.title === nextTitle) {
        return current
      }
      nextItem = {
        ...prev,
        title: nextTitle,
        provider: run.provider,
        lastStatus: run.status
      }
    } else if (run.createdAt === prev.startedAt && run.title !== prev.title) {
      nextItem = { ...prev, title: run.title }
    } else {
      return current
    }

    const next = current.slice()
    next[idx] = nextItem
    if (nextItem.updatedAt !== prev.updatedAt) {
      next.sort((a, b) => b.updatedAt - a.updatedAt)
    }
    return next
  }

  const created: ConversationSummary = {
    key: run.conversationKey,
    title: run.title,
    provider: run.provider,
    turns: 1,
    lastStatus: run.status,
    startedAt: run.createdAt,
    updatedAt: run.createdAt,
    source: run.trigger
  }
  const next = [created, ...current]
  next.sort((a, b) => b.updatedAt - a.updatedAt)
  return next.length > limit ? next.slice(0, limit) : next
}

/**
 * True when an unseen conversationKey arrives while the sidebar list is already at its SQLite LIMIT:
 * the run may be a follow-up reviving an older chat beyond `limit`, whose original title/source/turn count
 * can only come from SQLite.
 */
export function needsConversationReload(
  current: ConversationSummary[] | null,
  run: Run,
  limit = 300
): boolean {
  if (!current || !run.conversationKey || current.length < limit) return false
  return !current.some((c) => c.key === run.conversationKey)
}

/** Predicate helper for status-filtered useOp hooks (e.g. QuickPanel queued/waiting lists). */
export function affectsStatusList(payload: unknown, status: RunStatus, current: Run[] | null): boolean {
  if (!payload || typeof payload !== 'object') return true
  const run = payload as Run
  if (run.status === status) return true
  return !!current?.some((r) => r.id === run.id)
}

export interface DeltaBuffer {
  append: (runId: string, text: string) => void
  flush: (runId?: string) => void
  clear: (runId: string) => void
  reset: () => void
  onVisibilityChange: () => void
  hasPending: (runId?: string) => boolean
}

export interface DeltaBufferOptions {
  onFlush: (batch: Record<string, string>) => void
  isHidden?: () => boolean
  requestFrame?: (cb: () => void) => unknown
  cancelFrame?: (handle: unknown) => void
  setTimer?: (cb: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  hiddenFlushMs?: number
}

/**
 * Coalesces high-frequency `run:delta` chunks in memory and flushes once per animation frame.
 * Falls back to a short timer when the window is hidden (browsers pause rAF in background tabs)
 * and flushes immediately when visibility returns or when explicitly requested.
 */
export function createDeltaBuffer(opts: DeltaBufferOptions): DeltaBuffer {
  const {
    onFlush,
    isHidden = () => typeof document !== 'undefined' && document.hidden,
    requestFrame = typeof requestAnimationFrame === 'function' ? (cb) => requestAnimationFrame(cb) : undefined,
    cancelFrame = typeof cancelAnimationFrame === 'function' ? (h) => cancelAnimationFrame(h as number) : undefined,
    setTimer = (cb, ms) => setTimeout(cb, ms),
    clearTimer = (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    hiddenFlushMs = 100
  } = opts

  const pending = new Map<string, string>()
  let rafHandle: unknown = null
  let timerHandle: unknown = null

  const cancelScheduled = () => {
    if (rafHandle !== null) {
      cancelFrame?.(rafHandle)
      rafHandle = null
    }
    if (timerHandle !== null) {
      clearTimer(timerHandle)
      timerHandle = null
    }
  }

  const flush = (runId?: string) => {
    if (runId !== undefined) {
      const text = pending.get(runId)
      if (text === undefined) return
      pending.delete(runId)
      if (pending.size === 0) cancelScheduled()
      onFlush({ [runId]: text })
      return
    }
    cancelScheduled()
    if (pending.size === 0) return
    const batch: Record<string, string> = {}
    for (const [id, text] of pending) batch[id] = text
    pending.clear()
    onFlush(batch)
  }

  const schedule = () => {
    if (isHidden()) {
      if (rafHandle !== null) {
        cancelFrame?.(rafHandle)
        rafHandle = null
      }
      if (timerHandle === null) {
        timerHandle = setTimer(() => {
          timerHandle = null
          flush()
        }, hiddenFlushMs)
      }
      return
    }
    if (!requestFrame) {
      flush()
      return
    }
    if (rafHandle === null && timerHandle === null) {
      rafHandle = requestFrame(() => {
        rafHandle = null
        flush()
      })
    }
  }

  return {
    append(runId, text) {
      if (!text) return
      pending.set(runId, (pending.get(runId) ?? '') + text)
      schedule()
    },
    flush,
    clear(runId) {
      pending.delete(runId)
      if (pending.size === 0) cancelScheduled()
    },
    reset() {
      cancelScheduled()
      pending.clear()
    },
    onVisibilityChange() {
      if (pending.size === 0) return
      if (!isHidden()) flush()
      else if (rafHandle !== null) schedule()
    },
    hasPending(runId) {
      return runId === undefined ? pending.size > 0 : pending.has(runId)
    }
  }
}

const ACTIVE_STATUSES = new Set<RunStatus>(['awaiting_approval', 'running', 'queued'])

/** Predicate helper for QuickPanel's combined active-runs summary query. */
export function affectsActiveList(payload: unknown, current: ReadonlyArray<{ id: string }> | null): boolean {
  if (!payload || typeof payload !== 'object') return true
  const run = payload as Partial<Run>
  if (!run.status || ACTIVE_STATUSES.has(run.status)) return true
  return !!current?.some((r) => r.id === run.id)
}
