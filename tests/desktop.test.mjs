import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync, spawnSync } from 'node:child_process'
import { loadModule } from './load-module.mjs'

test('permission completion reports ungranted access, never silent success', async () => {
  const { desktopPermissionSummary } = await loadModule('src/main/desktop.ts', {
    electron: { app: {}, systemPreferences: {}, screen: {}, shell: {}, desktopCapturer: {} },
    './paths': { paths: {} }, './system': { permissionStatus() {}, SETTINGS_PANES: {} }, './signing': { localSigningIdentity() {} }, './db': { audit() {} }
  })
  assert.match(desktopPermissionSummary({ main: { accessibility: false, screenRecording: false }, native: { accessibility: false, calendar: 0 }, errors: ['timeout'] }), /accessibility, screen recording, calendar still need approval.*errors/)
  assert.match(desktopPermissionSummary({ main: { accessibility: true, screenRecording: true }, native: { accessibility: true, calendar: 3 }, errors: [] }), /live control.*still need verification/)
  const source = readFileSync('src/main/desktop.ts', 'utf8')
  assert.match(source, /action: 'request', accessibility: true, screenRecording: true/)
  assert.match(readFileSync('src/main/index.ts', 'utf8'), /requestPendingDesktopSetup\(text => \{[\s\S]*deliver\('imessage'/)
})

test('desktop operations validate bounded input and pass JSON, not shell code', async () => {
  const calls = [], audits = []
  const { desktopOps } = await loadModule('src/main/ops/desktop-ops.ts', {
    '../desktop': { desktopNative: async a => { calls.push(a); return { verified: true } }, desktopCapture: async () => ({}), requestDesktopPermissions: async a => { calls.push(a); return {} } },
    '../db': { audit: (...a) => audits.push(a) }
  })
  assert.throws(() => desktopOps.desktop_action.input.parse({ action: 'click', x: Infinity, y: 2 }))
  assert.throws(() => desktopOps.desktop_action.input.parse({ action: 'click', x: 2, y: 2, count: 100 }))
  assert.throws(() => desktopOps.desktop_action.input.parse({ action: 'type', text: '' }))
  assert.throws(() => desktopOps.desktop_action.input.parse({ action: 'key', key: 'v', modifiers: ['shell'] }))
  assert.throws(() => desktopOps.calendar_create.input.parse({ calendarId: 'id', title: 't', start: '2026-10-10', end: '2026-10-11' }))
  const input = desktopOps.desktop_action.input.parse({ action: 'type', text: '"; rm -rf /; 日本語' })
  await desktopOps.desktop_action.handler(input, { actor: 'agent' })
  assert.deepEqual(calls[0], input)
  const quit = desktopOps.app_quit.input.parse({ name: 'Cua Installer' })
  await desktopOps.app_quit.handler(quit, { actor: 'agent' })
  assert.deepEqual(calls[1], { action: 'quit_app', app: 'Cua Installer' })
  assert.equal(JSON.stringify(audits).includes('rm -rf'), false, 'typed sensitive content stays out of audit logs')
  const request = desktopOps.permissions_request.input.parse({})
  assert.deepEqual(request, { calendar: true, automation: true, microphone: false })
})

test('capture refuses missing permission, writes private PNG and reports logical coordinates', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-desktop-')); t.after(() => rmSync(dir, { recursive: true, force: true }))
  let granted = false, captures = 0
  const display = { id: 12, bounds: { x: -100, y: 0, width: 100, height: 80 } }
  const { desktopCapture } = await loadModule('src/main/desktop.ts', {
    electron: { app: {}, systemPreferences: { getMediaAccessStatus: () => granted ? 'granted' : 'denied' }, screen: { getAllDisplays: () => [display], getPrimaryDisplay: () => display }, shell: {}, desktopCapturer: { getSources: async () => { captures++; return [{ display_id: '12', thumbnail: { isEmpty: () => false, toPNG: () => Buffer.from('png'), getSize: () => ({ width: 100, height: 80 }) } }] } } },
    './paths': { paths: { data: dir } }, './system': { permissionStatus: () => ({}), SETTINGS_PANES: {} }, './signing': { localSigningIdentity: async () => ({}) }, './db': { audit() {} }
  })
  await assert.rejects(desktopCapture(), /Screen Recording/); assert.equal(captures, 0)
  granted = true
  await assert.rejects(desktopCapture('bad'), /Unknown display/)
  const result = await desktopCapture()
  assert.deepEqual(result.bounds, display.bounds)
  assert.equal(readFileSync(result.path, 'utf8'), 'png')
  assert.equal(statSync(result.path).mode & 0o777, 0o600)
  assert.match(result.coordinates, /foreground/)
})

test('desktop source and permission usage descriptions are packaged', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
  assert.ok(pkg.build.extraResources.some(r => r.from === 'resources/desktop' && r.to === 'desktop'))
  for (const key of ['NSAppleEventsUsageDescription', 'NSCalendarsFullAccessUsageDescription']) assert.ok(pkg.build.mac.extendInfo[key])
  assert.match(readFileSync('resources/desktop/driver.swift', 'utf8'), /case "quit_app"[\s\S]*?app\.terminate\(\)/)
})

test('calendar write guard requires explicit bound writable cloud calendar ids', () => {
  const source = readFileSync('resources/desktop/driver.swift', 'utf8')
  assert.match(source, /c\.source\.sourceIdentifier == sourceId/)
  assert.match(source, /c\.source\.sourceType != \.local, c\.allowsContentModifications/)
})

test('calendar replacement allows only an exact read-only mirror of the same event through conflict checks', () => {
  const source = readFileSync('resources/desktop/driver.swift', 'utf8')
  const replaceCase = source.slice(source.indexOf('case "calendar_replace"'), source.indexOf('default: fail("Unsupported action")'))
  assert.match(replaceCase, /readOnlyMirror/)
  assert.match(replaceCase, /!\$0\.calendar\.allowsContentModifications/)
  assert.match(replaceCase, /\$0\.title == title/)
  assert.match(replaceCase, /\$0\.startDate\.timeIntervalSince\(start\)/)
  assert.match(replaceCase, /\$0\.endDate\.timeIntervalSince\(end\)/)
})

test('AX inspection rejects root-only trees with native diagnostics but preserves usable trees', { skip: process.platform !== 'darwin', timeout: 120000 }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-ax-')); t.after(() => rmSync(dir, { recursive: true, force: true }))
  const source = readFileSync('resources/desktop/driver.swift', 'utf8')
  // Execute the production traversal with deterministic AX replies, without TCC or a live app.
  const helpers = source.slice(source.indexOf('func attribute('), source.indexOf('func iso('))
  const traversal = source.slice(source.indexOf('case "ax_tree":'), source.indexOf('case "click",'))
  const fixture = readFileSync('tests/fixtures/desktop-ax.swift', 'utf8')
    .replace('// DRIVER_HELPERS', helpers.replaceAll('AXUIElementCopyAttributeValue', 'readAttribute'))
    .replace('// DRIVER_TRAVERSAL', traversal.replaceAll('AXUIElementCopyAttributeValue', 'readAttribute'))
  const file = join(dir, 'fixture.swift'), binary = join(dir, 'fixture')
  writeFileSync(file, fixture)
  execFileSync('/usr/bin/swiftc', [file, '-o', binary], { timeout: 90000 })
  const run = scenario => {
    const r = spawnSync(binary, [scenario], { timeout: 15000, encoding: 'utf8' })
    assert.ifError(r.error)
    return { status: r.status, data: JSON.parse(r.stdout) }
  }
  for (const [scenario, status] of [['timeout', -25204], ['disabled', -25211], ['unsupported', -25205], ['empty', 0]]) {
    const r = run(scenario)
    assert.equal(r.status, 1, `${scenario}: a root-only tree must not report success`)
    assert.match(r.data.error, /Accessibility tree unavailable/)
    assert.ok(r.data.error.includes(`AXChildren status ${status}`), r.data.error)
    assert.match(r.data.error, /desktop_status/)
    assert.match(r.data.error, /desktop_capture/)
  }
  const r = run('tree')
  assert.equal(r.status, 0)
  assert.equal(r.data.elements.length, 2)
  assert.equal(r.data.elements[1].AXRole, 'AXTextField')
  assert.equal(r.data.elements[1].AXValue, undefined, 'secure field values remain redacted')
  assert.equal(r.data.truncated, false)
})

test('native driver compiles and read-only status/app listing work on macOS', { skip: process.platform !== 'darwin', timeout: 120000 }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-native-')); t.after(() => rmSync(dir, { recursive: true, force: true }))
  const binary = join(dir, 'driver')
  execFileSync('/usr/bin/swiftc', ['resources/desktop/driver.swift', '-o', binary, '-Xlinker', '-sectcreate', '-Xlinker', '__TEXT', '-Xlinker', '__info_plist', '-Xlinker', 'resources/desktop/Info.plist'], { timeout: 90000 })
  const run = (action, extra = {}) => JSON.parse(execFileSync(binary, [], { input: JSON.stringify({ action, ...extra }), timeout: 15000, encoding: 'utf8' }))
  const status = run('status')
  assert.equal(typeof status.accessibility, 'boolean'); assert.equal(typeof status.screenRecording, 'boolean'); assert.equal(typeof status.calendar, 'number')
  assert.ok(Array.isArray(run('list_apps')))
  if (status.calendar === 3) {
    const calendars = run('calendar_list')
    for (const c of calendars) {
      assert.ok(c.sourceId); assert.equal(typeof c.localOnly, 'boolean'); assert.equal(typeof c.sourceType, 'string')
    }
    const local = calendars.find(c => c.sourceType === 'local')
    if (local) assert.throws(() => run('calendar_create', { calendarId: local.id, sourceId: local.sourceId, title: 'never-create-local-test', start: '2026-10-11T12:00:00-04:00', end: '2026-10-11T13:30:00-04:00' }), /Command failed/)
  }
  assert.throws(() => run('unsupported'), /Command failed/)
  if (!status.accessibility) assert.throws(() => run('ax_tree'), /Command failed/)
})
