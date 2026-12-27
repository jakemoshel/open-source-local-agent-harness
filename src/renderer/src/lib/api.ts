import { useCallback, useEffect, useRef, useState } from 'react'
import { createBusSeqTracker, createOpRefreshScheduler, syncMatchesChannels, type OpRefreshScheduler } from './op-refresh'

type EaApi = {
  invoke: <T = unknown>(op: string, args?: unknown) => Promise<T>
  openDesktop: (id?: string) => Promise<void>
  togglePanel: () => Promise<void>
  hidePanel: () => Promise<void>
  open: (target: string) => Promise<string>
  reveal: (target: string) => Promise<void>
  on: (fn: (channel: string, payload: unknown, seq?: number) => void) => () => void
  setChannels?: (channels: string[]) => void
  onNavigate: (fn: (path: string) => void) => () => void
}

declare global {
  interface Window {
    ea: EaApi
  }
}

export const ea = window.ea

const DEDUPE_OPS = new Set(['config_get', 'models_list', 'auth_status'])
const inFlightCalls = new Map<string, Promise<unknown>>()

export function call<T = unknown>(op: string, args?: unknown): Promise<T> {
  const bypass = !!(args && typeof args === 'object' && (args as { refresh?: unknown }).refresh)
  if (!bypass && DEDUPE_OPS.has(op)) {
    const key = `${op}:${JSON.stringify(args ?? {})}`
    const existing = inFlightCalls.get(key)
    if (existing) return existing as Promise<T>
    const pending = ea.invoke<T>(op, args).finally(() => {
      if (inFlightCalls.get(key) === pending) inFlightCalls.delete(key)
    })
    inFlightCalls.set(key, pending)
    return pending
  }
  return ea.invoke<T>(op, args)
}

type BusHandler = (channel: string, payload: unknown) => void
const handlers = new Map<string, Set<BusHandler>>()
const seqTracker = createBusSeqTracker()
let unsubscribe: (() => void) | null = null
let detachWindowListeners: (() => void) | null = null
let lastFullSyncAt = 0
const FULL_SYNC_DEDUPE_MS = 50

function syncSubscribedChannels(): void {
  ea?.setChannels?.([...handlers.keys()])
}

function dispatchBus(channel: string, payload: unknown): void {
  const set = handlers.get(channel)
  if (!set?.size) return
  for (const h of [...set]) h(channel, payload)
}

function triggerFullSync(): void {
  const now = Date.now()
  if (now - lastFullSyncAt < FULL_SYNC_DEDUPE_MS) return
  lastFullSyncAt = now
  seqTracker.reset(null)
  dispatchBus('window:sync', null)
}

function ensureWindowListeners(): void {
  if (detachWindowListeners || typeof window === 'undefined' || typeof document === 'undefined') return
  const onVis = () => {
    if (!document.hidden) triggerFullSync()
  }
  const onFocus = () => {
    if (!document.hidden) triggerFullSync()
  }
  document.addEventListener('visibilitychange', onVis)
  window.addEventListener('focus', onFocus)
  detachWindowListeners = () => {
    document.removeEventListener('visibilitychange', onVis)
    window.removeEventListener('focus', onFocus)
    detachWindowListeners = null
  }
}

/** One IPC listener for the whole renderer (busy runs stream many events), fanned out by channel. */
function subscribe(channels: string[], fn: BusHandler): () => void {
  let changed = false
  for (const c of channels) {
    let set = handlers.get(c)
    if (!set) {
      handlers.set(c, (set = new Set()))
      changed = true
    }
    set.add(fn)
  }
  ensureWindowListeners()
  unsubscribe ??= ea.on((c, p, seq) => {
    if (c === 'window:sync') {
      if (p === null || p === undefined) {
        triggerFullSync()
        return
      }
      if (Array.isArray(p)) seqTracker.reset(p.filter((x): x is string => typeof x === 'string'))
      dispatchBus(c, p)
      return
    }
    const hasGap = seqTracker.observe(c, seq)
    dispatchBus(c, p)
    if (hasGap) dispatchBus('window:sync', [c])
  })
  if (changed) syncSubscribedChannels()
  return () => {
    let removed = false
    for (const c of channels) {
      const set = handlers.get(c)
      set?.delete(fn)
      if (set && !set.size) {
        handlers.delete(c)
        seqTracker.reset([c])
        removed = true
      }
    }
    if (!handlers.size && unsubscribe) {
      unsubscribe()
      unsubscribe = null
      detachWindowListeners?.()
      seqTracker.reset(null)
    }
    if (removed) syncSubscribedChannels()
  }
}

export function useBus(channels: string[], fn: (channel: string, payload: unknown) => void): void {
  const ref = useRef(fn)
  ref.current = fn
  const key = channels.join(',')
  useEffect(() => (key ? subscribe(key.split(','), (c, p) => ref.current(c, p)) : undefined), [key])
}

export interface UseOpOptions {
  refreshOn?: string[]
  throttleMs?: number
  /** Optional predicate to skip refreshing when a bus event cannot affect this query. */
  refreshWhen?: (channel: string, payload: unknown) => boolean
  /** When false, skip initial fetch and bus subscriptions until enabled becomes true. */
  enabled?: boolean
}

export function useOp<T>(op: string, args?: unknown, opts: UseOpOptions = {}) {
  const enabled = opts.enabled ?? true
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(enabled)
  const argKey = JSON.stringify(args ?? {})
  const throttleMs = opts.throttleMs ?? 250
  /** Only the latest request may set state: a slow answer for the previous chat must not replace the current one. */
  const seq = useRef(0)
  const scheduler = useRef<OpRefreshScheduler | null>(null)
  const refreshWhenRef = useRef(opts.refreshWhen)
  refreshWhenRef.current = opts.refreshWhen

  const load = useCallback(async () => {
    const mine = ++seq.current
    try {
      const r = await call<T>(op, JSON.parse(argKey))
      if (mine !== seq.current) return
      setData((prev) => (prev != null && JSON.stringify(prev) === JSON.stringify(r) ? prev : r))
      setError(null)
    } catch (err) {
      if (mine !== seq.current) return
      setError((err as Error).message)
    } finally {
      if (mine === seq.current) setLoading(false)
    }
  }, [op, argKey])

  useEffect(() => {
    if (!enabled) {
      scheduler.current = null
      setLoading(false)
      return
    }
    const s = createOpRefreshScheduler({
      throttleMs,
      load,
      isHidden: () => typeof document !== 'undefined' && document.hidden,
      setTimer: (fn, ms) => window.setTimeout(fn, ms),
      clearTimer: (h) => window.clearTimeout(h as number)
    })
    scheduler.current = s
    setLoading(true)
    void s.runNow()
    const onVis = () => {
      if (typeof document !== 'undefined' && !document.hidden) s.onVisible()
    }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVis)
    return () => {
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVis)
      s.dispose()
      if (scheduler.current === s) scheduler.current = null
      seq.current++
    }
  }, [enabled, load, throttleMs])

  const refreshOn = opts.refreshOn ?? []
  const busChannels = enabled && refreshOn.length ? [...refreshOn, 'window:sync'] : []
  const refreshOnRef = useRef(refreshOn)
  refreshOnRef.current = refreshOn

  useBus(busChannels, (channel, payload) => {
    if (channel === 'window:sync') {
      if (syncMatchesChannels(payload, refreshOnRef.current)) void scheduler.current?.runNow()
      return
    }
    if (refreshWhenRef.current && !refreshWhenRef.current(channel, payload)) return
    scheduler.current?.schedule()
  })

  const reload = useCallback(() => scheduler.current?.runNow() ?? load(), [load])

  return { data, error, loading, reload, setData }
}
