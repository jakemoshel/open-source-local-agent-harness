import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadModule } from './load-module.mjs'

const { Logs } = await loadModule('src/renderer/src/components/RunLogs.tsx', {
  '@/lib/cx': { cx: (...xs) => xs.filter(Boolean).join(' ') }
})

function clockTimeBaseline(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
}

function subjectBaseline(input) {
  if (!input || typeof input !== 'object') return ''
  for (const k of ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'op', 'description']) {
    if (typeof input[k] === 'string') return input[k]
  }
  return JSON.stringify(input).slice(0, 140)
}

// Baseline unvirtualized Logs (as on main before this PR).
function BaselineLogs({ events }) {
  const color = { error: 'text-red', approval: 'text-purple', status: 'text-accent', tool_call: 'text-fg', tool_result: 'text-fg-2', text: 'text-fg', user: 'text-amber' }
  return React.createElement(
    'div',
    { className: 'selectable overflow-x-auto rounded-md bg-bg py-2 font-mono text-[12.5px] leading-6' },
    events.map((e) => {
      const d = e.data
      const line =
        e.type === 'tool_call'
          ? `${d.name} ${subjectBaseline(d.input)}`
          : e.type === 'tool_result'
            ? String(d.output ?? '').split('\n').slice(0, 3).join(' ⏎ ').slice(0, 300)
            : e.type === 'text' || e.type === 'user' || e.type === 'thinking'
              ? String(d.text ?? '').replace(/\s+/g, ' ').slice(0, 300)
              : JSON.stringify(d)
      return React.createElement(
        'div',
        { key: e.seq, className: 'flex gap-4 px-4 hover:bg-bg-2' },
        React.createElement('span', { className: 'w-16 shrink-0 text-fg-3' }, clockTimeBaseline(e.ts)),
        React.createElement('span', { className: `w-24 shrink-0 ${color[e.type] ?? 'text-fg-2'}` }, e.type),
        React.createElement('span', { className: 'min-w-0 flex-1 truncate' }, line)
      )
    })
  )
}

function makeEvents(count, hugePayloads = false) {
  const baseTs = 1700000000000
  const bigOutput = hugePayloads
    ? Array.from({ length: 200 }, (_, j) => `line ${j}: ${'x'.repeat(60)}`).join('\n')
    : 'ok line 1\nok line 2\nok line 3\nok line 4'
  const bigText = hugePayloads
    ? Array.from({ length: 50 }, (_, j) => `Paragraph ${j} with   extra   whitespace\nand newlines.`).join('\n')
    : 'Inspecting files and running checks\nacross the repository.'
  const events = new Array(count)
  for (let i = 0; i < count; i++) {
    const mod = i % 6
    const ts = baseTs + i * 1000
    if (mod === 0) events[i] = { id: i + 1, runId: 'r', seq: i + 1, ts, type: 'tool_call', data: { id: `t${i}`, name: 'Bash', input: { command: `rg -n "pattern" src/\n# line 2 ${i}` } } }
    else if (mod === 1) events[i] = { id: i + 1, runId: 'r', seq: i + 1, ts, type: 'tool_result', data: { id: `t${i - 1}`, output: bigOutput } }
    else if (mod === 2) events[i] = { id: i + 1, runId: 'r', seq: i + 1, ts, type: 'text', data: { text: bigText } }
    else if (mod === 3) events[i] = { id: i + 1, runId: 'r', seq: i + 1, ts, type: 'thinking', data: { text: `Reasoning step ${i}\nconsidering options...` } }
    else if (mod === 4) events[i] = { id: i + 1, runId: 'r', seq: i + 1, ts, type: 'status', data: { state: 'running', step: i } }
    else events[i] = { id: i + 1, runId: 'r', seq: i + 1, ts, type: 'usage', data: { inputTokens: 1000 + i, outputTokens: 200 + (i % 50) } }
  }
  return events
}

function medianMs(fn, reps = 5) {
  const samples = []
  for (let i = 0; i < reps; i++) {
    const t0 = performance.now()
    fn()
    samples.push(performance.now() - t0)
  }
  samples.sort((a, b) => a - b)
  return samples[Math.floor(samples.length / 2)]
}

// Warmup
renderToStaticMarkup(React.createElement(BaselineLogs, { events: makeEvents(100) }))
renderToStaticMarkup(React.createElement(Logs, { events: makeEvents(100) }))

const cases = [
  { label: '200 events', count: 200, hugePayloads: false, reps: 5 },
  { label: '2,000 events', count: 2000, hugePayloads: false, reps: 5 },
  { label: '10,000 events', count: 10000, hugePayloads: false, reps: 5 },
  { label: '10,000 huge multi-line', count: 10000, hugePayloads: true, reps: 3 },
  { label: '50,000 events', count: 50000, hugePayloads: false, reps: 3 }
]

const results = []
for (const c of cases) {
  const events = makeEvents(c.count, c.hugePayloads)
  let baseHtml = ''
  let optHtml = ''
  const beforeMs = medianMs(() => { baseHtml = renderToStaticMarkup(React.createElement(BaselineLogs, { events })) }, c.reps)
  const afterMs = medianMs(() => { optHtml = renderToStaticMarkup(React.createElement(Logs, { events })) }, c.reps)
  const beforeNodes = (baseHtml.match(/<(div|span)\b/g) ?? []).length
  const afterNodes = (optHtml.match(/<(div|span)\b/g) ?? []).length
  assert.ok(afterNodes <= 400, `expected bounded nodes, got ${afterNodes}`)
  results.push({
    case: c.label,
    beforeMs: +beforeMs.toFixed(2),
    afterMs: +afterMs.toFixed(2),
    speedup: `${(beforeMs / afterMs).toFixed(1)}x`,
    beforeNodes,
    afterNodes
  })
}

console.table(results)
const tenK = results.find((r) => r.case === '10,000 events')
console.log(JSON.stringify({ value: tenK.afterMs, baseline: tenK.beforeMs, lowerIsBetter: true }))
