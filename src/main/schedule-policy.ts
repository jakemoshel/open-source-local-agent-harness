import type { Schedule } from '@shared/types'

/** Built-in reconciler identity is independent of editable wording and delivery instructions. */
export function isMemorySchedule(s: Pick<Schedule, 'id' | 'source' | 'op'>): boolean {
  return s.source === 'default' && !s.op && (s.id === 'memory-ingest' || s.id === 'memory-review')
}

export function completedMaintenanceReport(result: string | null): boolean {
  return /^\s*[*#\s]*COMPLETE\b/i.test(result ?? '')
}
