import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { build } from 'esbuild'
import { loadModule } from './load-module.mjs'

/**
 * JSONL framing cost through the three real readers (Codex stdout, control socket, harness MCP bridge).
 * It touches no framing internals, so the same file measures any revision.
 *
 * Usage:
 *   node tests/jsonl-framing.bench.mjs
 *   taskset -c 0 nice -n 19 node tests/jsonl-framing.bench.mjs
 */
const KB = 1024, MB = KB * KB
const dir = mkdtempSync(join(tmpdir(), 'jarvis-jsonl-'))
const median = (xs) => +xs.toSorted((a, b) => a - b)[xs.length >> 1].toFixed(2)
const chunks = (buf, size) => Array.from({ length: Math.ceil(buf.length / size) }, (_, i) => buf.subarray(i * size, (i + 1) * size))
const replyOf = (id, size) => JSON.stringify({ id, result: 'x'.repeat(size) }) + '\n'
const results = {}
async function sample(name, fn, runs = 5) {
  await fn()
  const times = []
  for (let i = 0; i < runs; i++) times.push(await fn())
  results[name] = median(times)
}

// Codex stdout: the reader's own CPU time, with setEncoding's decoder in front of it as in production.
const { StringDecoder } = await import('node:string_decoder')
class Child extends EventEmitter {
  stdin = Object.assign(new EventEmitter(), { write() {}, end() {} })
  stdout = Object.assign(new EventEmitter(), { setEncoding() {} })
  stderr = Object.assign(new EventEmitter(), { setEncoding() {} })
  exitCode = 0
  signalCode = null
}
let child
const { CodexRpc } = await loadModule('src/main/providers/codex-rpc.ts', {
  'node:child_process': { spawn: () => (child = new Child()) },
  './steering': { AsyncQueue: class { push() {} end() {} } }
})
async function codex(bytes, chunkSize, notifications = 0) {
  const rpc = new CodexRpc('fake', {}, dir)
  let seen = 0
  rpc.onNotification = () => { seen++ }
  const reply = rpc.request('thread/read', {})
  const text = notifications
    ? (JSON.stringify({ method: 'item/delta', params: { delta: 'x'.repeat(bytes) } }) + '\n').repeat(notifications) + replyOf(1, 1)
    : replyOf(1, bytes)
  const input = chunks(Buffer.from(text), chunkSize)
  const decoder = new StringDecoder('utf8')
  const start = performance.now()
  for (const chunk of input) child.stdout.emit('data', decoder.write(chunk))
  const ms = performance.now() - start
  assert.equal((await reply).length, notifications ? 1 : bytes)
  assert.equal(seen, notifications)
  rpc.close()
  child.emit('close', 0)
  return ms
}
await sample('codex: small frames, 2,000 x 100 B in 4 KB chunks', () => codex(100, 4 * KB, 2000), 101)
await sample('codex: 256 KB frame, 4 KB chunks', () => codex(256 * KB, 4 * KB))
await sample('codex: 1 MB frame, 4 KB chunks', () => codex(MB, 4 * KB))
await sample('codex: 4 MB frame, 4 KB chunks', () => codex(4 * MB, 4 * KB))
await sample('codex: 4 MB frame, 64 KB chunks', () => codex(4 * MB, 64 * KB))
await sample('codex: 16 MB frame, 8 KB chunks (huge account)', () => codex(16 * MB, 8 * KB), 1)
await sample('codex: 1 MB frame, 256 B chunks (slow link)', () => codex(MB, 256), 1)

// Control socket: round trip over a real Unix socket.
const socket = join(dir, 'c.sock')
const control = await loadModule('src/main/control.ts', {
  electron: { dialog: {} },
  './harness-tools': { HARNESS_TOOL_DEFS: [], runHarnessTool: () => new Promise(() => {}) },
  './paths': { paths: { socket } },
  './ops/define': { effort: {} },
  './doctor': { formatDoctor() {}, runDoctor() {} },
  './correction-evals': { correctionCases() {}, correctionFixture() {}, replayCorrection() {} },
  './runs': { startRun() {}, waitForRun() {}, assertRunCapability: () => 'run', runKind: () => 'task', runGate() {} }
})
control.startControlServer(() => ({}))
while (!control.controlListening()) await new Promise(resolve => setTimeout(resolve, 5))
async function burst(count, padding) {
  const client = createConnection(socket)
  await once(client, 'connect')
  const body = (JSON.stringify({ id: 1, op: '__tools', args: 'x'.repeat(padding) }) + '\n').repeat(count)
  let replies = 0
  const start = performance.now()
  const done = new Promise(resolve => client.on('data', data => {
    for (const byte of data) if (byte === 10) replies++
    if (replies === count) resolve()
  }))
  client.write(body)
  await done
  const ms = performance.now() - start
  client.destroy()
  return ms
}
await sample('control: burst of 2,000 small requests', () => burst(2000, 10), 25)
await sample('control: burst of 20,000 small requests (10x)', () => burst(20_000, 10))
await sample('control: one 1 MB request', () => burst(1, MB - 100))

// Harness MCP bridge: the real bundle in its own process.
const bridgeFile = join(dir, 'harness-mcp.cjs')
await build({ entryPoints: ['src/mcp/harness-mcp.ts'], bundle: true, platform: 'node', format: 'cjs', outfile: bridgeFile, logLevel: 'error' })
function bridge(path) {
  const proc = spawn(process.execPath, [bridgeFile], { env: { ...process.env, JARVIS_SOCKET: path, JARVIS_RUN_ID: 'run' }, stdio: ['pipe', 'pipe', 'inherit'] })
  let id = 0
  return {
    kill: () => proc.kill(),
    call() {
      const reply = new Promise(resolve => {
        const parts = []
        const onData = data => {
          parts.push(data)
          if (data[data.length - 1] !== 10) return
          proc.stdout.off('data', onData)
          resolve(JSON.parse(Buffer.concat(parts)).result)
        }
        proc.stdout.on('data', onData)
      })
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name: 'harness_ops', arguments: {} } }) + '\n')
      return reply
    }
  }
}
let replyBytes = 0
const fakeSocket = join(dir, 'f.sock')
const fake = createServer(conn => conn.on('data', async data => {
  // Separate 8 KB writes, the macOS default Unix-socket buffer.
  for (const chunk of chunks(Buffer.from(replyOf(JSON.parse(data).id, replyBytes)), 8 * KB)) {
    if (!conn.write(chunk)) await once(conn, 'drain')
    await new Promise(setImmediate)
  }
})).listen(fakeSocket)
await once(fake, 'listening')
const direct = bridge(fakeSocket)
for (const [size, label] of [[KB, '1 KB'], [MB, '1 MB'], [4 * MB, '4 MB']]) {
  replyBytes = size
  await sample(`harness-mcp: ${label} tool reply round trip`, async () => {
    const start = performance.now()
    assert.equal((await direct.call()).content[0].text.length, size)
    return performance.now() - start
  }, 9)
}
direct.kill()
fake.close()

// Dropped connection: Jarvis stops while a tool call is in flight.
const dropped = bridge(socket)
const inFlight = dropped.call()
await new Promise(resolve => setTimeout(resolve, 500))
const stopped = performance.now()
control.stopControlServer()
let timer
results['harness-mcp: call settles after control server stops'] = await Promise.race([
  inFlight.then(result => { assert.equal(result.isError, true); return +(performance.now() - stopped).toFixed(2) }),
  new Promise(resolve => { timer = setTimeout(resolve, 5000, 'still hanging after 5 s') })
])
clearTimeout(timer)
dropped.kill()
rmSync(dir, { recursive: true, force: true })
console.log(JSON.stringify({ unit: 'ms', lowerIsBetter: true, results }, null, 2))
process.exit(0)
