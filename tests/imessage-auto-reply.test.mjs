import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule } from './load-module.mjs'

class UsageError extends Error {}

async function settingsOps({ run, sent }) {
  const { settingsOps } = await loadModule('src/main/ops/settings-ops.ts', {
    '../mcp-login': { mcpLoginText() {}, mcpLogins() {}, startMcpLogin() {}, submitMcpCallback() {} },
    '../provider-login': { cancelLogin() {}, loginInstructions() {}, loginResultText() {}, loginStatus() {}, startLogin() {}, submitLoginCode() {} },
    '../bus': { bus: {} },
    '../config': { cfg: () => ({ gateways: { imessage: {} } }), configSchema: { parse: x => x }, deepMerge: (...x) => Object.assign({}, ...x), ensureGranolaArchiveSchedule() {}, files: { config: { write() {} }, mcp: { value: { mcpServers: {} }, write() {} } }, mcpEntrySchema: (await import('zod')).z.object({}), validTimezone: () => true },
    '../outbound-authority': { ownerDestination: () => false, stageThirdPartySend: envelope => ({ approvalRequired: true, sent: false, ...envelope }) },
    '../db': { audit() {}, getRun: () => run },
    '../env': { listEnv() {}, mask() {}, readEnvFile() {}, writeEnvFile() {}, billingReason() {} },
    '../gateways': { deliver: async (...args) => sent.push(args), gatewayStatuses() {}, restartGateway() {} },
    '../gateways/sender-auth': { ownerPhone: () => '+15551234567', ownerSlack: () => 'U0123ABCD', setOwnerIds: () => ({ phone: null, slack: null }), normalizedPhone: value => {
      if (typeof value !== 'string' || !/^\+?[0-9 ()-]+$/.test(value.trim())) return null
      const digits = value.trim().replace(/[ ()-]/g, '')
      const phone = digits.replace(/^1(?=\d{10}$)/, '+1').replace(/^(?=\d{10}$)/, '+1')
      return /^\+[1-9]\d{7,14}$/.test(phone) ? phone : null
    } },
    '../errors': { UsageError },
    './define': { gatewayName: (await import('zod')).z.enum(['slack', 'imessage']), none: (await import('zod')).z.object({}), op: value => value, provider: (await import('zod')).z.enum(['claude', 'codex']) }
  })
  return settingsOps
}

test('iMessage auto reply blocks a manual send to the same phone or chat, and holds other targets for approval', async () => {
  const sent = []
  const run = { trigger: 'imessage', conversationKey: 'imessage:any;-;+15551234567#thread' }
  const ops = await settingsOps({ run, sent })
  const send = ops.gateways_send.handler
  const ctx = { actor: 'agent', runId: 'active' }
  await assert.rejects(send({ gateway: 'imessage', target: '+1 (555) 123-4567', text: 'duplicate' }, ctx), /automatically as the final reply/)
  await assert.rejects(send({ gateway: 'imessage', target: 'any;-;+15551234567', text: 'duplicate' }, ctx), /same chat/)
  assert.deepEqual(await send({ gateway: 'imessage', target: '+15557654321', text: 'other person' }, ctx), { approvalRequired: true, sent: false, gateway: 'imessage', target: '+15557654321', text: 'other person' })
  assert.deepEqual(await send({ gateway: 'slack', target: 'C123', text: 'slack message' }, ctx), { approvalRequired: true, sent: false, gateway: 'slack', target: 'C123', text: 'slack message' })
  await send({ gateway: 'imessage', target: '+15551234567', text: 'user initiated action' }, { actor: 'user' })
  assert.equal(sent.length, 1)
})
