import type { HarnessConfig, ProviderId } from '@shared/types'

export const LUNA = 'gpt-6-luna'
export const WORKER = 'gpt-6.2-sol'

export function chatDefault(config: HarnessConfig): { provider: ProviderId; model?: string } {
  return config.dailyLuna ? { provider: 'codex', model: LUNA } : { provider: config.defaultProvider }
}
