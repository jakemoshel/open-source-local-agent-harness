import type { BusChannel } from './bus'

export interface WindowLike {
  isDestroyed(): boolean
  isVisible(): boolean
  webContents: {
    id: number
    send(channel: string, ...args: unknown[]): void
  }
  on?(event: 'show' | 'restore' | 'focus' | 'closed', listener: () => void): void
}

export interface IpcFanoutOptions {
  deltaFlushMs?: number
}

export interface IpcFanout {
  send(channel: BusChannel, payload: unknown): void
  enqueueDelta(runId: string, text: string): void
  flushDeltas(runId?: string): void
  setWindowChannels(webContentsId: number, channels: readonly string[]): void
  clearWindow(webContentsId: number): void
  trackWindow(window: WindowLike): void
  notifyShown(window: WindowLike): void
  notifyResume(): void
  dispose(): void
}

/**
 * Routes main-process bus events only to visible, subscribed BrowserWindows,
 * stamping each non-delta channel with a monotonic sequence number so the renderer
 * can detect any dropped event. Becoming visible/focused (show, restore, focus)
 * or waking/unlocking (resume, unlock-screen) forces a full 'window:sync' resync.
 */
export function createIpcFanout(getWindows: () => readonly WindowLike[], opts: IpcFanoutOptions = {}): IpcFanout {
  const deltaFlushMs = opts.deltaFlushMs ?? 40
  const subscriptions = new Map<number, Set<string>>()
  const channelSeq = new Map<BusChannel, number>()
  const pendingDeltas = new Map<string, string>()
  let deltaTimer: ReturnType<typeof setTimeout> | null = null

  function isSubscribed(webContentsId: number, channel: BusChannel): boolean {
    const subs = subscriptions.get(webContentsId)
    return !subs || subs.has(channel)
  }

  function hasVisibleSubscriber(channel: BusChannel): boolean {
    for (const w of getWindows()) {
      if (!w.isDestroyed() && w.isVisible() && isSubscribed(w.webContents.id, channel)) return true
    }
    return false
  }

  function send(channel: BusChannel, payload: unknown): void {
    const seq = channel === 'run:delta' ? undefined : (channelSeq.get(channel) ?? 0) + 1
    if (seq !== undefined) channelSeq.set(channel, seq)
    for (const w of getWindows()) {
      if (w.isDestroyed() || !w.isVisible()) continue
      if (!isSubscribed(w.webContents.id, channel)) continue
      try {
        if (seq !== undefined) w.webContents.send('bus', channel, payload, seq)
        else w.webContents.send('bus', channel, payload)
      } catch {
        // A renderer that is reloading misses this event; its next event detects the seq gap
        // and show/focus/mount triggers a full resync.
      }
    }
  }

  function flushDeltas(runId?: string): void {
    const entries = runId ? [[runId, pendingDeltas.get(runId)] as const] : [...pendingDeltas]
    for (const [id, text] of entries) {
      if (text === undefined) continue
      pendingDeltas.delete(id)
      send('run:delta', { runId: id, text })
    }
    if (!pendingDeltas.size && deltaTimer) {
      clearTimeout(deltaTimer)
      deltaTimer = null
    }
  }

  function enqueueDelta(runId: string, text: string): void {
    if (!hasVisibleSubscriber('run:delta')) return
    pendingDeltas.set(runId, (pendingDeltas.get(runId) ?? '') + text)
    deltaTimer ??= setTimeout(() => {
      deltaTimer = null
      flushDeltas()
    }, deltaFlushMs)
  }

  function setWindowChannels(webContentsId: number, channels: readonly string[]): void {
    subscriptions.set(webContentsId, new Set(channels))
  }

  function clearWindow(webContentsId: number): void {
    subscriptions.delete(webContentsId)
  }

  function notifyShown(window: WindowLike): void {
    if (window.isDestroyed() || !window.isVisible()) return
    try {
      window.webContents.send('bus', 'window:sync', null)
    } catch {
      // Renderer reloading; mount fetches fresh state.
    }
  }

  function trackWindow(window: WindowLike): void {
    const id = window.webContents.id
    window.on?.('show', () => notifyShown(window))
    window.on?.('restore', () => notifyShown(window))
    window.on?.('focus', () => notifyShown(window))
    window.on?.('closed', () => clearWindow(id))
  }

  function notifyResume(): void {
    for (const w of getWindows()) {
      if (w.isDestroyed() || !w.isVisible()) continue
      try {
        w.webContents.send('bus', 'window:sync', null)
      } catch {
        // Renderer reloading; mount fetches fresh state.
      }
    }
  }

  function dispose(): void {
    if (deltaTimer) {
      clearTimeout(deltaTimer)
      deltaTimer = null
    }
    pendingDeltas.clear()
  }

  return {
    send,
    enqueueDelta,
    flushDeltas,
    setWindowChannels,
    clearWindow,
    trackWindow,
    notifyShown,
    notifyResume,
    dispose
  }
}
