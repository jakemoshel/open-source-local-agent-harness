import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs, { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { loadModule, tick } from './load-module.mjs'
import { atomic, read } from '../resources/updater/worker.mjs'

function makeUpdaterFixture(t, { deliverImpl } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-idle-updater-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, '.git'))
  globalThis.__BUILD_COMMIT__ = 'a'.repeat(40)
  globalThis.__SOURCE_DIR__ = root
  const origResources = process.resourcesPath
  process.resourcesPath = resolve('resources')
  t.after(() => { process.resourcesPath = origResources })

  let fsExists = 0
  let fsReads = 0
  const trackedFs = {
    ...fs,
    existsSync(p) {
      if (String(p).startsWith(root)) fsExists++
      return fs.existsSync(p)
    },
    readFileSync(p, ...args) {
      if (String(p).startsWith(root)) fsReads++
      return fs.readFileSync(p, ...args)
    }
  }

  const delivered = []
  const detached = []
  let launchShouldFail = false

  return (async () => {
    const updateJobs = await loadModule('src/main/update-jobs.ts', {
      'node:fs': trackedFs,
      './paths': { paths: { data: root, backups: root } }
    })
    const updater = await loadModule('src/main/updater.ts', {
      'node:fs': trackedFs,
      './update-jobs': updateJobs,
      electron: {
        app: { isPackaged: true, getName: () => 'Jarvis', quit() {} },
        BrowserWindow: { getAllWindows: () => [] },
        Notification: class { show() {} }
      },
      'node:child_process': {
        execFile: (_c, args, _o, cb) => cb(null, {
          stdout: args[0] === 'rev-parse' ? 'b'.repeat(40) : args[0] === 'log' ? `${'b'.repeat(40)}\tUpdate` : '',
          stderr: ''
        })
      },
      './paths': { paths: { data: root, backups: root }, expandHome: (p) => p, loadLoginEnv: async () => {}, loginEnv: () => ({ HOME: root }), resolveLoginPath: () => '/usr/bin', which: () => '/node' },
      './config': { cfg: () => ({ update: { sourceDir: root, branch: 'main', auto: false, checkHours: 24 } }) },
      './db': { audit() {}, getRun: () => null, kvGet: () => null, kvSet() {} },
      './runs': { activeRunIds: () => [], pauseRunAdmissions: () => true, resumeRunAdmissions() {} },
      './maintenance': { pendingCompletions: () => 0 },
      './provider-login': { loginsBusyForUpdate: () => false },
      './recovery': { replyTarget: () => ({ gateway: 'imessage', target: 'chat' }), continueAfterUpdate() {} },
      './gateways': {
        deliver: async (...args) => {
          if (deliverImpl) return deliverImpl(...args)
          delivered.push(args)
        }
      },
      './gateways/sender-auth': { ownerPhone: () => '+10000000000', ownerSlack: () => 'U0123ABCD', setOwnerIds: () => ({ phone: null, slack: null }) },
      './control': { controlListening: () => true },
      './bus': { bus: new EventEmitter() },
      './signing': { localSigningIdentity: async () => null },
      './system': {
        appBundlePath: () => join(root, 'Jarvis.app'),
        SELF_LABEL: 'test',
        START_JARVIS_SH: '',
        runDetached: async (...args) => {
          detached.push(args)
          if (launchShouldFail) throw new Error('transient launch error')
        }
      }
    })
    t.after(() => updater.stopUpdater())
    const job = () => read(join(root, 'updater/jobs', read(join(root, 'updater/current.json')).id, 'job.json'))
    const setPhase = (phase, workerPid = process.pid) => {
      const j = job()
      atomic(join(j.directory, 'state.json'), { jobId: j.id, commit: j.commit, phase, message: phase, workerPid, updatedAt: Date.now() })
    }
    return {
      root,
      updater,
      job,
      setPhase,
      delivered,
      detached,
      setLaunchShouldFail: (v) => { launchShouldFail = v },
      counts: () => ({ fsExists, fsReads })
    }
  })()
}

test('updater monitor stays dormant when idle and stops once an active update settles', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const f = await makeUpdaterFixture(t)

  f.updater.startUpdater()
  await tick()
  const afterBoot = f.counts()

  // Advance 60s while idle: zero monitor polls should fire.
  t.mock.timers.tick(60_000)
  await tick()
  assert.deepEqual(f.counts(), afterBoot, 'idle updater must not poll current.json')

  // Queue an update: monitor starts polling every 1s.
  await f.updater.applyUpdate({ actor: 'user' })
  const afterQueue = f.counts()
  t.mock.timers.tick(3000)
  await tick()
  assert.ok(f.counts().fsReads > afterQueue.fsReads, 'active update must poll state.json')

  // Transition to terminal succeeded state: notifies once and stops the monitor.
  f.setPhase('succeeded')
  t.mock.timers.tick(1000)
  await tick()
  assert.equal(f.delivered.length, 1)
  assert.equal(f.updater.getUpdateStatus().phase, 'succeeded')

  const afterSettled = f.counts()
  // Advance past the one-time 120s boot update check, then verify 10 minutes of zero monitor polling.
  t.mock.timers.tick(60_000)
  await tick()
  const afterBootCheck = f.counts()
  assert.ok(afterBootCheck.fsReads - afterSettled.fsReads <= 3, 'only the scheduled 120s checkForUpdates tick may run')
  t.mock.timers.tick(600_000)
  await tick()
  assert.deepEqual(f.counts(), afterBootCheck, 'settled update must stop monitor polling')
})

test('updater monitor starts at boot for an unfinished job and backs off to retryAt on dropped chat delivery', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  let attempts = 0
  const f = await makeUpdaterFixture(t, {
    deliverImpl: async () => {
      attempts++
      if (attempts === 1) throw new Error('network dropped')
    }
  })

  // Seed an unfinished verifying job on disk before startUpdater().
  await f.updater.applyUpdate({ actor: 'user' })
  f.setPhase('verifying')

  f.updater.startUpdater()
  await tick()

  // Transition to succeeded while monitor is running; first chat delivery fails.
  f.setPhase('succeeded')
  t.mock.timers.tick(1000)
  await tick()
  assert.equal(attempts, 1)

  // During the 60s backoff window (advance 50s), monitor must NOT spin at 1s.
  const duringBackoff = f.counts()
  t.mock.timers.tick(50_000)
  await tick()
  assert.deepEqual(f.counts(), duringBackoff, 'updater must sleep until notification retryAt instead of polling every 1s')

  // At 60s retryAt, monitor wakes once, retries delivery, succeeds, and stops.
  t.mock.timers.tick(10_000)
  await tick()
  assert.equal(attempts, 2)

  const afterRetrySettled = f.counts()
  // Advance past the 120s boot checkForUpdates tick, then verify 10 minutes of zero monitor polling.
  t.mock.timers.tick(60_000)
  await tick()
  const afterBootCheck = f.counts()
  assert.ok(afterBootCheck.fsReads - afterRetrySettled.fsReads <= 3, 'only the scheduled 120s checkForUpdates tick may run')
  t.mock.timers.tick(600_000)
  await tick()
  assert.deepEqual(f.counts(), afterBootCheck, 'updater must stop polling after retry succeeds')
})

test('updater keeps monitoring a retry queued while a previous failure notification is in flight', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  let releaseFirstDeliver
  let deliverCount = 0
  const f = await makeUpdaterFixture(t, {
    deliverImpl: async () => {
      deliverCount++
      if (deliverCount === 1) await new Promise((r) => { releaseFirstDeliver = r })
    }
  })

  f.updater.startUpdater()
  await tick()
  const first = await f.updater.applyUpdate({ actor: 'user' })
  f.setPhase('failed')

  // Trigger pollUpdateJob for the failed job; it suspends in deliver().
  t.mock.timers.tick(1000)
  await tick()
  assert.equal(deliverCount, 1)

  // While the first failure notification is still in flight, queue a retry update.
  const retry = await f.updater.applyUpdate({ actor: 'user' })
  assert.notEqual(retry.jobId, first.jobId)

  // Finish the first job's delivery — it must NOT shut off the new job's monitor.
  releaseFirstDeliver()
  await tick()

  // Advance the new job to succeeded and verify the monitor is still active and settles it.
  f.setPhase('succeeded')
  t.mock.timers.tick(1000)
  await tick()
  assert.equal(f.updater.getUpdateStatus().jobId, retry.jobId)
  assert.equal(f.updater.getUpdateStatus().phase, 'succeeded')
  assert.equal(deliverCount, 2)
})

test('nextJobRunAt uses covering partial index and matches brute-force scan across 200 randomized mutations', async (t) => {
  const db = await loadModule('src/main/db.ts', { './paths': { paths: { db: ':memory:' } } })
  db.openDb()
  t.after(() => db.getDb().close())
  const jobs = await loadModule('src/main/durable-jobs.ts', { './db': db })
  const rawDb = db.getDb()

  // Verify EXPLAIN QUERY PLAN uses partial index jobs_retryable_due without a table scan or temp B-tree.
  const plan = rawDb.prepare(
    `EXPLAIN QUERY PLAN SELECT MIN(run_at) AS next_run_at FROM jobs INDEXED BY jobs_retryable_due
     WHERE status IN ('pending', 'failed') AND attempts < 3 AND last_error IS NOT 'cancelled' AND last_error IS NOT 'abandoned'`
  ).all()
  const details = plan.map((r) => r.detail).join(' ')
  assert.match(details, /USING (COVERING )?INDEX jobs_retryable_due/i)
  assert.doesNotMatch(details, /SCAN|TEMP B-TREE/i)
  assert.equal(jobs.nextJobRunAt(), null)

  // Deterministic PRNG for randomized parity test.
  let seed = 0x12345678
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 0x100000000
  }

  const refNextRunAt = () => {
    const rows = rawDb.prepare('SELECT * FROM jobs').all()
    let min = null
    for (const r of rows) {
      if ((r.status === 'pending' || r.status === 'failed') && r.attempts < 3 && r.last_error !== 'cancelled' && r.last_error !== 'abandoned') {
        if (min === null || r.run_at < min) min = r.run_at
      }
    }
    return min
  }

  const ids = []
  const base = Date.now()
  for (let step = 0; step < 200; step++) {
    const op = Math.floor(rand() * 6)
    if (op === 0 || ids.length === 0) {
      const s = { id: `rnd-${step}`, kind: 'reminder', cron: '', runAt: new Date(base + Math.floor(rand() * 600_000) - 60_000).toISOString(), prompt: `p-${step}`, enabled: true }
      const j = jobs.ensureJob(s)
      ids.push(j.id)
    } else {
      const id = ids[Math.floor(rand() * ids.length)]
      const row = rawDb.prepare('SELECT * FROM jobs WHERE id = ?').get(id)
      if (!row) continue
      if (op === 1) {
        jobs.claimJob(id)
      } else if (op === 2) {
        jobs.deferJob(id, base + Math.floor(rand() * 600_000))
      } else if (op === 3 && row.status === 'running') {
        jobs.releaseJob(row, 'released')
      } else if (op === 4 && row.status === 'running') {
        const outcome = rand()
        if (outcome < 0.33) jobs.finishJob({ id: row.run_id, status: 'succeeded', result: 'ok' })
        else if (outcome < 0.66) jobs.finishJob({ id: row.run_id, status: 'failed', error: 'boom' })
        else jobs.finishJob({ id: row.run_id, status: 'cancelled' })
      } else if (op === 5) {
        jobs.abandonJobs([id])
      }
    }
    assert.equal(jobs.nextJobRunAt(), refNextRunAt(), `parity mismatch at step ${step}`)
  }
})

test('scheduler sleeps at 60s fallback when idle, fires delayed/retried/released jobs on time, and recovers out-of-band DB updates', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-idle-sched-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = await loadModule('src/main/db.ts', { './paths': { paths: { db: join(dir, 'harness.db'), home: dir } } })
  db.openDb()
  t.after(() => db.getDb().close())
  const durableJobs = await loadModule('src/main/durable-jobs.ts', { './db': db })

  let runnableCalls = 0
  const trackedJobs = {
    ...durableJobs,
    runnableJobs(...args) { runnableCalls++; return durableJobs.runnableJobs(...args) }
  }

  const bus = new EventEmitter()
  const schedules = { value: { schedules: [] }, write(v) { this.value = v; bus.emit('config:changed', 'schedules') } }
  const started = []
  let failNextRun = false
  let throwOnStart = false

  const scheduler = await loadModule('src/main/scheduler.ts', {
    './db': db,
    './durable-jobs': trackedJobs,
    './bus': { bus },
    './watch': { checkWatch: async () => ({ matched: false, evidence: '' }) },
    './maintenance': { holdCompletion: () => () => {} },
    './config': { cfg: () => ({ timezone: 'UTC', wakingHours: { start: 0, end: 24 } }), files: { schedules }, hasGranolaConnection: () => false },
    './runs': {
      startRun(input) {
        if (throwOnStart) throw new Error('admissions paused')
        started.push({ id: input.jobRunId, at: Date.now() })
        const status = failNextRun ? 'failed' : 'succeeded'
        failNextRun = false
        db.insertRun({
          id: input.jobRunId, title: input.title, trigger: 'schedule', triggerRef: input.triggerRef,
          prompt: input.prompt, provider: 'codex', model: null, status,
          conversationKey: null, cwd: dir, sessionId: null, parentRunId: null,
          result: status === 'succeeded' ? 'done' : null, error: status === 'failed' ? 'transient' : null,
          usage: null, createdAt: Date.now(), startedAt: Date.now(), finishedAt: Date.now()
        })
        return db.getRun(input.jobRunId)
      },
      waitForRun: async (id) => db.getRun(id)
    },
    './schedule-notifications': { notifyScheduledRun: async () => {} }
  })
  t.after(() => scheduler.stopScheduler())

  scheduler.startScheduler()
  const callsAfterBoot = runnableCalls

  // 1. Idle for 59s: zero runnableJobs() queries (old 1s poller ran 59 queries).
  t.mock.timers.tick(59_000)
  assert.equal(runnableCalls, callsAfterBoot, 'idle scheduler must not poll before 60s safety fallback')

  // At 60s, safety fallback fires (+ initial 60s catchUpSchedules).
  t.mock.timers.tick(1000)
  assert.ok(runnableCalls > callsAfterBoot)

  // 2. Enqueue a delayed job +5000ms in the future via config:changed; fires on time at +5000ms.
  const t0 = Date.now()
  failNextRun = true // first attempt fails -> schedules retry at +30s
  schedules.write({
    schedules: [{
      id: 'delayed-retry', name: 'Delayed Retry', kind: 'reminder', cron: '',
      runAt: new Date(t0 + 5000).toISOString(),
      prompt: 'Ping', enabled: true, wakingHoursOnly: false
    }]
  })
  t.mock.timers.tick(0) // flush queued catch-up
  const callsBeforeDelay = runnableCalls
  assert.equal(started.length, 0)

  t.mock.timers.tick(4999)
  assert.equal(runnableCalls, callsBeforeDelay, 'must sleep until MIN(run_at) without 1s polling')
  t.mock.timers.tick(1)
  await tick()
  assert.equal(started.length, 1)
  assert.equal(started[0].at, t0 + 5000, 'delayed job must fire right on time')

  // 3. Failed attempt #1 scheduled retry at +30_000ms; must sleep 30s and fire attempt #2 on time!
  const callsBeforeRetry = runnableCalls
  t.mock.timers.tick(29_999)
  assert.equal(runnableCalls, callsBeforeRetry, 'must sleep until retry run_at without 1s polling')
  t.mock.timers.tick(1)
  await tick()
  assert.equal(started.length, 2)
  assert.match(started[1].id, /:2$/)

  // 4. Admission-refused job released and resumed via admissions:resumed fires immediately.
  const t1 = Date.now()
  throwOnStart = true
  schedules.write({
    schedules: [{
      id: 'admit-job', name: 'Admit Job', kind: 'reminder', cron: '',
      runAt: new Date(t1).toISOString(),
      prompt: 'Admit', enabled: true, wakingHoursOnly: false
    }]
  })
  t.mock.timers.tick(0)
  await tick()
  assert.equal(started.length, 2) // refused

  throwOnStart = false
  bus.emit('admissions:resumed')
  t.mock.timers.tick(0)
  await tick()
  assert.equal(started.length, 3)

  // 5. Out-of-band direct SQLite insert/update is still picked up by the 60s safety fallback.
  const t2 = Date.now()
  const oobSched = {
    id: 'oob-job', name: 'OOB Job', kind: 'reminder', cron: '',
    runAt: new Date(t2 + 1000).toISOString(),
    prompt: 'OOB', enabled: true, wakingHoursOnly: false
  }
  schedules.value = { schedules: [oobSched] } // bypass config:changed
  durableJobs.ensureJob(oobSched) // bypass scheduler mutation hooks
  t.mock.timers.tick(60_000)
  await tick()
  assert.equal(started.length, 4, '60s safety fallback must pick up out-of-band DB jobs')
})

test('scheduler survives crash-recovered running jobs and transient DB errors without losing the timer', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-idle-recover-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = await loadModule('src/main/db.ts', { './paths': { paths: { db: join(dir, 'harness.db'), home: dir } } })
  db.openDb()
  t.after(() => db.getDb().close())
  const durableJobs = await loadModule('src/main/durable-jobs.ts', { './db': db })

  const s = {
    id: 'crash-running', name: 'Crash Running', kind: 'reminder', cron: '',
    runAt: new Date(Date.now() - 1000).toISOString(),
    prompt: 'Recover me', enabled: true, wakingHoursOnly: false
  }
  const job = durableJobs.ensureJob(s)
  const claim = durableJobs.claimJob(job.id)
  // Seed an unfinished run record (simulating crash while run was still marked running).
  db.insertRun({
    id: claim.run_id, title: '⏱ Crash Running', trigger: 'schedule', triggerRef: s.id,
    prompt: s.prompt, provider: 'codex', model: null, status: 'running',
    conversationKey: null, cwd: dir, sessionId: null, parentRunId: null,
    result: null, error: null, usage: null, createdAt: Date.now(), startedAt: Date.now(), finishedAt: null
  })

  let failNextQuery = true
  const flakyJobs = {
    ...durableJobs,
    nextJobRunAt() {
      if (failNextQuery) { failNextQuery = false; throw new Error('SQLITE_BUSY') }
      return durableJobs.nextJobRunAt()
    }
  }

  const notices = []
  const schedules = { value: { schedules: [s] }, write(v) { this.value = v } }
  const scheduler = await loadModule('src/main/scheduler.ts', {
    './db': db,
    './durable-jobs': flakyJobs,
    './bus': { bus: new EventEmitter() },
    './watch': { checkWatch: async () => ({ matched: false, evidence: '' }) },
    './maintenance': { holdCompletion: () => () => {} },
    './config': { cfg: () => ({ timezone: 'UTC', wakingHours: { start: 0, end: 24 } }), files: { schedules }, hasGranolaConnection: () => false },
    './runs': { startRun: () => { throw new Error('unexpected') }, waitForRun: () => new Promise(() => {}) },
    './schedule-notifications': { notifyScheduledRun: async (_s, run) => notices.push(run.result) }
  })
  t.after(() => scheduler.stopScheduler())

  // Boot sees the orphaned running job (and survives SQLITE_BUSY on nextJobRunAt).
  scheduler.startScheduler()

  // Runs recovery marks the orphaned run finished 1s later; active recovery poll settles it promptly.
  db.updateRun(claim.run_id, { status: 'succeeded', result: 'recovered output', finishedAt: Date.now() })
  t.mock.timers.tick(1000)
  await tick()
  assert.deepEqual(notices, ['recovered output'])
})
