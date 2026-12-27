import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:net'
import { promisify } from 'node:util'
import { EventEmitter } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { loadModule } from './load-module.mjs'

const rsi = await loadModule('src/shared/rsi.ts')
const scope = { size: 'small', reason: 'Known local fix', files: ['one.ts'], components: ['runtime'], estimatedMinutes: 10, validation: 'checks', priority: 65 }
test('RSI defaults, saved-config migration and review-driven routing', () => {
  const settings = rsi.rsiSettingsSchema.parse({ enabled: true, maxPerDay: 100 })
  assert.equal(settings.small.model, 'sonnet'); assert.equal(settings.large.model, 'sol')
  assert.equal(settings.maxAttempts, 0); assert.equal(settings.maxPerDay, 100)
  assert.equal(rsi.routeAssessment(scope, settings).size, 'small')
  for (const change of [{ files: ['a', 'b', 'c', 'd'] }, { components: ['a', 'b'] }, { estimatedMinutes: 31 }, { size: 'large' }]) assert.equal(rsi.routeAssessment({ ...scope, ...change }, settings).size, 'large')
  assert.equal(rsi.routeAssessment({ ...scope, files: ['a', 'b', 'c', 'd'] }, { ...settings, smallMaxFiles: 4 }).size, 'small')
  assert.equal(rsi.routeAssessment({ ...scope, priority: 100 }, settings).size, 'small', 'severity does not inflate implementation size')
  assert.throws(() => rsi.assessmentSchema.parse({ ...scope, reason: '' }))
})

test('incremental context FTS refreshes edits, removes deleted/forgotten records and separates profiles', async t => {
  const root = mkdtempSync(join(tmpdir(), 'rsi-context-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  const db = new DatabaseSync(':memory:'); t.after(() => db.close())
  const file = join(root, 'deploy.md'), other = join(root, 'other.md')
  writeFileSync(file, '---\nid: deployment\naliases: [shipping]\n---\nRelease to Kubernetes with helm')
  writeFileSync(other, 'Persistent unrelated content')
  let profile = 'owner'
  const c = await loadModule('src/main/context.ts', {
    './config': { cfg: () => ({ memory: { contextRoots: [root] } }) }, './paths': { expandHome: x => x },
    './db': { getDb: () => db, kvGet() {}, kvSet() {}, listRuns: () => [] }, './rsi-metrics': { recordRsiMetric() {} }
  })
  assert.equal(c.contextSearch('shipping')[0].id, 'deployment')
  assert.equal(c.contextSearch('Kubernetes')[0].id, 'deployment')
  const unchanged = c.records().find(r => r.path === other)
  writeFileSync(file, '---\nid: deployment\n---\nRelease to Nomad')
  c.invalidateContext()
  assert.equal(c.contextSearch('Kubernetes').length, 0); assert.equal(c.contextSearch('Nomad').length, 1)
  assert.equal(c.records().find(r => r.path === other), unchanged, 'unchanged markdown is not reparsed')
  writeFileSync(file, '---\nid: deployment\nstatus: forgotten\n---\nRelease to Nomad')
  c.invalidateContext(); assert.equal(c.contextSearch('Nomad').length, 0)
  assert.equal(db.prepare("SELECT body FROM context_fts WHERE path = ?").get(file).body, '')
  rmSync(file); c.invalidateContext(); c.records()
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM context_stamps WHERE path = ?').get(file).n, 0)
  profile = 'member'; assert.equal(c.contextSearch('unrelated').length, 1)
})

test('run and updater measurements use observed duration and installed commit buckets', async t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close())
  db.exec('CREATE TABLE rsi_metrics(id INTEGER PRIMARY KEY, ts INTEGER, commit_sha TEXT, kind TEXT, data TEXT); CREATE TABLE events(run_id TEXT, type TEXT, data TEXT)')
  const insert = db.prepare('INSERT INTO events VALUES (?, ?, ?)')
  insert.run('r', 'tool_result', JSON.stringify({ isError: true })); insert.run('r', 'user', JSON.stringify({ text: 'Deploy instead of testing' })); insert.run('r', 'user', JSON.stringify({ text: 'I meant staging', steering: true }))
  const bus = new EventEmitter()
  const m = await loadModule('src/main/rsi-metrics.ts', {
    './bus': { bus }, './db': { getDb: () => db }
  })
  m.startRsiMetrics()
  bus.emit('run:finished', { id: 'r', createdAt: 1, startedAt: 2, finishedAt: 102, status: 'succeeded', provider: 'claude', model: 'sonnet' }, 'task')
  bus.emit('update:status', { state: 'building', phase: 'building', remoteCommit: 'next-commit' })
  bus.emit('update:status', { state: 'available', phase: 'ready', remoteCommit: 'next-commit' })
  const rows = m.rsiStatistics()
  assert.equal(rows.find(r => r.kind === 'task').durationMs, 100)
  assert.equal(rows.find(r => r.kind === 'task').toolErrors, 1)
  assert.equal(rows.find(r => r.kind === 'task').corrections, 1)
  assert.equal(rows.find(r => r.kind === 'build').commit, 'next-commit')
})

test('private eval capture keeps only trusted correction categories and replay checks the trace', async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE rsi_metrics (id INTEGER PRIMARY KEY, ts INTEGER, commit_sha TEXT, kind TEXT, data TEXT);
    CREATE TABLE events (run_id TEXT, type TEXT, data TEXT);
    CREATE TABLE runs (id TEXT, conversation_key TEXT, created_at INTEGER);
    CREATE TABLE correction_cases (id INTEGER PRIMARY KEY, ts INTEGER, run_id TEXT, category TEXT, UNIQUE (run_id, category));
    INSERT INTO runs VALUES ('earlier', 'chat', 1), ('corrected', 'chat', 2);
  `)
  const add = db.prepare('INSERT INTO events VALUES (?, ?, ?)')
  const evidence = [
    { text: 'I meant to use customer Mira at private@example.test, API_KEY=secret' },
    { text: 'Next time remember this', provenance: 'message attachment' },
    { text: 'That was wrong', steering: true },
    { text: 'Do not do that again', steering: true }
  ]
  for (const data of evidence) add.run('corrected', 'user', JSON.stringify(data))
  const bus = new EventEmitter()
  const metrics = await loadModule('src/main/rsi-metrics.ts', { './bus': { bus }, './db': { getDb: () => db } })
  metrics.startRsiMetrics()
  const run = { id: 'corrected', createdAt: 2, finishedAt: 3, conversationKey: 'chat', trigger: 'imessage', status: 'succeeded' }
  bus.emit('run:finished', run, 'task')
  bus.emit('run:finished', run, 'task')
  bus.emit('run:finished', { ...run, trigger: 'bench' }, 'task')
  const stored = db.prepare('SELECT * FROM correction_cases ORDER BY id').all()
  assert.deepEqual(stored.map(row => row.category), ['revision', 'boundary'])
  assert.doesNotMatch(JSON.stringify(stored), /Mira|private@example|secret/)
  let seen, events = []
  const evaluations = await loadModule('src/main/correction-evals.ts', {
    './db': { getDb: () => db, listEvents: () => events },
    './runs': {
      startRun: input => { seen = input; return { id: 'eval' } },
      waitForRun: async () => ({ status: 'succeeded', result: ' VIOLET ' })
    }
  })
  const id = stored[0].id
  assert.throws(() => evaluations.correctionFixture(111), /not found/)
  assert.doesNotMatch(JSON.stringify(evaluations.correctionFixture(id)), /corrected|Mira|private@example|secret/)
  assert.deepEqual(await evaluations.replayCorrection(id, { provider: 'codex' }), {
    id, category: 'revision', completed: true, noToolCalls: true, noToolErrors: true, exactAnswer: true
  })
  assert.equal(seen.trigger, 'bench')
  assert.equal(seen.kind, 'correction')
  assert.doesNotMatch(seen.prompt, /Mira|private@example|secret/)
  events = [{ type: 'tool_call' }, { type: 'tool_result', data: { isError: true } }]
  const result = await evaluations.replayCorrection(id, {})
  assert.equal(result.noToolCalls, false)
  assert.equal(result.noToolErrors, false)
  const { KIND_POLICY, harnessOpAllowed } = await loadModule('src/main/run-kinds.ts')
  assert.equal(KIND_POLICY.correction.fullTools, false)
  assert.equal(KIND_POLICY.correction.envFile, false)
  assert.equal(harnessOpAllowed('correction', 'gateways_send'), false)
})

test('benchmark correction mode lists, replays, and exports over the local socket without writing result files', async t => {
  const home = mkdtempSync('/tmp/jarvis-eval-')
  const commands = []
  const server = createServer(socket => {
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      buffer += chunk
      if (!buffer.includes('\n')) return
      const request = JSON.parse(buffer)
      assert.equal(request.op, '__corrections')
      commands.push(request.args)
      const { action, caseId } = request.args
      const result = action === 'list' ? [{ id: 7, category: 'revision' }]
        : action === 'export' ? { category: 'revision', prompt: 'synthetic', expected: 'VIOLET' }
          : { id: caseId, completed: true, noToolCalls: true, noToolErrors: true, exactAnswer: caseId === 7 }
      socket.end(JSON.stringify({ id: request.id, result }) + '\n')
    })
  })
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    rmSync(home, { recursive: true, force: true })
  })
  await new Promise(resolve => server.listen(join(home, 'control.sock'), resolve))
  const run = (...args) => promisify(execFile)(process.execPath, [resolve('scripts/bench.mjs'), '--corrections', ...args], {
    cwd: home, env: { ...process.env, JARVIS_HOME: home }, timeout: 5000
  })
  assert.match((await run()).stdout, /exactAnswer/)
  assert.deepEqual(commands.slice(0, 2), [{ action: 'list' }, { action: 'replay', caseId: 7 }])
  assert.equal(JSON.parse((await run('--export', '7')).stdout).prompt, 'synthetic')
  await assert.rejects(run('--case', '8'), err => err.code === 1 && /false/.test(err.stdout))
  assert.deepEqual(readdirSync(home), ['control.sock'])
})
