process.env.JARVIS_OWNER_PHONE ??= '+15551234567'
process.env.JARVIS_OWNER_SLACK ??= 'U0123ABCD'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadModule, tick } from './load-module.mjs'
async function fixture({ fail } = {}) {
  const db = new Map(), sent = [], desktop = [], logs = []
  let failures = fail
  const mocks = {
    electron: { Notification: class { constructor(value) { desktop.push(value) } on() {} show() {} } },
    './config': { cfg: () => ({ notifications: { scheduleCompletions: true } }), files: { schedules: { value: { schedules: [] } } } },
    './db': { kvGet: key => db.get(key) ?? null, kvSet: (key, value) => db.set(key, structuredClone(value)), audit: (...args) => logs.push(args), getRun: () => null, scheduledRunsSince: () => [] },
    './gateways': { deliver: async (...args) => { sent.push(args); if (failures) throw failures } }
  }
  return { module: await loadModule('src/main/schedule-notifications.ts', mocks), mocks, db, sent, desktop, logs, recover: () => { failures = null } }
}
const run = (patch = {}) => ({ id: 'run-1', status: 'succeeded', result: 'Result', finishedAt: Date.now(), ...patch })
test('empty and NO_DIGEST output stays silent on text while desktop notification remains idempotent', async () => {
  const f = await fixture()
  await f.module.notifyScheduledRun({ name: 'Daily digest' }, run({ result: 'NO_DIGEST' }))
  assert.equal(f.desktop.length, 1); assert.equal(f.sent.length, 0)
  await f.module.notifyScheduledRun({ name: 'Empty', deliver: { gateway: 'slack', target: 'C123' } }, run({ id: 'empty', result: '  ' }))
  assert.equal(f.sent.length, 0)
  await f.module.notifyScheduledRun({ name: 'Daily digest' }, run({ result: 'NO_DIGEST' }))
  const restarted = await loadModule('src/main/schedule-notifications.ts', f.mocks)
  await restarted.notifyScheduledRun({ name: 'Daily digest' }, run({ result: 'NO_DIGEST' }))
  assert.equal(f.sent.length, 0); assert.equal(f.desktop.length, 2)
})
test('configured delivery is preserved and owner is not messaged twice at another spelling of the number', async () => {
  const f = await fixture()
  await f.module.notifyScheduledRun({ name: 'Task', deliver: { gateway: 'imessage', target: '(862) 400-3885' } }, run())
  assert.equal(f.sent.length, 1); assert.match(f.sent[0][2], /Result/)
  await f.module.notifyScheduledRun({ name: 'Other', deliver: { gateway: 'slack', target: 'C123' } }, run({ id: 'run-2' }))
  assert.equal(f.sent.length, 2)
  assert.deepEqual(f.sent[1], ['slack', 'C123', 'Result'])
})
test('failed schedules explain retry; explicit cancellation stays silent on text', async () => {
  const f = await fixture()
  await f.module.notifyScheduledRun({ name: 'Review' }, run({ status: 'failed', error: 'model unavailable' }))
  assert.match(f.sent[0][2], /Review failed\. model unavailable/)
  await f.module.notifyScheduledRun({ name: 'Review' }, run({ id: 'run-2', status: 'cancelled' }))
  assert.equal(f.sent.length, 1)
  assert.equal(f.desktop.length, 2)
})
test('definite delivery failures retry, ambiguous sends are not duplicated', async t => {
  t.mock.timers.enable({ apis: ['Date'] })
  const f = await fixture({ fail: new Error('offline') })
  await f.module.notifyScheduledRun({ name: 'Task' }, run())
  f.recover(); t.mock.timers.tick(60000)
  await f.module.notifyScheduledRun({ name: 'Task' }, run())
  assert.equal(f.sent.length, 2); assert.equal(f.desktop.length, 1)
  const uncertain = await fixture({ fail: { noRetry: true } })
  await uncertain.module.notifyScheduledRun({ name: 'Task' }, run())
  uncertain.recover(); t.mock.timers.tick(60000)
  await uncertain.module.notifyScheduledRun({ name: 'Task' }, run())
  assert.equal(uncertain.sent.length, 1)
})

test('useful output reaches the owner verbatim; a heartbeat is explicit', async () => {
  const f = await fixture()
  await f.module.notifyScheduledRun({ name: 'Reminder' }, run({ result: 'leave for the dentist' }))
  assert.deepEqual(f.sent[0], ['imessage', '+15551234567', 'leave for the dentist'])
  await f.module.notifyScheduledRun({ name: 'Market', heartbeat: true }, run({ id: 'heartbeat', result: 'NO_DIGEST' }))
  assert.equal(f.sent[1][2], 'Market: nothing changed.')
})

test('an outage sends one failure notice, a successful check permits the next outage notice', async () => {
  const f = await fixture(), s = { id: 'market', name: 'Market', cron: '0 * * * *', enabled: true }
  const at = Date.now()
  await f.module.notifyScheduledRun(s, run({ id: 'fail1', status: 'failed', finishedAt: at, error: 'offline' }))
  await f.module.notifyScheduledRun(s, run({ id: 'fail2', status: 'failed', finishedAt: at+1, error: 'offline' }))
  assert.equal(f.sent.length, 1)
  await f.module.notifyScheduledRun(s, run({ id: 'quiet', result: 'NO_DIGEST', finishedAt: at+2 }))
  await f.module.notifyScheduledRun(s, run({ id: 'fail3', status: 'failed', finishedAt: at+3, error: 'offline' }))
  assert.equal(f.sent.length, 2)
})

test('built-in background ingestion leaves successful results in the run history', async () => {
  const f = await fixture()
  await f.module.notifyScheduledRun(
    { id: 'memory-ingest', name: 'Reconcile linked memory', source: 'default' },
    run({ result: 'PARTIAL. Saved a checkpoint.' })
  )
  assert.equal(f.sent.length, 0)
  assert.equal(f.desktop.length, 0)
})

/** The reconcile loop over a real database, with a clock the test advances. start() again is an app restart. */
async function reconciler(t) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.UTC(2026, 0, 10) })
  const home = mkdtempSync(join(tmpdir(), 'jarvis-notify-'))
  const db = await loadModule('src/main/db.ts', { './paths': { paths: { db: join(home, 'jarvis.db'), home } }, './bus': { bus: { emit() {} } } })
  db.openDb()
  t.after(() => { db.getDb().close(); rmSync(home, { recursive: true, force: true }) })
  db.kvSet('schedule:notificationsSince', Date.now() - 3600_000)
  const sent = [], desktop = [], network = { send: async () => {} }
  let app
  const settle = async () => { for (let i = 0; i < 5; i++) await tick() }
  t.after(() => app?.stopScheduleNotifications())
  return {
    db, sent, desktop, network,
    add: (id, patch = {}) => db.insertRun({ id, title: `⏱ ${id}`, trigger: 'schedule', triggerRef: id, prompt: 'p', provider: 'claude', model: null, status: 'succeeded',
      conversationKey: null, cwd: '/tmp', sessionId: null, parentRunId: null, result: `Result ${id}`, error: null, usage: null, createdAt: Date.now(), startedAt: Date.now(), finishedAt: Date.now(), ...patch }),
    changes: () => db.getDb().prepare('SELECT total_changes() n').get().n,
    async start() {
      app?.stopScheduleNotifications()
      app = await loadModule('src/main/schedule-notifications.ts', {
        electron: { Notification: class { constructor(value) { desktop.push(value.body) } on() {} show() {} } },
        './config': { cfg: () => ({ notifications: { scheduleCompletions: true } }), files: { schedules: { value: { schedules: [] } } } },
        './db': db,
        './gateways': { deliver: async (...args) => { sent.push(args[2]); await network.send() } }
      })
      app.startScheduleNotifications(() => {})
      await settle()
    },
    async advance(ms) { t.mock.timers.tick(ms); await settle() }
  }
}

test('settled runs notify once and later checks write nothing, including after a restart', async t => {
  const f = await reconciler(t)
  f.add('useful'); f.add('quiet', { result: 'NO_DIGEST' }); f.add('failed', { status: 'failed', result: null, error: 'offline' })
  await f.start()
  assert.equal(f.sent.length, 2); assert.equal(f.desktop.length, 3)
  const before = f.changes()
  await f.advance(30_000); await f.advance(30_000)
  await f.start()
  assert.equal(f.changes(), before)
  assert.equal(f.sent.length, 2); assert.equal(f.desktop.length, 3)
})

test('runs that finish while the app is down or between checks still notify', async t => {
  const f = await reconciler(t)
  f.add('while-down')
  f.add('long', { status: 'running', result: null, finishedAt: null, createdAt: Date.now() - 20 * 3600_000 })
  f.add('before-first-start', { finishedAt: Date.now() - 2 * 3600_000 })
  await f.start()
  assert.deepEqual(f.sent, ['Result while-down'])
  f.db.updateRun('long', { status: 'succeeded', result: 'Late result', finishedAt: Date.now() })
  await f.advance(30_000)
  assert.deepEqual(f.sent, ['Result while-down', 'Late result'])
})

test('a dropped connection retries until it recovers, then stops', async t => {
  const f = await reconciler(t)
  f.network.send = async () => { throw new Error('offline') }
  f.add('task')
  await f.start()
  await f.advance(30_000)
  assert.equal(f.sent.length, 1, 'waits a minute before retrying')
  await f.advance(30_000)
  assert.equal(f.sent.length, 2)
  f.network.send = async () => {}
  for (let i = 0; i < 6; i++) await f.advance(30_000)
  assert.equal(f.sent.length, 3); assert.equal(f.desktop.length, 1)
})

test('a crash during delivery is not sent again', async t => {
  const f = await reconciler(t)
  f.network.send = () => new Promise(() => {})
  f.add('task')
  await f.start()
  await f.start()
  for (let i = 0; i < 4; i++) await f.advance(30_000)
  assert.equal(f.sent.length, 1); assert.equal(f.desktop.length, 1)
  assert.equal(f.db.kvGet('schedule:completion:task').deliveries[0].state, 'uncertain')
})

test('clock changes do not repeat a notification', async t => {
  const f = await reconciler(t)
  f.add('task')
  await f.start()
  const now = Date.now()
  for (const at of [now + 3 * 86_400_000, now, now - 86_400_000, now]) { t.mock.timers.setTime(at); await f.advance(30_000) }
  assert.equal(f.sent.length, 1); assert.equal(f.desktop.length, 1)
})

test('a one-off job notifies only once its retries are over', async t => {
  const f = await reconciler(t)
  const job = (status, attempts) => f.db.getDb().prepare(`INSERT INTO jobs (id, type, payload, run_at, status, attempts, created_at, last_error, run_id)
    VALUES ('j', 'schedule', ?, 0, ?, ?, 0, 'offline', 'job:j:1') ON CONFLICT(id) DO UPDATE SET status = excluded.status, attempts = excluded.attempts`).run(JSON.stringify({ id: 'once', name: 'Once', runAt: '2026-01-10T00:00:00Z' }), status, attempts)
  job('failed', 1)
  f.add('job:j:1', { status: 'failed', result: null, error: 'offline' })
  await f.start()
  assert.equal(f.desktop.length, 0)
  job('failed', 3)
  await f.advance(30_000); await f.advance(30_000)
  assert.equal(f.desktop.length, 1); assert.equal(f.sent.length, 1)
})

test('the periodic check reads scheduled runs from their covering index', async t => {
  const f = await reconciler(t)
  const plan = f.db.getDb().prepare(`EXPLAIN QUERY PLAN SELECT id, status, finished_at AS finishedAt FROM runs
    WHERE trigger = 'schedule' AND created_at >= ? ORDER BY created_at DESC LIMIT ?`).all(0, 500).map(row => row.detail).join()
  assert.match(plan, /COVERING INDEX runs_scheduled/); assert.doesNotMatch(plan, /TEMP B-TREE/)
})
