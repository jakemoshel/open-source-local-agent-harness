import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, renameSync, chmodSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { app, desktopCapturer, screen, shell, systemPreferences } from 'electron'
import { paths } from './paths'
import { permissionStatus, SETTINGS_PANES } from './system'
import { UsageError } from './errors'
import { localSigningIdentity } from './signing'
import { audit } from './db'

const exec = promisify(execFile)
let compiling: Promise<string> | undefined
/** Source is packaged; hash-keyed builds avoid repeated compilation and stale helper code. */
async function driver(): Promise<string> {
  if (process.platform !== 'darwin') throw new UsageError('Desktop tools require macOS')
  const source = app.isPackaged ? join(process.resourcesPath, 'desktop/driver.swift') : join(app.getAppPath(), 'resources/desktop/driver.swift')
  const plist = source.replace(/driver\.swift$/, 'Info.plist')
  const hash = createHash('sha256').update(readFileSync(source)).update(readFileSync(plist)).digest('hex').slice(0, 16)
  const dir = join(paths.data, 'desktop'), binary = join(dir, `driver-${hash}`)
  if (existsSync(binary)) return binary
  if (!compiling) compiling = (async () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmp = `${binary}-${randomUUID()}.tmp`
    try {
      await exec('/usr/bin/swiftc', [source, '-o', tmp, '-Xlinker', '-sectcreate', '-Xlinker', '__TEXT', '-Xlinker', '__info_plist', '-Xlinker', plist], { timeout: 120_000, maxBuffer: 1024 ** 2 })
      // A stable signer + identifier avoids resetting helper TCC grants on every code update.
      const signing = await localSigningIdentity()
      await exec('/usr/bin/codesign', ['--force', '--identifier', 'com.localagentharness.jarvis.desktop', '--sign', signing.hash, '--keychain', signing.keychain, tmp], { timeout: 30_000 })
      chmodSync(tmp, 0o700); renameSync(tmp, binary)
      return binary
    } catch { if (existsSync(tmp)) unlinkSync(tmp); throw new UsageError('Desktop driver build/sign failed. Check Xcode Command Line Tools and the Jarvis local signing identity.') }
  })().finally(() => { compiling = undefined })
  return compiling
}

export async function desktopNative(args: Record<string, unknown>): Promise<any> {
  const binary = await driver()
  return new Promise((resolve, reject) => {
    const child = execFile(binary, [], { timeout: args.action === 'request' ? 100_000 : 20_000, maxBuffer: 2 * 1024 ** 2 }, (err, stdout, stderr) => {
      try {
        const result = JSON.parse(stdout)
        if (err || result.error) reject(new UsageError(result.error ?? stderr ?? String(err)))
        else resolve(result)
      } catch { reject(new UsageError(`Desktop driver did not return valid JSON: ${stderr || String(err)}`)) }
    })
    child.stdin?.end(JSON.stringify(args))
  })
}

export async function desktopCapture(displayId?: string) {
  if (systemPreferences.getMediaAccessStatus('screen') !== 'granted') throw new UsageError('Screen Recording is not granted. Run permissions_request, approve it, and restart Jarvis if macOS requests it.')
  const displays = screen.getAllDisplays()
  const display = displayId ? displays.find(d => String(d.id) === displayId) : screen.getPrimaryDisplay()
  if (!display) throw new UsageError('Unknown displayId')
  // Thumbnail dimensions equal logical screen points: coordinates work directly with mouse actions.
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: display.bounds.width, height: display.bounds.height } })
  const source = sources.find(s => s.display_id === String(display.id))
  if (!source || source.thumbnail.isEmpty()) throw new UsageError('No screen image returned; capture was not successful')
  const dir = join(paths.data, 'desktop/captures'); mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, `${randomUUID()}.png`)
  writeFileSync(path, source.thumbnail.toPNG(), { mode: 0o600 })
  // Bound private screenshot retention; never leave an unbounded screen-history archive.
  const captures = readdirSync(dir).filter(f => /^[a-f0-9-]+\.png$/.test(f)).map(f => ({ file: join(dir, f), at: statSync(join(dir, f)).mtimeMs })).sort((a, b) => b.at - a.at)
  for (const old of captures.slice(30)) unlinkSync(old.file)
  return { path, displayId: String(display.id), bounds: display.bounds, imageSize: source.thumbnail.getSize(), coordinates: 'Global logical points. Scale image pixels into bounds if imageSize differs. This captures the foreground desktop, not a background-only app.' }
}

export async function requestDesktopPermissions(a: { calendar?: boolean; microphone?: boolean; automation?: boolean }) {
  const requested: string[] = [], errors: string[] = []
  systemPreferences.isTrustedAccessibilityClient(true); requested.push('accessibility')
  // Exercise the capture API in the actual Electron host, without retaining a screenshot.
  try { await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }) }
  catch (e) { errors.push(`Screen capture request: ${String(e)}`) }
  // Request input and EventKit access in the actual native driver, not a terminal stand-in.
  try { await desktopNative({ action: 'request', accessibility: true, screenRecording: true, calendar: a.calendar !== false }) }
  catch (e) { errors.push(String(e)) }
  requested.push('screenRecording')
  if (a.calendar !== false) requested.push('calendar')
  if (a.microphone) {
    await systemPreferences.askForMediaAccess('microphone'); requested.push('microphone')
  }
  if (a.automation !== false) {
    for (const target of ['System Events', 'Calendar']) {
      try { await exec('/usr/bin/osascript', ['-e', `tell application ${JSON.stringify(target)} to get name`], { timeout: 15_000 }) }
      catch (e) { errors.push(`${target}: ${String(e)}`) }
    }
    requested.push('automation:System Events', 'automation:Calendar')
  }
  const main = permissionStatus()
  if (!main.fullDiskAccess) { await shell.openExternal(SETTINGS_PANES.fullDiskAccess); requested.push('fullDiskAccess:manual') }
  let native: unknown
  try { native = await desktopNative({ action: 'status' }) } catch (e) { errors.push(String(e)) }
  return { requested, main, native, errors, note: 'Requested is not granted. The owner must approve macOS dialogs. Main-app and native-helper permissions are checked separately. No TCC database changes or automatic dialog approval.' }
}

/** One-shot marker is written only in response to the owner explicitly asking for setup. */
export async function requestPendingDesktopSetup(report?: (text: string) => Promise<void>) {
  const marker = join(paths.data, 'desktop-permissions-request.json')
  if (!existsSync(marker)) return
  const request = JSON.parse(readFileSync(marker, 'utf8'))
  if (request.authorizedBy !== 'owner' || request.version !== 1) return
  audit('user', 'system', 'Running explicitly authorized one-shot desktop permission setup', undefined, request)
  unlinkSync(marker)
  const result = await requestDesktopPermissions({ calendar: true, automation: true })
  writeFileSync(join(paths.data, 'desktop-permissions-result.json'), JSON.stringify({ request, result }, null, 2), { mode: 0o600 })
  if (report) await report(desktopPermissionSummary(result))
}

export function desktopPermissionSummary(result: { main: { accessibility: boolean; screenRecording: boolean }; native?: unknown; errors: string[] }) {
  const native = result.native as { accessibility?: boolean; calendar?: number } | undefined
  const missing = [!result.main.accessibility || !native?.accessibility ? 'accessibility' : '', !result.main.screenRecording ? 'screen recording' : '', native?.calendar !== 3 ? 'calendar' : ''].filter(Boolean)
  return missing.length ? `setup finished, but ${missing.join(', ')} still need approval on this Mac${result.errors.length ? '; permission requests reported errors' : ''}. access is not verified.` : 'desktop permissions granted. live control and shared calendars still need verification.'
}
