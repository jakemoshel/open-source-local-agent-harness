const observed = new Map<string, Set<string>>()
const protectedOps = /^(calendar_invite|env_set|env_delete|mcp_upsert|mcp_delete|skills_save)$/

export function markUntrusted(runId: string, source: string): void {
  let inputs = observed.get(runId)
  if (!inputs) observed.set(runId, inputs = new Set())
  inputs.add(source)
}

export function untrustedTool(tool: string, input: Record<string, unknown>): string | undefined {
  if (/^(?:WebFetch|WebSearch|websearch|web_search)$/i.test(tool)) return 'web content'
  if (/^mcp__/.test(tool) && !/^mcp__harness__/.test(tool)) return 'connector output'
  if (/^(?:mcp__harness__)?harness_call$/.test(tool) && /^(?:meetings_|transcripts_since$)/.test(String(input.op))) return 'transcript content'
  return undefined
}

export function untrustedSources(runId: string): string[] { return [...(observed.get(runId) ?? [])] }

export function riskyAfterUntrusted(runId: string | undefined, op: string): string[] {
  return runId && protectedOps.test(op) ? untrustedSources(runId) : []
}

export function clearUntrusted(runId: string): void { observed.delete(runId) }
