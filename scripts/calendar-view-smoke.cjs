// Run after build: node_modules/.bin/electron scripts/calendar-view-smoke.cjs
// Isolated, short-lived renderer test. No live calendar writes or harness database.
const { app, BrowserWindow, ipcMain } = require('electron')
const { resolve } = require('node:path')
const { readFileSync, writeFileSync } = require('node:fs')
const assert = require('node:assert/strict')
let failRead = false
let nativePreview = null
const calls = []
const calendars = ['Personal', 'Family', 'Events', 'Social', 'Study', 'Work'].map((title, i) => ({
  id: String(i), title, source: i === 5 ? 'Google' : 'iCloud', sourceId: 'account', sourceType: 'caldav',
  localOnly: false, writable: i === 0, color: i === 0 ? [.95, .33, .25] : [.2, .6, .4]
}))
ipcMain.handle('ops:invoke', async (_event, op, args) => {
  calls.push(op)
  if (op === 'calendar_view') {
    if (failRead) return { ok: false, error: 'Calendar permission denied (test)' }
    if (nativePreview) return { ok: true, result: { ...nativePreview, ...args } }
    return { ok: true, result: { ...args, fetchedAt: new Date().toISOString(), calendars, truncated: true,
      connection: { state: 'cloud-bound', writeTarget: { calendarId: '0', sourceId: 'account' }, cloudSyncVerified: false },
      events: [{ id: 'fixture', title: '<script>unsafe title</script>', calendarId: '0', calendar: 'Personal', allDay: false,
        start: new Date(Date.parse(args.start) + 12 * 3600000).toISOString(), end: new Date(Date.parse(args.start) + 13 * 3600000).toISOString() }]
    } }
  }
  if (op === 'config_get') return { ok: true, result: { ui: { theme: 'light' }, defaultProvider: 'codex', providers: { codex: { model: 'sol' }, claude: { model: '' } } } }
  if (op === 'auth_status') return { ok: true, result: { codex: { ok: true }, claude: { ok: true } } }
  if (['runs_list', 'approvals_list'].includes(op)) return { ok: true, result: [] }
  throw new Error(`Unexpected renderer operation: ${op}`)
})
app.whenReady().then(async () => {
  const errors = []
  const win = new BrowserWindow({ show: false, width: 1200, height: 950,
    webPreferences: { preload: resolve('out/preload/index.cjs'), contextIsolation: true, sandbox: true } })
  win.webContents.on('console-message', event => { if (event.level === 'error' || event.level === 3) errors.push(event.message) })
  const evalJS = code => win.webContents.executeJavaScript(code)
  const wait = async code => {
    const end = Date.now() + 5000
    while (Date.now() < end) {
      if (await evalJS(code)) return
      await new Promise(r => setTimeout(r, 25))
    }
    throw new Error(`Timed out: ${code}`)
  }
  try {
    await win.loadFile(resolve('out/renderer/index.html'), { hash: '/calendar' })
    await wait("document.body.innerText.includes('More than 1,000 events')")
    assert.equal(await evalJS("document.querySelectorAll('input[type=checkbox]').length"), 6)
    assert.equal(await evalJS("document.querySelectorAll('li script').length"), 0)
    assert.equal(await evalJS("document.querySelectorAll('li').length"), 1)
    writeFileSync('/tmp/calendar-view-preview.png', (await win.webContents.capturePage()).toPNG())
    await evalJS("document.querySelector('input[type=checkbox]').click()")
    await wait("document.querySelectorAll('li').length === 0")
    await evalJS("document.querySelector('input[type=checkbox]').click()")
    await wait("document.querySelectorAll('li').length === 1")
    const before = await evalJS("document.querySelector('input[type=date]').value")
    await evalJS("Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Next').click()")
    await wait(`document.querySelector('input[type=date]').value !== ${JSON.stringify(before)} && document.querySelectorAll('li').length === 1`)
    failRead = true
    await evalJS("Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Refresh').click()")
    await wait("document.body.innerText.includes('Calendar permission denied (test)')")
    assert.equal(await evalJS("document.querySelectorAll('li').length"), 0)
    failRead = false
    await evalJS("Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Refresh').click()")
    await wait("document.querySelectorAll('li').length === 1")
    assert.deepEqual(errors, [])
    assert.equal(calls.some(op => op.startsWith('calendar_') && op !== 'calendar_view'), false)
    if (process.argv[2]) {
      nativePreview = JSON.parse(readFileSync(process.argv[2], 'utf8'))
      const target = nativePreview.calendars.find(c => c.writable && c.sourceType !== 'local')
      assert.ok(target, 'Native preview requires a writable cloud calendar')
      nativePreview.connection = { state: 'cloud-bound', writeTarget: { calendarId: target.id, sourceId: target.sourceId }, cloudSyncVerified: false }
      await evalJS("Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Today').click()")
      await wait("document.querySelectorAll('input[type=checkbox]').length === " + nativePreview.calendars.length)
      writeFileSync('/tmp/calendar-view-live-preview.png', (await win.webContents.capturePage()).toPNG())
      assert.equal(await evalJS("document.querySelectorAll('input[type=checkbox]').length"), nativePreview.calendars.length)
      console.log(`Native snapshot preview passed: ${nativePreview.calendars.length} sources, ${nativePreview.events.length} events.`)
    }
    console.log('Calendar renderer smoke passed: six sources, filters, navigation, escaping, truncation, error/recovery, read-only boundary.')
    app.exit(0)
  } catch (error) { console.error(error, { errors, calls, body: await evalJS('document.body.innerText') }); app.exit(1) }
})
setTimeout(() => { console.error('Calendar renderer smoke timed out'); app.exit(1) }, 20000).unref()
