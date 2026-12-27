import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { loadModule, deferred, tick } from './load-module.mjs'

async function toolFixture(t, initialOps, onWriteAtomic = () => {}) {
  const home = mkdtempSync(join(tmpdir(), 'jarvis-boot-tool-test-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const registry = { ...initialOps }
  const catalog = await loadModule('src/main/harness-tools.ts', {
    './paths': { paths: { home } },
    './runs': { runKind: () => 'task' },
    './bus': { bus: new EventEmitter() },
    './memory': { writeAtomic: (p, c) => { onWriteAtomic(p); writeFileSync(p, c) } },
    './ops': { invoke: async () => ({ ok: true }), ops: registry }
  })
  return { home, registry, catalog }
}

test('initializeToolLibrary short-circuits warm restarts via stamp and invalidates on op, schema, deletion, or corrupt stamp', async t => {
  const writes = []
  const op = (description, input = z.object({ a: z.string() })) => ({ description, input, agent: true })
  const f = await toolFixture(t, {
    schedules_upsert: op('Create or update schedules', z.object({ prompt: z.string().describe('Prompt') })),
    terminal_open: op('Open terminal', z.object({ command: z.string() }))
  }, p => writes.push(p))

  // First boot writes stamp and docs
  f.catalog.initializeToolLibrary()
  assert.equal(writes.length, 1, 'only .stamp uses writeAtomic')
  assert.ok(existsSync(join(f.home, 'tools', '.stamp')))
  assert.ok(existsSync(join(f.home, 'tools', 'index.md')))

  // Warm restart: zero writes
  writes.length = 0
  f.catalog.initializeToolLibrary()
  assert.equal(writes.length, 0, 'warm restart must short-circuit without rewriting stamp')

  // Invalidate on Zod schema change (fields and min/max length limits)
  f.registry.schedules_upsert = op('Create or update schedules', z.object({ prompt: z.string().min(1).max(10).describe('Updated prompt'), extra: z.number().optional() }))
  f.catalog.initializeToolLibrary()
  assert.equal(writes.length, 1, 'schema change must invalidate stamp')
  assert.match(readFileSync(join(f.home, 'tools/schedules/schedules_upsert.md'), 'utf8'), /"extra"/)

  writes.length = 0
  f.registry.schedules_upsert = op('Create or update schedules', z.object({ prompt: z.string().min(1).max(20).describe('Updated prompt'), extra: z.number().optional() }))
  f.catalog.initializeToolLibrary()
  assert.equal(writes.length, 1, 'changing min/max length limit must invalidate stamp')
  assert.match(readFileSync(join(f.home, 'tools/schedules/schedules_upsert.md'), 'utf8'), /"maxLength": 20/)

  // Invalidate on added op
  writes.length = 0
  f.registry.meetings_search = op('Search meetings', z.object({ query: z.string() }))
  f.catalog.initializeToolLibrary()
  assert.equal(writes.length, 1)
  assert.ok(existsSync(join(f.home, 'tools/meetings/meetings_search.md')))

  // Invalidate when user deletes a generated doc
  writes.length = 0
  unlinkSync(join(f.home, 'tools/schedules/schedules_upsert.md'))
  f.catalog.initializeToolLibrary()
  assert.equal(writes.length, 1)
  assert.ok(existsSync(join(f.home, 'tools/schedules/schedules_upsert.md')))

  // Invalidate when user deletes index.md
  writes.length = 0
  unlinkSync(join(f.home, 'tools/index.md'))
  f.catalog.initializeToolLibrary()
  assert.equal(writes.length, 1)
  assert.ok(existsSync(join(f.home, 'tools/index.md')))

  // Recover cleanly from corrupt/truncated .stamp (simulated crash mid-write)
  writes.length = 0
  writeFileSync(join(f.home, 'tools/.stamp'), '{corrupt')
  f.catalog.initializeToolLibrary()
  assert.equal(writes.length, 1)
  const parsed = JSON.parse(readFileSync(join(f.home, 'tools/.stamp'), 'utf8'))
  assert.ok(parsed.opsHash && parsed.treeHash)
})

test('initializeToolLibrary rejects symlinks in tools directory even with a valid stamp', async t => {
  const f = await toolFixture(t, {
    terminal_open: { description: 'Open terminal', input: z.object({}), agent: true }
  })
  f.catalog.initializeToolLibrary()
  symlinkSync('/etc/hosts', join(f.home, 'tools', 'evil.md'))
  assert.throws(() => f.catalog.initializeToolLibrary(), /symlinks/)
})

test('kvGetPrefix and kvSetBatch isolate prefixes and apply mixed writes/deletes atomically', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-kv-batch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = await loadModule('src/main/db.ts', {
    './paths': { paths: { db: join(dir, 'test.db'), home: dir } },
    './bus': { bus: new EventEmitter() }
  })
  const sqlite = db.openDb()
  t.after(() => sqlite.close())

  db.kvSetBatch([
    ['schedule:armed:a', 100],
    ['schedule:armed:b', 200],
    ['schedule:pending:a', { at: 300, signature: 'sig' }],
    ['schedule:armed;other', 999]
  ])
  const armed = db.kvGetPrefix('schedule:armed:')
  assert.deepEqual([...armed.entries()], [['schedule:armed:a', 100], ['schedule:armed:b', 200]])

  db.kvSetBatch([
    ['schedule:armed:a', null],
    ['schedule:armed:c', 300]
  ])
  assert.equal(db.kvGet('schedule:armed:a'), null)
  assert.equal(db.kvGet('schedule:armed:c'), 300)
  assert.equal(db.kvGet('schedule:armed;other'), 999)
})

test('batched startScheduler preserves missed-schedule catch-up semantics and clears disabled markers', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-sched-batch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bus = new EventEmitter()
  const db = await loadModule('src/main/db.ts', {
    './paths': { paths: { db: join(dir, 'test.db'), home: dir } },
    './bus': { bus }
  })
  const sqlite = db.openDb()
  t.after(() => sqlite.close())

  const now = Date.now()
  // Pre-arm two schedules 2 hours ago: one missed its last hourly slot, one already fired after its last slot.
  db.kvSetBatch([
    ['schedule:armed:missed', now - 2 * 3600_000],
    ['schedule:armed:already-ran', now - 2 * 3600_000],
    ['schedule:last:already-ran', now],
    ['schedule:armed:disabled-job', now - 2 * 3600_000]
  ])

  const started = []
  const pending = new Map()
  const schedules = {
    value: {
      schedules: [
        { id: 'missed', name: 'Missed', cron: '0 * * * *', prompt: 'run missed', enabled: true, timezone: 'UTC' },
        { id: 'already-ran', name: 'Ran', cron: '0 * * * *', prompt: 'run already', enabled: true, timezone: 'UTC' },
        { id: 'fresh', name: 'Fresh', cron: '0 * * * *', prompt: 'run fresh', enabled: true, timezone: 'UTC' },
        { id: 'disabled-job', name: 'Off', cron: '0 * * * *', prompt: 'disabled', enabled: false, timezone: 'UTC' }
      ]
    },
    write(v) { this.value = v }
  }
  const scheduler = await loadModule('src/main/scheduler.ts', {
    './db': db,
    './bus': { bus },
    './watch': { checkWatch: async () => ({ matched: false, evidence: '' }) },
    './config': { cfg: () => ({ timezone: 'UTC', wakingHours: { start: 0, end: 24 } }), files: { schedules }, hasGranolaConnection: () => false },
    './runs': {
      startRun(input) {
        const r = { id: `r${started.length}`, input }
        started.push(r)
        pending.set(r.id, deferred())
        return r
      },
      waitForRun: id => pending.get(id).promise
    },
    './schedule-notifications': { notifyScheduledRun: async () => {} }
  })
  t.after(() => scheduler.stopScheduler())

  scheduler.startScheduler()
  // Disabled schedule's armed marker is cleared; fresh schedule is armed in batch.
  assert.equal(db.kvGet('schedule:armed:disabled-job'), null)
  assert.ok(typeof db.kvGet('schedule:armed:fresh') === 'number')
  assert.equal(db.kvGet('schedule:armed:missed'), now - 2 * 3600_000)

  scheduler.catchUpSchedules()
  await tick()
  assert.deepEqual(started.map(r => r.input.triggerRef), ['missed'], 'only the genuinely missed schedule should catch up')
})
