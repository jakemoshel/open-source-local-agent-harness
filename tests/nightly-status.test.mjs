import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule } from './load-module.mjs'

const at = (time, day = '29') => Date.parse(`2026-11-${day}T${time}:00-05:00`)
const schedules = [
  { id: 'memory-ingest', enabled: true, cron: '15,40 3 * * *' },
  { id: 'memory-review', enabled: true, cron: '10 4 * * 0' },
  { id: 'memory-backup', enabled: true, cron: '45 4 * * *' }
]
const run = (id, triggerRef, time, patch = {}) => ({
  id, triggerRef, createdAt: at(time), finishedAt: at(time) + 60_000, status: 'succeeded', ...patch
})

test('status uses both due ingestion slots and verified checkpoints in Eastern time', async () => {
  const runs = [
    run('first', 'memory-ingest', '03:15'), run('second', 'memory-ingest', '03:40'),
    run('review', 'memory-review', '04:12', { result: '**COMPLETE**' }),
    run('backup', 'memory-backup', '04:45')
  ]
  const curations = []
  const checkpoints = { first: 'partial', second: 'complete', review: 'unchanged' }
  const { nightlyIssues } = await loadModule('src/main/nightly-status.ts', {
    './config': { cfg: () => ({}), files: {} },
    './db': {
      kvGet: k => k.startsWith('context:run-checkpoint:') ? checkpoints[k.split(':').at(-1)] : false,
      listRuns: ({ trigger, triggerRef, since, before }) => {
        if (trigger === 'agent') return curations
        assert.equal(trigger, 'schedule')
        return runs.filter(r => r.triggerRef === triggerRef && r.createdAt >= since && r.createdAt < before).reverse()
      }
    }
  })
  const issues = (day) => nightlyIssues(schedules, at('04:55', day), at('05:10', day), 'America/New_York')
  assert.deepEqual(issues(), { issues: [], pending: false })
  curations.push(run('curate', null, '04:15', { title: '↻ Curate memory & skills', status: 'cancelled' }))
  assert.deepEqual(issues(), { issues: ['skill and memory curation cancelled'], pending: false })
  curations.length = 0
  checkpoints.second = 'partial'
  assert.deepEqual(issues(), { issues: ['memory ingestion still has a backlog'], pending: false })
  runs[1].finishedAt = null
  assert.deepEqual(issues(), { issues: ['memory ingestion pass 2 still running or waiting', 'memory ingestion still has a backlog'], pending: true })
  runs.splice(1, 1)
  runs[0].finishedAt = at('03:42')
  assert.deepEqual(issues(), { issues: ['memory ingestion still has a backlog'], pending: false })
  assert.deepEqual(issues('30'), { issues: ['memory ingestion pass 1 missing', 'memory ingestion pass 2 missing', 'backup missing'], pending: true })
})
