import { app, dialog } from 'electron'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { paths } from './paths'

async function acquireServiceLock(): Promise<boolean> {
  const { default: Database } = await import('better-sqlite3')
  mkdirSync(paths.home, { recursive: true, mode: 0o700 })
  // Electron's UI singleton can admit both a LaunchAgent and a foreground launch.
  // Lock a separate file for the life of the service so crashes release it without touching harness.db.
  const lock = new Database(join(paths.home, 'service-lock.db'), { timeout: 0 })
  try {
    lock.exec('BEGIN IMMEDIATE')
  } catch (err) {
    lock.close()
    if ((err as { code?: string }).code === 'SQLITE_BUSY') return false
    throw err
  }
  process.once('exit', () => lock.close())
  return true
}

try {
  // Keep Electron's lock for normal second-instance window activation.
  if (app.requestSingleInstanceLock() && await acquireServiceLock()) await import('./index.js')
  else app.exit(0)
} catch (err) {
  const dir = app.getPath('logs')
  mkdirSync(dir, { recursive: true })
  const text = err instanceof Error ? (err.stack ?? err.message) : String(err)
  appendFileSync(join(dir, 'main.log'), `[${new Date().toISOString()}] startup failed\n${text}\n`)
  await app.whenReady()
  dialog.showErrorBox('Jarvis could not start', `${text}\n\nLog: ${join(dir, 'main.log')}`)
  app.exit(1)
}
