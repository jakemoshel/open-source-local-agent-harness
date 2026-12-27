import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { loadModule } from './load-module.mjs'

test('Granola meetings stay in a dated private archive and preserve supplied text', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-meetings-'))
  try {
    const m = await loadModule('src/main/meetings.ts', {
      './config': { cfg: () => ({ timezone: 'America/New_York' }) },
      './memory': { memoriesDir: () => root, writeAtomic: (p, c) => writeFileSync(p, c, { mode: 0o600 }) },
      './meeting-locations': { legacyMeetingsRoot: () => null }
    })
    const input = { id: '../granola-id', title: 'Planning', date: '2026-09-28T01:30:00Z', attendees: ['Ada'], summary: '# Granola notes\nExact wording.\n' }
    const first = m.archiveMeeting(input)
    assert.equal(first.day, '2026-09-27')
    assert.ok(first.path.startsWith(join(root, 'meetings', 'granola', '2026-09-27')))
    assert.equal(first.transcriptStatus, 'unavailable')
    assert.equal(readFileSync(join(first.path, 'summary.md'), 'utf8'), input.summary)
    assert.match(readFileSync(join(first.path, 'metadata.md'), 'utf8'), /source: granola/)
    assert.equal(existsSync(join(first.path, 'metadata.json')), false)
    assert.match(m.readMeeting(input.id).transcript, /unavailable/)
    m.archiveMeeting({ ...input, transcript: 'Speaker A: Exact transcript.\n' })
    m.archiveMeeting(input)
    assert.equal(m.readMeeting(input.id).transcript, 'Speaker A: Exact transcript.\n')
    const moved = m.archiveMeeting({ ...input, date: '2026-09-29' })
    assert.equal(moved.day, '2026-09-29')
    assert.equal(existsSync(first.path), false)
    assert.equal(m.readMeeting(input.id).transcript, 'Speaker A: Exact transcript.\n')
    assert.equal(m.listMeetings().length, 1)
    assert.equal(m.searchMeetings('exact transcript')[0].id, input.id)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('legacy Granola metadata migrates to Markdown when a meeting is read', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-meetings-'))
  try {
    const m = await loadModule('src/main/meetings.ts', {
      './config': { cfg: () => ({ timezone: 'America/New_York' }) },
      './memory': { memoriesDir: () => root, writeAtomic: (p, c) => writeFileSync(p, c, { mode: 0o600 }) },
      './meeting-locations': { legacyMeetingsRoot: () => null }
    })
    const archived = m.archiveMeeting({ id: 'legacy-id', title: 'Legacy', date: '2026-09-28', summary: 'Original notes' })
    const metadata = {
      id: archived.id, title: archived.title, date: archived.date, day: archived.day,
      attendees: archived.attendees, source: archived.source, archivedAt: archived.archivedAt,
      transcriptStatus: archived.transcriptStatus
    }
    unlinkSync(join(archived.path, 'metadata.md'))
    writeFileSync(join(archived.path, 'metadata.json'), JSON.stringify(metadata))
    assert.equal(m.readMeeting('legacy-id').summary, 'Original notes')
    assert.equal(existsSync(join(archived.path, 'metadata.json')), false)
    assert.ok(existsSync(join(archived.path, 'metadata.md')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('daily digest respects the local day and its serialized budget without reading transcripts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-meeting-digest-'))
  try {
    const m = await loadModule('src/main/meetings.ts', {
      './config': { cfg: () => ({ timezone: 'America/New_York' }) },
      './memory': { memoriesDir: () => root, writeAtomic: (p, c) => writeFileSync(p, c, { mode: 0o600 }) }, './meeting-locations': { legacyMeetingsRoot: () => null }
    })
    m.archiveMeeting({ id: 'yesterday', title: 'Yesterday', date: '2026-10-01', summary: 'Exclude me' })
    for (let i = 0; i < 10; i++) {
      const record = m.archiveMeeting({ id: `today-${i}`, title: 'Today', date: '2026-10-02', summary: '\n"lots of notes"\n'.repeat(1000) })
      unlinkSync(join(record.path, 'transcript.md')) // The digest must not open it.
    }
    const result = m.meetingDigestContext(Date.parse('2026-10-03T01:00:00Z'), 10000)
    assert.equal(result.day, '2026-10-02')
    assert.ok(result.meetings.length)
    assert.ok(result.meetings.every(record => record.id.startsWith('today-')))
    assert.ok(result.meetings.some(record => record.truncated))
    assert.ok(JSON.stringify(result).length < 11000)
    assert.ok(m.readMeetingNotes('today-0').summary.length > 10000)
  } finally { rmSync(root, { recursive: true, force: true }) }
})


test('in-person meetings share search with Granola without being overwritten by imports', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-combined-'))
  try {
    const m = await loadModule('src/main/meetings.ts', {
      './config': { cfg: () => ({ timezone: 'America/New_York' }) },
      './memory': { memoriesDir: () => root, writeAtomic: (p, c) => writeFileSync(p, c, { mode: 0o600 }) },
      './meeting-locations': { legacyMeetingsRoot: () => null }
    })
    m.archiveMeeting({ id: 'granola-1', title: 'Remote meeting', date: '2026-09-28', summary: 'Shared proposal' })
    const folder = join(root, 'meetings', 'inperson', '2026-09-28', 'a'.repeat(20))
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'metadata.md'), '---\nid: inperson-1\ntitle: Coffee\ndate: "2026-09-28T12:00:00Z"\nday: "2026-09-28"\nattendees: [Alex]\nsource: inperson\narchivedAt: "2026-09-28"\ntranscriptStatus: available\n---\n')
    writeFileSync(join(folder, 'summary.md'), 'Shared proposal')
    writeFileSync(join(folder, 'transcript.md'), '[00:05] Speaker 1: Follow up Friday.')
    assert.equal(m.listMeetings().length, 2)
    assert.equal(m.searchMeetings('shared proposal').length, 2)
    assert.equal(m.searchMeetings('Friday')[0].source, 'inperson')
    assert.match(m.readMeeting('inperson-1').transcript, /Speaker 1/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('meeting search returns ranked partial matches for call context clues', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-meeting-search-'))
  try {
    const m = await loadModule('src/main/meetings.ts', {
      './config': { cfg: () => ({ timezone: 'America/New_York' }) },
      './memory': { memoriesDir: () => root, writeAtomic: (p, c) => writeFileSync(p, c, { mode: 0o600 }) },
      './meeting-locations': { legacyMeetingsRoot: () => null }
    })
    const partial = m.archiveMeeting({ id: 'partial', title: 'Customer discovery', date: '2026-10-01', summary: 'Slack cross-channel search was unreliable.' })
    const exact = m.archiveMeeting({ id: 'exact', title: 'Slack discovery', date: '2026-09-01', summary: 'Slack cross-channel search and citations.' })
    assert.deepEqual(m.searchMeetings('Slack Quinn citations').map(x => x.id), [exact.id, partial.id])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('Wispr Flow meetings use their own source folder and preserve complete notes and transcript', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-wispr-meetings-'))
  try {
    const m = await loadModule('src/main/meetings.ts', {
      './config': { cfg: () => ({ timezone: 'America/New_York' }) },
      './memory': { memoriesDir: () => root, writeAtomic: (p, c) => writeFileSync(p, c, { mode: 0o600 }) },
      './meeting-locations': { legacyMeetingsRoot: () => null }
    })
    const input = { id: 'wispr-flow:meeting-1', title: 'Founder call', date: '2026-10-21T15:30:00Z', attendees: ['Alex', 'Jordan'], summary: '# Full Wispr notes\nAll sections preserved.', transcript: 'Speaker: full transcript.', source: 'wispr-flow' }
    const first = m.archiveMeeting(input)
    assert.ok(first.path.startsWith(join(root, 'meetings', 'wispr-flow', '2026-10-21')))
    assert.equal(first.source, 'wispr-flow')
    assert.equal(first.transcriptStatus, 'available')
    assert.equal(m.readMeeting(input.id).summary, input.summary)
    assert.equal(m.readMeeting(input.id).transcript, input.transcript)
    assert.equal(m.listMeetings().length, 1)
    assert.equal(m.searchMeetings('full transcript')[0].source, 'wispr-flow')
    const updated = m.archiveMeeting({ ...input, summary: 'Updated full notes', transcript: null })
    assert.equal(m.readMeeting(input.id).summary, 'Updated full notes')
    assert.equal(m.readMeeting(input.id).transcript, input.transcript)
    assert.equal(updated.source, 'wispr-flow')
    m.archiveMeeting({ id: 'other-source', title: 'Founder call', date: '2026-10-30', summary: 'Other source' })
    m.archiveMeeting({ ...input, id: 'wispr-flow:meeting-2', date: '2026-10-22T15:30:00Z' })
    assert.deepEqual(m.listMeetings(1, 1, 'wispr-flow').map(x => x.id), ['wispr-flow:meeting-1'])
    assert.deepEqual(m.listMeetings(1, 0, 'wispr-flow').map(x => x.id), ['wispr-flow:meeting-2'])
    assert.deepEqual(m.searchMeetings('Founder', 1, 1, 'wispr-flow').map(x => x.id), ['wispr-flow:meeting-1'], 'source filtering happens before search pagination')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('meeting tool persistence redacts raw content while preserving live data', async () => {
  const { persistedMeetingEvent } = await loadModule('src/main/meeting-privacy.ts')
  const call = { id: 'tool-1', name: 'mcp__harness__harness_call', input: { op: 'meetings_read', args: { id: 'meeting-1' } } }
  const result = { id: 'tool-1', output: 'PRIVATE RAW TRANSCRIPT', isError: false }
  assert.equal(JSON.stringify(persistedMeetingEvent('tool_result', result, call)).includes('PRIVATE RAW TRANSCRIPT'), false)
  assert.equal(result.output, 'PRIVATE RAW TRANSCRIPT')
  assert.match(persistedMeetingEvent('tool_result', result, call).output, /meeting-1/)
  const archive = { input: { op: 'meetings_archive', args: { id: 'x', transcript: 'SECRET', summary: 'NOTES' } } }
  assert.equal(JSON.stringify(persistedMeetingEvent('tool_call', archive)).includes('SECRET'), false)
  assert.equal(persistedMeetingEvent('tool_result', result), result)
})

test('a migrated owner archive override is visible alongside native meetings', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-legacy-meetings-'))
  try {
    const m = await loadModule('src/main/meetings.ts', {
      './config': { cfg: () => ({ timezone: 'America/New_York' }) },
      './memory': { memoriesDir: () => join(root, 'native'), writeAtomic: (p, c) => writeFileSync(p, c, { mode: 0o600 }) },
      './meeting-locations': { legacyMeetingsRoot: () => join(root, 'legacy') }
    })
    const original = m.archiveMeeting({ id: 'existing', title: 'Existing', date: '2026-09-28', summary: 'Preserved' })
    const path = join(root, 'legacy', 'inperson', '2026-09-28', 'a'.repeat(20))
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'metadata.md'), '---\nid: inperson-old\ntitle: Old\ndate: 2026-09-28T17:00:00Z\nattendees: []\nsource: inperson\n---\n')
    writeFileSync(join(path, 'summary.md'), 'Legacy summary'); writeFileSync(join(path, 'transcript.md'), 'Legacy transcript')
    assert.equal(m.listMeetings().length, 2)
    assert.equal(m.readMeeting('inperson-old').transcript, 'Legacy transcript')
    assert.equal(m.readMeeting(original.id).summary, 'Preserved')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('agent meeting reads stay bounded and page one file at a time', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-meeting-bounded-'))
  try {
    const m = await loadModule('src/main/meetings.ts', {
      './config': { cfg: () => ({ timezone: 'UTC' }) },
      './memory': { memoriesDir: () => root, writeAtomic: (p, c) => writeFileSync(p, c, { mode: 0o600 }) }, './meeting-locations': { legacyMeetingsRoot: () => null }
    })
    const saved = m.archiveMeeting({ id: 'long', title: 'Long', date: '2026-10-02', summary: 'S'.repeat(9000), transcript: 'T'.repeat(500_000) })
    const view = m.readMeetingBounded('long')
    assert.equal(view.summary.length, 8000); assert.equal(view.summaryNextOffset, 8000); assert.equal(view.summaryChars, 9000)
    assert.equal(view.transcriptBytes, 500_000); assert.equal(view.transcript, undefined); assert.equal(view.path, undefined)
    assert.ok(JSON.stringify(view).length < 9000)
    unlinkSync(join(saved.path, 'transcript.md')) // A summary page must not open the transcript.
    assert.deepEqual(m.meetingText('long', 'summary', 8000, 8000), { text: 'S'.repeat(1000), nextOffset: null, totalChars: 9000 })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('browse and full-text search page the entire archive with stable date ties', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-meeting-pages-'))
  try {
    const m = await loadModule('src/main/meetings.ts', {
      './config': { cfg: () => ({ timezone: 'America/New_York' }) },
      './memory': { memoriesDir: () => root, writeAtomic: (p, c) => writeFileSync(p, c, { mode: 0o600 }) },
      './meeting-locations': { legacyMeetingsRoot: () => null }
    })
    for (let i = 204; i >= 0; i--) m.archiveMeeting({ id: String(i).padStart(3, '0'), title: 'Meeting', date: '2026-10-20', attendees: ['Ada'], summary: 'Project cobalt', transcript: 'Detailed launch plan' })
    const first = m.listMeetings(51)
    const last = m.listMeetings(51, 200)
    assert.equal(first.length, 51)
    assert.deepEqual(last.map(x => x.id), ['200', '201', '202', '203', '204'])
    assert.equal(m.listMeetings(51, 250).length, 0)
    assert.deepEqual(m.searchMeetings('Ada cobalt launch', 51, 200).map(x => x.id), last.map(x => x.id))
    assert.equal(m.searchMeetings('unmatched', 51, 200).length, 0)
    assert.equal(m.searchMeetings('   ', 51).length, 0)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

async function openTestDb(root) {
  const dbMod = await loadModule('src/main/db.ts', {
    './paths': { paths: { db: join(root, 'jarvis.db'), home: root } },
    './bus': { bus: { emit() {} } },
    './meeting-privacy': { persistedMeetingEvent: (_t, d) => d }
  })
  dbMod.openDb()
  return dbMod
}

test('SQLite FTS5 search matches direct scan exactly across randomized queries, short terms, punctuation, and unicode', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-meeting-parity-'))
  let dbMod
  try {
    dbMod = await openTestDb(root)
    const load = (withDb) => loadModule('src/main/meetings.ts', {
      './config': { cfg: () => ({ timezone: 'America/New_York' }) },
      './memory': { memoriesDir: () => root, writeAtomic: (p, c) => writeFileSync(p, c, { mode: 0o600 }) },
      './meeting-locations': { legacyMeetingsRoot: () => null },
      ...(withDb ? { './db': dbMod } : {})
    })
    const indexed = await load(true)
    const direct = await load(false)

    // Deterministic PRNG (mulberry32)
    let seed = 0x51a7c0de
    const rand = () => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    const pick = (arr) => arr[Math.floor(rand() * arr.length)]

    const vocab = [
      'Slack', 'Quinn', 'cobalt', 'roadmap', 'billing', 'C++', '"quoted"', '--flag', '(v2)',
      'a:b', 'foo*', '^bar', 'NOT', 'AND', 'OR', 'NEAR', 'Café', 'naïve', 'über', 'テスト',
      '🚀🎉🔥', '🚀🎉', 'AI', 'Q4', 'x', 'go', '2026-10', 'alpha-beta', 'underscore_id'
    ]
    const sources = ['granola', 'wispr-flow', 'inperson']
    const dates = ['2026-10-01T10:00:00Z', '2026-10-02T10:00:00Z', '2026-10-02T10:00:00Z', '2026-10-03T15:30:00Z']

    for (let i = 0; i < 60; i++) {
      const words = (n) => Array.from({ length: n }, () => pick(vocab)).join(' ')
      indexed.archiveMeeting({
        id: `Mtg-${i % 2 === 0 ? 'A' : 'b'}-${String(i).padStart(3, '0')}`,
        title: `Call ${words(3)}`,
        date: pick(dates),
        attendees: [pick(vocab), pick(vocab)],
        summary: `Notes: ${words(8)}.`,
        transcript: i % 5 === 0 ? null : `Speaker: ${words(12)}.`,
        source: pick(sources)
      }, null)
    }

    // Warm up and verify parity across 150 randomized queries
    const queryPool = [...vocab, 'c++', 'café', 'missing-xyz', 'ro', 'adma', 'uoted', '🔥']
    for (let q = 0; q < 150; q++) {
      const termCount = 1 + Math.floor(rand() * 4)
      const query = Array.from({ length: termCount }, () => pick(queryPool)).join(' ')
      const limit = 1 + Math.floor(rand() * 25)
      const offset = Math.floor(rand() * 10)
      const source = rand() < 0.4 ? pick(sources) : undefined
      const got = indexed.searchMeetings(query, limit, offset, source).map(m => m.id)
      const want = direct.searchMeetings(query, limit, offset, source).map(m => m.id)
      assert.deepEqual(got, want, `Parity mismatch for query=${JSON.stringify(query)} limit=${limit} offset=${offset} source=${source}`)
    }
  } finally {
    try { dbMod?.getDb()?.close() } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true })
  }
})

test('SQLite meeting index picks up external edits, additions, deletions, day moves, and legacy root removal', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-meeting-sync-'))
  let dbMod
  try {
    dbMod = await openTestDb(root)
    let legacy = join(root, 'legacy')
    const m = await loadModule('src/main/meetings.ts', {
      './config': { cfg: () => ({ timezone: 'America/New_York' }) },
      './memory': { memoriesDir: () => join(root, 'native'), writeAtomic: (p, c) => writeFileSync(p, c, { mode: 0o600 }) },
      './meeting-locations': { legacyMeetingsRoot: () => legacy },
      './db': dbMod
    })

    const saved = m.archiveMeeting({ id: 'sync-1', title: 'Initial', date: '2026-10-10', attendees: ['Ada'], summary: 'Original alpha', transcript: 'Old transcript' })
    const legFolder = join(legacy, 'inperson', '2026-10-10', 'b'.repeat(20))
    mkdirSync(legFolder, { recursive: true })
    writeFileSync(join(legFolder, 'metadata.md'), '---\nid: legacy-1\ntitle: Legacy Call\ndate: "2026-10-10T12:00:00Z"\nday: "2026-10-10"\nattendees: [Alex]\nsource: inperson\narchivedAt: "2026-10-10"\ntranscriptStatus: available\n---\n')
    writeFileSync(join(legFolder, 'summary.md'), 'Legacy needle')
    writeFileSync(join(legFolder, 'transcript.md'), 'Legacy transcript')

    assert.deepEqual(m.searchMeetings('Original alpha').map(x => x.id), ['sync-1'])
    assert.deepEqual(m.searchMeetings('Legacy needle').map(x => x.id), ['legacy-1'])
    assert.equal(m.readMeetingBounded('sync-1').title, 'Initial')
    assert.equal(m.readMeetingBounded('legacy-1').title, 'Legacy Call')

    // Move Granola meeting across days: old path must be evicted (no duplicate search hit)
    const moved = m.archiveMeeting({ id: 'sync-1', title: 'Moved', date: '2026-10-12', attendees: ['Ada'], summary: 'Moved beta', transcript: 'New transcript' })
    assert.equal(moved.day, '2026-10-12')
    assert.deepEqual(m.searchMeetings('Moved beta').map(x => x.id), ['sync-1'])
    assert.deepEqual(m.searchMeetings('Original alpha'), [])
    assert.equal(m.readMeetingBounded('sync-1').day, '2026-10-12')

    // External edit to summary.md and transcript.md
    writeFileSync(join(moved.path, 'summary.md'), 'Externally edited gamma')
    writeFileSync(join(moved.path, 'transcript.md'), 'Externally edited delta')
    m.invalidateMeetingsIndex()
    assert.deepEqual(m.searchMeetings('gamma').map(x => x.id), ['sync-1'])
    assert.deepEqual(m.searchMeetings('delta').map(x => x.id), ['sync-1'])
    assert.deepEqual(m.searchMeetings('beta'), [])

    // External addition of a meeting folder
    const extFolder = join(root, 'native', 'meetings', 'inperson', '2026-10-14', 'c'.repeat(20))
    mkdirSync(extFolder, { recursive: true })
    writeFileSync(join(extFolder, 'metadata.md'), '---\nid: ext-1\ntitle: External\ndate: "2026-10-14T12:00:00Z"\nday: "2026-10-14"\nattendees: []\nsource: inperson\narchivedAt: "2026-10-14"\ntranscriptStatus: available\n---\n')
    writeFileSync(join(extFolder, 'summary.md'), 'External epsilon')
    writeFileSync(join(extFolder, 'transcript.md'), 'External transcript')
    assert.equal(m.readMeetingBounded('ext-1').title, 'External', 'findMeeting finds unindexed external folder immediately')
    m.invalidateMeetingsIndex()
    assert.deepEqual(m.searchMeetings('epsilon').map(x => x.id), ['ext-1'])

    // External deletion of a meeting folder
    rmSync(extFolder, { recursive: true, force: true })
    assert.throws(() => m.readMeetingBounded('ext-1'), /No archived meeting/, 'findMeeting detects external deletion immediately')
    m.invalidateMeetingsIndex()
    assert.deepEqual(m.searchMeetings('epsilon'), [])

    // Native copy takes priority over an already-indexed legacy copy with the same ID
    const legOnlyFolder = join(legacy, 'inperson', '2026-10-10', 'd'.repeat(20))
    mkdirSync(legOnlyFolder, { recursive: true })
    writeFileSync(join(legOnlyFolder, 'metadata.md'), '---\nid: legacy-only\ntitle: Legacy Only\ndate: "2026-10-10T13:00:00Z"\nday: "2026-10-10"\nattendees: []\nsource: inperson\narchivedAt: "2026-10-10"\ntranscriptStatus: available\n---\n')
    writeFileSync(join(legOnlyFolder, 'summary.md'), 'Legacy only needle')
    writeFileSync(join(legOnlyFolder, 'transcript.md'), 'Legacy only transcript')
    assert.equal(m.readMeetingBounded('legacy-only').title, 'Legacy Only')

    m.archiveMeeting({ id: 'legacy-1', title: 'Native Override', date: '2026-10-10T12:00:00Z', attendees: ['Alex'], summary: 'Native copy', source: 'inperson' })
    assert.equal(m.readMeetingBounded('legacy-1').title, 'Native Override')

    // Removing legacyMeetingsRoot hides legacy meetings immediately (rootKey change)
    legacy = null
    assert.deepEqual(m.searchMeetings('Legacy needle'), [])
    assert.throws(() => m.readMeetingBounded('legacy-only'), /No archived meeting/)
    assert.equal(m.readMeetingBounded('legacy-1').title, 'Native Override')
  } finally {
    try { dbMod?.getDb()?.close() } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true })
  }
})

test('SQLite meeting index falls back cleanly when DB fails and survives restart/concurrent access', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-meeting-resilience-'))
  let dbMod
  try {
    dbMod = await openTestDb(root)
    let failDb = false
    const load = () => loadModule('src/main/meetings.ts', {
      './config': { cfg: () => ({ timezone: 'America/New_York' }) },
      './memory': { memoriesDir: () => root, writeAtomic: (p, c) => writeFileSync(p, c, { mode: 0o600 }) },
      './meeting-locations': { legacyMeetingsRoot: () => null },
      './db': { getDb: () => { if (failDb) throw new Error('SQLITE_CORRUPT'); return dbMod.getDb() } }
    })

    const procA = await load()
    const procB = await load()
    procA.archiveMeeting({ id: 'res-1', title: 'Alpha', date: '2026-10-20', summary: 'Resilient phoenix' })
    procB.archiveMeeting({ id: 'res-2', title: 'Beta', date: '2026-10-21', summary: 'Concurrent dragon' })

    // Fresh boot over existing DB sees both without re-reading markdown
    const restarted = await load()
    assert.deepEqual(restarted.searchMeetings('phoenix').map(x => x.id), ['res-1'])
    assert.deepEqual(restarted.searchMeetings('dragon').map(x => x.id), ['res-2'])
    assert.equal(restarted.readMeetingBounded('res-2').title, 'Beta')

    // Simulated DB failure: search, lookup, and archive all keep working via filesystem fallback
    failDb = true
    assert.deepEqual(restarted.searchMeetings('phoenix').map(x => x.id), ['res-1'])
    assert.equal(restarted.readMeetingBounded('res-1').title, 'Alpha')
    restarted.archiveMeeting({ id: 'res-3', title: 'Gamma', date: '2026-10-22', summary: 'Written during outage' })
    assert.deepEqual(restarted.searchMeetings('outage').map(x => x.id), ['res-3'])

    // Once DB recovers, next search reconciles the meeting written during the outage
    failDb = false
    assert.deepEqual(restarted.searchMeetings('outage').map(x => x.id), ['res-3'])
    assert.equal(restarted.readMeetingBounded('res-3').title, 'Gamma')
  } finally {
    try { dbMod?.getDb()?.close() } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true })
  }
})

test('SQLite indexed listMeetings and countMeetings match direct scan in fields, ordering, pagination, and source filters', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-meeting-list-parity-'))
  let dbMod
  try {
    dbMod = await openTestDb(root)
    const load = (withDb) => loadModule('src/main/meetings.ts', {
      './config': { cfg: () => ({ timezone: 'America/New_York' }) },
      './memory': { memoriesDir: () => root, writeAtomic: (p, c) => writeFileSync(p, c, { mode: 0o600 }) },
      './meeting-locations': { legacyMeetingsRoot: () => null },
      ...(withDb ? { './db': dbMod } : {})
    })
    const indexed = await load(true)
    const direct = await load(false)

    const sources = ['granola', 'wispr-flow', 'inperson']
    const dates = [
      '2026-10-01T10:00:00Z',
      '2026-10-02t09:00:00z',
      '2026-10-02T15:00:00Z',
      '2026-10-02t15:00:00z',
      '2026-10-03T15:30:00Z',
      '2026-10-04'
    ]
    const idPrefixes = ['alpha', 'Alpha', 'beta', 'Beta', 'mtg']
    for (let i = 0; i < 45; i++) {
      indexed.archiveMeeting({
        id: `${idPrefixes[i % idPrefixes.length]}-${String(i).padStart(3, '0')}`,
        title: `Call ${i}`,
        date: dates[i % dates.length],
        attendees: i % 3 === 0 ? ['Ada', 'Alex'] : ['Quinn'],
        summary: `Summary ${i}`,
        transcript: i % 4 === 0 ? null : `Transcript ${i}`,
        source: sources[i % sources.length]
      }, null)
    }

    assert.equal(indexed.countMeetings(), direct.countMeetings())
    assert.equal(indexed.countMeetings(), 45)
    for (const source of sources) {
      assert.equal(indexed.countMeetings(source), direct.countMeetings(source))
    }

    for (const source of [undefined, ...sources]) {
      for (const [limit, offset] of [[100, 0], [10, 0], [10, 5], [7, 14], [10, 100], [0, 0], [-5, 0], [Infinity, 3]]) {
        assert.deepEqual(
          indexed.listMeetings(limit, offset, source),
          direct.listMeetings(limit, offset, source),
          `listMeetings parity mismatch for limit=${limit} offset=${offset} source=${source}`
        )
      }
    }

    // Verify SQLite uses our composite indexes rather than sorting the whole table
    const db = dbMod.getDb()
    const planAll = db.prepare('EXPLAIN QUERY PLAN SELECT path, meta FROM meetings_stamps ORDER BY date COLLATE NOCASE DESC, date ASC, id COLLATE NOCASE ASC, id DESC LIMIT ? OFFSET ?').all(50, 0)
    assert.ok(planAll.some(r => String(r.detail).includes('meetings_stamps_date_id')), `expected meetings_stamps_date_id index, got ${JSON.stringify(planAll)}`)
    const planSource = db.prepare('EXPLAIN QUERY PLAN SELECT path, meta FROM meetings_stamps WHERE source = ? ORDER BY date COLLATE NOCASE DESC, date ASC, id COLLATE NOCASE ASC, id DESC LIMIT ? OFFSET ?').all('granola', 50, 0)
    assert.ok(planSource.some(r => String(r.detail).includes('meetings_stamps_source_date_id')), `expected meetings_stamps_source_date_id index, got ${JSON.stringify(planSource)}`)
  } finally {
    try { dbMod?.getDb()?.close() } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true })
  }
})

test('SQLite indexed listMeetings and countMeetings handle external adds/edits/deletes, day moves, restart, and corrupt DB fallback', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-meeting-list-sync-'))
  let dbMod
  try {
    dbMod = await openTestDb(root)
    let legacy = join(root, 'legacy')
    let failDb = false
    const load = () => loadModule('src/main/meetings.ts', {
      './config': { cfg: () => ({ timezone: 'America/New_York' }) },
      './memory': { memoriesDir: () => join(root, 'native'), writeAtomic: (p, c) => writeFileSync(p, c, { mode: 0o600 }) },
      './meeting-locations': { legacyMeetingsRoot: () => legacy },
      './db': { getDb: () => { if (failDb) throw new Error('SQLITE_CORRUPT'); return dbMod.getDb() } }
    })

    const m = await load()
    const saved = m.archiveMeeting({ id: 'mtg-1', title: 'Initial', date: '2026-10-10T10:00:00Z', attendees: ['Ada'], summary: 'First' })
    const legFolder = join(legacy, 'inperson', '2026-10-11', 'e'.repeat(20))
    mkdirSync(legFolder, { recursive: true })
    writeFileSync(join(legFolder, 'metadata.md'), '---\nid: legacy-1\ntitle: Legacy\ndate: "2026-10-11T10:00:00Z"\nday: "2026-10-11"\nattendees: []\nsource: inperson\narchivedAt: "2026-10-11"\ntranscriptStatus: unavailable\n---\n')
    writeFileSync(join(legFolder, 'summary.md'), 'Legacy summary')

    assert.equal(m.countMeetings(), 2)
    assert.deepEqual(m.listMeetings(10).map(x => x.id), ['legacy-1', 'mtg-1'])

    // Day move updates ordering and keeps count unchanged (no duplicate row)
    const moved = m.archiveMeeting({ id: 'mtg-1', title: 'Moved', date: '2026-10-15T10:00:00Z', attendees: ['Ada'], summary: 'Moved' })
    assert.notEqual(moved.path, saved.path)
    assert.equal(m.countMeetings(), 2)
    assert.deepEqual(m.listMeetings(10).map(x => x.id), ['mtg-1', 'legacy-1'])
    assert.equal(m.listMeetings(10)[0].title, 'Moved')

    // External metadata edit (title + date) reflected after cache invalidation
    writeFileSync(join(moved.path, 'metadata.md'), '---\nid: mtg-1\ntitle: Externally Retitled\ndate: "2026-10-09T10:00:00Z"\nday: "2026-10-15"\nattendees: [Ada]\nsource: granola\narchivedAt: "2026-10-15"\ntranscriptStatus: unavailable\n---\n')
    m.invalidateMeetingsIndex()
    assert.deepEqual(m.listMeetings(10).map(x => x.id), ['legacy-1', 'mtg-1'])
    assert.equal(m.listMeetings(10)[1].title, 'Externally Retitled')

    // External folder addition
    const extFolder = join(root, 'native', 'meetings', 'wispr-flow', '2026-10-20', 'f'.repeat(20))
    mkdirSync(extFolder, { recursive: true })
    writeFileSync(join(extFolder, 'metadata.md'), '---\nid: ext-add\ntitle: Added\ndate: "2026-10-20T10:00:00Z"\nday: "2026-10-20"\nattendees: []\nsource: wispr-flow\narchivedAt: "2026-10-20"\ntranscriptStatus: unavailable\n---\n')
    writeFileSync(join(extFolder, 'summary.md'), 'Added')
    m.invalidateMeetingsIndex()
    assert.equal(m.countMeetings(), 3)
    assert.equal(m.countMeetings('wispr-flow'), 1)
    assert.deepEqual(m.listMeetings(10).map(x => x.id), ['ext-add', 'legacy-1', 'mtg-1'])

    // External folder deletion
    rmSync(extFolder, { recursive: true, force: true })
    m.invalidateMeetingsIndex()
    assert.equal(m.countMeetings(), 2)
    assert.equal(m.countMeetings('wispr-flow'), 0)
    assert.deepEqual(m.listMeetings(10).map(x => x.id), ['legacy-1', 'mtg-1'])

    // Removing legacy root immediately updates listMeetings and countMeetings
    legacy = null
    assert.equal(m.countMeetings(), 1)
    assert.deepEqual(m.listMeetings(10).map(x => x.id), ['mtg-1'])

    // Fresh restart over existing DB preserves exact list and count
    const restarted = await load()
    assert.equal(restarted.countMeetings(), 1)
    assert.deepEqual(restarted.listMeetings(10).map(x => x.id), ['mtg-1'])

    // Corrupt meta JSON in SQLite triggers clean fallback to filesystem scan
    dbMod.getDb().prepare('UPDATE meetings_stamps SET meta = ?').run('{not-valid-json')
    assert.equal(restarted.listMeetings(10)[0].title, 'Externally Retitled')

    // Simulated DB failure: listMeetings, countMeetings, and archiveMeeting fall back to disk
    failDb = true
    restarted.archiveMeeting({ id: 'outage-1', title: 'Outage', date: '2026-10-25T10:00:00Z', summary: 'During outage' })
    assert.equal(restarted.countMeetings(), 2)
    assert.deepEqual(restarted.listMeetings(10).map(x => x.id), ['outage-1', 'mtg-1'])

    // Recovery: clear corrupt row via re-sync and verify DB catches up
    failDb = false
    dbMod.getDb().prepare('DELETE FROM meetings_stamps').run()
    restarted.invalidateMeetingsIndex()
    assert.equal(restarted.countMeetings(), 2)
    assert.deepEqual(restarted.listMeetings(10).map(x => x.id), ['outage-1', 'mtg-1'])
  } finally {
    try { dbMod?.getDb()?.close() } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true })
  }
})
