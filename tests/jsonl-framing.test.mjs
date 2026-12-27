import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { StringDecoder } from 'node:string_decoder'
import { build } from 'esbuild'
import { deferred, loadModule } from './load-module.mjs'

const { LineFramer } = await loadModule('src/shared/jsonl.ts')

/** The append-and-rescan framing every reader used before LineFramer. */
function oldFramer() {
  let buf = ''
  return {
    get pendingLength() { return buf.length },
    push(chunk) {
      const lines = []
      buf += chunk
      let nl
      while ((nl = buf.indexOf('\n')) >= 0) {
        lines.push(buf.slice(0, nl))
        buf = buf.slice(nl + 1)
      }
      return lines
    },
    take() { const rest = buf; buf = ''; return rest }
  }
}

function random(seed) {
  return (max) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor(seed / 2 ** 32 * max)
  }
}

test('line framing matches append-and-rescan for random bytes and chunk boundaries', () => {
  const pieces = ['\n', '\n\n', '\r\n', '\r', '', ' ', 'a', '{"id":1}', 'é', '漢字', '😀', '\u2028', '\u2029', '\0', 'x'.repeat(300)]
  for (let seed = 1; seed <= 3000; seed++) {
    const pick = random(seed)
    const bytes = Buffer.from(Array.from({ length: pick(60) }, () => pieces[pick(pieces.length)]).join(''))
    const maxChunk = [1, 2, 7, 64, 1000][pick(5)]
    const decoder = new StringDecoder('utf8')
    const before = oldFramer()
    const after = new LineFramer()
    for (let at = 0; at < bytes.length;) {
      const size = 1 + pick(maxChunk)
      const chunk = decoder.write(bytes.subarray(at, at + size))
      at += size
      assert.deepEqual(after.push(chunk), before.push(chunk), `seed ${seed}`)
      assert.equal(after.pendingLength, before.pendingLength, `seed ${seed}`)
    }
    assert.equal(after.take(), before.take(), `seed ${seed}`)
    assert.equal(after.pendingLength, 0)
  }
})

async function controlServer(t, runHarnessTool) {
  const home = await mkdtemp(join(tmpdir(), 'jarvis-jsonl-'))
  const socket = join(home, 'control.sock')
  const control = await loadModule('src/main/control.ts', {
    electron: { dialog: {} },
    './harness-tools': { HARNESS_TOOL_DEFS: [], runHarnessTool },
    './paths': { paths: { socket } },
    './ops/define': { effort: {} },
    './doctor': { formatDoctor() {}, runDoctor() {} },
    './correction-evals': { correctionCases() {}, correctionFixture() {}, replayCorrection() {} },
    './runs': { startRun() {}, waitForRun() {}, assertRunCapability: () => 'run', runKind: () => 'task', runGate() {} }
  })
  control.startControlServer(() => ({}))
  while (!control.controlListening()) await new Promise(resolve => setTimeout(resolve, 5))
  t.after(async () => {
    control.stopControlServer()
    await rm(home, { recursive: true, force: true })
  })
  return { control, home, socket }
}

test('the control socket bounds each line at 1 MiB, not a burst of complete requests', { timeout: 20_000 }, async (t) => {
  const { socket } = await controlServer(t, () => {})
  const line = (id, length) => {
    const head = `{"id":${id},"op":"__tools","args":"`
    return `${head}${'x'.repeat(length - head.length - 2)}"}\n`
  }
  const MAX = 1_048_576
  const send = async (text, expected) => {
    const client = createConnection(socket)
    client.on('error', () => {})
    const lines = createInterface({ input: client })
    const ids = []
    const done = new Promise(resolve => {
      lines.on('line', reply => { ids.push(JSON.parse(reply).id); if (ids.length === expected) resolve() })
      client.once('close', resolve)
    })
    client.write(text)
    await done
    const open = !client.destroyed
    client.destroy()
    return { ids, open }
  }
  assert.deepEqual(await send(line(1, MAX) + '\r\n\n' + line(2, MAX) + line(3, 100), 3), { ids: [1, 2, 3], open: true })
  assert.equal((await send(line(1, MAX + 1), 1)).open, false)
  assert.equal((await send('x'.repeat(MAX + 1), 1)).open, false)
})

async function bridge(t, home, socket) {
  const outfile = join(home, 'harness-mcp.cjs')
  await build({ entryPoints: ['src/mcp/harness-mcp.ts'], bundle: true, platform: 'node', format: 'cjs', outfile, logLevel: 'error' })
  const proc = spawn(process.execPath, [outfile], { env: { ...process.env, JARVIS_SOCKET: socket, JARVIS_RUN_ID: 'run' }, stdio: ['pipe', 'pipe', 'inherit'] })
  t.after(() => proc.kill())
  proc.stdout.setEncoding('utf8')
  return async (id = 1) => {
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'harness_ops', arguments: {} } }) + '\n')
    // readline would also split on the U+2028 these replies may contain.
    let reply = ''
    while (!reply.endsWith('\n')) reply += (await once(proc.stdout, 'data'))[0]
    return JSON.parse(reply).result
  }
}

test('stopping the control server settles an in-flight harness call and a later one', { timeout: 20_000 }, async (t) => {
  let started = deferred()
  const { control, home, socket } = await controlServer(t, () => { started.resolve(); return new Promise(() => {}) })
  const call = await bridge(t, home, socket)
  const inFlight = call()
  await started.promise
  control.stopControlServer()
  const result = await inFlight
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /disconnected before confirming the result/)
  const later = await call(2)
  assert.match(later.content[0].text, /Cannot connect to Jarvis/)
  // The bridge reconnects once Jarvis is back.
  control.startControlServer(() => ({}))
  while (!control.controlListening()) await new Promise(resolve => setTimeout(resolve, 5))
  started = deferred()
  const again = call(3)
  await started.promise
  control.stopControlServer()
  assert.equal((await again).isError, true)
})

test('stopping the control server still delivers a reply it already wrote', { timeout: 20_000 }, async (t) => {
  const big = 'y'.repeat(4_000_000)
  const { control, socket } = await controlServer(t, async () => big)
  const client = createConnection(socket)
  await once(client, 'connect')
  client.write('{"id":1,"op":"__call","tool":"harness_ops"}\n')
  const parts = [(await once(client, 'data'))[0]]
  client.pause()
  control.stopControlServer()
  client.on('data', part => parts.push(part))
  client.resume()
  await once(client, 'close')
  assert.equal(JSON.parse(Buffer.concat(parts)).result, big)
})

test('the harness bridge reassembles a chunked multibyte reply and rejects one cut off midway', { timeout: 20_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'jarvis-jsonl-'))
  const socket = join(home, 'fake.sock')
  const value = '漢😀\u2028'.repeat(500)
  let cut = false
  const server = createServer(conn => conn.on('data', async data => {
    const bytes = Buffer.from('\n\r\nnot json\n' + JSON.stringify({ id: JSON.parse(data).id, result: value }) + '\n')
    for (let at = 0; at < (cut ? bytes.length / 2 : bytes.length); at += 101) {
      conn.write(bytes.subarray(at, at + 101))
      await new Promise(setImmediate)
    }
    if (cut) conn.destroy()
  })).listen(socket)
  t.after(async () => { server.close(); await rm(home, { recursive: true, force: true }) })
  await once(server, 'listening')
  const call = await bridge(t, home, socket)
  assert.equal((await call()).content[0].text, value)
  cut = true
  assert.equal((await call(2)).isError, true)
})

test('packaging unpacks the chunk the harness bridge shares with the app', async () => {
  const { build: { asarUnpack } } = JSON.parse(await readFile('package.json', 'utf8'))
  const source = await readFile('src/mcp/harness-mcp.ts', 'utf8')
  // The bridge runs outside app.asar, and Rollup names a shared chunk after one of these modules.
  for (const [, name] of source.matchAll(/from '\.\.\/shared\/([^']+)'/g)) assert.ok(asarUnpack.includes(`out/main/chunks/${name}-*.js`), name)
})
