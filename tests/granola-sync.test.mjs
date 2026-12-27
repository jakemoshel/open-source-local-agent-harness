import assert from 'node:assert/strict'
import test from 'node:test'
import { loadModule } from './load-module.mjs'

const response = value => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] })
async function fixture() {
  const saved = new Map(), state = new Map(), calls = [], hints = []
  const mod = await loadModule('src/main/granola-sync.ts', {
    './config': { granolaConnection: () => undefined }, './granola-mcp': { openGranola() {} },
    './db': { kvGet: key => state.get(key) ?? null, kvSet: (key, value) => state.set(key, value) },
    './meetings': {
      listMeetings: () => [...saved.values()], readMeetingNotes: (id, known) => { if (known) hints.push(id); return saved.get(id) },
      archiveMeeting: m => { saved.set(m.id, { ...m, title: m.title.trim(), source: 'granola', transcriptStatus: m.transcript ? 'available' : 'unavailable' }); calls.push(m) }
    },
    'node:timers/promises': { setTimeout: async (_ms, _value, { signal }) => signal.throwIfAborted() }
  })
  return { mod, saved, state, calls, hints }
}

test('Granola imports XML metadata and preserves provided note text', async () => {
  const { mod } = await fixture()
  const list = mod.granolaList(response('<meetings><meeting date="2026-10-02" title="A &amp; B" id="m1">\nAlex <owner@example.com>\n</meeting></meetings>'))
  assert.deepEqual(list.meetings, [{ id: 'm1', title: 'A & B', date: '2026-10-02', attendees: ['Alex'] }])
  const raw = '<meeting id="m1" title="A &amp; B"><summary>## Decisions\nKeep **this** wording.</summary></meeting>'
  assert.equal(mod.granolaNotes(response(raw), list.meetings[0]), raw)
  assert.equal(mod.granolaNotes(response({ meetings: [{ id: 'm1', summary: 'Exact\nnotes\n' }] }), list.meetings[0]), 'Exact\nnotes\n')
  assert.throws(() => mod.granolaList(response('Login required')), /Unrecognized/)
  assert.throws(() => mod.granolaList({ isError: true, content: [{ type: 'text', text: 'unauthorized' }] }), /unauthorized/)
  assert.throws(() => mod.granolaNotes(response({ meetings: [{ id: 'wrong', summary: 'Bad' }] }), list.meetings[0]), /different meeting/)
  assert.deepEqual(mod.granolaList(response('<meetings></meetings>')).meetings, [])
})

test('direct sync refreshes recent edits, paginates, and avoids repeat writes/transcript downloads', async () => {
  const { mod, saved, calls, state } = await fixture()
  const invoked = []
  const meeting = { id: 'm1', title: 'Decision', date: '2026-10-02', attendees: ['Alex'] }
  const client = {
    hasTool: async () => true,
    call: async (tool, args) => {
      invoked.push({ tool, args })
      if (tool === 'list_meetings') return response(args.cursor ? { meetings: [] } : { meetings: [meeting], next_cursor: 'page2' })
      if (tool === 'get_meetings') return response({ meetings: [{ ...meeting, summary: 'Do the thing.\n' }] })
      return response({ meeting_id: meeting.id, transcript: 'Alex: do the thing.\n' })
    }
  }
  const now = Date.parse('2026-10-02T20:00:00Z')
  assert.equal((await mod.importGranola(client, new AbortController().signal, now)).imported, 1)
  assert.equal(saved.get('m1').summary, 'Do the thing.\n')
  assert.equal(calls.length, 1)
  assert.equal(invoked[0].args.custom_start, '2000-01-01')
  invoked.length = 0
  const next = await mod.importGranola(client, new AbortController().signal, now + 86400_000)
  assert.equal(next.modelTokens, 0)
  assert.equal(next.unchanged, 1)
  assert.equal(calls.length, 1)
  assert.equal(invoked[0].args.custom_start, '2026-09-29')
  assert.equal(invoked.filter(c => c.tool === 'get_meeting_transcript').length, 0)
  assert.equal(state.get('granola:sync:last-success'), now + 86400_000)
})

test('failed or cancelled sync preserves its watermark; paid-only transcript absence still archives notes', async () => {
  const { mod, state, calls } = await fixture()
  state.set('granola:sync:last-success', 1000)
  const client = { hasTool: async () => true, call: async tool => {
    if (tool === 'list_meetings') return response({ meetings: [{ id: 'm1', title: 'A', date: '2026-10-02' }] })
    if (tool === 'get_meetings') throw new Error('network disconnected')
  } }
  await assert.rejects(mod.importGranola(client, new AbortController().signal), /network disconnected/)
  assert.equal(state.get('granola:sync:last-success'), 1000)
  const abort = new AbortController(); abort.abort()
  await assert.rejects(mod.importGranola(client, abort.signal), /abort/i)
  assert.equal(calls.length, 0)
  client.call = async tool => {
    if (tool === 'list_meetings') return response({ meetings: [{ id: 'm1', title: 'A', date: '2026-10-02' }] })
    if (tool === 'get_meetings') return response({ meetings: [{ id: 'm1', summary: 'Original notes' }] })
    throw new Error('Upgrade to a paid plan')
  }
  const result = await mod.importGranola(client, new AbortController().signal)
  assert.equal(result.imported, 1)
  assert.equal(result.unavailableTranscripts, 1)
  assert.equal(calls[0].transcript, undefined)
})

test('empty transcripts count as unavailable, and padded titles do not rewrite the archive every sync', async () => {
  const { mod, calls, hints } = await fixture()
  const meetings = [{ id: 'm1', title: '  Standup  ', date: '2026-10-02' }, { id: 'm2', title: 'Retro', date: '2026-10-02' }]
  const client = { hasTool: async () => true, call: async (tool, args) => {
    if (tool === 'list_meetings') return response({ meetings })
    if (tool === 'get_meetings') return response({ meetings: [{ id: args.meeting_ids[0], summary: 'Notes' }] })
    return args.meeting_id === 'm1' ? response('') : response({ meeting_id: 'm2', transcript: '' })
  } }
  const first = await mod.importGranola(client, new AbortController().signal)
  assert.equal(first.imported, 2)
  assert.equal(first.unavailableTranscripts, 2)
  assert.deepEqual(calls.map(c => c.transcript), [undefined, undefined])
  const second = await mod.importGranola(client, new AbortController().signal)
  assert.equal(second.unchanged, 2)
  assert.equal(calls.length, 2)
  assert.deepEqual(hints, ['m1', 'm2'])
})

test('MCP adapter never enqueues a model prompt and always closes its CLI', async (t) => {
  let options, queued = 0, closed = 0
  const requests = []
  const q = {
    initializationResult: async () => ({}),
    request: async r => { requests.push(r); return { response: response({ meetings: [] }) } },
    mcpServerStatus: async () => [{ name: 'my.granola', status: 'connected', tools: [{ name: 'get_meeting_transcript' }] }],
    close: () => { closed++ }
  }
  class Queue { push() { queued++ } end() {} }
  const mod = await loadModule('src/main/granola-mcp.ts', {
    '@anthropic-ai/claude-agent-sdk': { query: args => { options = args.options; return q } },
    './providers/steering': { AsyncQueue: Queue }, './auth': { claudeBinary: () => '/fake/claude' }, './env': { agentEnv: () => ({}) }
  })
  const client = await mod.openGranola('my.granola', { url: 'https://mcp.granola.ai/mcp' }, new AbortController().signal)
  await client.call('list_meetings', { time_range: 'last_30_days' })
  assert.equal(queued, 0)
  assert.equal(options.persistSession, false)
  assert.deepEqual(Object.keys(options.mcpServers), ['my.granola'])
  assert.equal(options.env.ENABLE_CLAUDEAI_MCP_SERVERS, 'false')
  assert.equal(requests[0].tool, 'mcp__my_granola__list_meetings')
  assert.equal(await client.hasTool('get_meeting_transcript'), true)
  await assert.rejects(client.call('delete_meeting', {}), /Unsupported/)
  // Input ends first so the CLI can save a refreshed Granola token; the process is closed after the grace period.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  client.close()
  assert.equal(closed, 0)
  t.mock.timers.tick(15_000)
  assert.equal(closed, 1)
  client.close()
  t.mock.timers.tick(15_000)
  assert.equal(closed, 1, 'closing twice closes once')
})

test('batches get_meetings up to 25 IDs for both JSON and XML responses', async () => {
  const { mod, saved } = await fixture()
  const meetings = Array.from({ length: 30 }, (_, i) => ({
    id: `m${i + 1}`,
    title: `Meeting ${i + 1}`,
    date: `2026-09-${String((i % 28) + 1).padStart(2, '0')}`
  }))
  const batchSizes = []
  const client = {
    hasTool: async () => false,
    call: async (tool, args) => {
      if (tool === 'list_meetings') return response({ meetings })
      if (tool === 'get_meetings') {
        batchSizes.push(args.meeting_ids.length)
        // Return XML for the first batch and JSON for the second to verify both multi-meeting formats.
        if (batchSizes.length === 1) {
          return response('<meetings>' + args.meeting_ids.map(id => `<meeting id="${id}"><summary>XML notes ${id}</summary></meeting>`).join('') + '</meetings>')
        }
        return response({ meetings: args.meeting_ids.map(id => ({ id, summary: `JSON notes ${id}` })) })
      }
    }
  }
  const result = await mod.importGranola(client, new AbortController().signal, Date.parse('2026-10-02T20:00:00Z'))
  assert.equal(result.imported, 30)
  assert.deepEqual(batchSizes, [25, 5])
  assert.equal(saved.size, 30)
  assert.match(saved.get('m1').summary, /XML notes m1/)
  assert.equal(saved.get('m30').summary, 'JSON notes m30')
})

test('halves get_meetings batches recursively on truncation or batch-size errors', async () => {
  const { mod, saved } = await fixture()
  const meetings = Array.from({ length: 25 }, (_, i) => ({ id: `m${i + 1}`, title: `M${i + 1}`, date: '2026-10-01' }))
  const requested = []
  const client = {
    hasTool: async () => false,
    call: async (tool, args) => {
      if (tool === 'list_meetings') return response({ meetings })
      if (tool === 'get_meetings') {
        requested.push(args.meeting_ids.length)
        if (args.meeting_ids.length > 10) {
          return { content: [{ type: 'text', text: '[output was truncated]' }], _meta: { truncated: true } }
        }
        return response({ meetings: args.meeting_ids.map(id => ({ id, summary: `Notes ${id}` })) })
      }
    }
  }
  const result = await mod.importGranola(client, new AbortController().signal, Date.parse('2026-10-02T20:00:00Z'))
  assert.equal(result.imported, 25)
  assert.equal(saved.size, 25)
  // 25 -> 13 (split -> 7, 6) + 12 (split -> 6, 6) = 7 get_meetings calls
  assert.deepEqual(requested, [25, 13, 7, 6, 12, 6, 6])
})

test('preserves valid notes archived before a single meeting that still truncates after splitting', async () => {
  const { mod, saved, state } = await fixture()
  const meetings = [
    { id: 'm1', title: 'M1', date: '2026-09-01' },
    { id: 'm2', title: 'M2', date: '2026-09-02' },
    { id: 'm3', title: 'M3', date: '2026-09-03' },
    { id: 'm4', title: 'M4', date: '2026-09-04' }
  ]
  const client = {
    hasTool: async () => false,
    call: async (tool, args) => {
      if (tool === 'list_meetings') return response({ meetings })
      if (args.meeting_ids.includes('m3')) {
        return { content: [{ type: 'text', text: '[output was truncated]' }], _meta: { truncated: true } }
      }
      return response({ meetings: args.meeting_ids.map(id => ({ id, summary: `Notes ${id}` })) })
    }
  }
  await assert.rejects(mod.importGranola(client, new AbortController().signal, Date.parse('2026-10-02T20:00:00Z')), /truncated/)
  assert.equal(saved.has('m1'), true)
  assert.equal(saved.has('m2'), true)
  assert.equal(saved.has('m3'), false)
  assert.equal(state.get('granola:sync:last-success'), Date.parse('2026-09-02'))
})

test('retries missing IDs from partial batch responses individually and never advances watermark past a failed meeting', async () => {
  const { mod, saved, state } = await fixture()
  const meetings = [
    { id: 'm1', title: 'M1', date: '2026-09-01' },
    { id: 'm2', title: 'M2', date: '2026-09-02' },
    { id: 'm3', title: 'M3', date: '2026-09-03' },
    { id: 'm4', title: 'M4', date: '2026-09-04' },
    { id: 'm5', title: 'M5', date: '2026-09-05' }
  ]
  const calls = []
  let failM3 = true
  const client = {
    hasTool: async () => false,
    call: async (tool, args) => {
      if (tool === 'list_meetings') return response({ meetings })
      if (tool === 'get_meetings') {
        calls.push(args.meeting_ids)
        if (args.meeting_ids.length > 1) {
          // Omit m3 from the batch response.
          return response({ meetings: args.meeting_ids.filter(id => id !== 'm3').map(id => ({ id, summary: `Notes ${id}` })) })
        }
        const [id] = args.meeting_ids
        if (id === 'm3' && failM3) return response({ meetings: [{ id: 'm3', summary: '' }] })
        return response({ meetings: [{ id, summary: `Notes ${id}` }] })
      }
    }
  }
  const now = Date.parse('2026-10-02T20:00:00Z')
  await assert.rejects(mod.importGranola(client, new AbortController().signal, now), /no summary text/)
  assert.deepEqual(calls, [['m1', 'm2', 'm3', 'm4', 'm5'], ['m3']])
  assert.equal(saved.has('m1'), true)
  assert.equal(saved.has('m2'), true)
  assert.equal(saved.has('m3'), false)
  // Watermark advanced only to m2 (2026-09-02), NOT past failed m3 (2026-09-03).
  assert.equal(state.get('granola:sync:last-success'), Date.parse('2026-09-02'))

  // On retry when m3 recovers, all 5 are imported and watermark advances to now.
  failM3 = false
  const ok = await mod.importGranola(client, new AbortController().signal, now)
  assert.equal(ok.imported, 3)
  assert.equal(ok.unchanged, 2)
  assert.equal(saved.size, 5)
  assert.equal(state.get('granola:sync:last-success'), now)
})

test('incremental watermark advances across ascending pages on dropped connection, but stays unchanged for descending order', async () => {
  const now = Date.parse('2026-10-02T20:00:00Z')
  // 1. Ascending pages: drop on page 2 -> watermark advances to end of page 1; resume skips older meetings.
  {
    const { mod, saved, state } = await fixture()
    const all = Array.from({ length: 40 }, (_, i) => ({
      id: `m${i + 1}`,
      title: `M${i + 1}`,
      date: new Date(Date.parse('2026-07-01T00:00:00Z') + i * 86400_000).toISOString().slice(0, 10)
    }))
    let dropped = false
    const listStarts = []
    const client = {
      hasTool: async () => false,
      call: async (tool, args) => {
        if (tool === 'list_meetings') {
          listStarts.push(args.custom_start)
          if (!dropped && args.cursor === '25') { dropped = true; throw new Error('socket hang up') }
          const filtered = all.filter(m => m.date >= args.custom_start && m.date <= args.custom_end)
          const off = args.cursor ? Number(args.cursor) : 0
          const slice = filtered.slice(off, off + 25)
          return response({ meetings: slice, ...(off + 25 < filtered.length ? { next_cursor: String(off + 25) } : {}) })
        }
        return response({ meetings: args.meeting_ids.map(id => ({ id, summary: `Notes ${id}` })) })
      }
    }
    await assert.rejects(mod.importGranola(client, new AbortController().signal, now), /socket hang up/)
    assert.equal(saved.size, 25)
    assert.equal(state.get('granola:sync:last-success'), Date.parse(all[24].date))

    const resumed = await mod.importGranola(client, new AbortController().signal, now)
    assert.equal(saved.size, 40)
    assert.equal(resumed.imported, 15)
    assert.equal(state.get('granola:sync:last-success'), now)
    // Resume started 3 days before all[24].date, not 2000-01-01.
    assert.equal(listStarts.at(-1), '2026-07-22')
  }

  // 2. Descending (newest-first) pages: drop on page 2 -> watermark must NOT advance or older pages would be lost.
  {
    const { mod, state } = await fixture()
    state.set('granola:sync:last-success', 1000)
    const page1 = [
      { id: 'new1', title: 'New 1', date: '2026-10-02' },
      { id: 'new2', title: 'New 2', date: '2026-10-01' }
    ]
    const client = {
      hasTool: async () => false,
      call: async (tool, args) => {
        if (tool === 'list_meetings') {
          if (args.cursor === 'p2') throw new Error('socket hang up')
          return response({ meetings: page1, next_cursor: 'p2' })
        }
        return response({ meetings: args.meeting_ids.map(id => ({ id, summary: `Notes ${id}` })) })
      }
    }
    await assert.rejects(mod.importGranola(client, new AbortController().signal, now), /socket hang up/)
    assert.equal(state.get('granola:sync:last-success'), 1000)
  }

  // 3. Unordered pages (page 1 ascending, page 2 has an older meeting then fails): rolls back incremental watermark.
  {
    const { mod, state } = await fixture()
    state.set('granola:sync:last-success', 1000)
    const page1 = [
      { id: 'u1', title: 'U1', date: '2026-09-01' },
      { id: 'u2', title: 'U2', date: '2026-09-02' }
    ]
    const page2 = [
      { id: 'old1', title: 'Old 1', date: '2026-08-01' }
    ]
    const client = {
      hasTool: async () => false,
      call: async (tool, args) => {
        if (tool === 'list_meetings') return response(args.cursor ? { meetings: page2 } : { meetings: page1, next_cursor: 'p2' })
        if (args.meeting_ids.includes('old1')) throw new Error('socket hang up')
        return response({ meetings: args.meeting_ids.map(id => ({ id, summary: `Notes ${id}` })) })
      }
    }
    await assert.rejects(mod.importGranola(client, new AbortController().signal, now), /socket hang up/)
    assert.equal(state.get('granola:sync:last-success'), 1000)
  }
})

test('start-to-start pacer subtracts RTT and omits trailing sleep after the final RPC', async () => {
  const sleeps = []
  let fakeNow = 10_000
  const mod = await loadModule('src/main/granola-sync.ts', {
    './config': { granolaConnection: () => undefined },
    './granola-mcp': { openGranola() {} },
    './db': { kvGet: () => null, kvSet: () => {} },
    './meetings': { listMeetings: () => [], readMeetingNotes: () => null, archiveMeeting: () => {} },
    'node:perf_hooks': { performance: { now: () => fakeNow } },
    'node:timers/promises': { setTimeout: async (ms, _v, { signal }) => { signal.throwIfAborted(); sleeps.push(ms); fakeNow += ms } }
  })
  const client = {
    hasTool: async () => false,
    call: async (tool, args) => {
      if (tool === 'list_meetings') {
        fakeNow += 200 // 200 ms RTT
        return response({ meetings: [{ id: 'm1', title: 'M1', date: '2026-10-02' }] })
      }
      fakeNow += 100 // 100 ms RTT
      return response({ meetings: [{ id: args.meeting_ids[0], summary: 'Notes' }] })
    }
  }
  await mod.importGranola(client, new AbortController().signal, Date.parse('2026-10-02T20:00:00Z'))
  // Call 1 (list_meetings): no leading sleep. Call 2 (get_meetings): waits 650 - 200 = 450 ms. No trailing sleep!
  assert.deepEqual(sleeps, [450])
})

test('syncGranola rejects concurrent invocations and releases lock after failure', async () => {
  let release
  const gate = new Promise(r => { release = r })
  const mod = await loadModule('src/main/granola-sync.ts', {
    './config': { granolaConnection: () => ['granola', { url: 'https://mcp.granola.ai/mcp' }] },
    './granola-mcp': {
      openGranola: async () => ({
        hasTool: async () => false,
        call: async () => { await gate; return response({ meetings: [] }) },
        close: () => {}
      })
    },
    './db': { kvGet: () => null, kvSet: () => {} },
    './meetings': { listMeetings: () => [], readMeetingNotes: () => null, archiveMeeting: () => {} },
    'node:timers/promises': { setTimeout: async (_ms, _v, { signal }) => signal.throwIfAborted() }
  })
  const first = mod.syncGranola(new AbortController().signal)
  await assert.rejects(mod.syncGranola(new AbortController().signal), /already in progress/)
  release()
  await first
  // Lock is released; subsequent sync succeeds.
  const second = await mod.syncGranola(new AbortController().signal)
  assert.equal(second.imported, 0)
})
