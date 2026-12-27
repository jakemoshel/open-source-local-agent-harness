import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { loadModule } from './load-module.mjs'

test('dated promises reject impossible dates, deduplicate and disappear after completion', async () => {
  const data = new Map()
  const tasks = await loadModule('src/main/accountability.ts', {
    './db': { kvGet: k => data.get(k), kvSet: (k, v) => data.set(k, v) }
  })
  const send = tasks.handleAccountabilityCommand
  assert.match(send('/promise 2025-02-29 impossible'), /Use/)
  send('TASK later')
  send('/promise 2024-02-29 send the deck')
  assert.match(send('/promise 2024-02-29 send the deck'), /Already tracking #2/)
  const { personalBrief } = await loadModule('src/main/personal-brief.ts', {
    './config': { cfg: () => ({ timezone: 'America/New_York' }) },
    './accountability': tasks,
    './context': { injectedSnapshot: () => [], contextTrace() {}, effectiveStatus() {}, records() {} }
  })
  assert.match(personalBrief('/today'), /Overdue 2024-02-29 · #2 send the deck\nUndated · #1 later/)
  send('DONE 2')
  assert.doesNotMatch(personalBrief('/today'), /deck/)
})

test('person lookup follows current links, flags alias collisions and excludes forgotten records', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-person-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [id, type, status, body] of [
    ['sam-a', 'person', 'current', 'Working on [[project]]'],
    ['sam-b', 'person', 'current', 'Another person'],
    ['project', 'workstream', 'current', 'Launch'],
    ['removed', 'person', 'forgotten', 'Private [[sam-a]]'],
    ['old', 'decision', 'disputed', 'Check this']
  ]) writeFileSync(join(dir, id + '.md'), `---\nid: ${id}\ntype: ${type}\nstatus: ${status}\naliases: [Sam]\n---\n${body}`)
  const { personalBrief } = await loadModule('src/main/personal-brief.ts', {
    './config': { cfg: () => ({ memory: { contextRoots: [dir] } }) },
    './paths': { expandHome: p => p }, './rsi-metrics': { recordRsiMetric() {} },
    './db': { getDb() {}, kvGet() {}, kvSet() {}, listRuns() {} }
  })
  assert.match(personalBrief('/person Sam'), /Multiple matches/)
  assert.match(personalBrief('/person sam-a'), /sam-a → project/)
  assert.doesNotMatch(personalBrief('/person sam-a'), /Private/)
  assert.match(personalBrief('/memory-review'), /Disputed · old/)
  assert.doesNotMatch(personalBrief('/memory-review'), /removed/)
})
