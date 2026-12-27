import { join } from 'node:path'
import { HOME } from './paths'
import { PhoneService } from './phone-service'
import { remote } from './remote'
import { acceptWebhook, webhookSecret } from './webhook'

export const phone = new PhoneService({ home: join(HOME, 'phone'), legacy: join(HOME, 'notes'), remote, webhook: { secret: webhookSecret, accept: acceptWebhook } })
export const startPhone = () => phone.start()
export const stopPhone = () => phone.stop()
export const phoneDiagnostics = () => ({ listening: !!phone.server?.listening, error: phone.error })
