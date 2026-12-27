// Time from "message with files arrives" to "agent can start", against a local server that imitates a slow network.
//   node tests/attachments.bench.mjs                      quick scenarios
//   node tests/attachments.bench.mjs --only burst         one scenario (use for a clean peak RSS)
//   node tests/attachments.bench.mjs --slow               also the ones that wait out the real 90 s timeout (minutes)
//   node tests/attachments.bench.mjs --src <path>         another checkout's attachments.ts, to compare before/after
import { fork } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, utimesSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const RTT = 150
const TRANSFER = 200
const KB = 1024
const MB = 1024 * KB

if (process.argv[2] === '--server') {
  // Every download on a rate-limited link takes its turn, so parallel downloads share the bandwidth.
  let linkFree = 0
  createServer(async (req, res) => {
    const q = new URL(req.url, 'http://x').searchParams
    const size = Number(q.get('size'))
    const rate = Number(q.get('rate'))
    const mode = q.get('mode')
    res.on('error', () => {})
    await sleep(RTT)
    if (mode === 'stall') return
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': size })
    const step = rate ? 64 * KB : Math.ceil(size / 10)
    for (let sent = 0; sent < size && !res.destroyed; sent += step) {
      if (mode === 'drop' && sent >= size / 2) return res.destroy()
      const chunk = Buffer.alloc(Math.min(step, size - sent), 1)
      if (rate) {
        linkFree = Math.max(linkFree, performance.now()) + chunk.length / rate * 1000
        await sleep(linkFree - performance.now())
      } else await sleep(TRANSFER / 10)
      res.write(chunk)
    }
    res.end()
  }).listen(0, '127.0.0.1', function () { process.send(this.address().port) })
} else {
  const { loadModule } = await import('./load-module.mjs')
  const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined }
  const data = mkdtempSync(join(tmpdir(), 'jarvis-att-bench-'))
  const { saveAttachments } = await loadModule(arg('src') ?? 'src/main/gateways/attachments.ts', {
    '../paths': { paths: { data } },
    'node:child_process': { execFile: (_cmd, _args, _opts, cb) => cb(new Error('no sips in the benchmark')) }
  })
  let server, port
  const start = async () => {
    server = fork(fileURLToPath(import.meta.url), ['--server'])
    port = await new Promise((resolve) => server.once('message', resolve))
  }
  await start()

  const file = (opts = {}) => {
    const query = new URLSearchParams({ size: 256 * KB, ...opts })
    return { name: 'photo.png', mime: 'image/png', download: (signal) => fetch(`http://127.0.0.1:${port}/?${query}`, { signal }) }
  }
  const files = (n, opts) => Array.from({ length: n }, () => file(opts))
  const save = (list) => saveAttachments('imessage', list)

  const quick = {
    '1 file': () => save(files(1)),
    '5 files': () => save(files(5)),
    '10 files': () => save(files(10)),
    '5 files, 1 dropped halfway': () => save([file({ mode: 'drop' }), ...files(4)]),
    '10 files, server dies at 500 ms': async () => {
      setTimeout(() => server.kill('SIGKILL'), 500)
      const note = await save(files(10))
      await start()
      return note
    },
    '5 files on one shared 1 MB/s link': () => save(files(5, { rate: MB })),
    'burst: 20 messages x 5 files': async () => (await Promise.all(Array.from({ length: 20 }, () => save(files(5))))).join(''),
    'large: 10 files x 24 MB': () => save(files(10, { size: 24 * MB })),
    '50 text-sized saves, 3000 day folders kept': async () => {
      const base = join(data, 'attachments', 'imessage')
      for (let i = 0; i < 3000; i++) {
        const day = join(base, new Date(Date.UTC(2010, 0, 1 + i)).toISOString().slice(0, 10))
        mkdirSync(day, { recursive: true })
        utimesSync(day, new Date(), new Date())
      }
      const tiny = { name: 'a.txt', download: async () => new Response('a') }
      const begin = performance.now()
      for (let i = 0; i < 50; i++) await save([tiny])
      return { ms: performance.now() - begin }
    }
  }
  const slow = {
    '5 files, 1 stalled (90 s timeout)': () => save([file({ mode: 'stall' }), ...files(4)]),
    '5 files, 3 stalled (90 s timeout)': () => save([...files(3, { mode: 'stall' }), ...files(2)]),
    '5 files x 22 MB on one shared 1 MB/s link': () => save(files(5, { size: 22 * MB, rate: MB }))
  }
  const only = arg('only')
  const table = []
  try {
    for (const [name, scenario] of Object.entries(only || process.argv.includes('--slow') ? { ...quick, ...slow } : quick)) {
      if (only && !name.includes(only)) continue
      const samples = []
      let peak = 0
      let note
      const base = process.memoryUsage().rss
      const watch = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss - base) }, 5)
      for (let i = 0; i < (name in slow ? 1 : 3); i++) {
        const begin = performance.now()
        note = await scenario()
        samples.push(note.ms ?? performance.now() - begin)
      }
      clearInterval(watch)
      const count = (pattern) => typeof note === 'string' ? [...note.matchAll(pattern)].length : undefined
      table.push({
        scenario: name, ms: Math.round(samples.sort((a, b) => a - b)[samples.length >> 1]),
        saved: count(/ KB\)/g), failed: count(/: not saved/g), 'peak RSS +MB': Math.round(peak / MB)
      })
    }
  } finally {
    server.kill()
    rmSync(data, { recursive: true, force: true })
  }
  console.table(table)
}
