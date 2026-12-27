import { z } from 'zod'

type Actor = 'user' | 'agent'
export interface OpContext {
  actor: Actor
  runId?: string
  signal?: AbortSignal
}

export interface Op<S extends z.ZodType> {
  description: string
  agent: boolean
  input: S
  handler: (args: z.infer<S>, ctx: OpContext) => unknown | Promise<unknown>
}
export type Ops = Record<string, Op<z.ZodType>>

export function op<S extends z.ZodType>(o: Op<S>): Op<S> {
  return o
}

export const none = z.object({})
export const provider = z.enum(['claude', 'codex'])
export const effort = z.enum(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
export const gatewayName = z.enum(['slack', 'imessage'])
