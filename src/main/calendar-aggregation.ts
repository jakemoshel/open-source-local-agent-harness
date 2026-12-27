/** Remove configured calendars from the unified Calendar view without changing their source calendars. */
export function filterCalendarAggregation<T>(value: T, excludedIds: readonly string[], excludedNames: readonly string[] = []): T {
  if (!excludedIds.length && !excludedNames.length) return value
  const excluded = new Set(excludedIds.map(id => id.trim().toLowerCase()))
  const excludedByName = new Set(excludedNames.map(name => name.trim().toLowerCase()))
  const isExcluded = (row: unknown, idKey: 'id' | 'calendarId') => {
    if (!row || typeof row !== 'object') return false
    const item = row as Record<string, unknown>
    const name = idKey === 'id' ? item.title : item.calendar
    return excluded.has(String(item[idKey] ?? '').trim().toLowerCase()) ||
      excludedByName.has(String(name ?? '').trim().toLowerCase())
  }
  if (Array.isArray(value)) {
    return value.filter(row => !isExcluded(row, 'calendarId')) as T
  }
  if (!value || typeof value !== 'object') return value
  const snapshot = value as { calendars?: unknown; events?: unknown }
  return {
    ...snapshot,
    ...(Array.isArray(snapshot.calendars) ? { calendars: snapshot.calendars.filter(row => !isExcluded(row, 'id')) } : {}),
    ...(Array.isArray(snapshot.events) ? { events: snapshot.events.filter(row => !isExcluded(row, 'calendarId')) } : {})
  } as T
}
