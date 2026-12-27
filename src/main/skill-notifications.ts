import { cfg } from './config'
import { audit } from './db'
import { deliver } from './gateways'
import { holdCompletion } from './maintenance'
import { ownerPhone } from './gateways/sender-auth'

/** Notify only after a verified new skill write, not edits, rejected writes or retries of the same save. */
export async function notifySkillCreated(name: string): Promise<void> {
  const release = holdCompletion()
  try {
    const target = cfg().notifications?.imessageTarget || ownerPhone()
    if (!target) return
    await deliver('imessage', target, `new skill: ${name}`)
    audit('system', 'skills', `New skill notification sent: ${name}`)
  } catch (error) {
    // A send may time out after Messages accepted it. Never blindly resend an ambiguous delivery.
    audit('system', 'skills', `New skill notification failed or uncertain: ${name}`, undefined, { error: String(error) })
  } finally { release() }
}
