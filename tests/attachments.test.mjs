import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deferred, loadModule, tick } from './load-module.mjs'

async function load(data) {
  return loadModule('src/main/gateways/attachments.ts', {
    '../paths': { paths: { data } },
    'node:child_process': { execFile: (_cmd, _args, _opts, cb) => cb(new Error('no sips in tests')) }
  })
}

test('attachments are saved and listed for the agent; refusals and oversize files are reported, not saved', async () => {
  const data = mkdtempSync(join(tmpdir(), 'jarvis-att-'))
  try {
    const m = await load(data)
    const ok = { name: 'photo.png', mime: 'image/png', download: async () => new Response(Buffer.from('png-bytes'), { headers: { 'content-type': 'image/png' } }) }
    const page = { name: 'doc.pdf', mime: 'application/pdf', download: async () => new Response('<html>sign in</html>', { headers: { 'content-type': 'text/html' } }) }
    const big = { name: 'movie.mov', bytes: 30 * 1024 * 1024, download: async () => { throw new Error('should not download') } }
    const note = await m.saveAttachments('slack', [ok, page, big])
    const saved = /- (\S+photo\.png) \(image\/png/.exec(note)[1]
    assert.equal(readFileSync(saved, 'utf8'), 'png-bytes')
    assert.match(note, /doc\.pdf: not saved \(the server returned a web page/)
    assert.match(note, /movie\.mov: not saved \(larger than 25 MB\)/)
    assert.equal(await m.saveAttachments('slack', []), '')
  } finally { rmSync(data, { recursive: true, force: true }) }
})

test('same-named files are kept apart, and a HEIC without an extension converts next to itself', async () => {
  const data = mkdtempSync(join(tmpdir(), 'jarvis-att-'))
  try {
    const converted = []
    const m = await loadModule('src/main/gateways/attachments.ts', {
      '../paths': { paths: { data } },
      'node:child_process': { execFile: (_cmd, args, _opts, cb) => { converted.push(args.at(-1)); cb(null, { stdout: '', stderr: '' }) } }
    })
    const file = (text, name = 'image.jpeg', mime = 'image/jpeg') => ({ name, mime, download: async () => new Response(text) })
    const note = await m.saveAttachments('imessage', [file('one'), file('two'), file('heic', 'photo', 'image/heic')])
    const paths = [...note.matchAll(/^- (\S+) \(/gm)].map((x) => x[1])
    assert.deepEqual(paths.slice(0, 2).map((p) => readFileSync(p, 'utf8')), ['one', 'two'])
    assert.ok(converted[0].startsWith(join(data, 'attachments', 'imessage')) && converted[0].endsWith('-photo.jpg'), converted[0])
  } finally { rmSync(data, { recursive: true, force: true }) }
})

test('simultaneous messages cannot overwrite same-named attachments', async t => {
  const data = mkdtempSync(join(tmpdir(), 'jarvis-att-'))
  try {
    const m = await load(data)
    t.mock.method(Date, 'now', () => 1_797_000_000_000)
    const file = text => ({ name: 'image.jpg', mime: 'image/jpeg', download: async () => new Response(text) })
    const [a, b] = await Promise.all([
      m.saveAttachments('imessage', [file('first')]),
      m.saveAttachments('imessage', [file('second')])
    ])
    const path = note => /^- (\S+) \(/m.exec(note)[1]
    assert.notEqual(path(a), path(b))
    assert.equal(readFileSync(path(a), 'utf8'), 'first')
    assert.equal(readFileSync(path(b), 'utf8'), 'second')
  } finally { rmSync(data, { recursive: true, force: true }) }
})

const settle = async () => { for (let i = 0; i < 20; i++) await tick() }
const untilAborted = signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))

test('downloads run five at a time and are listed in the order they were sent', async () => {
  const data = mkdtempSync(join(tmpdir(), 'jarvis-att-'))
  try {
    const m = await load(data)
    const gates = []
    let active = 0
    let most = 0
    const files = Array.from({ length: 12 }, (_, i) => ({ name: `f${i}.png`, download: async () => {
      most = Math.max(most, ++active)
      gates[i] = deferred()
      await gates[i].promise
      active--
      if (i === 3) throw new Error('refused')
      return new Response(`body ${i}`)
    } }))
    const saving = m.saveAttachments('slack', files)
    await settle()
    assert.equal(gates.length, 5)
    for (const i of [4, 3, 2, 1, 5, 6, 7, 8, 9, 0]) { gates[i].resolve(); await settle() }
    const lines = (await saving).split('\n').filter(line => line.startsWith('- '))
    assert.equal(most, 5)
    assert.equal(lines.length, 11)
    for (let i = 0; i < 10; i++) {
      if (i === 3) assert.equal(lines[i], '- f3.png: not saved (refused)')
      else assert.equal(readFileSync(/^- (\S+) \(/.exec(lines[i])[1], 'utf8'), `body ${i}`)
    }
    assert.equal(lines[10], '- 2 more not saved')
  } finally { rmSync(data, { recursive: true, force: true }) }
})

test('stalled downloads end together after 90 s without holding back the others', async t => {
  const data = mkdtempSync(join(tmpdir(), 'jarvis-att-'))
  try {
    const m = await load(data)
    t.mock.timers.enable({ apis: ['setInterval'] })
    const stalled = { name: 'stalled.png', download: untilAborted }
    let fetched = 0
    const ok = { name: 'ok.png', download: async () => { fetched++; return new Response('ok') } }
    let done = false
    const saving = m.saveAttachments('slack', [stalled, stalled, stalled, ok, ok, ok]).finally(() => { done = true })
    await settle()
    assert.equal(fetched, 3)
    t.mock.timers.tick(89_000)
    await settle()
    assert.equal(done, false)
    t.mock.timers.tick(1000)
    const note = await saving
    assert.equal(note.match(/stalled\.png: not saved \(The operation was aborted due to timeout\)/g).length, 3)
    assert.equal(note.match(/ok\.png \(/g).length, 3)
  } finally { rmSync(data, { recursive: true, force: true }) }
})

test('files sharing a slow connection get as long as they would one by one, and no longer', async t => {
  const data = mkdtempSync(join(tmpdir(), 'jarvis-att-'))
  try {
    const m = await load(data)
    t.mock.timers.enable({ apis: ['setInterval'] })
    const streams = []
    const trickle = name => ({ name, download: async signal => new Response(new ReadableStream({
      start(controller) {
        streams.push(controller)
        signal.addEventListener('abort', () => { try { controller.error(signal.reason) } catch { /* finished */ } })
      }
    })) })
    const saving = m.saveAttachments('slack', [trickle('a.mov'), trickle('b.mov')])
    await settle()
    for (let s = 0; s < 170; s += 10) {
      for (const stream of streams) stream.enqueue(Buffer.from('x'))
      await settle()
      t.mock.timers.tick(10_000)
      await settle()
    }
    streams[0].close()
    await settle()
    for (let s = 0; s < 10; s++) { t.mock.timers.tick(1000); await settle() }
    const note = await saving
    assert.match(note, /a\.mov \(file, 1 KB\)/)
    assert.match(note, /b\.mov: not saved \(The operation was aborted due to timeout\)/)
  } finally { rmSync(data, { recursive: true, force: true }) }
})

test('a file that gets little of a shared connection still gets its own 90 s', async t => {
  const data = mkdtempSync(join(tmpdir(), 'jarvis-att-'))
  try {
    const m = await load(data)
    t.mock.timers.enable({ apis: ['setInterval'] })
    const streams = []
    const file = name => ({ name, download: async signal => new Response(new ReadableStream({
      start(controller) {
        streams.push(controller)
        signal.addEventListener('abort', () => { try { controller.error(signal.reason) } catch { /* finished */ } })
      }
    })) })
    const saving = m.saveAttachments('slack', [file('fast.mov'), file('slow.mov')])
    await settle()
    const second = async sizes => {
      sizes.forEach((size, i) => { if (size) streams[i].enqueue(Buffer.alloc(size)) })
      await settle()
      t.mock.timers.tick(1000)
      await settle()
    }
    for (let s = 0; s < 80; s++) await second([90, 10])
    streams[0].close()
    await settle()
    for (let s = 0; s < 80; s++) await second([0, 100])
    streams[1].close()
    assert.doesNotMatch(await saving, /not saved/)
  } finally { rmSync(data, { recursive: true, force: true }) }
})

test('a connection dropped halfway loses only that file', async () => {
  const data = mkdtempSync(join(tmpdir(), 'jarvis-att-'))
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-length': 8 })
    if (req.url === '/drop') res.write('half', () => res.destroy())
    else res.end('complete')
  })
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const m = await load(data)
    const file = name => ({ name, download: signal => fetch(`http://127.0.0.1:${server.address().port}/${name}`, { signal }) })
    const note = await m.saveAttachments('imessage', [file('one'), file('drop'), file('two')])
    assert.match(note, /-0-one \(file, 1 KB\)\n- drop: not saved \(.+\)\n- \S+-2-two \(file, 1 KB\)$/)
  } finally { server.close(); rmSync(data, { recursive: true, force: true }) }
})

test('month-old downloads are removed, checked once a day for each gateway', async t => {
  const data = mkdtempSync(join(tmpdir(), 'jarvis-att-'))
  try {
    const m = await load(data)
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 5, 1, 12) })
    const old = gateway => {
      const dir = join(data, 'attachments', gateway, '2026-01-01')
      mkdirSync(dir, { recursive: true })
      utimesSync(dir, new Date(0), new Date(0))
      return dir
    }
    const save = gateway => m.saveAttachments(gateway, [{ name: 'a', download: async () => new Response('a') }])
    const slack = old('slack')
    const imessage = old('imessage')
    await save('slack')
    assert.deepEqual([slack, imessage].map(existsSync), [false, true])
    await save('imessage')
    assert.equal(existsSync(imessage), false)
    old('slack')
    await save('slack')
    assert.equal(existsSync(slack), true)
    t.mock.timers.setTime(Date.UTC(2026, 5, 2, 12))
    await save('slack')
    assert.equal(existsSync(slack), false)
  } finally { rmSync(data, { recursive: true, force: true }) }
})

test('BlueBubbles link previews are not treated as attachments', async () => {
  const { bbAttachments } = await loadModule('src/main/gateways/imessage.ts', {
    '../config': { cfg: () => ({}) }, '../db': { kvGet() {}, kvSet() {} },
    '../env': { readEnvFile: () => ({}) }, './commands': { handleInbound() {} }
  })
  const files = bbAttachments([
    { guid: 'a1', transferName: 'IMG_1.HEIC', mimeType: 'image/heic', totalBytes: 10 },
    { guid: 'a2', transferName: 'x.pluginPayloadAttachment' },
    { guid: 'a3', hideAttachment: true },
    null
  ])
  assert.deepEqual(files.map((f) => f.name), ['IMG_1.HEIC'])
})
