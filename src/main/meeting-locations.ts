import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { HOME, expandHome } from './paths'

/** Legacy archive overrides remain visible without moving meeting files. */
export function legacyMeetingsRoot(): string | null {
  try {
    const value = JSON.parse(readFileSync(join(HOME, 'notes', 'legacy.json'), 'utf8')).meetings
    if (typeof value !== 'string') return null
    const path = expandHome(value)
    return isAbsolute(path) ? path : null
  } catch { return null }
}
