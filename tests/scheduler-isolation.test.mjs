import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { loadModule, deferred, tick } from './load-module.mjs'

async function fixture() {
  const runs = [], deliveries = [], errors = [], pending = new Map(), values = new Map()
  let holds = 0
  const config = { defaultProvider: 'codex', providers: { codex: { model: 'gpt-6-astra' } }, timezone: 'UTC' }
  const schedules = { value: { schedules: [] } }
  const bus = new EventEmitter()
  const module = await loadModule('src/main/scheduler.ts', {
    './watch': { checkWatch() { throw new Error('Unexpected watch check') } },
    './bus': { bus },
    './config': { cfg: () => config, files: { schedules }, hasGranolaConnection: () => false, MEMORY_INGEST_PROMPT: 'ingest', MEMORY_REVIEW_PROMPT: 'review' },
    './db': { kvGet: key => values.get(key) ?? null, kvSet: (key, value) => values.set(key, value), audit: (...args) => errors.push(args) },
    './maintenance': { holdCompletion: () => { holds++; return () => holds-- } },
    './runs': {
      startRun: input => { const run = { id: `run-${runs.length}`, input }; runs.push(run); pending.set(run.id, deferred()); return run },
      waitForRun: id => pending.get(id).promise
    },
    './schedule-notifications': { notifyScheduledRun: async (schedule, run) => { deliveries.push({ schedule, run }) } }
  })
  return { ...module, runs, deliveries, errors, config, pending, schedules, bus, values, holds: () => holds }
}
const job = patch => ({ id: 'digest', name: 'Digest', cron: '0 9 * * *', prompt: 'summarize', provider: 'claude', model: 'sonnet', effort: 'high', ...patch })

test('edited built-in memory schedules dispatch with write-enabled memory kind', async () => {
  const f = await fixture()
  for (const id of ['memory-ingest', 'memory-review']) {
    const s = job({ id, source: 'default', prompt: 'edited prompt\n\nrun silently' })
    assert.equal(f.writesMemory(s), true)
    await f.fireSchedule(s, { manual: true })
    assert.equal(f.runs.at(-1).input.kind, 'memory')
    const run = f.runs.at(-1)
    f.pending.get(run.id).resolve({ id: run.id, status: 'succeeded' })
    await tick()
  }
  await f.fireSchedule(job({ id: 'custom', prompt: 'context_upsert', source: 'hermes' }), { manual: true })
  assert.equal(f.runs.at(-1).input.kind, undefined)
})

test('scheduled Sonnet stays explicit and isolated from chat defaults and conversation keys', async () => {
  const f = await fixture(), before = structuredClone(f.config)
  await f.fireSchedule(job({ persistentConversation: true }))
  assert.equal(f.runs[0].input.provider, 'claude')
  assert.equal(f.runs[0].input.model, 'sonnet')
  assert.equal(f.runs[0].input.effort, 'high')
  assert.equal(f.runs[0].input.conversationKey, 'schedule:digest')
  assert.equal(f.runs[0].input.trigger, 'schedule')
  assert.equal(f.runs[0].input.triggerRef, 'digest')
  await f.fireSchedule(job({ id: 'fresh', persistentConversation: false }))
  assert.equal(f.runs[1].input.conversationKey, undefined)
  assert.deepEqual(f.config, before)
})

test('overlapping schedule dispatch starts one run and delivers once', async () => {
  const f = await fixture()
  const ids = await Promise.all([f.fireSchedule(job()), f.fireSchedule(job())])
  assert.equal(ids[0], ids[1])
  assert.equal(f.runs.length, 1)
  assert.equal(f.holds(), 1)
  f.pending.get(ids[0]).resolve({ id: ids[0], status: 'succeeded' })
  await tick()
  assert.equal(f.deliveries.length, 1)
  assert.equal(f.holds(), 0)
  const next = await f.fireSchedule(job())
  assert.notEqual(next, ids[0])
})

test('failed completion releases the update hold and permits the next schedule run', async () => {
  const f = await fixture(), first = await f.fireSchedule(job())
  f.pending.get(first).reject(new Error('completion failed'))
  await tick()
  assert.equal(f.holds(), 0)
  assert.equal(f.errors.length, 1)
  assert.notEqual(await f.fireSchedule(job()), first)
})

test('unconfigured schedules delegate model resolution without copying another job settings', async () => {
  const f = await fixture()
  await f.fireSchedule(job())
  await f.fireSchedule(job({ id: 'default', provider: undefined, model: undefined, effort: undefined }))
  const input = f.runs[1].input
  assert.equal(input.provider, undefined)
  assert.equal(input.model, undefined)
  assert.equal(input.effort, undefined)
  assert.equal(input.conversationKey, undefined)
})

test('manual writers serialize, duplicate requests share the queued run, and failure releases the queue', async () => {
  const f = await fixture()
  const first = await f.fireSchedule(job({ id: 'first', prompt: 'context_upsert' }), { manual: true })
  const second = f.fireSchedule(job({ id: 'second', prompt: 'context_upsert' }), { manual: true })
  const duplicate = f.fireSchedule(job({ id: 'second', prompt: 'context_upsert' }), { manual: true })
  await tick()
  assert.equal(f.runs.length, 1)
  f.pending.get(first).reject(new Error('writer failed'))
  const id = await second
  assert.equal(await duplicate, id)
  assert.equal(f.runs.length, 2)
  f.pending.get(id).resolve({ id, status: 'succeeded' })
  await tick()
})

for (const change of ['stop', 'restart', 'disable', 'delete', 'edit', 'disable/re-enable']) {
  test(`queued memory writer is cancelled after ${change}`, async t => {
    const f = await fixture()
    t.after(() => f.stopScheduler())
    const firstJob = job({ id: 'first', prompt: 'context_upsert', enabled: true })
    const secondJob = job({ id: 'second', prompt: 'context_upsert', enabled: true })
    f.schedules.value.schedules = [firstJob, secondJob]
    f.startScheduler()
    const first = await f.fireSchedule(firstJob)
    const queued = f.fireSchedule(secondJob)
    const rejected = assert.rejects(queued, /cancelled or changed/)
    if (change === 'stop' || change === 'restart') f.stopScheduler()
    if (change === 'restart') f.startScheduler()
    if (change === 'disable') f.schedules.value.schedules = [firstJob, { ...secondJob, enabled: false }]
    if (change === 'delete') f.schedules.value.schedules = [firstJob]
    if (change === 'edit') f.schedules.value.schedules = [firstJob, { ...secondJob, prompt: 'different instructions' }]
    if (change === 'disable/re-enable') {
      f.schedules.value.schedules = [firstJob, { ...secondJob, enabled: false }]
      f.bus.emit('config:changed', 'schedules')
      f.schedules.value.schedules = [firstJob, secondJob]
      f.bus.emit('config:changed', 'schedules')
    }
    f.pending.get(first).resolve({ id: first, status: 'succeeded' })
    await rejected
    assert.equal(f.runs.length, 1)
    const next = await f.fireSchedule(job({ id: 'next', prompt: 'context_upsert' }), { manual: true })
    assert.equal(f.runs.length, 2, 'cancelled queue entries release the next writer')
    f.pending.get(next).resolve({ id: next, status: 'succeeded' })
    await tick()
  })
}

test('ingestion continues verified partial windows and then catches newer transcripts', async () => {
  const f = await fixture()
  const ingest = job({ id: 'memory-ingest', source: 'default', enabled: true })
  const review = job({ id: 'memory-review', source: 'default', enabled: true })
  f.schedules.value.schedules = [ingest, review]
  const first = await f.fireSchedule(ingest, { manual: true })
  const waiting = f.fireSchedule(review, { manual: true })
  const finish = async (id, checkpoint) => {
    f.values.set(`context:run-checkpoint:${id}`, checkpoint)
    f.pending.get(id).resolve({ id, status: 'succeeded' })
    await tick()
  }
  await finish(first, 'partial')
  assert.deepEqual(f.runs.map(r => r.input.triggerRef), ['memory-ingest', 'memory-ingest'])
  f.values.set(`context:run-more-transcripts:${f.runs.at(-1).id}`, true)
  await finish(f.runs.at(-1).id, 'complete')
  assert.equal(f.runs.length, 3)
  await finish(f.runs.at(-1).id, 'complete')
  assert.equal(await waiting, f.runs.at(-1).id)
  assert.equal(f.runs.at(-1).input.triggerRef, 'memory-review')
})

test('ingestion releases the writer after a run without a verified checkpoint', async () => {
  const f = await fixture()
  const ingest = job({ id: 'memory-ingest', source: 'default', enabled: true })
  const first = await f.fireSchedule(ingest, { manual: true })
  f.pending.get(first).resolve({ id: first, status: 'succeeded' })
  await tick()
  assert.equal(f.runs.length, 1)
  assert.notEqual(await f.fireSchedule(ingest, { manual: true }), first)
})
