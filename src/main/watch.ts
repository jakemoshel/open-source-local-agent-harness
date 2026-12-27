import type { WatchCondition } from '@shared/types'
import { files } from './config'
import { assertPublicUrl } from './network-policy'
import { openReadOnlyMcp } from './granola-mcp'

export function matchesWatch(value: unknown, condition: WatchCondition): boolean {
  for (const key of condition.path?.split('.').filter(Boolean) ?? []) {
    value = value !== null && typeof value === 'object' && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined
  }
  const match = condition.match
  if (match.operator === 'equals') return value === match.value
  if (match.operator === 'nonempty') {
    if (Array.isArray(value) || typeof value === 'string') return value.length > 0
    return value !== null && value !== undefined && value !== false && (typeof value !== 'object' || Object.keys(value).length > 0)
  }
  return (typeof value === 'string' ? value : JSON.stringify(value) ?? '').includes(match.value)
}

/** Bounded, read-only checks; a quiet poll never admits a model run. */
export async function checkWatch(condition: WatchCondition, signal: AbortSignal): Promise<{ matched: boolean; evidence: string }> {
  let value: unknown
  if (condition.source === 'url') {
    let url = condition.url
    for (let redirects = 0; ; redirects++) {
      await assertPublicUrl(url)
      const response = await fetch(url, { signal, redirect: 'manual' })
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel()
        const location = response.headers.get('location')
        if (!location || redirects >= 5) throw new Error('Watch source redirected too many times or without a destination')
        url = new URL(location, url).href
        continue
      }
      if (!response.ok) { await response.body?.cancel(); throw new Error(`Watch source returned HTTP ${response.status}`) }
      if (!response.body) throw new Error('Watch source returned no body')
      const reader = response.body.getReader(), chunks: Uint8Array[] = []
      let size = 0
      try {
        for (;;) {
          const part = await reader.read()
          if (part.done) break
          size += part.value.length
          if (size > 1_000_000) throw new Error('Watch source exceeds 1 MB; choose a smaller source')
          chunks.push(part.value)
        }
      } finally { await reader.cancel() }
      value = Buffer.concat(chunks).toString('utf8')
      if (/json/i.test(response.headers.get('content-type') ?? '')) value = JSON.parse(value as string)
      break
    }
  } else if (condition.source === 'op') {
    if (!['calendar_events', 'meetings_list', 'meetings_search'].includes(condition.op)) throw new Error('Watch operation must be read-only')
    const { invoke } = await import('./ops')
    value = await invoke(condition.op, condition.args ?? {}, { actor: 'user', signal })
  } else {
    const entry = Object.hasOwn(files.mcp.value.mcpServers, condition.server) ? files.mcp.value.mcpServers[condition.server] : undefined
    if (!entry || entry.enabled === false) throw new Error('Watch MCP connection is unavailable')
    const client = await openReadOnlyMcp(condition.server, entry, signal)
    try {
      value = await client.call(condition.tool, condition.args ?? {})
      if (value && typeof value === 'object' && (value as { isError?: boolean }).isError) throw new Error('Watch MCP source reported an error')
    } finally { client.close() }
  }
  signal.throwIfAborted()
  return { matched: matchesWatch(value, condition), evidence: (typeof value === 'string' ? value : JSON.stringify(value) ?? '').slice(0, 6000) }
}
