import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { Run, Schedule } from '@shared/types'
import { getDb } from './db'

export interface Job {
  id: string
  type: 'schedule' | 'reminder'
  payload: string
  run_at: number
  status: 'pending' | 'running' | 'done' | 'failed'
  attempts: number
  created_at: number
  last_error: string | null
  output: string | null
  run_id: string | null
}

export const MAX_JOB_ATTEMPTS = 3
// Retain the real attempt count in the existing jobs schema. A user stop is terminal.
// Literal attempt bound matches the jobs_retryable_due partial index predicate.
const RETRYABLE = `status IN ('pending', 'failed') AND attempts < ${MAX_JOB_ATTEMPTS} AND last_error IS NOT 'cancelled' AND last_error IS NOT 'abandoned'`

const statementCache = new WeakMap<Database.Database, Map<string, Database.Statement>>()

function stmt(sql: string): Database.Statement {
  const db = getDb()
  let cache = statementCache.get(db)
  if (!cache) {
    cache = new Map()
    statementCache.set(db, cache)
  }
  let prepared = cache.get(sql)
  if (!prepared) {
    prepared = db.prepare(sql)
    cache.set(sql, prepared)
  }
  return prepared
}

export function ensureJob(schedule: Schedule): Job {
  const payload = JSON.stringify({ ...schedule, enabled: true })
  const id = createHash('sha256').update(payload).digest('hex').slice(0, 32)
  const runAt = Date.parse(schedule.runAt!)
  stmt(`INSERT OR IGNORE INTO jobs (id, type, payload, run_at, created_at)
    VALUES (?, ?, ?, ?, ?)`).run(id, schedule.kind === 'reminder' ? 'reminder' : 'schedule', payload, runAt, Date.now())
  const job = stmt('SELECT * FROM jobs WHERE id = ?').get(id) as Job
  if (job.status === 'failed' && job.last_error === 'abandoned' && job.attempts < MAX_JOB_ATTEMPTS) {
    return stmt(`UPDATE jobs SET last_error = NULL, run_at = ?
      WHERE id = ? AND status = 'failed' AND last_error = 'abandoned' RETURNING *`).get(runAt, id) as Job
  }
  return job
}

export function runnableJobs(now = Date.now()): Job[] {
  return stmt(`SELECT * FROM jobs WHERE status = 'running'
    UNION ALL
    SELECT * FROM jobs INDEXED BY jobs_retryable_due WHERE ${RETRYABLE} AND run_at <= ?
    ORDER BY run_at`).all(now) as Job[]
}

export function nextJobRunAt(): number | null {
  const row = stmt(`SELECT MIN(run_at) AS next_run_at FROM jobs INDEXED BY jobs_retryable_due WHERE ${RETRYABLE}`).get() as { next_run_at: number | null } | undefined
  return row?.next_run_at ?? null
}

export function claimJob(id: string): Job | undefined {
  return stmt(`UPDATE jobs SET status = 'running', attempts = attempts + 1,
    run_id = 'job:' || id || ':' || (attempts + 1)
    WHERE id = ? AND ${RETRYABLE} RETURNING *`).get(id) as Job | undefined
}

export function deferJob(id: string, at: number): void {
  stmt("UPDATE jobs SET run_at = ? WHERE id = ? AND status IN ('pending', 'failed')").run(at, id)
}

export function releaseJob(job: Job, error: string): void {
  stmt(`UPDATE jobs SET status = 'pending', attempts = attempts - 1, run_id = NULL,
    run_at = ?, last_error = ? WHERE run_id = ? AND status = 'running'`).run(Date.now() + 30_000, error, job.run_id)
}

/** Retire orphaned jobs whose schedule was disabled, edited, deleted, or expired so they are not re-scanned every tick. */
export function abandonJobs(ids: string[]): void {
  if (!ids.length) return
  const deletePending = stmt("DELETE FROM jobs WHERE id = ? AND status = 'pending' AND attempts = 0")
  const abandonAttempted = stmt("UPDATE jobs SET status = 'failed', last_error = 'abandoned' WHERE id = ? AND status IN ('pending', 'failed')")
  const run = () => {
    for (const id of ids) {
      if (!deletePending.run(id).changes) abandonAttempted.run(id)
    }
  }
  if (ids.length === 1) run()
  else getDb().transaction(run)()
}

export function finishJob(run: Run): Job | undefined {
  if (run.status === 'cancelled') {
    return stmt(`UPDATE jobs SET status = 'failed', last_error = 'cancelled', output = NULL
      WHERE run_id = ? AND status = 'running' RETURNING *`).get(run.id) as Job | undefined
  }
  const output = run.status === 'succeeded' ? run.result?.trim() : ''
  return stmt(`UPDATE jobs SET status = ?, output = ?, last_error = ?, run_at = ?
    WHERE run_id = ? AND status = 'running' RETURNING *`)
    .get(output ? 'done' : 'failed', output || null, output ? null : run.error || (run.status === 'succeeded' ? 'Completed without output' : run.status),
      Date.now() + 30_000, run.id) as Job | undefined
}

export function jobForRun(id: string): Job | undefined {
  if (!id.startsWith('job:')) return undefined
  return stmt('SELECT * FROM jobs WHERE run_id = ?').get(id) as Job | undefined
}
