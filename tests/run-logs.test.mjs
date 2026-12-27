import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadModule } from './load-module.mjs'

const {
  Logs,
  LOG_ROW_HEIGHT,
  LOG_OVERSCAN,
  computeLogWindow,
  formatLogLine,
  formatLogRow
} = await loadModule('src/renderer/src/components/RunLogs.tsx', {
  '@/lib/cx': { cx: (...xs) => xs.filter(Boolean).join(' ') }
})

function makeEvent(seq, type, data, ts = 1700000000000 + seq * 1000) {
  return { id: seq, runId: 'run-1', seq, ts, type, data }
}

test('computeLogWindow handles empty, small, and huge event lists with exact total height', () => {
  assert.deepEqual(computeLogWindow(0, 0, 800), { start: 0, end: 0, topPad: 0, bottomPad: 0 })

  const small = computeLogWindow(10, 0, 800)
  assert.deepEqual(small, { start: 0, end: 10, topPad: 0, bottomPad: 0 })

  for (const total of [10_000, 50_000]) {
    for (const offset of [-300, 0, 2400, total * LOG_ROW_HEIGHT / 2, total * LOG_ROW_HEIGHT - 800, total * LOG_ROW_HEIGHT + 500]) {
      const win = computeLogWindow(total, offset, 800)
      assert.ok(win.start >= 0 && win.start <= win.end && win.end <= total, `bounds valid for total=${total} offset=${offset}`)
      assert.ok(win.topPad >= 0 && win.bottomPad >= 0, 'spacers non-negative')
      assert.equal(
        win.topPad + (win.end - win.start) * LOG_ROW_HEIGHT + win.bottomPad,
        total * LOG_ROW_HEIGHT,
        'spacers + visible rows preserve exact total scroll height'
      )
      assert.ok(win.end - win.start <= Math.ceil(800 / LOG_ROW_HEIGHT) + LOG_OVERSCAN * 2 + 1, 'mounted row count stays bounded')
    }
  }
})

test('formatLogLine matches baseline formatting and collapses multi-line payloads', () => {
  assert.equal(
    formatLogLine(makeEvent(1, 'tool_call', { name: 'Bash', input: { command: 'ls -la\necho hi' } })),
    'Bash ls -la echo hi'
  )
  assert.equal(
    formatLogLine(makeEvent(2, 'tool_call', { name: 'Custom', input: { a: 1, b: 2 } })),
    'Custom {"a":1,"b":2}'
  )
  assert.equal(
    formatLogLine(makeEvent(3, 'tool_result', { output: 'first\nsecond\nthird\nfourth' })),
    'first ⏎ second ⏎ third'
  )
  const hugeOutput = Array.from({ length: 500 }, (_, i) => `line-${i}-${'x'.repeat(80)}`).join('\n')
  assert.equal(
    formatLogLine(makeEvent(4, 'tool_result', { output: hugeOutput })),
    hugeOutput.split('\n').slice(0, 3).join(' ⏎ ').slice(0, 300)
  )
  const hugeText = Array.from({ length: 200 }, (_, i) => `para ${i}\n\t  with   spaces`).join('\n')
  assert.equal(
    formatLogLine(makeEvent(5, 'text', { text: hugeText })),
    hugeText.replace(/\s+/g, ' ').slice(0, 300)
  )
  assert.equal(
    formatLogLine(makeEvent(6, 'status', { state: 'running' })),
    '{"state":"running"}'
  )
})

test('formatLogRow caches formatted result per RunEvent instance', () => {
  const ev = makeEvent(1, 'text', { text: 'hello\nworld' })
  const first = formatLogRow(ev)
  const second = formatLogRow(ev)
  assert.equal(first, second)
  assert.match(first.time, /^\d{2}:\d{2}:\d{2}$/)
  assert.equal(first.line, 'hello world')

  for (const badTs of [Number.NaN, Number.POSITIVE_INFINITY, -1e20, 1e20]) {
    assert.equal(formatLogRow(makeEvent(2, 'status', { ok: true }, badTs)).time, 'Invalid Date')
  }
})

test('Logs component is memoized and mounts only a bounded window for 10,000 events', () => {
  assert.equal(Logs.$$typeof, Symbol.for('react.memo'))

  const emptyHtml = renderToStaticMarkup(React.createElement(Logs, { events: [] }))
  assert.equal((emptyHtml.match(/data-log-row/g) ?? []).length, 0)

  const events = Array.from({ length: 10_000 }, (_, i) =>
    makeEvent(i + 1, i % 2 === 0 ? 'tool_result' : 'text', i % 2 === 0 ? { output: `out-${i + 1}\nline2` } : { text: `msg-${i + 1}` })
  )
  const html = renderToStaticMarkup(React.createElement(Logs, { events }))
  const mountedRows = (html.match(/data-log-row/g) ?? []).length
  assert.ok(mountedRows > 0 && mountedRows <= 80, `expected bounded window, got ${mountedRows} rows`)
  assert.ok(html.includes('out-1 ⏎ line2'))
  assert.ok(!html.includes('msg-10000'), 'off-screen tail rows are not mounted initially')
})
