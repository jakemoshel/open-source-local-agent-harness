import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, mkdirSync, utimesSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadModule } from './load-module.mjs'

test('a long reply is written as a Markdown file under data/replies/<day>', async () => {
  const data = mkdtempSync(join(tmpdir(), 'jarvis-replies-'))
  try {
    const m = await loadModule('src/main/gateways/reply-file.ts', { '../paths': { paths: { data } } })
    const text = '# answer\n\n' + 'x'.repeat(2600)
    const { path, name } = m.writeReplyFile(text)
    assert.match(name, /^jarvis-reply-\d+-[a-f0-9-]+\.md$/)
    assert.ok(path.startsWith(join(data, 'replies')))
    assert.equal(readFileSync(path, 'utf8'), text)
  } finally { rmSync(data, { recursive: true, force: true }) }
})

test('reply pruning removes old day buckets and preserves recent and unrelated files', async () => {
  const data = mkdtempSync(join(tmpdir(), 'jarvis-replies-'))
  try {
    const base = join(data, 'replies'), old = join(base, '2020-01-01'), recent = join(base, '2026-11-13'), other = join(base, 'keep')
    for (const dir of [old, recent, other]) mkdirSync(dir, { recursive: true })
    const before = new Date(Date.now() - 31 * 86400000)
    utimesSync(old, before, before)
    utimesSync(other, before, before)
    const m = await loadModule('src/main/gateways/reply-file.ts', { '../paths': { paths: { data } } })
    m.writeReplyFile('answer')
    assert.equal(existsSync(old), false)
    assert.equal(existsSync(recent), true)
    assert.equal(existsSync(other), true)
  } finally { rmSync(data, { recursive: true, force: true }) }
})

test('simultaneous replies never overwrite one another', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1794560000000 })
  const data = mkdtempSync(join(tmpdir(), 'jarvis-replies-'))
  try {
    const m = await loadModule('src/main/gateways/reply-file.ts', { '../paths': { paths: { data } } })
    const a = m.writeReplyFile('first chat'), b = m.writeReplyFile('second chat')
    assert.notEqual(a.path, b.path)
    assert.equal(readFileSync(a.path, 'utf8'), 'first chat')
    assert.equal(readFileSync(b.path, 'utf8'), 'second chat')
  } finally { rmSync(data, { recursive: true, force: true }) }
})

test('reply pruning runs once per UTC day and resumes on the next day', async t => {
  const day1 = Date.parse('2026-11-15T10:00:00Z')
  t.mock.timers.enable({ apis: ['Date'], now: day1 })
  const data = mkdtempSync(join(tmpdir(), 'jarvis-replies-'))
  try {
    const fs = await import('node:fs')
    let readdirCalls = 0
    const m = await loadModule('src/main/gateways/reply-file.ts', {
      'node:fs': { ...fs, readdirSync: (...args) => { readdirCalls++; return fs.readdirSync(...args) } },
      '../paths': { paths: { data } }
    })
    m.writeReplyFile('first')
    m.writeReplyFile('second')
    m.writeReplyFile('third')
    assert.equal(readdirCalls, 1, 'subsequent writes on the same UTC day skip directory pruning')

    // Even if today's directory is removed mid-day, writeReplyFile recreates it cleanly.
    const todayDir = join(data, 'replies', '2026-11-15')
    rmSync(todayDir, { recursive: true, force: true })
    const fourth = m.writeReplyFile('fourth')
    assert.equal(readFileSync(fourth.path, 'utf8'), 'fourth')
    assert.equal(readdirCalls, 1)

    // Rolling over to the next UTC day triggers prune once again and removes expired buckets.
    const old = join(data, 'replies', '2020-01-01')
    mkdirSync(old, { recursive: true })
    const expired = new Date(day1 - 31 * 86_400_000)
    utimesSync(old, expired, expired)
    t.mock.timers.tick(24 * 3_600_000)
    m.writeReplyFile('next day')
    assert.equal(readdirCalls, 2)
    assert.equal(existsSync(old), false)
  } finally { rmSync(data, { recursive: true, force: true }) }
})
