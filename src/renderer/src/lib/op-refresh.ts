export interface OpRefreshSchedulerOptions {
  throttleMs: number
  load: () => Promise<void>
  isHidden?: () => boolean
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

export interface OpRefreshScheduler {
  /** Schedule a throttled refresh (from a bus event). Coalesces while hidden or in-flight. */
  schedule(): void
  /** Run an immediate refresh (initial mount, manual reload, or window:sync). Coalesces if in-flight. */
  runNow(): Promise<void>
  /** Notify that the window/document became visible again; forces a resync so no gap can linger. */
  onVisible(): void
  /** Cancel pending timers and ignore any further trailing refreshes. */
  dispose(): void
}

/**
 * Coordinates throttled + in-flight-coalesced IPC reloads for useOp:
 * - At most one IPC call in flight at a time (no overlapping stale-response pileups).
 * - Events arriving during an in-flight call coalesce into at most one trailing refresh.
 * - Pauses refreshes while hidden and flushes once when visible again.
 */
export function createOpRefreshScheduler(opts: OpRefreshSchedulerOptions): OpRefreshScheduler {
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>))
  const isHidden = opts.isHidden ?? (() => false)

  let timer: unknown = null
  let inFlight = false
  let pending = false
  let disposed = false

  const clearPendingTimer = () => {
    if (timer !== null) {
      clearTimer(timer)
      timer = null
    }
  }

  const startTimer = () => {
    if (disposed || timer !== null || inFlight) return
    timer = setTimer(() => {
      timer = null
      if (disposed || isHidden()) return
      void execute()
    }, opts.throttleMs)
  }

  const execute = async (): Promise<void> => {
    if (disposed) return
    if (inFlight) {
      pending = true
      return
    }
    clearPendingTimer()
    inFlight = true
    pending = false
    try {
      await opts.load()
    } finally {
      inFlight = false
      if (!disposed && pending) {
        pending = false
        if (!isHidden()) startTimer()
      }
    }
  }

  return {
    schedule() {
      if (disposed || isHidden()) return
      if (inFlight) {
        pending = true
        return
      }
      startTimer()
    },
    runNow() {
      if (disposed) return Promise.resolve()
      return execute()
    },
    onVisible() {
      if (disposed || isHidden()) return
      void execute()
    },
    dispose() {
      disposed = true
      pending = false
      clearPendingTimer()
    }
  }
}

/** Whether a 'window:sync' payload applies to a hook watching `channels`. */
export function syncMatchesChannels(payload: unknown, channels: readonly string[]): boolean {
  if (!channels.length) return false
  if (payload === null || payload === undefined) return true
  if (!Array.isArray(payload)) return true
  return payload.some((c) => typeof c === 'string' && channels.includes(c))
}

export interface BusSeqTracker {
  /** Record an incoming per-channel sequence number; returns true if a gap or counter reset was detected. */
  observe(channel: string, seq: number | undefined): boolean
  /** Reset tracked sequence baselines after a full sync (channels=null) or for specific channels. */
  reset(channels?: readonly string[] | null): void
}

/**
 * Tracks per-channel monotonic sequence numbers emitted by main's IPC fan-out.
 * Any gap (seq > prev + 1) or counter reset (seq < prev) signals that at least one
 * bus event was missed and the renderer should refetch authoritative state from SQLite.
 */
export function createBusSeqTracker(): BusSeqTracker {
  const lastSeq = new Map<string, number>()
  return {
    observe(channel, seq) {
      if (typeof seq !== 'number' || !Number.isFinite(seq)) return false
      const prev = lastSeq.get(channel)
      lastSeq.set(channel, seq)
      if (prev === undefined) return false
      return seq > prev + 1 || seq < prev
    },
    reset(channels) {
      if (!channels) {
        lastSeq.clear()
        return
      }
      for (const c of channels) lastSeq.delete(c)
    }
  }
}
