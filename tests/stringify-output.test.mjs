import assert from 'node:assert/strict'
import test from 'node:test'
import { loadModule } from './load-module.mjs'

const { stringifyOutput } = await loadModule('src/main/providers/types.ts')

function baselineStringifyOutput(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((c) => (c && typeof c === 'object' && 'text' in c ? String(c.text) : c && typeof c === 'object' && 'type' in c ? `[${c.type}]` : JSON.stringify(c)))
      .join('\n')
  }
  return JSON.stringify(content) ?? ''
}

function assertParityAtAllBoundaries(value, label = '') {
  const full = baselineStringifyOutput(value)
  assert.equal(stringifyOutput(value), full, `unbounded mismatch (${label})`)
  assert.equal(stringifyOutput(value, Infinity), full, `Infinity mismatch (${label})`)
  for (let limit = 0; limit <= full.length + 2; limit++) {
    const expected = full.slice(0, limit)
    const actual = stringifyOutput(value, limit)
    assert.equal(actual, expected, `mismatch at limit=${limit} (${label})`)
  }
}

test('stringifyOutput: exact parity on primitives, special values, and boxed primitives', () => {
  const cases = [
    '',
    'hello',
    'hello\nworld',
    'emoji 😀 and CJK 漢字',
    0,
    -0,
    42,
    -3.14159,
    NaN,
    Infinity,
    -Infinity,
    true,
    false,
    null,
    undefined,
    () => {},
    Symbol('s'),
    new String('boxed😀'),
    new Number(123.5),
    new Number(NaN),
    new Boolean(false),
    new Boolean(true),
    new Date('2026-01-02T03:04:05.678Z'),
    { toJSON: () => ({ custom: 'ok' }) },
    { toJSON: () => undefined },
    { toJSON: (k) => `key:${k}` }
  ]
  for (let i = 0; i < cases.length; i++) {
    assertParityAtAllBoundaries(cases[i], `primitive#${i}`)
  }
})

test('stringifyOutput: exact parity on arrays, sparse arrays, and content blocks', () => {
  // eslint-disable-next-line no-sparse-arrays
  const sparse = [, 'a', , { text: 'b' }, , { type: 'image' }, ,]
  const cases = [
    [],
    [''],
    ['', ''],
    ['a', 'b', 'c'],
    [{ type: 'text', text: 'hello' }, { type: 'image' }, { path: 'a.ts', diff: '+1' }],
    [{ text: undefined }, { text: null }, { text: 123 }, { text: '' }, { type: undefined }],
    [undefined, null, () => {}, Symbol('x'), { toJSON: () => undefined }, { a: 1 }],
    sparse,
    new Array(5)
  ]
  for (let i = 0; i < cases.length; i++) {
    assertParityAtAllBoundaries(cases[i], `array#${i}`)
  }
})

test('stringifyOutput: surrogate pairs, lone surrogates, and JSON escapes at every boundary', () => {
  const trickyStrings = [
    '😀😀😀',
    'a😀b👨‍👩‍👧‍👦c',
    '\uD83D',
    '\uDE00',
    '\uD83D\uD83D\uDE00\uDE00',
    '\"\\\b\f\n\r\t\u0000\u0007\u001f',
    'x\"\\n\uD83D\uDE00\uD83D\u0001y'
  ]
  for (let i = 0; i < trickyStrings.length; i++) {
    const s = trickyStrings[i]
    assertParityAtAllBoundaries(s, `str#${i}`)
    assertParityAtAllBoundaries({ [s]: s, arr: [s, { k: s }] }, `obj-str#${i}`)
    assertParityAtAllBoundaries([{ text: s }, { payload: s }, s], `arr-str#${i}`)
  }
})

test('stringifyOutput: non-positive, NaN, and fractional maxChars', () => {
  const val = [{ text: 'abcdef' }, { text: 'ghijkl' }]
  assert.equal(stringifyOutput(val, 0), '')
  assert.equal(stringifyOutput(val, -10), '')
  assert.equal(stringifyOutput(val, NaN), '')
  assert.equal(stringifyOutput(val, 3.9), 'abc')
  assert.equal(stringifyOutput('abcdef', 0), '')
  assert.equal(stringifyOutput('abcdef', -1), '')
  assert.equal(stringifyOutput({ a: 1 }, 0), '')
  assert.equal(stringifyOutput(undefined, 0), '')
})

test('stringifyOutput: throws TypeError on circular references and BigInt like JSON.stringify', () => {
  const circular = { a: 1 }
  circular.self = circular
  assert.throws(() => stringifyOutput(circular, 20_000), TypeError)
  assert.throws(() => stringifyOutput([circular], 20_000), TypeError)
  assert.throws(() => stringifyOutput(123n, 20_000), TypeError)
  assert.throws(() => stringifyOutput({ big: 123n }, 20_000), TypeError)
})

test('stringifyOutput: randomized parity test across 500 diverse inputs', () => {
  // Deterministic PRNG (Mulberry32) so failures are 100% reproducible.
  let seed = 0x10a1beef
  const rand = () => {
    seed |= 0
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const randInt = (max) => Math.floor(rand() * max)

  const alphabet = [
    'a', 'Z', '0', ' ', '"', '\\', '\n', '\t', '\r', '\b', '\f', '\u0000', '\u001b',
    'é', '漢', '😀', '🚀', '\uD83D', '\uDE00'
  ]
  const randString = (maxLen = 30) => {
    const len = randInt(maxLen + 1)
    let out = ''
    for (let i = 0; i < len; i++) out += alphabet[randInt(alphabet.length)]
    return out
  }

  const randValue = (depth = 0) => {
    if (depth >= 3) {
      const leafPick = randInt(7)
      if (leafPick === 0) return randString(20)
      if (leafPick === 1) return rand() < 0.2 ? NaN : rand() < 0.2 ? Infinity : (rand() - 0.5) * 1e4
      if (leafPick === 2) return rand() < 0.5
      if (leafPick === 3) return null
      if (leafPick === 4) return undefined
      if (leafPick === 5) return () => {}
      return new Date(1700000000000 + randInt(1e9))
    }
    const pick = randInt(10)
    if (pick < 3) return randValue(3)
    if (pick < 6) {
      const len = randInt(12)
      const arr = new Array(len)
      for (let i = 0; i < len; i++) {
        if (rand() < 0.1) continue // sparse hole
        const elemKind = randInt(5)
        if (depth === 0 && elemKind === 0) arr[i] = { type: 'text', text: randString(40) }
        else if (depth === 0 && elemKind === 1) arr[i] = { type: randString(10) }
        else arr[i] = randValue(depth + 1)
      }
      return arr
    }
    const obj = {}
    const keys = randInt(8)
    for (let i = 0; i < keys; i++) {
      obj[randString(12)] = randValue(depth + 1)
    }
    if (rand() < 0.08) {
      const replacement = rand() < 0.3 ? undefined : randString(15)
      obj.toJSON = () => replacement
    }
    return obj
  }

  for (let i = 0; i < 500; i++) {
    const input = randValue(0)
    const full = baselineStringifyOutput(input)
    assert.equal(stringifyOutput(input), full, `unbounded fuzz mismatch on iter=${i}`)

    const limits = new Set([0, 1, 2, 3, 5, 10, 25, 100, full.length - 1, full.length, full.length + 1])
    for (let k = 0; k < 5; k++) {
      limits.add(randInt(Math.max(1, full.length + 5)))
    }
    for (const limit of limits) {
      if (limit < 0) continue
      const actual = stringifyOutput(input, limit)
      const expected = full.slice(0, limit)
      assert.equal(actual, expected, `fuzz mismatch iter=${i} limit=${limit}`)
    }
  }
})

test('stringifyOutput: huge payloads early-exit without materializing full string', () => {
  // 50,000 text blocks (~50 MB total) bounded to 20,000 chars
  const chunk = 'x'.repeat(1000)
  const blocks = Array.from({ length: 50_000 }, (_, i) => ({ type: 'text', text: `${i}:${chunk}` }))
  const out = stringifyOutput(blocks, 20_000)
  assert.equal(out.length, 20_000)
  assert.equal(out, baselineStringifyOutput(blocks.slice(0, 30)).slice(0, 20_000))

  // Huge object with a 10 MB string property
  const hugeObj = { path: 'big.diff', diff: 'd'.repeat(10_000_000), tail: 'never-reached' }
  const objOut = stringifyOutput(hugeObj, 20_000)
  assert.equal(objOut.length, 20_000)
  assert.equal(objOut, `{"path":"big.diff","diff":"${'d'.repeat(20_000)}`.slice(0, 20_000))

  // Surrogate pair straddling the exact 20,000 UTF-16 code-unit boundary
  const prefix = 'a'.repeat(19_999)
  const strBoundary = `${prefix}😀tail`
  assert.equal(stringifyOutput(strBoundary, 20_000), baselineStringifyOutput(strBoundary).slice(0, 20_000))
  const objPrefix = 'a'.repeat(19_990)
  const objBoundary = { v: `${objPrefix}😀tail` }
  assert.equal(stringifyOutput(objBoundary, 20_000), baselineStringifyOutput(objBoundary).slice(0, 20_000))
  const arrBoundary = [{ type: 'text', text: prefix }, { type: 'text', text: '😀tail' }]
  assert.equal(stringifyOutput(arrBoundary, 20_000), baselineStringifyOutput(arrBoundary).slice(0, 20_000))
})
