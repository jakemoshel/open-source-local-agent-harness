import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadModule } from './load-module.mjs'

for (const files of [[], ['cert.pem'], ['jarvis-signing.keychain-db', 'cert.pem'], ['keychain-password']]) {
  test(`partial signing identity (${files.join(',') || 'empty'}) is never regenerated`, async t => {
    const home = mkdtempSync(join(tmpdir(), 'jarvis-signing-'))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const dir = join(home, 'signing'); mkdirSync(dir)
    writeFileSync(join(dir, 'preserve'), 'original identity evidence')
    for (const file of files) writeFileSync(join(dir, file), 'existing')
    const { localSigningIdentity } = await loadModule('src/main/signing.ts', { './paths': { HOME: home } })
    await assert.rejects(localSigningIdentity(), /refusing to regenerate/)
    assert.equal(readFileSync(join(dir, 'preserve'), 'utf8'), 'original identity evidence')
    for (const file of files) assert.equal(readFileSync(join(dir, file), 'utf8'), 'existing')
  })
}
