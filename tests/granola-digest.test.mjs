import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadModule } from './load-module.mjs'

process.env.JARVIS_TRANSIENT_RETRY_MS = '10'
process.env.JARVIS_HUNG_GRACE_MS = '50'

async function integrationHarness({
  todayMeetings = [],
  granolaConnected = true,
  granolaLastSyncOffsetMs = -30 * 60_000,
  promptOverride = null,
  sourceOverride = 'default',
  dropProvider = false,
  throwPrecheck = false,
  onProviderCall
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-digest-test-'))
  const day = '2026-10-02'
  const nowMs = Date.parse('2026-10-03T01:00:00Z') // 21:00 America/New_York
  const realDateNow = Date.now
  Date.now = () => nowMs

  const cleanup = () => {
    Date.now = realDateNow
    rmSync(dir, { recursive: true, force: true })
  }

  try {
    const db = await loadModule('src/main/db.ts', {
      './paths': { paths: { db: join(dir, 'harness.db'), home: dir } }
    })
    db.openDb()
    if (granolaLastSyncOffsetMs !== null) {
      db.kvSet('granola:sync:last-success', nowMs + granolaLastSyncOffsetMs)
    }

    const digestMod = await loadModule('src/main/meeting-digest.ts')
    const configValue = {
      timezone: 'America/New_York',
      wakingHours: { start: 8, end: 24 },
      defaultProvider: 'claude',
      providers: { claude: { model: 'sonnet' }, codex: {} },
      maxConcurrentRuns: 1,
      maxRunMinutes: 5,
      failover: false,
      notifications: { scheduleCompletions: true, imessageTarget: 'owner@example.com' }
    }

    const meetingsMod = await loadModule('src/main/meetings.ts', {
      './config': { cfg: () => configValue },
      './memory': { memoriesDir: () => dir, writeAtomic: (p, c) => writeFileSync(p, c, { mode: 0o600 }) },
      './meeting-locations': { legacyMeetingsRoot: () => null }
    })

    for (const m of todayMeetings) {
      meetingsMod.archiveMeeting({
        id: m.id,
        title: m.title,
        date: m.date ?? `${day}T15:00:00Z`,
        attendees: m.attendees ?? ['Alex', 'Sam'],
        summary: m.summary
      }, null)
    }

    const schedule = {
      id: 'granola-digest',
      name: 'Meeting digest',
      cron: '0 21 * * *',
      timezone: 'America/New_York',
      enabled: true,
      source: sourceOverride,
      deliver: { gateway: 'imessage', target: 'owner@example.com' },
      prompt: promptOverride ?? digestMod.DEFAULT_GRANOLA_DIGEST_PROMPT
    }

    const bus = new EventEmitter()
    const schedulesFile = {
      value: { schedules: [schedule] },
      write(v) { this.value = v; bus.emit('config:changed', 'schedules') }
    }
    const mcpFile = {
      value: { mcpServers: granolaConnected ? { granola: { type: 'http', url: 'https://mcp.granola.ai/mcp' } } : {} }
    }
    const realConfig = await loadModule('src/main/config.ts', {
      './paths': { paths: { home: dir, config: join(dir, 'config.json'), schedules: join(dir, 'schedules.json'), mcp: join(dir, 'mcp.json'), soul: join(dir, 'SOUL.md'), memories: dir, skills: join(dir, 'skills'), db: join(dir, 'harness.db') } },
      './db': db,
      './bus': { bus }
    })
    const configMod = {
      ...realConfig,
      cfg: () => configValue,
      defaultCwd: () => dir,
      files: { schedules: schedulesFile, mcp: mcpFile },
      hasGranolaConnection: () => granolaConnected
    }

    const providerCalls = []
    const delivered = []
    const desktopNotices = []
    const provenanceMod = await loadModule('src/main/provenance.ts')
    let observedRiskyAfterUntrusted = []

    const fakeProvider = {
      async *run(opts) {
        providerCalls.push(opts)
        // Check provenance while run is active
        const activeId = runsMod.activeRunIds()[0]
        if (activeId) observedRiskyAfterUntrusted = provenanceMod.riskyAfterUntrusted(activeId, 'calendar_invite')
        if (onProviderCall) await onProviderCall(opts)
        if (dropProvider) throw new Error('ECONNRESET: connection dropped')
        yield { type: 'result', text: 'Decisions: ship Friday.', isError: false }
      }
    }

    const opsMock = {
      invoke: async (op) => {
        if (op === 'meetings_digest_context') {
          if (throwPrecheck) throw new Error('disk unreadable')
          return { ...meetingsMod.meetingDigestContext(Date.now(), 10000), granolaLastSync: db.kvGet('granola:sync:last-success') }
        }
        throw new Error(`Unexpected op: ${op}`)
      }
    }

    const runsMod = await loadModule('src/main/runs.ts', {
      './db': db,
      './bus': { bus },
      './config': configMod,
      './ops': opsMock,
      './provenance': provenanceMod,
      './env': { agentEnv: () => ({}) },
      './memory': { buildContext: () => 'Personal startup memory', refreshContextMemory: (c) => ({ context: c, update: '' }) },
      './context': { memoryHints: () => [] },
      './providers/claude': { claudeProvider: fakeProvider },
      './providers/codex': { codexProvider: fakeProvider },
      './auth': { assertSubscription: async () => {}, BillingGuardError: class extends Error {} },
      './models': { resolveModel: async (_p, m) => m ?? 'sonnet' },
      './paths': { expandHome: (x) => x, paths: { socket: join(dir, 'sock'), home: dir } },
      './mcp-share': { releaseRunSessions() {}, shareable: () => false, sharedEntry: async () => { throw new Error('unused') } },
      './browser-closeout': { closeTaskBrowser: async () => {}, hasDisposableTaskTab: () => false, runCloseout: async () => {}, idleCloseout: { add() {} }, delaysBrowserCloseout: () => false },
      './task-preparation': { prepareTask: async () => '' },
      './faults': { recordFault: () => null },
      './skills': { skillHints: () => ({ text: '', names: [] }) },
      './skill-usage': { recordSkill() {} }
    })

    const notificationsMod = await loadModule('src/main/schedule-notifications.ts', {
      electron: { Notification: class { constructor(opts) { desktopNotices.push(opts) } on() {} show() {} } },
      './db': db,
      './config': configMod,
      './gateways': { deliver: async (gateway, target, text) => { delivered.push({ gateway, target, text }) } },
      './gateways/sender-auth': { ownerPhone: () => 'owner@example.com', ownerSlack: () => 'U0123ABCD', setOwnerIds: () => ({ phone: null, slack: null }) },
      './maintenance': { holdCompletion: () => () => {} }
    })

    const schedulerMod = await loadModule('src/main/scheduler.ts', {
      './db': db,
      './bus': { bus },
      './config': configMod,
      './runs': runsMod,
      './schedule-notifications': notificationsMod,
      './maintenance': { holdCompletion: () => () => {} },
      './watch': { checkWatch: async () => ({ matched: false, evidence: '' }) },
      './accountability': { accountabilityLoop: () => null, closeAccountabilityLoop() {}, configureAccountabilityLoop() {} }
    })

    return {
      day,
      schedule,
      meetingsMod,
      schedulerMod,
      runsMod,
      providerCalls,
      delivered,
      desktopNotices,
      getObservedRisky: () => observedRiskyAfterUntrusted,
      close() {
        schedulerMod.stopScheduler()
        db.getDb().close()
        cleanup()
      }
    }
  } catch (err) {
    cleanup()
    throw err
  }
}

test('isDefaultMeetingDigest only matches the unmodified default granola-digest schedule', async () => {
  const m = await loadModule('src/main/meeting-digest.ts')
  const base = { id: 'granola-digest', source: 'default', prompt: m.DEFAULT_GRANOLA_DIGEST_PROMPT }
  assert.equal(m.isDefaultMeetingDigest(base), true)
  assert.equal(m.isDefaultMeetingDigest({ ...base, kind: 'cron' }), true)
  assert.equal(m.isDefaultMeetingDigest({ ...base, prompt: `${base.prompt} Also check Slack.` }), false)
  assert.equal(m.isDefaultMeetingDigest({ ...base, source: 'custom' }), false)
  assert.equal(m.isDefaultMeetingDigest({ ...base, op: 'nightly_status' }), false)
  assert.equal(m.isDefaultMeetingDigest({ ...base, kind: 'reminder' }), false)
  assert.equal(m.isDefaultMeetingDigest({ ...base, id: 'other-digest' }), false)
})

test('prepareMeetingDigest handles empty, stale, disconnected, omitted, and truncated archives', async () => {
  const m = await loadModule('src/main/meeting-digest.ts')
  const now = Date.parse('2026-10-03T01:00:00Z')

  // Empty + fresh -> direct NO_DIGEST
  assert.deepEqual(
    m.prepareMeetingDigest({ day: '2026-10-02', meetings: [], noteChars: 0, omittedMeetings: 0 }, now - 1800_000, now, true),
    { mode: 'direct', text: 'NO_DIGEST' }
  )

  // Empty + Granola disconnected -> direct NO_DIGEST (not stale)
  assert.deepEqual(
    m.prepareMeetingDigest({ day: '2026-10-02', meetings: [], noteChars: 0, omittedMeetings: 0 }, null, now, false),
    { mode: 'direct', text: 'NO_DIGEST' }
  )

  // Empty + stale -> direct warning
  const staleRes = m.prepareMeetingDigest({ day: '2026-10-02', meetings: [], noteChars: 0, omittedMeetings: 0 }, now - 48 * 3600_000, now, true)
  assert.equal(staleRes.mode, 'direct')
  assert.match(staleRes.text, /stale.*48h/i)

  // Empty + connected but never synced -> direct warning
  const neverRes = m.prepareMeetingDigest({ day: '2026-10-02', meetings: [], noteChars: 0, omittedMeetings: 0 }, null, now, true)
  assert.equal(neverRes.mode, 'direct')
  assert.match(neverRes.text, /hasn’t synced yet/i)

  // Omitted meetings with empty slice -> model fallback (never treated as empty day)
  const omittedRes = m.prepareMeetingDigest({ day: '2026-10-02', meetings: [], noteChars: 0, omittedMeetings: 2 }, now - 1800_000, now, true)
  assert.equal(omittedRes.mode, 'model')
  assert.match(omittedRes.prompt, /meetings_list \/ meetings_text/)

  // Meeting day without truncation -> model prompt forbids redundant tool calls
  const fullRes = m.prepareMeetingDigest({
    day: '2026-10-02',
    meetings: [{ id: 'm1', title: 'Sync', date: '2026-10-02T15:00:00Z', attendees: ['Alex'], source: 'granola', summary: 'Ship it.', truncated: false }],
    noteChars: 8,
    omittedMeetings: 0
  }, now - 1800_000, now, true)
  assert.equal(fullRes.mode, 'model')
  assert.match(fullRes.prompt, /do not call meetings_digest_context or other tools/i)

  // Meeting day with truncation -> model prompt mentions meetings_list / meetings_text fallback
  const truncRes = m.prepareMeetingDigest({
    day: '2026-10-02',
    meetings: [{ id: 'm1', title: 'Sync', date: '2026-10-02T15:00:00Z', attendees: ['Alex'], source: 'granola', summary: 'Ship...', truncated: true }],
    noteChars: 7,
    omittedMeetings: 0
  }, now - 48 * 3600_000, now, true)
  assert.equal(truncRes.mode, 'model')
  assert.match(truncRes.prompt, /meetings_list \/ meetings_text/)
  assert.match(truncRes.prompt, /stale/i)
})

test('empty fresh day completes with NO_DIGEST, zero model spawns, and no outbound text', async () => {
  const h = await integrationHarness({ todayMeetings: [], granolaConnected: true, granolaLastSyncOffsetMs: -30 * 60_000 })
  try {
    const runId = await h.schedulerMod.fireSchedule(h.schedule, { manual: true })
    const done = await h.runsMod.waitForRun(runId)
    await new Promise((r) => setImmediate(r))
    assert.equal(done.status, 'succeeded')
    assert.equal(done.result, 'NO_DIGEST')
    assert.equal(h.providerCalls.length, 0)
    assert.equal(h.delivered.length, 0)
    assert.equal(h.desktopNotices.length, 1)
    assert.match(h.desktopNotices[0].body, /No new items to report/)
  } finally {
    h.close()
  }
})

test('empty stale day delivers stale-archive warning with zero model spawns, even if provider connection is dropped', async () => {
  const h = await integrationHarness({ todayMeetings: [], granolaConnected: true, granolaLastSyncOffsetMs: -48 * 3600_000, dropProvider: true })
  try {
    const runId = await h.schedulerMod.fireSchedule(h.schedule, { manual: true })
    const done = await h.runsMod.waitForRun(runId)
    await new Promise((r) => setImmediate(r))
    assert.equal(done.status, 'succeeded')
    assert.equal(h.providerCalls.length, 0)
    assert.equal(h.delivered.length, 1)
    assert.equal(h.delivered[0].gateway, 'imessage')
    assert.match(h.delivered[0].text, /stale/i)
  } finally {
    h.close()
  }
})

test('empty fresh day still succeeds silently when provider connection is dropped', async () => {
  const h = await integrationHarness({ todayMeetings: [], granolaConnected: true, granolaLastSyncOffsetMs: -10 * 60_000, dropProvider: true })
  try {
    const runId = await h.schedulerMod.fireSchedule(h.schedule, { manual: true })
    const done = await h.runsMod.waitForRun(runId)
    await new Promise((r) => setImmediate(r))
    assert.equal(done.status, 'succeeded')
    assert.equal(done.result, 'NO_DIGEST')
    assert.equal(h.providerCalls.length, 0)
    assert.equal(h.delivered.length, 0)
  } finally {
    h.close()
  }
})

test('meeting day inlines preloaded digest context, omits connectors/memory, marks untrusted provenance, and delivers once', async () => {
  const h = await integrationHarness({
    todayMeetings: [{ id: 'm1', title: 'Roadmap', summary: 'Decision: ship Friday.' }]
  })
  try {
    const [a, b] = await Promise.all([
      h.schedulerMod.fireSchedule(h.schedule, { manual: true }),
      h.schedulerMod.fireSchedule(h.schedule, { manual: true })
    ])
    assert.equal(a, b)
    const done = await h.runsMod.waitForRun(a)
    await new Promise((r) => setImmediate(r))
    assert.equal(done.status, 'succeeded')
    assert.equal(h.providerCalls.length, 1)
    assert.match(h.providerCalls[0].prompt, /Preloaded meetings_digest_context/)
    assert.match(h.providerCalls[0].prompt, /Decision: ship Friday\./)
    assert.match(h.providerCalls[0].context, /meeting digest/i)
    assert.doesNotMatch(h.providerCalls[0].context, /Personal startup memory/)
    assert.deepEqual(h.providerCalls[0].mcpServers, {})
    assert.deepEqual(h.getObservedRisky(), ['transcript content'])
    assert.equal(h.delivered.length, 1)
    assert.equal(h.delivered[0].text, 'Decisions: ship Friday.')
  } finally {
    h.close()
  }
})

test('user-edited granola-digest prompt bypasses fast path and runs normally', async () => {
  const customPrompt = 'Check my meetings and always wish me goodnight.'
  const h = await integrationHarness({ todayMeetings: [], promptOverride: customPrompt })
  try {
    const runId = await h.schedulerMod.fireSchedule(h.schedule, { manual: true })
    const done = await h.runsMod.waitForRun(runId)
    await new Promise((r) => setImmediate(r))
    assert.equal(done.status, 'succeeded')
    assert.equal(h.providerCalls.length, 1)
    assert.match(h.providerCalls[0].prompt, /always wish me goodnight/)
    assert.doesNotMatch(h.providerCalls[0].prompt, /Preloaded meetings_digest_context/)
  } finally {
    h.close()
  }
})

test('pre-check failure falls back to normal model prompt instead of failing silently', async () => {
  const h = await integrationHarness({ todayMeetings: [], throwPrecheck: true })
  try {
    const runId = await h.schedulerMod.fireSchedule(h.schedule, { manual: true })
    const done = await h.runsMod.waitForRun(runId)
    await new Promise((r) => setImmediate(r))
    assert.equal(done.status, 'succeeded')
    assert.equal(h.providerCalls.length, 1)
    assert.match(h.providerCalls[0].prompt, /^Call meetings_digest_context/)
  } finally {
    h.close()
  }
})

test('queued digest refreshes snapshot after acquiring a busy model slot so newly archived notes are included', async () => {
  let blockerStartedResolve
  const blockerStarted = new Promise((resolve) => { blockerStartedResolve = resolve })
  let releaseBlocker
  const blockerDone = new Promise((resolve) => { releaseBlocker = resolve })

  const h = await integrationHarness({
    todayMeetings: [
      { id: 'm-early', title: 'Morning Standup', summary: 'Decision: freeze schema today.' }
    ],
    onProviderCall: async (opts) => {
      if (opts.prompt.includes('hold-the-slot')) {
        blockerStartedResolve()
        await blockerDone
      }
    }
  })
  try {
    const blocker = h.runsMod.startRun({ prompt: 'hold-the-slot', trigger: 'user' })
    await blockerStarted

    const digestRunId = await h.schedulerMod.fireSchedule(h.schedule, { manual: true })
    // Give the digest time to complete its initial pre-check and block on acquireSlot
    await new Promise((r) => setTimeout(r, 25))

    // Archive a new meeting while the digest is queued waiting for the model slot
    h.meetingsMod.archiveMeeting({
      id: 'm-late',
      title: 'Late Design Sync',
      date: `${h.day}T20:30:00Z`,
      attendees: ['Alex', 'Alex'],
      summary: 'Action item: Alex reviews PR #87 tonight.'
    }, null)

    releaseBlocker()
    await h.runsMod.waitForRun(blocker.id)
    const done = await h.runsMod.waitForRun(digestRunId)
    await new Promise((r) => setImmediate(r))
    assert.equal(done.status, 'succeeded')

    const digestCall = h.providerCalls.find((c) => /Preloaded meetings_digest_context/.test(c.prompt))
    assert.ok(digestCall, 'expected digest model call with preloaded context')
    assert.match(digestCall.prompt, /Morning Standup/)
    assert.match(digestCall.prompt, /Late Design Sync/)
    assert.match(digestCall.prompt, /Alex reviews PR #87 tonight/)
  } finally {
    releaseBlocker?.()
    h.close()
  }
})
