import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadModule } from './load-module.mjs'

const { computeVirtualWindow, scrollVirtualRowIntoView } = await loadModule('src/renderer/src/lib/virtual-list.ts', {})
const format = await loadModule('src/renderer/src/lib/format.ts', {})

const noop = () => null
const passthrough = ({ children }) => React.createElement('div', null, children)
const cxMock = { cx: (...xs) => xs.filter(Boolean).join(' ') }
const uiMock = {
  Badge: ({ children }) => React.createElement('span', null, children),
  Button: ({ children, title }) => React.createElement('button', { title }, children),
  Card: passthrough,
  Empty: noop,
  ErrorNote: noop,
  Field: passthrough,
  Input: noop,
  Modal: noop,
  PageHeader: noop,
  Select: noop,
  Status: ({ status }) => React.createElement('span', null, status),
  Switch: ({ checked }) => React.createElement('input', { type: 'checkbox', checked, readOnly: true }),
  Textarea: noop
}

const { SkillsSidebar, SKILL_ROW_HEIGHT } = await loadModule('src/renderer/src/pages/Skills.tsx', {
  'lucide-react': { BookOpen: noop, FolderOpen: noop, Plus: noop },
  '@/lib/api': { call: async () => null, ea: {}, useOp: () => ({ data: null, reload: async () => {} }) },
  '@/lib/format': format,
  '@/lib/cx': cxMock,
  '@/lib/virtual-list': await loadModule('src/renderer/src/lib/virtual-list.ts', {}),
  '@/components/ui': uiMock,
  '@/components/toast': { useAction: () => (fn) => fn() }
})

const { SchedulesList, SCHEDULE_ROW_HEIGHT, shouldRefreshSchedules } = await loadModule('src/renderer/src/pages/Schedules.tsx', {
  'react-router-dom': { Link: passthrough },
  'lucide-react': { CalendarClock: noop, Pencil: noop, Play: noop, Plus: noop, Trash2: noop },
  '@/lib/api': { call: async () => null, useOp: () => ({ data: null }) },
  '@/lib/format': format,
  '@/lib/cx': cxMock,
  '@/lib/virtual-list': await loadModule('src/renderer/src/lib/virtual-list.ts', {}),
  '@/components/NewRun': { ProviderLabel: ({ id }) => React.createElement('span', null, id) },
  '@/components/ModelPicker': { EffortSelect: noop, ModelSelect: noop, effortLabel: (e) => e },
  '@/components/ui': uiMock,
  '@/components/toast': { useAction: () => (fn) => fn() }
})

const { RunsTable, RunRow, RUN_ROW_HEIGHT } = await loadModule('src/renderer/src/components/RunsTable.tsx', {
  'react-router-dom': { useNavigate: () => () => {} },
  'lucide-react': { Archive: noop, Bot: noop, Calendar: noop, Gauge: noop, Hash: noop, MessageSquare: noop, MonitorSmartphone: noop },
  '@/lib/format': format,
  '@/lib/cx': cxMock,
  '@/lib/virtual-list': await loadModule('src/renderer/src/lib/virtual-list.ts', {}),
  './NewRun': { ClaudeMark: noop, CodexMark: noop },
  './ui': uiMock
})

test('computeVirtualWindow preserves exact scroll height and bounds mounted rows', () => {
  assert.deepEqual(computeVirtualWindow(0, 0, 800, 64, 10), { start: 0, end: 0, topPad: 0, bottomPad: 0 })
  assert.deepEqual(computeVirtualWindow(8, 0, 800, 64, 10), { start: 0, end: 8, topPad: 0, bottomPad: 0 })

  for (const rowHeight of [SKILL_ROW_HEIGHT, SCHEDULE_ROW_HEIGHT, RUN_ROW_HEIGHT]) {
    for (const total of [3_000, 10_000, 50_000]) {
      for (const offset of [-200, 0, rowHeight * 50, (total * rowHeight) / 2, total * rowHeight - 800, total * rowHeight + 400]) {
        const win = computeVirtualWindow(total, offset, 800, rowHeight, 10)
        assert.ok(win.start >= 0 && win.start <= win.end && win.end <= total)
        assert.ok(win.topPad >= 0 && win.bottomPad >= 0)
        assert.equal(win.topPad + (win.end - win.start) * rowHeight + win.bottomPad, total * rowHeight)
        assert.ok(win.end - win.start <= Math.ceil(800 / rowHeight) + 21)
      }
    }
  }
})

test('scrollVirtualRowIntoView keeps visible rows steady and scrolls off-screen rows into view', () => {
  const el = { scrollTop: 100, clientHeight: 400 }
  // Row 3: top = 6 + 264 = 270, bottom = 358 -> already within [100, 500]
  scrollVirtualRowIntoView(el, 3, 88, 6)
  assert.equal(el.scrollTop, 100)

  // Row 0: top = 6 < 100 -> scroll up to 6
  scrollVirtualRowIntoView(el, 0, 88, 6)
  assert.equal(el.scrollTop, 6)

  // Row 20: top = 1766, bottom = 1854 > 406 -> scroll down to 1454
  scrollVirtualRowIntoView(el, 20, 88, 6)
  assert.equal(el.scrollTop, 1454)
})

test('format.ts cached formatters match Date.prototype.toLocale* and handle invalid dates', () => {
  const ts = Date.UTC(2025, 4, 15, 14, 30, 45)
  assert.equal(format.shortDateTime(ts), new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }))
  assert.equal(format.shortDateTime(new Date(ts).toISOString()), new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }))
  assert.equal(format.clockTime(ts), new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }))

  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 1e20, 'not-a-date']) {
    assert.equal(format.shortDateTime(bad), 'Invalid Date')
  }
  assert.equal(format.clockTime(Number.NaN), 'Invalid Date')

  assert.equal(format.cronText('*/15 * * * *'), 'Every 15 minutes')
  assert.equal(format.cronText('0 */4 * * *'), 'Every 4 hours')
  assert.equal(format.cronText('0 * * * *'), 'Every hour')
  assert.equal(format.cronText('0 8 * * 1-5'), `Weekdays at ${new Date(2000, 0, 1, 8, 0).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`)
  assert.equal(format.cronText('invalid'), 'invalid')

  // Verify bounded cache handles >512 distinct keys without throwing or returning wrong values
  for (let i = 0; i < 600; i++) {
    assert.equal(format.cronText(`custom-${i}`), `custom-${i}`)
  }
  assert.equal(format.cronText('0 * * * *'), 'Every hour')
})

test('shouldRefreshSchedules filters out non-schedule run:update events while keeping schedule/config/null', () => {
  assert.equal(shouldRefreshSchedules('config:changed', {}), true)
  assert.equal(shouldRefreshSchedules('run:update', null), true)
  assert.equal(shouldRefreshSchedules('run:update', undefined), true)
  assert.equal(shouldRefreshSchedules('run:update', { id: 'r1', trigger: 'schedule' }), true)
  for (const trigger of ['ui', 'slack', 'imessage', 'agent', 'mcp', 'imported', 'bench', 'webhook']) {
    assert.equal(shouldRefreshSchedules('run:update', { id: 'r2', trigger }), false)
  }
})

test('SkillsSidebar is memoized, uses Map usage lookups, and mounts a bounded window for 5,000 skills', () => {
  assert.equal(SkillsSidebar.$$typeof, Symbol.for('react.memo'))
  const skills = Array.from({ length: 5_000 }, (_, i) => ({
    name: `skill-${i}`,
    description: `Desc ${i}`,
    dir: `/skills/skill-${i}`,
    path: `/skills/skill-${i}/SKILL.md`,
    pinned: i === 0
  }))
  const usageByName = new Map([['skill-0', { name: 'skill-0', loaded: 12, suggested: 34, succeeded: 10, failed: 2 }]])
  const html = renderToStaticMarkup(
    React.createElement(SkillsSidebar, { skills, usageByName, selected: 'skill-0', onSelect: () => {} })
  )
  const mounted = (html.match(/data-skill-row/g) ?? []).length
  assert.ok(mounted > 0 && mounted <= 40, `expected bounded window, got ${mounted}`)
  assert.ok(html.includes('role="listbox"'))
  assert.ok(html.includes('aria-selected="true"'))
  assert.ok(html.includes('Pinned · 12 agent loads · 34 suggestions'))
  assert.ok(!html.includes('skill-4999'))
})

test('SchedulesList is memoized and mounts a bounded window for 5,000 schedules', () => {
  assert.equal(SchedulesList.$$typeof, Symbol.for('react.memo'))
  const now = Date.now()
  const rows = Array.from({ length: 5_000 }, (_, i) => ({
    id: `s-${i}`,
    name: `Schedule ${i}`,
    cron: '0 8 * * 1-5',
    prompt: `Prompt ${i}`,
    enabled: true,
    next: [now + 7200_000],
    lastFiredAt: now - 3600_000,
    cronError: null
  }))
  const html = renderToStaticMarkup(
    React.createElement(SchedulesList, {
      rows,
      onToggle: () => {},
      onRunNow: () => {},
      onEdit: () => {},
      onDelete: () => {}
    })
  )
  const mounted = (html.match(/data-schedule-row/g) ?? []).length
  assert.ok(mounted > 0 && mounted <= 40, `expected bounded window, got ${mounted}`)
  assert.ok(html.includes('role="list"'))
  assert.ok(html.includes('Schedule 0'))
  assert.ok(!html.includes('Schedule 4999'))
})

test('RunsTable uses memoized RunRow, mounts all rows for compact 8-run view, and bounds 3,000 runs', () => {
  assert.equal(RunRow.$$typeof, Symbol.for('react.memo'))
  const now = Date.now()
  const makeRun = (i) => ({
    id: `run-${i}`,
    title: `Run title ${i}`,
    provider: 'claude',
    model: 'claude-sonnet-4-5',
    status: 'succeeded',
    trigger: 'ui',
    triggerRef: null,
    conversationKey: null,
    cwd: '/Users/tester/app',
    prompt: 'hi',
    sessionId: null,
    parentRunId: null,
    result: null,
    error: null,
    usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0 },
    createdAt: now - 60_000,
    startedAt: now - 59_000,
    finishedAt: now - 50_000
  })

  const smallHtml = renderToStaticMarkup(React.createElement(RunsTable, { runs: Array.from({ length: 8 }, (_, i) => makeRun(i)), compact: true }))
  assert.equal((smallHtml.match(/data-run-row/g) ?? []).length, 8)
  assert.ok(smallHtml.includes('tabindex="0"'))

  const bigHtml = renderToStaticMarkup(React.createElement(RunsTable, { runs: Array.from({ length: 3_000 }, (_, i) => makeRun(i)) }))
  const mounted = (bigHtml.match(/data-run-row/g) ?? []).length
  assert.ok(mounted > 0 && mounted <= 50, `expected bounded window, got ${mounted}`)
  assert.ok(bigHtml.includes('Run title 0'))
  assert.ok(!bigHtml.includes('Run title 2999'))
})
