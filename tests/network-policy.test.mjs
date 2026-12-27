import assert from 'node:assert/strict'
import test from 'node:test'
import { loadModule } from './load-module.mjs'

async function policy(addresses) {
  return loadModule('src/main/network-policy.ts', {
    'node:dns/promises': { lookup: async (_host, options) => {
      assert.equal(options.all, true)
      return addresses
    } }
  })
}

test('WebFetch rejects private literals, including mapped private IPv4, and permits public literals', async () => {
  const { assertPublicUrl } = await policy([])
  for (const url of [
    'http://127.0.0.1', 'http://10.0.0.8', 'http://169.254.169.254',
    'http://[::1]', 'http://[fc00::1]', 'http://[fe80::1]',
    'http://[::ffff:127.0.0.1]', 'http://[::ffff:7f00:1]'
  ]) await assert.rejects(assertPublicUrl(url), /Private network/)
  await assert.doesNotReject(assertPublicUrl('https://8.8.8.8'))
  await assert.doesNotReject(assertPublicUrl('https://[2606:4700:4700::1111]'))
})

test('WebFetch checks every DNS answer and refuses mixed public/private results', async () => {
  const mixed = await policy([{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }])
  await assert.rejects(mixed.assertPublicUrl('https://mixed.example'), /Private network/)
  const publicOnly = await policy([{ address: '8.8.8.8', family: 4 }, { address: '2606:4700:4700::1111', family: 6 }])
  await assert.doesNotReject(publicOnly.assertPublicUrl('https://public.example'))
})

test('WebFetch refuses credentials, unsupported schemes and local hostnames', async () => {
  const { assertPublicUrl } = await policy([])
  for (const url of ['file:///etc/passwd', 'https://user:pass@example.com', 'http://localhost', 'http://printer.local']) {
    await assert.rejects(assertPublicUrl(url))
  }
})
