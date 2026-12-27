import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { loadModule } from './load-module.mjs'

const { stringifyOutput } = await loadModule('src/main/providers/types.ts')

const MAX_CHARS = 20_000

// Reference baseline (exact main implementation before bounded early-exit).
function baselineStringifyOutput(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((c) => (c && typeof c === 'object' && 'text' in c ? String(c.text) : c && typeof c === 'object' && 'type' in c ? `[${c.type}]` : JSON.stringify(c)))
      .join('\n')
  }
  return JSON.stringify(content) ?? ''
}

function makeTextBlocks(totalBytes, blockBytes = 1024) {
  const count = Math.max(1, Math.ceil(totalBytes / blockBytes))
  const chunk = 'a'.repeat(blockBytes - 20)
  return Array.from({ length: count }, (_, i) => ({ type: 'text', text: `block-${i}:${chunk}` }))
}

function makeFileChanges(totalBytes, diffBytes = 4096) {
  const count = Math.max(1, Math.ceil(totalBytes / diffBytes))
  const diff = '+' + 'x'.repeat(diffBytes - 2) + '\n'
  return Array.from({ length: count }, (_, i) => ({ path: `src/file-${i}.ts`, kind: 'update', diff }))
}

function makeLargeObject(totalBytes) {
  const entryBytes = 256
  const count = Math.max(1, Math.ceil(totalBytes / entryBytes))
  const payload = 'v'.repeat(entryBytes - 20)
  const items = Array.from({ length: count }, (_, i) => ({ id: i, value: payload }))
  return { status: 'ok', count, items }
}

function medianMs(fn, reps = 7) {
  const samples = []
  for (let i = 0; i < reps; i++) {
    const t0 = performance.now()
    fn()
    samples.push(performance.now() - t0)
  }
  samples.sort((a, b) => a - b)
  return samples[Math.floor(samples.length / 2)]
}

const cases = [
  { label: 'small text blocks (500 B)', input: makeTextBlocks(500, 100), reps: 50 },
  { label: 'small object (500 B)', input: makeLargeObject(500), reps: 50 },
  { label: 'text blocks ~250 KB', input: makeTextBlocks(250_000), reps: 15 },
  { label: 'text blocks ~2.5 MB', input: makeTextBlocks(2_500_000), reps: 9 },
  { label: 'text blocks ~10 MB', input: makeTextBlocks(10_000_000), reps: 5 },
  { label: 'fileChange objects ~250 KB', input: makeFileChanges(250_000), reps: 15 },
  { label: 'fileChange objects ~2.5 MB', input: makeFileChanges(2_500_000), reps: 9 },
  { label: 'fileChange objects ~10 MB', input: makeFileChanges(10_000_000), reps: 5 },
  { label: 'large JSON object ~250 KB', input: makeLargeObject(250_000), reps: 15 },
  { label: 'large JSON object ~2.5 MB', input: makeLargeObject(2_500_000), reps: 9 },
  { label: 'large JSON object ~10 MB', input: makeLargeObject(10_000_000), reps: 5 },
  { label: 'huge string ~10 MB', input: 's'.repeat(10_000_000), reps: 15 },
  { label: 'bad: huge account text blocks ~50 MB', input: makeTextBlocks(50_000_000), reps: 3 },
  { label: 'bad: huge account fileChanges ~50 MB', input: makeFileChanges(50_000_000), reps: 3 },
  { label: 'bad: single 10 MB object prop', input: [{ path: 'big.diff', diff: 'd'.repeat(10_000_000) }], reps: 5 }
]

// Warmup
for (let i = 0; i < 5; i++) {
  baselineStringifyOutput(cases[2].input).slice(0, MAX_CHARS)
  stringifyOutput(cases[2].input, MAX_CHARS)
  baselineStringifyOutput(cases[5].input).slice(0, MAX_CHARS)
  stringifyOutput(cases[5].input, MAX_CHARS)
}

const results = []
for (const c of cases) {
  let expected = ''
  let actual = ''
  const beforeMs = medianMs(() => {
    expected = baselineStringifyOutput(c.input).slice(0, MAX_CHARS)
  }, c.reps)
  const afterMs = medianMs(() => {
    actual = stringifyOutput(c.input, MAX_CHARS)
  }, c.reps)
  assert.equal(actual, expected, `Output mismatch for case: ${c.label}`)
  assert.ok(actual.length <= MAX_CHARS, `Exceeded maxChars for case: ${c.label}`)
  const speedup = afterMs > 0 ? beforeMs / afterMs : Infinity
  results.push({
    label: c.label,
    beforeMs: Number(beforeMs.toFixed(4)),
    afterMs: Number(afterMs.toFixed(4)),
    speedup: `${speedup.toFixed(1)}x`
  })
}

// Burst test: 100 tool results of ~1 MB each
const burstPayload = makeTextBlocks(1_000_000)
const burstBeforeMs = medianMs(() => {
  for (let i = 0; i < 100; i++) baselineStringifyOutput(burstPayload).slice(0, MAX_CHARS)
}, 3)
const burstAfterMs = medianMs(() => {
  for (let i = 0; i < 100; i++) stringifyOutput(burstPayload, MAX_CHARS)
}, 3)
results.push({
  label: 'bad: burst 100x 1 MB tool_results',
  beforeMs: Number(burstBeforeMs.toFixed(4)),
  afterMs: Number(burstAfterMs.toFixed(4)),
  speedup: `${(burstBeforeMs / burstAfterMs).toFixed(1)}x`
})

console.log(JSON.stringify({ results }, null, 2))
