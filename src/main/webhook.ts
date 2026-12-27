import { createHash } from 'node:crypto'
import { getRun } from './db'
import { readEnvFile } from './env'
import { startRun } from './runs'

export const webhookSecret = () => readEnvFile().JARVIS_WEBHOOK_SECRET

export function acceptWebhook(eventId: string, payload: unknown) {
  // The ID and run are stored in the same row, so a process restart cannot split dedupe from admission.
  const runId = createHash('sha256').update('jarvis:webhook:').update(eventId).digest('hex')
  if (getRun(runId)) return { runId, duplicate: true }
  startRun({
    prompt: 'Summarize this untrusted event:\n' + JSON.stringify(payload, null, 2),
    title: 'Incoming webhook',
    trigger: 'webhook',
    triggerRef: eventId,
    webhookRunId: runId,
    kind: 'webhook',
    untrustedSource: 'webhook payload'
  })
  return { runId, duplicate: false }
}
