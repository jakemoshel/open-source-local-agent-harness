import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { loadModule } from './load-module.mjs'

test('webhooks use independent credentials, persist a single restricted run, and keep payload provenance', async t => {
  const home = mkdtempSync(join(tmpdir(), 'jarvis-webhook-'))
  const runs = new Map()
  const secret = 'A'.repeat(40)
  const { acceptWebhook, webhookSecret } = await loadModule('src/main/webhook.ts', {
    './db': { getRun: id => runs.get(id) },
    './env': { readEnvFile: () => ({ JARVIS_WEBHOOK_SECRET: secret }) },
    './runs': { startRun: input => { runs.set(input.webhookRunId, input) } }
  })
  const { PhoneService } = await loadModule('src/main/phone-service.ts')
  const { KIND_POLICY } = await loadModule('src/main/run-kinds.ts')
  const phone = new PhoneService({ home, webhook: { secret: webhookSecret, accept: acceptWebhook }, remote: async () => ({ ok: true }) })
  t.after(() => { phone.stop(); rmSync(home, { recursive: true, force: true }) })
  await phone.start(0)
  const base = `http://127.0.0.1:${phone.server.address().port}/v1/jarvis`
  const post = (token, id, path = 'webhook') => fetch(`${base}/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'X-Jarvis-Event-Id': id, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'External data' })
  })
  assert.equal((await post('wrong', 'email:123')).status, 401)
  assert.equal((await post(phone.pair(), 'email:123')).status, 401)
  assert.equal((await post(secret, 'email:123', 'runs')).status, 401)
  assert.equal((await post(secret, '')).status, 422)
  assert.equal(runs.size, 0)
  const results = await Promise.all([post(secret, 'email:123'), post(secret, 'email:123')].map(p => p.then(r => r.json())))
  assert.equal(runs.size, 1)
  assert.deepEqual(results.map(r => r.duplicate).sort(), [false, true])
  assert.equal(results[0].runId, results[1].runId)
  const [run] = runs.values()
  assert.equal(run.trigger, 'webhook')
  assert.equal(run.untrustedSource, 'webhook payload')
  assert.match(run.prompt, /External data/)
  assert.equal(KIND_POLICY[run.kind].fullTools, false)
  assert.equal(KIND_POLICY[run.kind].envFile, false)
  assert.equal(KIND_POLICY[run.kind].toolAllowed('harness_call', { op: 'gateways_send' }), false)
})
