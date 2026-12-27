import Database from 'better-sqlite3'
import { parentPort, workerData } from 'node:worker_threads'

const { dbPath, busyTimeoutMs = 5000 } = workerData ?? {}

let db = null
try {
  const timeout = Math.max(0, Math.trunc(busyTimeoutMs))
  db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout })
  db.pragma(`busy_timeout = ${timeout}`)
  const result = db.pragma('quick_check', { simple: true })
  parentPort?.postMessage({ ok: true, result })
} catch (err) {
  parentPort?.postMessage({ ok: false, error: err?.message ?? String(err), code: err?.code })
} finally {
  try {
    db?.close()
  } catch {
    // ignore close error
  }
}
