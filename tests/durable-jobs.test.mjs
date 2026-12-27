import test from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadModule, tick } from './load-module.mjs'

const worker = process.argv[2] === '--job-worker'
if (worker) {
  const [, , , home, mode] = process.argv
  const db = await loadModule('src/main/db.ts', { './paths': { paths: { db: join(home, 'harness.db') } } })
  db.openDb()
  const schedules = { value: { schedules: [{
    id: 'recover', kind: 'reminder', name: 'Recovery check', prompt: 'A recovered reminder', cron: '',
    runAt: '2020-01-01T00:00:00Z', wakingHoursOnly: false, enabled: mode === 'interrupt'
  }] }, write(value) { this.value = value } }
  const notices = []
  const scheduler = await loadModule('src/main/scheduler.ts', {
    './db': db,
    './config': { files: { schedules }, cfg: () => ({ timezone: 'UTC' }), hasGranolaConnection: () => false },
    './watch': { checkWatch() { throw new Error('Unexpected watch') } },
    './maintenance': { holdCompletion: () => () => {} },
    './runs': {
      startRun(input) {
        const id = input.jobRunId
        db.insertRun({ id, title: input.title, trigger: 'schedule', triggerRef: input.triggerRef,
          prompt: input.prompt, provider: 'codex', model: null, status: 'running',
          conversationKey: null, cwd: home, sessionId: null, parentRunId: null,
          result: null, error: null, usage: null, createdAt: Date.now(), startedAt: Date.now(), finishedAt: null })
        process.send({ started: id })
        return db.getRun(id)
      },
      waitForRun(id) {
        if (mode === 'interrupt') return new Promise(() => {})
        return Promise.resolve(db.updateRun(id, { status: 'succeeded', result: 'A recovered reminder', finishedAt: Date.now() }))
      }
    },
    './schedule-notifications': { notifyScheduledRun: async (_schedule, run) => notices.push(run.result) }
  })
  scheduler.startScheduler()
  if (mode !== 'interrupt') {
    // Advance a retry deadline without sleeping for thirty seconds.
    db.getDb().exec('UPDATE jobs SET run_at = 0 WHERE status = \'failed\'')
    scheduler.catchUpSchedules()
    await tick()
    scheduler.catchUpSchedules()
    scheduler.stopScheduler()
    const job = db.getDb().prepare('SELECT * FROM jobs').get()
    process.send({ job, notices }, () => process.disconnect())
  }
} else {
  test('SIGKILL leaves a claimed job recoverable, and restarting after success does not run it again', { timeout: 15000 }, async t => {
    const home = mkdtempSync(join(tmpdir(), 'jarvis-jobs-'))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const start = mode => {
      const child = fork(fileURLToPath(import.meta.url), ['--job-worker', home, mode], { execArgv: [] })
      t.after(() => child.kill())
      return child
    }
    const first = start('interrupt')
    const started = await once(first, 'message')
    assert.match(started[0].started, /^job:[a-f0-9]+:1$/)
    const killed = once(first, 'exit')
    first.kill('SIGKILL')
    assert.deepEqual(await killed, [null, 'SIGKILL'])

    const run = async () => {
      const child = start('recover')
      const messages = []
      child.on('message', message => messages.push(message))
      assert.deepEqual(await once(child, 'exit'), [0, null])
      return messages
    }
    const [retried, finished] = await run()
    assert.match(retried.started, /:2$/)
    assert.equal(finished.job.status, 'done')
    assert.equal(finished.job.attempts, 2)
    assert.deepEqual(finished.notices, ['A recovered reminder'])
    const [reopened] = await run()
    assert.equal(reopened.job.status, 'done')
    assert.deepEqual(reopened.notices, [])
  })

  test('three attempts with whitespace-only output leave a durable failure', async () => {
    const db = await loadModule('src/main/db.ts', { './paths': { paths: { db: ':memory:' } } })
    const jobs = await loadModule('src/main/durable-jobs.ts', { './db': db })
    db.openDb()
    try {
      const job = jobs.ensureJob({ id: 'empty', runAt: new Date().toISOString() })
      for (let attempt = 1; attempt <= 3; attempt++) {
        const claim = jobs.claimJob(job.id)
        assert.equal(claim.attempts, attempt)
        assert.equal(jobs.claimJob(job.id), undefined)
        const failed = jobs.finishJob({ id: claim.run_id, status: 'succeeded', result: ' \t\n ' })
        assert.equal(failed.status, 'failed')
        assert.equal(failed.last_error, 'Completed without output')
      }
      assert.equal(jobs.claimJob(job.id), undefined)
      assert.deepEqual(jobs.runnableJobs(Date.now() + 60000), [])
    } finally { db.getDb().close() }
  })

  test('a refused owner send and subsequent confirmed delivery are separate append-only receipts', async t => {
    const home = mkdtempSync(join(tmpdir(), 'jarvis-actions-'))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const log = await loadModule('src/main/action-log.ts', { './paths': { paths: { home } } })
    const db = await loadModule('src/main/db.ts', { './paths': { paths: { db: ':memory:' } }, './action-log': log })
    db.openDb()
    t.after(() => db.getDb().close())
    const authority = await loadModule('src/main/outbound-authority.ts', { './db': db })
    await authority.handleOwnerSend('/send slack C123\nhello', 'slack:C123', '123', async () => assert.fail('Refused send reached transport'))
    const file = join(home, 'actions.jsonl')
    const first = readFileSync(file, 'utf8')
    assert.equal(JSON.parse(first).action, 'refusal')
    assert.match(await log.didSend('outbound'), /refusal refused/)
    await log.actionContext.run('job:example:2', () => log.recordSend('slack:C123', 'hello world', async () => {}))
    const final = readFileSync(file, 'utf8')
    assert.ok(final.startsWith(first))
    assert.equal(JSON.parse(final.slice(first.length)).job_id, 'example')
    assert.match(await log.didSend('hello world'), /A matching send was confirmed/)
    assert.match(await log.didSend('job:example:2'), /A matching send was confirmed/)
  })

  test('tool_call events stay in SQLite and do not bloat actions.jsonl', async t => {
    const home = mkdtempSync(join(tmpdir(), 'jarvis-toolcall-'))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const log = await loadModule('src/main/action-log.ts', { './paths': { paths: { home } } })
    const db = await loadModule('src/main/db.ts', { './paths': { paths: { db: ':memory:' } }, './action-log': log })
    db.openDb()
    t.after(() => db.getDb().close())
    db.insertRun({
      id: 'run-tc', title: 'tool call test', provider: 'claude', model: null, status: 'running',
      trigger: 'app', triggerRef: null, conversationKey: null, cwd: home, prompt: 'test',
      sessionId: null, parentRunId: null, result: null, error: null, usage: null,
      createdAt: Date.now(), startedAt: Date.now(), finishedAt: null
    })
    for (let i = 0; i < 10; i++) {
      db.appendEvent('run-tc', 'tool_call', { id: `tc-${i}`, name: 'Bash', input: { command: 'ls' } })
      log.recordAction('tool_call', 'Bash', 'succeeded', null, 'run-tc')
    }
    assert.equal(existsSync(join(home, 'actions.jsonl')), false)
    assert.equal(db.listEvents('run-tc').length, 10)
    log.recordAction('reminder', 'desktop', 'succeeded', null, 'job:rem:1', 'take a break')
    assert.equal(existsSync(join(home, 'actions.jsonl')), true)
    assert.match(await log.didSend('take a break'), /No matching send was confirmed[\s\S]*reminder succeeded/)
  })

  test('didSend handles newest-5 ordering, older confirmed sends, crash-truncated lines, UTF-8 chunk boundaries, overwrites, and concurrency', async t => {
    const home = mkdtempSync(join(tmpdir(), 'jarvis-didsend-edge-'))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const log = await loadModule('src/main/action-log.ts', { './paths': { paths: { home } } })
    const file = join(home, 'actions.jsonl')

    // 1. Old confirmed send followed by 6 newer refusals + >300 KiB of tool_call filler + UTF-8 receipt spanning chunk boundary
    const lines = []
    lines.push(JSON.stringify({ timestamp: '2026-01-01T00:00:00.000Z', job_id: 'shared-key', action: 'send', target: 'slack:C0', result: 'sent', error: null, text: 'shared-key original' }))
    for (let i = 0; i < 2500; i++) {
      lines.push(JSON.stringify({ timestamp: '2026-01-02T00:00:00.000Z', job_id: `tc-${i}`, action: 'tool_call', target: 'Bash', result: 'requested', error: null, text: 'x'.repeat(120) }))
    }
    lines.push(JSON.stringify({ timestamp: '2026-01-03T00:00:00.000Z', job_id: 'utf8-job', action: 'send', target: 'slack:C_UTF8', result: 'sent', error: null, text: 'café 🚀 日本語 marker' }))
    for (let i = 1; i <= 6; i++) {
      lines.push(JSON.stringify({ timestamp: `2026-01-04T00:00:0${i}.000Z`, job_id: 'shared-key', action: 'refusal', target: `slack:C${i}`, result: 'refused', error: 'blocked', text: `shared-key refusal ${i}` }))
    }
    // Simulate a truncated mid-write crash line without a trailing newline
    writeFileSync(file, lines.join('\n') + '\n{"timestamp":"2026-01-05","action":"send","broken', { mode: 0o600 })

    // Concurrent cold didSend calls must return identical, non-duplicated results
    const [resA, resB, utf8Res] = await Promise.all([
      log.didSend('shared-key'),
      log.didSend('shared-key'),
      log.didSend('café 🚀 日本語')
    ])
    assert.equal(resA, resB)
    const hitLines = resA.split('\n')
    assert.equal(hitLines[0], 'A matching send was confirmed.')
    assert.equal(hitLines.length, 6) // 1 summary + 5 newest hits
    assert.match(hitLines[1], /slack:C6/)
    assert.match(hitLines[5], /slack:C2/)
    assert.match(utf8Res, /A matching send was confirmed[\s\S]*slack:C_UTF8/)

    // 2. Appending a new newline + durable receipt after the truncated line recovers cleanly
    appendFileSync(file, '\n', { mode: 0o600 })
    await log.recordSend('slack:C_NEW', 'post-crash delivery', async () => {})
    assert.match(await log.didSend('post-crash delivery'), /A matching send was confirmed[\s\S]*slack:C_NEW/)

    // 3. In-place overwrite (same inode) invalidates the cached index
    writeFileSync(file, JSON.stringify({ timestamp: '2026-02-01T00:00:00.000Z', job_id: 'fresh', action: 'send', target: 'slack:C_FRESH', result: 'sent', error: null, text: 'brand new log' }) + '\n', { mode: 0o600 })
    assert.match(await log.didSend('shared-key'), /No matching send, reminder, or refusal is recorded/)
    assert.match(await log.didSend('brand new log'), /A matching send was confirmed[\s\S]*slack:C_FRESH/)

    // 4. Same-size in-place edit to a middle receipt (same head/tail fingerprints, different mtime) invalidates the cache
    const midLines = [
      JSON.stringify({ timestamp: '2026-02-01T00:00:00.000Z', job_id: 'head-job', action: 'send', target: 'slack:C_HEAD', result: 'sent', error: null, text: 'head receipt padding 1234567890' }),
      JSON.stringify({ timestamp: '2026-02-01T00:00:01.000Z', job_id: 'mid-job', action: 'send', target: 'slack:C_MID1', result: 'sent', error: null, text: 'middle receipt AAAA' }),
      JSON.stringify({ timestamp: '2026-02-01T00:00:02.000Z', job_id: 'tail-job', action: 'send', target: 'slack:C_TAIL', result: 'sent', error: null, text: 'tail receipt padding 1234567890' })
    ]
    writeFileSync(file, midLines.join('\n') + '\n', { mode: 0o600 })
    assert.match(await log.didSend('middle receipt AAAA'), /A matching send was confirmed/)
    const edited = midLines.join('\n').replace('middle receipt AAAA', 'middle receipt BBBB') + '\n'
    await new Promise(resolve => setTimeout(resolve, 15))
    writeFileSync(file, edited, { mode: 0o600 })
    assert.match(await log.didSend('middle receipt AAAA'), /No matching send, reminder, or refusal is recorded/)
    assert.match(await log.didSend('middle receipt BBBB'), /A matching send was confirmed/)
  })

  test('recordSend durably records unconfirmed receipt when a connection drops mid-flight', async t => {
    const home = mkdtempSync(join(tmpdir(), 'jarvis-drop-'))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const log = await loadModule('src/main/action-log.ts', { './paths': { paths: { home } } })

    const server = createServer(socket => {
      socket.once('data', () => socket.destroy())
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => server.close())
    const { port } = server.address()

    await assert.rejects(() => log.recordSend('slack:C_DROP', 'dropped payload', () => new Promise((resolve, reject) => {
      const client = createConnection({ host: '127.0.0.1', port }, () => client.write('POST /send'))
      client.on('close', () => {
        const err = Object.assign(new Error('Connection dropped'), { noRetry: true })
        reject(err)
      })
      client.on('error', () => {})
    })), /Connection dropped/)

    // Simulate restart by loading a fresh module instance pointing at the same home
    const restarted = await loadModule('src/main/action-log.ts', { './paths': { paths: { home } } })
    const receipt = await restarted.didSend('dropped payload')
    assert.match(receipt, /No matching send was confirmed/)
    assert.match(receipt, /send unconfirmed · slack:C_DROP/)
  })
}

if (!worker) test('a stopped one-off stays stopped across restart and late completion', async t => {
  const home = mkdtempSync(join(tmpdir(), 'jarvis-stop-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const open = async () => {
    const db = await loadModule('src/main/db.ts', { './paths': { paths: { db: join(home, 'test.db') } } })
    db.openDb()
    return { db, jobs: await loadModule('src/main/durable-jobs.ts', { './db': db }) }
  }
  const first = await open()
  const job = first.jobs.ensureJob({ id: 'stop', runAt: new Date().toISOString() })
  const claim = first.jobs.claimJob(job.id)
  const stopped = first.jobs.finishJob({ id: claim.run_id, status: 'cancelled' })
  assert.equal(stopped.attempts, 1)
  first.db.getDb().close()
  const { db, jobs } = await open()
  t.after(() => db.getDb().close())
  assert.equal(jobs.finishJob({ id: claim.run_id, status: 'succeeded', result: 'late' }), undefined)
  assert.deepEqual(jobs.runnableJobs(Date.now() + 86400000), [])
  assert.equal(jobs.claimJob(job.id), undefined)
})

if (!worker) test('runnableJobs uses partial index without temp B-tree and excludes terminal/future rows', async t => {
  const db = await loadModule('src/main/db.ts', { './paths': { paths: { db: ':memory:' } } })
  const raw = db.openDb()
  t.after(() => raw.close())
  const jobs = await loadModule('src/main/durable-jobs.ts', { './db': db })
  const now = Date.now()

  const duePending = jobs.ensureJob({ id: 'due-pending', runAt: new Date(now - 2000).toISOString() })
  const futurePending = jobs.ensureJob({ id: 'future-pending', runAt: new Date(now + 60_000).toISOString() })
  const running = jobs.ensureJob({ id: 'running', runAt: new Date(now - 3000).toISOString() })
  jobs.claimJob(running.id)
  const retryableFailed = jobs.ensureJob({ id: 'retry-failed', runAt: new Date(now - 1000).toISOString() })
  const c1 = jobs.claimJob(retryableFailed.id)
  jobs.finishJob({ id: c1.run_id, status: 'failed', error: 'transient' })
  raw.prepare('UPDATE jobs SET run_at = ? WHERE id = ?').run(now - 1000, retryableFailed.id)
  const cancelled = jobs.ensureJob({ id: 'cancelled', runAt: new Date(now - 4000).toISOString() })
  const c2 = jobs.claimJob(cancelled.id)
  jobs.finishJob({ id: c2.run_id, status: 'cancelled' })
  const done = jobs.ensureJob({ id: 'done', runAt: new Date(now - 5000).toISOString() })
  const c3 = jobs.claimJob(done.id)
  jobs.finishJob({ id: c3.run_id, status: 'succeeded', result: 'ok' })

  const due = jobs.runnableJobs(now)
  assert.deepEqual(due.map(j => j.id), [running.id, duePending.id, retryableFailed.id])
  assert.ok(!due.some(j => j.id === futurePending.id || j.id === cancelled.id || j.id === done.id))

  const plan = raw.prepare(`EXPLAIN QUERY PLAN SELECT * FROM jobs WHERE status = 'running'
    UNION ALL
    SELECT * FROM jobs INDEXED BY jobs_retryable_due
    WHERE status IN ('pending', 'failed') AND attempts < 3 AND last_error IS NOT 'cancelled' AND last_error IS NOT 'abandoned' AND run_at <= ?
    ORDER BY run_at`).all(now)
  assert.ok(plan.some(r => r.detail.includes('jobs_retryable_due')), `expected partial index in plan: ${JSON.stringify(plan)}`)
  assert.ok(!plan.some(r => r.detail.includes('TEMP B-TREE')), `unexpected temp B-tree in plan: ${JSON.stringify(plan)}`)
})

if (!worker) test('abandonJobs deletes unattempted pending orphans, marks attempted ones abandoned (revivable on restore), and ignores running/done jobs', async t => {
  const db = await loadModule('src/main/db.ts', { './paths': { paths: { db: ':memory:' } } })
  const raw = db.openDb()
  t.after(() => raw.close())
  const jobs = await loadModule('src/main/durable-jobs.ts', { './db': db })
  const now = Date.now()

  const unattempted = jobs.ensureJob({ id: 'unattempted', runAt: new Date(now - 1000).toISOString() })
  const attemptedSched = { id: 'attempted', runAt: new Date(now - 1000).toISOString() }
  const attempted = jobs.ensureJob(attemptedSched)
  const c1 = jobs.claimJob(attempted.id)
  jobs.finishJob({ id: c1.run_id, status: 'failed', error: 'err' })
  raw.prepare('UPDATE jobs SET run_at = ? WHERE id = ?').run(now - 1000, attempted.id)
  const running = jobs.ensureJob({ id: 'running', runAt: new Date(now - 1000).toISOString() })
  jobs.claimJob(running.id)
  const done = jobs.ensureJob({ id: 'done', runAt: new Date(now - 1000).toISOString() })
  const c2 = jobs.claimJob(done.id)
  jobs.finishJob({ id: c2.run_id, status: 'succeeded', result: 'ok' })

  jobs.abandonJobs([unattempted.id, attempted.id, running.id, done.id])

  assert.equal(raw.prepare('SELECT * FROM jobs WHERE id = ?').get(unattempted.id), undefined)
  const attemptedRow = raw.prepare('SELECT * FROM jobs WHERE id = ?').get(attempted.id)
  assert.equal(attemptedRow.status, 'failed')
  assert.equal(attemptedRow.last_error, 'abandoned')
  assert.equal(raw.prepare('SELECT status FROM jobs WHERE id = ?').get(running.id).status, 'running')
  assert.equal(raw.prepare('SELECT status FROM jobs WHERE id = ?').get(done.id).status, 'done')
  assert.deepEqual(jobs.runnableJobs(now).map(j => j.id), [running.id])

  // Restoring the original schedule revives an abandoned job with its remaining retries
  const revived = jobs.ensureJob(attemptedSched)
  assert.equal(revived.last_error, null)
  assert.equal(revived.attempts, 1)
  const c3 = jobs.claimJob(revived.id)
  assert.equal(c3.attempts, 2)
})
