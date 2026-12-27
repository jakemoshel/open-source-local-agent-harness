import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadModule } from './load-module.mjs'

test('env writer refuses values dotenv would split into injected variables', async () => {
  const home = mkdtempSync(join(tmpdir(), 'jarvis-env-'))
  const file = join(home, '.env')
  try {
    writeFileSync(file, 'KEEP=safe\n')
    const env = await loadModule('src/main/env.ts', {
      './paths': { loginEnv: () => ({}), resolveLoginPath: () => '/usr/bin', paths: { env: file } }
    })
    const valid = "contains ' double \" and backtick ` with spaces"
    env.writeEnvFile({ KEEP: 'safe', VALID: valid })
    assert.deepEqual(env.readEnvFile(), { KEEP: 'safe', VALID: valid })
    const bad = "contains ' double \" and backtick `\nINJECTED=value"
    assert.throws(() => env.writeEnvFile({ KEEP: 'changed', BAD: bad }), /cannot safely serialize/i)
    assert.deepEqual(env.readEnvFile(), { KEEP: 'safe', VALID: valid })
    assert.ok(readFileSync(file, 'utf8').includes(`VALID=${valid}\n`))
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('env writer preserves the old file when quoting would expand literal backslashes', async () => {
  const home = mkdtempSync(join(tmpdir(), 'jarvis-env-')), file = join(home, '.env')
  try {
    writeFileSync(file, 'KEEP=safe\n')
    const env = await loadModule('src/main/env.ts', { './paths': { paths: { env: file }, loginEnv: () => ({}), resolveLoginPath: () => '/usr/bin' } })
    for (const value of ["a'`" + String.raw`\nend`, "a'`" + String.raw`\rend`]) {
      assert.throws(() => env.writeEnvFile({ VALUE: value }), /cannot safely serialize/i)
      assert.equal(readFileSync(file, 'utf8'), 'KEEP=safe\n')
    }
    const value = String.raw`ordinary\nbackslash`
    env.writeEnvFile({ VALUE: value })
    assert.equal(env.readEnvFile().VALUE, value)
  } finally { rmSync(home, { recursive: true, force: true }) }
})
