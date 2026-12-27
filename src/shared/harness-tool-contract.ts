export const STATE_WRITE_OPS = [
  'context_upsert', 'context_snapshot', 'context_commit', 'context_forget',
  'memory_edit', 'skills_save', 'skills_patch', 'skills_write_reference'
] as const

export const TOOL_DEFINITION_LIMIT = 4000

export function assertToolDefinitionSize(name: string, description: string, schema: unknown): void {
  const size = Array.from(description).length + Array.from(JSON.stringify(schema)).length
  if (size >= TOOL_DEFINITION_LIMIT) {
    throw new Error(`Tool "${name}" has a ${size}-character description and schema. Shorten the description or split the operation before publishing it.`)
  }
}

export function isStateWriteOp(op: string): op is typeof STATE_WRITE_OPS[number] {
  return STATE_WRITE_OPS.some(name => name === op)
}

export const HARNESS_TOOL_DEFS = [
  {
    name: 'harness_ops',
    description: 'Search the local tool library with query to get the best matching input schemas in one call. op describes a known operation; names:true lists names without schemas. Do not enumerate every category for a task.',
    inputSchema: { type: 'object', properties: { names: { type: 'boolean' }, query: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 5 }, op: { type: 'string' }, category: { type: 'string' } }, additionalProperties: false }
  },
  {
    name: 'harness_call',
    description: 'Execute a Jarvis operation with JSON args (e.g. calendar_events, calendar_create, meetings_search, meetings_read, gateways_send, context_search, schedules_upsert, desktop_capture, desktop_action, terminal_open, codex_usage). Call directly without harness_ops if the op and parameters are known. For a large result, continue its resultId and nextOffset with the same op; continuation reads cached output and never repeats the action.',
    inputSchema: { type: 'object', properties: { op: { type: 'string' }, args: { type: 'object', additionalProperties: true }, resultId: { type: 'string' }, offset: { type: 'integer', minimum: 0 } }, required: ['op'], additionalProperties: false }
  },
  {
    name: 'harness_save_state',
    description: 'Save a Jarvis memory record, checkpoint, or skill through an audited operation. Discover its args with harness_ops first. Existing permissions still apply.',
    inputSchema: { type: 'object', properties: { op: { type: 'string', enum: STATE_WRITE_OPS }, args: { type: 'object', additionalProperties: true } }, required: ['op', 'args'], additionalProperties: false }
  }
] as const

for (const tool of HARNESS_TOOL_DEFS) {
  assertToolDefinitionSize(tool.name, tool.description, tool.inputSchema)
}
