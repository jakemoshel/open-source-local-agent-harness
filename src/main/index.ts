import { startMeetingEnrichment, stopMeetingEnrichment } from './meeting-enrichment'
import { startScheduleNotifications, stopScheduleNotifications } from './schedule-notifications'
import { requestPendingDesktopSetup } from './desktop'
import { startPhone, stopPhone } from './phone'
import { recoverInterruptedRuns } from './recovery'
import { formatFaultError, recordFault } from './faults'
import { app, BrowserWindow, ipcMain, globalShortcut, screen, Menu, nativeImage, nativeTheme, Notification, powerMonitor, shell, Tray, type IpcMainInvokeEvent } from 'electron'
import { appendFileSync, existsSync, readFileSync, realpathSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Approval } from '@shared/types'
import { bus, type BusChannel } from './bus'
import { createIpcFanout, type IpcFanout } from './ipc-fanout'
import { cfg, defaultCwd, files, loadAll } from './config'
import { initializeContextStore } from './context-store'
import { initializeToolLibrary } from './harness-tools'
import { startControlServer, stopControlServer } from './control'
import { audit, backfillRunsFtsChunked, backfillRunStatsChunked, getRun, kvGet, kvSet, openDb, pruneEventsChunked, interruptedReplies } from './db'
import { agentEnv, blockedInProcessEnv, readEnvFile } from './env'
import { deliver, restartFailedGateways, startGateways, stopGateways } from './gateways'
import { ownerPhone } from './gateways/sender-auth'
import { startRemoteMcp, stopRemoteMcp } from './remote-mcp'
import { invoke, opInfos } from './ops'
import { loginEnvVault } from './login-env-vault'
import { ensureDirs, expandHome, keepLoginEnv, loadLoginEnv, paths } from './paths'
import { activeRunIds, cancelAll, invalidateStandbyPools, restoreProviderLimits, sendMessage, startRun, waitForRun } from './runs'
import { prewarmMcpShare, stopMcpShare } from './mcp-share'
import { probeRemoteMcpServers, reprobeUnavailableMcpServers, stopMcpHealth } from './mcp-health'
import { checkResetReminders, startResetReminders, stopResetReminders } from './reset-reminders'
import { catchUpSchedules, startScheduler, stopScheduler } from './scheduler'
import { startLearning, stopLearning } from './learning'
import { startImprovementMemory } from './improvement'
import { startRsiMetrics } from './rsi-metrics'
import { startSelfRepair } from './self-repair'
import { startAuthWatch, stopAuthWatch } from './auth-watch'
import { startCliUpdates, stopCliUpdates } from './cli-update'
import { syncKeepAlive } from './system'
import { closeAllTerminals } from './terminal'
import { loginsBusyForUpdate, stopAllLogins } from './provider-login'
import { stopMcpLogins } from './mcp-login'
import { recoverRenderer } from './window-recovery'
import { applyUpdate, checkForUpdates, getUpdateStatus, markHealthy, reopenAfterUpdate, startUpdater, stopUpdater } from './updater'

let win: BrowserWindow | null = null
let panel: BrowserWindow | null = null
let tray: Tray | null = null
let quitting = false
let shutdownStarted = false
let pruning = false
let backfillingFts = false
const pruneAbort = new AbortController()

function runPrune(): void {
  if (!backfillingFts && !quitting) {
    backfillingFts = true
    step('fts-backfill', () => backfillRunsFtsChunked({ signal: pruneAbort.signal }).finally(() => { backfillingFts = false }))
  }
  if (pruning || quitting) return
  pruning = true
  step('prune', () =>
    backfillRunStatsChunked({ signal: pruneAbort.signal })
      .then(() => pruneEventsChunked(cfg().retentionDays, { signal: pruneAbort.signal }))
      .finally(() => { pruning = false })
  )
}

/** Clean exits are not crashes. Keep enough evidence to distinguish window closes, quits and update restarts. */
function logLifecycle(detail: string): void {
  try {
    appendFileSync(join(app.getPath('logs'), 'main.log'), `[${new Date().toISOString()}] lifecycle: ${detail}\n`)
    audit('system', 'system', detail)
  } catch { /* Diagnostics must never cause a shutdown or startup failure. */ }
}

function logError(label: string, err: unknown, context?: string): void {
  const source = label === 'uncaughtException' ? 'crash' : label === 'unhandledRejection' ? 'rejection' : label
  try {
    const file = join(app.getPath('logs'), 'main.log')
    // Keep one rotated copy so a noisy failure can't fill the disk on a machine that never restarts.
    if (existsSync(file) && statSync(file).size > 5 * 1024 ** 2) renameSync(file, `${file}.1`)
    const detail = formatFaultError(err, source)
    appendFileSync(file, `[${new Date().toISOString()}] ${label}: ${detail.slice(0, 6000)}${context ? `\nContext: ${context}` : ''}\n`)
  } catch { /* A failed log write must not suppress the fault ledger. */ }
  // The renderer reports its own exit reasons (OOM, killed); those aren't harness code faults.
  if (label !== 'renderer') recordFault({ source, error: err, context })
}

/** Optional subsystems start independently: one failing must not take the rest of Jarvis down into a crash loop. */
function step(label: string, fn: () => unknown): void {
  try {
    const out = fn()
    if (out instanceof Promise) out.catch((err) => logError(`startup:${label}`, err))
  } catch (err) {
    logError(`startup:${label}`, err)
  }
}

process.on('uncaughtException', (err) => logError('uncaughtException', err))
process.on('unhandledRejection', (err) => logError('unhandledRejection', err,
  `Active run IDs (not necessarily related): ${activeRunIds().join(', ') || 'none'}`))

// Jarvis is a mostly-headless service: skip the GPU process and spellchecker to keep memory low.
app.disableHardwareAcceleration()

const ALLOWED_EXTERNAL = new Set(['https:', 'http:', 'mailto:'])

function openExternalSafely(url: string): void {
  try {
    if (ALLOWED_EXTERNAL.has(new URL(url).protocol)) void shell.openExternal(url)
  } catch {
    return
  }
}

function isAppUrl(url: string): boolean {
  if (process.env.ELECTRON_RENDERER_URL && url.startsWith(process.env.ELECTRON_RENDERER_URL)) return true
  // Compare as URLs: the packaged path contains spaces, which appear percent-encoded in the page URL.
  return url.startsWith(pathToFileURL(join(import.meta.dirname, '../renderer')).href + '/')
}

/**
 * The window only opens folders (harness home, skills, a run's cwd). A run's cwd comes from an agent, and opening an app
 * bundle or a script file would launch it, so anything else is refused.
 */
function openableFolder(target: unknown): string | null {
  // Context roots are saved as typed ("~/Desktop/Hermes/Context"); refusing them left the Memory page's open button dead.
  const path = typeof target === 'string' ? expandHome(target) : ''
  if (!path.startsWith('/')) return null
  try {
    // Resolved once and the resolved path is what gets opened: a symlink swapped after the check cannot redirect it.
    const real = realpathSync(path)
    return statSync(real).isDirectory() && !/\.(app|bundle|framework|plugin|prefpane|workflow|action|saver|kext|pkg|mpkg)$/i.test(real) ? real : null
  } catch { return null }
}

/** Only our own renderer may call ops; a navigated or embedded page must not reach the harness API. */
function trusted(e: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>): boolean {
  const url = e.senderFrame?.url ?? ''
  return e.senderFrame === e.sender.mainFrame && isAppUrl(url)
}

function createWindow(path?: string): void {
  win = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 960,
    minHeight: 600,
    show: false,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 18 },
    // Matches the page background so the window never flashes a different colour while loading.
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#151619' : '#f2f2f3',
    vibrancy: undefined,
    webPreferences: rendererPreferences()
  })
  win.once('ready-to-show', () => win?.show())
  getFanout().trackWindow(win)
  recoverRenderer(win, () => quitting, (detail) => logError('renderer', detail))
  // The window is only a client: closing it frees the renderer while gateways, schedules and runs carry on.
  win.on('close', () => {
    if (quitting) return
    logLifecycle('Window closed; Jarvis keeps running in the menu bar')
    app.dock?.hide()
  })
  win.on('closed', () => (win = null))
  loadRenderer(win, path)
}

function rendererPreferences(): Electron.WebPreferences {
  return {
    preload: join(import.meta.dirname, '../preload/index.cjs'),
    sandbox: false,
    contextIsolation: true,
    nodeIntegration: false,
    webviewTag: false,
    spellcheck: false,
    navigateOnDragDrop: false
  }
}

function loadRenderer(window: BrowserWindow, hash = '', page = 'index.html'): void {
  window.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafely(url)
    return { action: 'deny' }
  })
  // Links in agent output (which can quote untrusted messages or web pages) open in the browser, never in this window.
  window.webContents.on('will-navigate', (e, url) => {
    if (isAppUrl(url)) return
    e.preventDefault()
    openExternalSafely(url)
  })
  window.webContents.on('will-redirect', (e, url) => {
    if (!isAppUrl(url)) e.preventDefault()
  })
  const dev = process.env.ELECTRON_RENDERER_URL
  if (dev) {
    const base = dev.endsWith('/') ? dev : `${dev}/`
    const url = page === 'index.html' ? new URL(dev) : new URL(page, base)
    url.hash = hash
    void window.loadURL(url.href)
  } else void window.loadFile(join(import.meta.dirname, `../renderer/${page}`), hash ? { hash } : undefined)
}

function togglePanel(): void {
  if (panel?.isVisible()) { panel.hide(); return }
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  const width = Math.min(460, workArea.width)
  const height = Math.min(530, workArea.height)
  const bounds = { width, height, x: workArea.x + Math.round((workArea.width - width) / 2), y: workArea.y }
  if (panel) {
    panel.setBounds(bounds)
    panel.show()
    panel.focus()
    return
  }
  const window = new BrowserWindow({
    ...bounds, title: 'Jarvis Quick Panel', frame: false, show: false,
    alwaysOnTop: true, skipTaskbar: true, resizable: false, fullscreenable: false,
    backgroundColor: '#151619', webPreferences: rendererPreferences()
  })
  panel = window
  getFanout().trackWindow(window)
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  recoverRenderer(window, () => quitting, (detail) => logError('quick-panel', detail))
  window.once('ready-to-show', () => window.show())
  window.on('closed', () => { if (panel === window) panel = null })
  window.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'Escape') { event.preventDefault(); window.hide() }
  })
  loadRenderer(window, '', 'quick.html')
}

function showWindow(path?: string): void {
  const alreadyOpen = win !== null
  if (!win) createWindow(path)
  void app.dock?.show()
  win!.show()
  win!.focus()
  if (path && alreadyOpen) win!.webContents.send('navigate', path)
}

let traySignature = ''
function updateTray(): void {
  if (!tray) return
  const n = activeRunIds().length
  const u = getUpdateStatus()
  // run:update fires several times per turn; rebuild the native menu only when what it shows changed.
  const signature = JSON.stringify([n, u.state, u.message, u.behind.length])
  if (signature === traySignature) return
  traySignature = signature
  tray.setTitle(n ? ` ${n}` : '')
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: n ? `${n} run${n === 1 ? '' : 's'} active` : 'Idle', enabled: false },
      { type: 'separator' },
      { label: 'Quick Panel', click: togglePanel },
      { label: 'Open Jarvis', click: () => showWindow() },
      { label: 'New run…', click: () => showWindow('/runs?new=1') },
      { label: 'Open harness folder', click: () => void shell.openPath(paths.home) },
      { type: 'separator' },
      updateMenuItem(u),
      { type: 'separator' },
      { label: 'Stop Jarvis (texting stops)', click: stopJarvis }
    ])
  )
}

/** ⌘Q closes the window like the close button; only an explicit stop ends the service. */
function closeWindows(): void {
  for (const w of BrowserWindow.getAllWindows()) w.close()
}

function stopJarvis(): void {
  quitting = true
  app.quit()
}

function updateMenuItem(u: ReturnType<typeof getUpdateStatus>): Electron.MenuItemConstructorOptions {
  if (u.state === 'unsupported') return { label: 'Updates: development build', enabled: false }
  if (u.state === 'building' || u.state === 'installing' || u.state === 'checking') return { label: u.message ?? 'Updating…', enabled: false }
  if (u.state === 'available') return { label: `Install update (${u.behind.length} change${u.behind.length === 1 ? '' : 's'})`, click: () => void applyUpdate({ actor: 'user' }) }
  return { label: 'Check for updates', click: () => void checkForUpdates() }
}

let fanout: IpcFanout | null = null
function getFanout(): IpcFanout {
  return (fanout ??= createIpcFanout(() => BrowserWindow.getAllWindows()))
}

function forward(channel: BusChannel): void {
  if (channel === 'run:delta') {
    bus.on(channel, ({ runId, text }: { runId: string; text: string }) => {
      getFanout().enqueueDelta(runId, text)
    })
    return
  }
  bus.on(channel, (payload) => {
    const runId = channel === 'run:event' ? (payload as { runId?: string })?.runId : channel === 'run:update' ? (payload as { id?: string })?.id : undefined
    if (runId) getFanout().flushDeltas(runId)
    getFanout().send(channel, payload)
  })
}

// Started early so the first run rarely waits for it; everything that needs it awaits it.
void loadLoginEnv()

app.whenReady().then(() => {
  keepLoginEnv(loginEnvVault)
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: app.name, submenu: [
      { role: 'about' }, { type: 'separator' },
      { label: 'Quick Panel', click: togglePanel },
      { label: 'Open Jarvis', accelerator: 'CommandOrControl+O', click: () => showWindow() },
      { type: 'separator' },
      { label: 'Close Window (Jarvis keeps running)', accelerator: 'CommandOrControl+Q', click: closeWindows },
      { label: 'Stop Jarvis', click: stopJarvis }
    ] },
    { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' }
  ]))
  ensureDirs()
  openDb()
  restoreProviderLimits(provider => kvGet<number>(`provider:limit:${provider}`),
    (provider, until) => kvSet(`provider:limit:${provider}`, until))
  loadAll()
  logLifecycle(`Jarvis started; pid=${process.pid}`)

  const blocked = blockedInProcessEnv()
  if (blocked.length) console.warn(`[jarvis] Stripping billing credentials from agent env: ${blocked.join(', ')}`)

  ipcMain.on('bus:channels', (e, channels: unknown) => {
    if (!trusted(e) || !Array.isArray(channels)) return
    getFanout().setWindowChannels(e.sender.id, channels.filter((c): c is string => typeof c === 'string'))
  })
  ipcMain.handle('ops:invoke', async (e, name: string, args: unknown) => {
    if (!trusted(e)) return { ok: false, error: 'Untrusted sender' }
    try {
      return { ok: true, result: await invoke(name, args, { actor: 'user' }) }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })
  ipcMain.handle('panel:open-desktop', (e, id?: unknown) => {
    if (!trusted(e) || e.sender !== panel?.webContents) return
    if (id !== undefined && (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id))) return
    panel.hide()
    showWindow(id ? `/runs/${id}` : undefined)
  })
  ipcMain.handle('panel:toggle', (e) => {
    if (trusted(e) && e.sender === win?.webContents) togglePanel()
  })
  ipcMain.handle('panel:hide', (e) => {
    if (trusted(e) && e.sender === panel?.webContents) panel.hide()
  })

  ipcMain.handle('ops:list', (e) => (trusted(e) ? opInfos() : []))
  ipcMain.handle('shell:open', (e, target: string) => {
    const folder = trusted(e) ? openableFolder(target) : null
    return folder ? shell.openPath(folder) : 'Refused'
  })
  ipcMain.handle('shell:reveal', (e, target: string) => {
    if (trusted(e) && typeof target === 'string' && target.startsWith('/')) shell.showItemInFolder(target)
  })

  for (const c of ['run:update', 'run:event', 'run:delta', 'approval:update', 'config:changed', 'gateway:update', 'audit:new', 'update:status', 'models:updated', 'auth:updated'] as BusChannel[]) forward(c)
  bus.on('update:status', () => updateTray())

  bus.on('approval:update', (a: Approval) => {
    if (a.status !== 'pending') return
    const run = getRun(a.runId)
    const n = new Notification({ title: 'Approval needed', body: `${a.tool} · ${run?.title ?? a.runId}`, silent: false })
    n.on('click', () => showWindow(`/runs/${a.runId}`))
    n.show()
  })
  bus.on('run:update', updateTray)

  step('linked-memory', initializeContextStore)
  step('tool-library', initializeToolLibrary)
  step('control', () => startControlServer(() => {
    showWindow()
    return win!
  }))
  step('phone', startPhone)
  const bootReplies = interruptedReplies()
  step('gateways', startGateways)
  step('remote-mcp', () => {
    const env = readEnvFile()
    return startRemoteMcp(env.JARVIS_REMOTE_MCP_ORIGIN, env.JARVIS_REMOTE_MCP_PASSWORD, {
      notify: (text) => {
        const phone = ownerPhone()
        if (!phone) return Promise.reject(new Error('Owner phone number is not configured'))
        return deliver('imessage', phone, text, true)
      },
      calendarSnapshot: (range) => invoke('calendar_view', range, { actor: 'agent' }),
      async runSession(input) {
        const { run } = await sendMessage({ ...input, trigger: 'ui', triggerRef: 'remote-mcp:owner' })
        const done = await waitForRun(run.id)
        return { runId: done.id, status: done.status, reply: done.status === 'succeeded' ? done.result : null }
      },
      async execute(prompt) {
        const { id } = startRun({ prompt, trigger: 'mcp', kind: 'remote-mcp', title: 'Remote agent request via MCP' })
        const run = await waitForRun(id)
        return { runId: id, status: run.status, reply: run.status === 'succeeded' ? run.result : null }
      }
    })
  })
  step('reset-reminders', startResetReminders)
  step('schedule-notifications', () => startScheduleNotifications(id => showWindow(`/runs/${id}`)))
  step('meeting-enrichment', startMeetingEnrichment)
  step('learning', startLearning)
  step('improvement-memory', startImprovementMemory)
  step('rsi-metrics', startRsiMetrics)
  step('self-repair', startSelfRepair)
  step('auth', startAuthWatch)
  step('cli-update', startCliUpdates)
  step('keepalive', () => syncKeepAlive())
  step('updater', startUpdater)
  step('health', markHealthy)
  // Only an explicit user-authorized one-shot marker can trigger permission setup on update.
  setTimeout(() => step('desktop-permission-setup', () => requestPendingDesktopSetup(text => {
    const phone = ownerPhone()
    return phone ? deliver('imessage', `any;-;${phone}`, text) : Promise.resolve()
  })), 3000).unref()
  // Give gateways a moment to connect; replies retry for several minutes anyway.
  setTimeout(() => step('recovery', () => recoverInterruptedRuns(bootReplies)), 15_000).unref()

  // Keep old event payloads from growing the database on a machine that never restarts.
  setInterval(runPrune, 24 * 3600_000).unref()

  powerMonitor.on('suspend', () => {
    step('suspend:standby', invalidateStandbyPools)
  })

  // After sleep, a network change or a power-outage boot, gateways may have failed while the network or
  // BlueBubbles was still coming up, and cron slots may have passed. Recover both.
  powerMonitor.on('resume', () => {
    step('resume:standby', invalidateStandbyPools)
    getFanout().notifyResume()
    step('resume:reset-reminders', checkResetReminders)
    step('resume:mcp-health', reprobeUnavailableMcpServers)
    if (cfg().mcpSharing !== false) void prewarmMcpShare(files.mcp.value.mcpServers, agentEnv(), defaultCwd())
    setTimeout(() => {
      step('resume:gateways', restartFailedGateways)
      step('resume:schedules', catchUpSchedules)
    }, 30_000)
  })
  powerMonitor.on('unlock-screen', () => {
    getFanout().notifyResume()
  })

  const resourceDir = app.isPackaged ? process.resourcesPath : join(import.meta.dirname, '../../resources')
  // A missing icon must not fail startup: an exception here exits the app.
  const logoPath = join(resourceDir, 'logo.png')
  if (existsSync(logoPath)) app.dock?.setIcon(logoPath)
  const trayIconPath = join(resourceDir, 'trayTemplate@2x.png')
  const icon = existsSync(trayIconPath) ? nativeImage.createFromBuffer(readFileSync(trayIconPath), { scaleFactor: 2 }) : nativeImage.createEmpty()
  icon.setTemplateImage(true)
  tray = new Tray(icon)
  tray.setToolTip('Jarvis')
  updateTray()
  globalShortcut.register('CommandOrControl+Shift+J', togglePanel)

  nativeTheme.themeSource = cfg().ui.theme
  bus.on('config:changed', (k: string) => {
    if (k === 'mcp') {
      void probeRemoteMcpServers(files.mcp.value.mcpServers)
      if (cfg().mcpSharing !== false) void prewarmMcpShare(files.mcp.value.mcpServers, agentEnv(), defaultCwd())
      return
    }
    if (k !== 'config') return
    step('keepalive', syncKeepAlive)
    nativeTheme.themeSource = cfg().ui.theme
  })

  let hidden = app.getLoginItemSettings().wasOpenedAtLogin || process.argv.includes('--hidden')
  if (hidden) step('update-window', () => { hidden = !reopenAfterUpdate() })
  if (!hidden) {
    createWindow()
    const fallback = setTimeout(runPrune, 10_000).unref()
    win!.once('ready-to-show', () => {
      clearTimeout(fallback)
      setTimeout(runPrune, 0).unref()
    })
  } else {
    app.dock?.hide()
    setTimeout(runPrune, 5_000).unref()
  }
  // Start the scheduler and background MCP warm/health checks after window creation so they never block first paint.
  setImmediate(() => {
    if (quitting) return
    step('scheduler', startScheduler)
    void probeRemoteMcpServers(files.mcp.value.mcpServers)
    if (cfg().mcpSharing !== false) void prewarmMcpShare(files.mcp.value.mcpServers, agentEnv(), defaultCwd())
  })
}).catch((err) => {
  logError('startup', err)
  app.exit(1)
})

app.on('second-instance', () => showWindow())
app.on('activate', () => showWindow())
app.on('before-quit', () => {
  if (shutdownStarted) return
  shutdownStarted = true
  logLifecycle(`Jarvis quitting; pid=${process.pid}, updatePhase=${getUpdateStatus().phase ?? 'none'}, activeRuns=${activeRunIds().length}, pendingLogin=${loginsBusyForUpdate()}`)
  quitting = true
  pruneAbort.abort()
  for (const [label, fn] of [['remote-mcp', stopRemoteMcp], ['reset-reminders', stopResetReminders], ['meeting-enrichment', stopMeetingEnrichment], ['schedule-notifications', stopScheduleNotifications], ['phone', stopPhone], ['runs', cancelAll], ['standby', invalidateStandbyPools], ['scheduler', stopScheduler], ['learning', stopLearning], ['updater', stopUpdater], ['cli-update', stopCliUpdates], ['auth-watch', stopAuthWatch], ['gateways', stopGateways], ['control', stopControlServer], ['terminals', closeAllTerminals], ['logins', stopAllLogins], ['mcp-logins', stopMcpLogins], ['mcp-health', stopMcpHealth], ['mcp-share', stopMcpShare]] as const) step(`quit:${label}`, fn)
})
app.on('will-quit', () => globalShortcut.unregisterAll())
app.on('window-all-closed', () => undefined)
