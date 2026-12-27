import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule, opsMocks, bothPaths } from './load-module.mjs'

async function fixture(fail = false) {
  const sent = [], audits = []
  let holds = 0
  const m = await loadModule('src/main/skill-notifications.ts', {
    './config': { cfg: () => ({ notifications: { imessageTarget: 'owner-chat' } }) },
    './db': { audit: (...args) => audits.push(args) },
    './gateways': { deliver: async (...args) => { sent.push(args); if (fail) throw new Error('ambiguous timeout') } },
    './maintenance': { holdCompletion: () => { holds++; return () => holds-- } }
  })
  return { ...m, sent, audits, holds: () => holds }
}

test('a new skill sends one terse owner text and holds updates until delivery settles', async () => {
  const f = await fixture()
  await f.notifySkillCreated('native-desktop')
  assert.deepEqual(f.sent, [['imessage', 'owner-chat', 'new skill: native-desktop']])
  assert.equal(f.holds(), 0)
  assert.match(f.audits[0][2], /sent/)
})

test('an ambiguous send is audited without retrying or failing the skill save', async () => {
  const f = await fixture(true)
  await f.notifySkillCreated('native-desktop')
  assert.equal(f.sent.length, 1)
  assert.equal(f.holds(), 0)
  assert.match(f.audits[0][2], /failed or uncertain/)
})

test('skill save notifies only after creation, never edits, duplicate saves or rejected writes', async () => {
  const mocks = opsMocks(), records = new Map(), notices = []
  mocks['./skills'] = { ...mocks['./skills'],
    readSkill: name => records.has(name) ? { content: records.get(name) } : null,
    saveSkill: (name, content) => { if (content === 'invalid') throw new Error('invalid'); records.set(name, content); return { name } }
  }
  mocks['./db'] = { ...mocks['./db'], audit() {} }
  mocks['./granola-sync'] = { syncGranola() { throw new Error('unexpected Granola sync') } }
  mocks['./skill-notifications'] = { notifySkillCreated: async name => {
    assert.equal(records.has(name), true, 'the write must be verified before sending')
    notices.push(name)
  } }
  const { knowledgeOps } = await loadModule('src/main/ops/knowledge-ops.ts', bothPaths(mocks))
  const save = content => knowledgeOps.skills_save.handler({ name: 'desktop', content, category: 'general' }, { actor: 'user' })
  await save('first')
  await save('first')
  await save('edited')
  await assert.rejects(knowledgeOps.skills_save.handler({ name: 'bad', content: 'invalid', category: 'general' }, { actor: 'user' }), /invalid/)
  assert.deepEqual(notices, ['desktop'])
})
