process.env.JARVIS_OWNER_PHONE ??= '+15551234567'
process.env.JARVIS_OWNER_SLACK ??= 'U0123ABCD'
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule } from './load-module.mjs'

async function fixture() {
  const records = new Map(), audit = []
  const api = await loadModule('src/main/outbound-authority.ts', {
    './db': {
      audit: (...args) => audit.push(args),
      kvGet: key => records.get(key) ?? null,
      kvSet: (key, value) => records.set(key, structuredClone(value)),
      getRun: id => id === 'recovery' ? { triggerRef: 'recovered:original' } : null
    }
  })
  const { ownerPhone } = await loadModule('src/main/gateways/sender-auth.ts'); const OWNER_PHONE = ownerPhone()
  return { ...api, audit, chat: 'imessage:any;-;' + OWNER_PHONE, phone: OWNER_PHONE }
}

test('approval previews an exact envelope, keeps edits separate and dedupes recovered sends', async () => {
  const f = await fixture()
  const envelope = { gateway:'imessage', target:'+15551234567', text:'Exact draft' }
  const sent = []
  const deliver = async (...args) => sent.push(args)
  const draft = f.stageThirdPartySend(envelope,'original')
  const edited = f.stageThirdPartySend({...envelope,text:'Edited'},'original')
  assert.notEqual(draft.requestId,edited.requestId)
  const confirm = '/send-confirm ' + draft.requestId
  assert.match(await f.handleOwnerSend(confirm, f.chat, '1', deliver), /Review/)
  assert.match(await f.handleOwnerSend('/send-preview '+draft.requestId,'slack:D123','2',deliver), /one-to-one/)
  assert.match(await f.handleOwnerSend('/send-preview '+draft.requestId,f.chat,'3',deliver), /Exact draft/)
  assert.deepEqual(sent,[])
  assert.equal(await f.handleOwnerSend(confirm,f.chat,'4',deliver),'Sent.')
  assert.equal(await f.handleOwnerSend(confirm,f.chat,'5',deliver),'Already sent.')
  assert.deepEqual(sent,[['imessage',envelope.target,envelope.text]])
  assert.equal(f.stageThirdPartySend(envelope,'recovery').sent,true)
  assert.equal(f.ownerDestination('imessage',f.phone),true)
  assert.equal(f.ownerDestination('imessage','chat;+;group'),false)
  assert.ok(f.audit.length>=4)
})

test('owner literal sends use the incoming message ID and ambiguous outcomes are not replayed', async () => {
  const f=await fixture()
  const cmd='/send imessage +15551234567\nExact text'
  let attempts=0
  const deliver=async () => { attempts++; throw Error('lost receipt') }
  assert.match(await f.handleOwnerSend(cmd,f.chat,'a',deliver),/could not be confirmed/)
  assert.match(await f.handleOwnerSend(cmd,f.chat,'a',deliver),/may already/)
  assert.equal(attempts,1)
  const send=async () => { attempts++ }
  assert.equal(await f.handleOwnerSend(cmd,f.chat,'b',send),'Sent.')
  assert.equal(attempts,2)
})

test('untrusted inputs block risky harness writes and leave owner notification available', async () => {
  const { OPS, bothPaths, opsMocks } = await import('./load-module.mjs')
  const provenance = await loadModule('src/main/provenance.ts')
  const defaults = opsMocks(), records = [], delivered = []
  const config = await loadModule('src/main/config.ts', { './db': { audit() {} } })
  const api = await loadModule(OPS, bothPaths({
    ...defaults,
    electron: { shell: {} },
    './provenance': provenance,
    './reply-target': { isCurrentAutoReplyTarget: () => false },
    './errors': { UsageError: class extends Error {} },
    './config': config,
    './db': { ...defaults['./db'], audit: (...args) => records.push(args), getRun: () => ({ trigger: 'schedule' }) },
    './runs': { ...defaults['./runs'], runKind: () => 'task' },
    './gateways': { ...defaults['./gateways'], deliver: async (...args) => delivered.push(args) },
    './outbound-authority': { ...defaults['./outbound-authority'], ownerDestination: (_gateway, target) => target === 'OWNER' },
    './granola-sync': {}, './terminal': {}, './phone': {}, './doctor': {}
  }))
  const ctx = { actor: 'agent', runId: 'watch-run' }
  provenance.markUntrusted(ctx.runId, 'watch evidence')
  await assert.rejects(api.invoke('env_set', { key: 'NEW', value: 'changed' }, ctx), /explicit owner request/)
  assert.equal(records.at(-1)[1], 'outbound')
  await api.invoke('gateways_send', { gateway: 'imessage', target: 'OWNER', text: 'Watch found something' }, ctx)
  assert.deepEqual(delivered, [['imessage', 'OWNER', 'Watch found something']])
})
