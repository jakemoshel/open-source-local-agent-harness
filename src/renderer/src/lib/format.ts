const dateFmt = new Intl.DateTimeFormat(undefined)
const shortDateTimeFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
const clockTimeFmt = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
const cronTimeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })

function formatValid(fmt: Intl.DateTimeFormat, ms: number): string {
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? fmt.format(ms) : 'Invalid Date'
}

export function shortDateTime(ts: number | string): string {
  const ms = typeof ts === 'number' ? ts : Date.parse(ts)
  return formatValid(shortDateTimeFmt, ms)
}

export function ago(ts: number | null | undefined): string {
  if (!ts) return '—'
  const s = Math.round((Date.now() - ts) / 1000)
  if (s < 5) return 'just now'
  if (s < 60) return `${s}s ago`
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h}h ago`
  const d = Math.round(h / 24)
  if (d < 30) return `${d}d ago`
  return formatValid(dateFmt, ts)
}

export function until(ts: number | null | undefined): string {
  if (!ts) return '—'
  const s = Math.round((ts - Date.now()) / 1000)
  if (s < 60) return `in ${Math.max(0, s)}s`
  const m = Math.round(s / 60)
  if (m < 60) return `in ${m}m`
  const h = Math.round(m / 60)
  if (h < 48) return `in ${h}h`
  return formatValid(shortDateTimeFmt, ts)
}

export function duration(start: number | null, end: number | null): string {
  if (!start) return '—'
  // A clock change can put end before start.
  const ms = Math.max(0, (end ?? Date.now()) - start)
  if (ms < 1000) return `${ms}ms`
  const s = ms / 1000
  // toFixed(0) rounds 59.6 up to "60s"; past that point show minutes.
  if (s < 59.5) return `${s.toFixed(s < 9.95 ? 1 : 0)}s`
  // Round once on the whole seconds, so 119.6s reads "2m 0s" rather than "1m 60s".
  const total = Math.round(s), m = Math.floor(total / 60)
  if (m < 60) return `${m}m ${total % 60}s`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}

export function tokens(n: number | null | undefined): string {
  if (!n) return '—'
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`
  return `${(n / 1_000_000).toFixed(1)}M`
}

export function clockTime(ts: number): string {
  return formatValid(clockTimeFmt, ts)
}

export function shortPath(p: string): string {
  const home = p.match(/^\/Users\/[^/]+/)?.[0]
  return home ? p.replace(home, '~') : p
}

const CRON_CACHE_MAX = 512
const cronTextCache = new Map<string, string>()
const CRON_DAYS: Record<string, string> = { '1-5': 'weekdays', '0,6': 'weekends', '*': 'every day', '1': 'Mondays', '0': 'Sundays', '5': 'Fridays' }

export function cronText(expr: string): string {
  const cached = cronTextCache.get(expr)
  if (cached !== undefined) return cached

  let result = expr
  const f = expr.trim().split(/\s+/)
  if (f.length === 5) {
    const [min, hour, dom, mon, dow] = f
    const time = /^\d+$/.test(min) && +min < 60 && /^\d+$/.test(hour) && +hour < 24
      ? cronTimeFmt.format(new Date(2000, 0, 1, +hour, +min))
      : null
    if (min.startsWith('*/') && hour === '*' && dom === '*' && mon === '*' && dow === '*') result = `Every ${min.slice(2)} minutes`
    else if (min === '0' && hour.startsWith('*/') && dom === '*' && mon === '*' && dow === '*') result = `Every ${hour.slice(2)} hours`
    else if (min === '0' && hour === '*' && dom === '*' && mon === '*' && dow === '*') result = 'Every hour'
    else if (time && dom === '*' && mon === '*' && CRON_DAYS[dow]) result = `${CRON_DAYS[dow][0].toUpperCase()}${CRON_DAYS[dow].slice(1)} at ${time}`
  }

  if (cronTextCache.size >= CRON_CACHE_MAX) cronTextCache.clear()
  cronTextCache.set(expr, result)
  return result
}
