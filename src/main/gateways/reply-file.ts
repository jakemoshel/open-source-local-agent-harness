import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { paths } from '../paths'

/**
 * Replies too long for a text are written here and sent as file attachments. Day-bucketed and pruned after a
 * month like inbound attachments: each file is a copy of an answer the app's thread still has.
 */
const KEEP_DAYS = 30
const pruned = new Map<string, string>()

function root(base: string, today: string): string {
  const dir = join(base, today)
  mkdirSync(dir, { recursive: true })
  return dir
}

/** Old reply files go after a month, checked once a day like inbound attachments. */
function prune(base: string, today: string): void {
  if (pruned.get(base) === today) return
  pruned.set(base, today)
  const cutoff = Date.now() - KEEP_DAYS * 86_400_000
  try {
    for (const day of readdirSync(base)) {
      const path = join(base, day)
      if (/^\d{4}-\d{2}-\d{2}$/.test(day) && statSync(path).mtimeMs < cutoff) rmSync(path, { recursive: true, force: true })
    }
  } catch { /* nothing saved yet */ }
}

/** Saves a long reply as a Markdown file and returns where it went. */
export function writeReplyFile(text: string): { path: string; name: string } {
  const base = join(paths.data, 'replies')
  const today = new Date().toISOString().slice(0, 10)
  prune(base, today)
  const name = `jarvis-reply-${Date.now()}-${randomUUID()}.md`
  const path = join(root(base, today), name)
  writeFileSync(path, text)
  return { path, name }
}
