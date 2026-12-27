import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { loadModule } from './load-module.mjs'

const argv = process.argv.slice(2)
const flag = (name, dflt) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : dflt
}
const only = flag('only', null)
const scaleMeetings = Number(flag('scale', 0))

const response = (value) => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }]
})

function makeMeetings(count, startDate = '2023-01-01') {
  const base = Date.parse(`${startDate}T12:00:00Z`)
  return Array.from({ length: count }, (_, i) => {
    const day = new Date(base + i * 86400_000).toISOString().slice(0, 10)
    return {
      id: `m-${String(i + 1).padStart(4, '0')}`,
      title: `Weekly Sync #${i + 1}`,
      date: day,
      attendees: ['Alex', 'Alex'],
      summary: `## Notes for meeting #${i + 1}\n- Decision ${i + 1}: ship it.\n`
    }
  })
}

async function makeHarness() {
  const saved = new Map()
  const state = new Map()
  const mod = await loadModule('src/main/granola-sync.ts', {
    './config': { granolaConnection: () => undefined },
    './granola-mcp': { openGranola() {} },
    './db': { kvGet: (k) => state.get(k) ?? null, kvSet: (k, v) => state.set(k, v) },
    './meetings': {
      listMeetings: () => [...saved.values()],
      readMeetingNotes: (id) => saved.get(id) ?? null,
      archiveMeeting: (m) => {
        saved.set(m.id, {
          ...m,
          title: m.title.trim(),
          source: 'granola',
          transcriptStatus: m.transcript ? 'available' : 'unavailable'
        })
      }
    }
  })
  return { mod, saved, state }
}

function makeMockClient(meetings, { rttMs = 50, pageSize = 50, maxBatchSize = Infinity, failOnRpc = null, hasTranscripts = false } = {}) {
  const byId = new Map(meetings.map((m) => [m.id, m]))
  let rpcs = 0
  let getMeetingsCalls = 0
  const client = {
    hasTool: async (tool) => (tool === 'get_meeting_transcript' ? hasTranscripts : true),
    call: async (tool, args) => {
      rpcs++
      if (rttMs > 0) await sleep(rttMs)
      if (failOnRpc && rpcs === failOnRpc) throw new Error('network disconnected')
      if (tool === 'list_meetings') {
        const filtered = meetings.filter((m) => (!args.custom_start || m.date >= args.custom_start) && (!args.custom_end || m.date <= args.custom_end))
        const offset = args.cursor ? Number(args.cursor) : 0
        const slice = filtered.slice(offset, offset + pageSize)
        const next = offset + pageSize < filtered.length ? String(offset + pageSize) : undefined
        return response({
          meetings: slice.map(({ id, title, date, attendees }) => ({ id, title, date, attendees })),
          ...(next ? { next_cursor: next } : {})
        })
      }
      if (tool === 'get_meetings') {
        getMeetingsCalls++
        const ids = args.meeting_ids ?? []
        if (ids.length > maxBatchSize) {
          return { content: [{ type: 'text', text: '[output was truncated]' }], _meta: { truncated: true } }
        }
        return response({
          meetings: ids.map((id) => {
            const m = byId.get(id)
            return m ? { id: m.id, summary: m.summary } : null
          }).filter(Boolean)
        })
      }
      if (tool === 'get_meeting_transcript') {
        return response({ meeting_id: args.meeting_id, transcript: `Transcript for ${args.meeting_id}` })
      }
      throw new Error(`Unknown tool: ${tool}`)
    },
    stats: () => ({ rpcs, getMeetingsCalls })
  }
  return client
}

async function runScenario(name, fn) {
  if (only && !name.includes(only)) return null
  const result = await fn()
  console.log(JSON.stringify({ scenario: name, ...result }))
  return { scenario: name, ...result }
}

const now = Date.parse('2026-10-02T20:00:00Z')
const results = []

// 1. Small normal sync: 10 meetings, 50 ms RTT
results.push(await runScenario('normal_10_meetings_50ms_rtt', async () => {
  const { mod, saved } = await makeHarness()
  const client = makeMockClient(makeMeetings(10), { rttMs: 50, pageSize: 50 })
  const t0 = performance.now()
  const res = await mod.importGranola(client, new AbortController().signal, now)
  const wallMs = Math.round(performance.now() - t0)
  assert.equal(saved.size, 10)
  return { wallMs, ...client.stats(), imported: res.imported }
}))

// 2. Medium normal sync: 25 meetings, 50 ms RTT
results.push(await runScenario('normal_25_meetings_50ms_rtt', async () => {
  const { mod, saved } = await makeHarness()
  const client = makeMockClient(makeMeetings(25), { rttMs: 50, pageSize: 50 })
  const t0 = performance.now()
  const res = await mod.importGranola(client, new AbortController().signal, now)
  const wallMs = Math.round(performance.now() - t0)
  assert.equal(saved.size, 25)
  return { wallMs, ...client.stats(), imported: res.imported }
}))

// 3. Slow network: 25 meetings, 350 ms RTT
results.push(await runScenario('slow_network_25_meetings_350ms_rtt', async () => {
  const { mod, saved } = await makeHarness()
  const client = makeMockClient(makeMeetings(25), { rttMs: 350, pageSize: 50 })
  const t0 = performance.now()
  const res = await mod.importGranola(client, new AbortController().signal, now)
  const wallMs = Math.round(performance.now() - t0)
  assert.equal(saved.size, 25)
  return { wallMs, ...client.stats(), imported: res.imported }
}))

// 4. Truncation / batch-cap fallback: 25 meetings, server truncates batches > 10
results.push(await runScenario('truncation_cap10_25_meetings_50ms_rtt', async () => {
  const { mod, saved } = await makeHarness()
  const client = makeMockClient(makeMeetings(25), { rttMs: 50, pageSize: 50, maxBatchSize: 10 })
  const t0 = performance.now()
  const res = await mod.importGranola(client, new AbortController().signal, now)
  const wallMs = Math.round(performance.now() - t0)
  assert.equal(saved.size, 25)
  return { wallMs, ...client.stats(), imported: res.imported }
}))

// 5. Dropped connection mid-sync + resume over real local HTTP server
results.push(await runScenario('http_drop_and_resume_50_meetings_150ms_rtt', async () => {
  const meetings = makeMeetings(50)
  const byId = new Map(meetings.map((m) => [m.id, m]))
  let serverReqs = 0
  let dropped = false
  const server = createServer(async (req, res) => {
    serverReqs++
    const chunks = []
    for await (const c of req) chunks.push(c)
    const { tool, args } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    await sleep(150)
    // Drop the socket after the first page's get_meetings succeeds (or 3rd req in batched, 27th in serial)
    if (!dropped && tool === 'list_meetings' && args.cursor === '25') {
      dropped = true
      req.socket.destroy()
      return
    }
    let body
    if (tool === 'list_meetings') {
      const filtered = meetings.filter((m) => (!args.custom_start || m.date >= args.custom_start) && (!args.custom_end || m.date <= args.custom_end))
      const offset = args.cursor ? Number(args.cursor) : 0
      const slice = filtered.slice(offset, offset + 25)
      const next = offset + 25 < filtered.length ? String(offset + 25) : undefined
      body = response({
        meetings: slice.map(({ id, title, date, attendees }) => ({ id, title, date, attendees })),
        ...(next ? { next_cursor: next } : {})
      })
    } else if (tool === 'get_meetings') {
      body = response({
        meetings: (args.meeting_ids ?? []).map((id) => {
          const m = byId.get(id)
          return m ? { id: m.id, summary: m.summary } : null
        }).filter(Boolean)
      })
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address()
  const makeHttpClient = () => {
    let rpcs = 0
    return {
      hasTool: async () => false,
      call: async (tool, args) => {
        rpcs++
        const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ tool, args })
        })
        return res.json()
      },
      rpcs: () => rpcs
    }
  }
  try {
    const { mod, saved, state } = await makeHarness()
    const c1 = makeHttpClient()
    const t0 = performance.now()
    await assert.rejects(() => mod.importGranola(c1, new AbortController().signal, now))
    const dropMs = Math.round(performance.now() - t0)
    const watermarkAfterDrop = state.get('granola:sync:last-success') ?? null
    const savedAfterDrop = saved.size

    const c2 = makeHttpClient()
    const t1 = performance.now()
    const res2 = await mod.importGranola(c2, new AbortController().signal, now)
    const resumeMs = Math.round(performance.now() - t1)
    assert.equal(saved.size, 50)
    return {
      dropMs,
      resumeMs,
      totalMs: dropMs + resumeMs,
      rpcsBeforeDrop: c1.rpcs(),
      rpcsOnResume: c2.rpcs(),
      totalRpcs: c1.rpcs() + c2.rpcs(),
      savedAfterDrop,
      watermarkAdvancedOnDrop: watermarkAfterDrop !== null,
      resumeImported: res2.imported,
      resumeUnchanged: res2.unchanged
    }
  } finally {
    server.close()
  }
}))

// 6. Optional huge-account scale test (--scale 200 or --scale 1000)
if (scaleMeetings > 0) {
  results.push(await runScenario(`huge_${scaleMeetings}_meetings_50ms_rtt`, async () => {
    const { mod, saved } = await makeHarness()
    const client = makeMockClient(makeMeetings(scaleMeetings), { rttMs: 50, pageSize: 50 })
    const t0 = performance.now()
    const res = await mod.importGranola(client, new AbortController().signal, now)
    const wallMs = Math.round(performance.now() - t0)
    assert.equal(saved.size, scaleMeetings)
    return { wallMs, ...client.stats(), imported: res.imported }
  }))
}
