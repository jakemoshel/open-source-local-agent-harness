import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { loadModule } from './load-module.mjs'

async function fixture() {
  class Child extends EventEmitter {
    stdin = new PassThrough()
    stdout = new PassThrough()
    stderr = new PassThrough()
    exitCode = null
    signalCode = null
    kill() {}
  }
  const child = new Child()
  const { CodexRpc } = await loadModule('src/main/providers/codex-rpc.ts', {
    'node:child_process': { spawn: () => child },
    './steering': { AsyncQueue: class { push() {} end() {} } }
  })
  const rpc = new CodexRpc('fake-codex', {}, process.cwd())
  return { child, rpc }
}

test('malformed Codex frames fail pending requests with bounded diagnostics, not frame contents', async () => {
  const { child, rpc } = await fixture()
  const pending = rpc.request('turn/start', {})
  const privateMarker = 'do-not-include-this-prompt-fragment'
  const malformed = `{"id":1,"result":${privateMarker}}`
  child.stdout.write(malformed + '\n')
  await assert.rejects(pending, (error) => {
    assert.match(error.message, /Invalid Codex app-server message: SyntaxError:/)
    assert.match(error.message, new RegExp(`frame length ${Buffer.byteLength(malformed)} bytes`))
    assert.doesNotMatch(error.message, new RegExp(privateMarker))
    return true
  })
  rpc.close()
})


test('Codex JSON frames preserve Unicode line separators even across stdout chunks', async () => {
  const { child, rpc } = await fixture()
  const first = rpc.request('first', {})
  const second = rpc.request('second', {})
  const value = 'first\u2028second\u2029third'
  const frame = Buffer.from(JSON.stringify({ id: 1, result: value }) + '\r\n')
  const boundary = frame.indexOf(Buffer.from('\u2028')) + 1
  child.stdout.write(frame.subarray(0, boundary))
  child.stdout.write(Buffer.concat([frame.subarray(boundary), Buffer.from('{"id":2,"result":"ok"}\n')]))
  assert.equal(await first, value)
  assert.equal(await second, 'ok')
  rpc.close()
})
