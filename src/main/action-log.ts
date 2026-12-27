import { AsyncLocalStorage } from 'node:async_hooks'
import { appendFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { paths } from './paths'

export const actionContext = new AsyncLocalStorage<string>()

type Action = 'send' | 'reminder' | 'tool_call' | 'refusal'
interface Receipt {
  timestamp: string
  job_id: string | null
  action: Action
  target: string
  result: string
  error: string | null
  text?: string
  run_id?: string
}

const DURABLE_ACTIONS = new Set<Action>(['send', 'reminder', 'refusal'])
const MAX_HITS = 5
const SCAN_CHUNK_BYTES = 256 * 1024
const FINGERPRINT_BYTES = 64
const SEND_TOKEN = Buffer.from('"send"')
const REMINDER_TOKEN = Buffer.from('"reminder"')
const REFUSAL_TOKEN = Buffer.from('"refusal"')

interface IndexedReceipt {
  formatted: string
  confirmed: boolean
  fields: string[]
}

interface LogIndex {
  file: string
  ino: number
  mtimeMs: number
  offset: number
  head: Buffer
  tail: Buffer
  receipts: IndexedReceipt[]
}

let cachedIndex: LogIndex | null = null
let indexQueue: Promise<unknown> = Promise.resolve()

function withIndexLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = indexQueue.then(fn, fn)
  indexQueue = next.then(() => undefined, () => undefined)
  return next
}

function parseIndexedReceipt(slice: Buffer): IndexedReceipt | null {
  let receipt: Receipt
  try { receipt = JSON.parse(slice.toString('utf8')) } catch { return null }
  if (!receipt || !DURABLE_ACTIONS.has(receipt.action)) return null
  const fields: string[] = []
  for (const value of [receipt.job_id, receipt.run_id, receipt.target, receipt.text]) {
    if (typeof value === 'string' && value.length) fields.push(value.toLowerCase())
  }
  return {
    formatted: `${receipt.timestamp} · ${receipt.action} ${receipt.result} · ${receipt.target}`,
    confirmed: receipt.action === 'send' && receipt.result === 'sent',
    fields
  }
}

function scanDurableLines(buf: Buffer, onLine: (slice: Buffer) => void): void {
  let lineStart = 0
  let pSend = buf.indexOf(SEND_TOKEN, 0)
  let pRem = buf.indexOf(REMINDER_TOKEN, 0)
  let pRef = buf.indexOf(REFUSAL_TOKEN, 0)
  while (lineStart < buf.length) {
    if (pSend !== -1 && pSend < lineStart) pSend = buf.indexOf(SEND_TOKEN, lineStart)
    if (pRem !== -1 && pRem < lineStart) pRem = buf.indexOf(REMINDER_TOKEN, lineStart)
    if (pRef !== -1 && pRef < lineStart) pRef = buf.indexOf(REFUSAL_TOKEN, lineStart)
    let matchPos = -1
    if (pSend !== -1) matchPos = pSend
    if (pRem !== -1 && (matchPos === -1 || pRem < matchPos)) matchPos = pRem
    if (pRef !== -1 && (matchPos === -1 || pRef < matchPos)) matchPos = pRef
    if (matchPos === -1) break
    const prevNl = matchPos > lineStart ? buf.lastIndexOf(0x0a, matchPos - 1) : -1
    const start = prevNl >= lineStart ? prevNl + 1 : lineStart
    const nextNl = buf.indexOf(0x0a, matchPos)
    const end = nextNl === -1 ? buf.length : nextNl
    onLine(buf.subarray(start, end))
    lineStart = nextNl === -1 ? buf.length : nextNl + 1
  }
}

async function readExact(fh: Awaited<ReturnType<typeof open>>, buf: Buffer, length: number, position: number): Promise<number> {
  let got = 0
  while (got < length) {
    const { bytesRead } = await fh.read(buf, got, length - got, position + got)
    if (bytesRead === 0) break
    got += bytesRead
  }
  return got
}

export function recordAction(action: Action, target: string, result: string, error: string | null = null, id = actionContext.getStore(), text?: string): void {
  // tool_call events live in the SQLite events table and are ignored by didSend(); only durable delivery/refusal receipts need a flushed log line.
  if (!DURABLE_ACTIONS.has(action)) return
  const jobId = /^job:([^:]+):\d+$/.exec(id ?? '')?.[1] ?? (id || null)
  const receipt: Receipt = { timestamp: new Date().toISOString(), job_id: jobId, action, target, result, error, text, run_id: id && id !== jobId ? id : undefined }
  try {
    appendFileSync(join(paths.home, 'actions.jsonl'), JSON.stringify(receipt) + '\n', { mode: 0o600, flush: true })
  } catch (err) {
    // Never turn an acknowledged send into a failed send just because the receipt couldn't be written.
    console.error('[jarvis] could not append action receipt:', err)
  }
}

export async function recordSend(target: string, text: string, send: () => Promise<void>): Promise<void> {
  try {
    await send()
  } catch (err) {
    recordAction('send', target, (err as { noRetry?: boolean })?.noRetry ? 'unconfirmed' : 'failed',
      (err as Error)?.name ?? 'DeliveryError', undefined, text)
    throw err
  }
  recordAction('send', target, 'sent', null, undefined, text)
}

export const didSendQuery = (text: string) => /^\/?did-send(?:\s+([\s\S]+))?$/i.exec(text)

export async function didSend(query: string): Promise<string> {
  const needle = query.trim().toLowerCase()
  if (!needle) return 'Use did-send <text or id>.'
  const filePath = join(paths.home, 'actions.jsonl')

  let loaded: { receipts: IndexedReceipt[]; trailing: IndexedReceipt | null } | 'empty' | 'error'
  loaded = await withIndexLock(async () => {
    let fh
    try {
      fh = await open(filePath, 'r')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        if (cachedIndex?.file === filePath) cachedIndex = null
        return 'empty' as const
      }
      return 'error' as const
    }

    let trailingReceipt: IndexedReceipt | null = null
    try {
      const st = await fh.stat()
      let reusable = cachedIndex !== null && cachedIndex.file === filePath && cachedIndex.ino === st.ino && st.size >= cachedIndex.offset
      if (reusable && st.size === cachedIndex!.offset && st.mtimeMs !== cachedIndex!.mtimeMs) {
        // An append-only log cannot change mtime without growing; a same-size mtime change means an in-place edit.
        reusable = false
      } else if (reusable && cachedIndex!.offset > 0 && st.size > cachedIndex!.offset) {
        const checkHead = Buffer.allocUnsafe(cachedIndex!.head.length)
        const checkTail = Buffer.allocUnsafe(cachedIndex!.tail.length)
        const headRead = await readExact(fh, checkHead, checkHead.length, 0)
        const tailRead = await readExact(fh, checkTail, checkTail.length, cachedIndex!.offset - checkTail.length)
        if (headRead !== checkHead.length || !checkHead.equals(cachedIndex!.head) || tailRead !== checkTail.length || !checkTail.equals(cachedIndex!.tail)) {
          reusable = false
        }
      }

      const index: LogIndex = reusable
        ? cachedIndex!
        : { file: filePath, ino: st.ino, mtimeMs: st.mtimeMs, offset: 0, head: Buffer.alloc(0), tail: Buffer.alloc(0), receipts: [] }

      if (st.size > index.offset) {
        const chunkBuf = Buffer.allocUnsafe(SCAN_CHUNK_BYTES)
        let carry: Buffer = Buffer.alloc(0)
        let pos = index.offset
        let committedOffset = index.offset
        while (pos < st.size) {
          const want = Math.min(SCAN_CHUNK_BYTES, st.size - pos)
          const got = await readExact(fh, chunkBuf, want, pos)
          if (got === 0) break
          pos += got
          const chunk = chunkBuf.subarray(0, got)
          const buf = carry.length ? Buffer.concat([carry, chunk]) : chunk
          const lastNl = buf.lastIndexOf(0x0a)
          if (lastNl !== -1) {
            const complete = buf.subarray(0, lastNl + 1)
            scanDurableLines(complete, (slice) => {
              const parsed = parseIndexedReceipt(slice)
              if (parsed) index.receipts.push(parsed)
            })
            committedOffset = pos - (buf.length - (lastNl + 1))
            carry = lastNl + 1 < buf.length ? Buffer.from(buf.subarray(lastNl + 1)) : Buffer.alloc(0)
          } else {
            carry = Buffer.from(buf)
          }
        }
        if (carry.length) {
          scanDurableLines(carry, (slice) => {
            const parsed = parseIndexedReceipt(slice)
            if (parsed) trailingReceipt = parsed
          })
        }
        index.offset = committedOffset
        if (committedOffset > 0) {
          const fpLen = Math.min(FINGERPRINT_BYTES, committedOffset)
          const head = Buffer.allocUnsafe(fpLen)
          const tail = Buffer.allocUnsafe(fpLen)
          await readExact(fh, head, fpLen, 0)
          await readExact(fh, tail, fpLen, committedOffset - fpLen)
          index.head = head
          index.tail = tail
        }
      }
      index.mtimeMs = st.mtimeMs
      cachedIndex = index
      return { receipts: index.receipts, trailing: trailingReceipt }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'empty' as const
      return 'error' as const
    } finally {
      await fh.close()
    }
  })

  if (loaded === 'empty') return 'No matching send, reminder, or refusal is recorded.'
  if (loaded === 'error') return 'I could not read the action log.'

  const hits: string[] = []
  let confirmed = false
  const check = (r: IndexedReceipt): boolean => {
    if (hits.length >= MAX_HITS && !r.confirmed) return false
    if (!r.fields.some(f => f.includes(needle))) return false
    if (r.confirmed) confirmed = true
    if (hits.length < MAX_HITS) hits.push(r.formatted)
    return hits.length >= MAX_HITS && confirmed
  }

  if (loaded.trailing && check(loaded.trailing)) {
    return ['A matching send was confirmed.', ...hits].join('\n')
  }
  for (let i = loaded.receipts.length - 1; i >= 0; i--) {
    if (check(loaded.receipts[i])) break
  }

  if (!hits.length) return 'No matching send, reminder, or refusal is recorded.'
  return [confirmed ? 'A matching send was confirmed.' : 'No matching send was confirmed.', ...hits].join('\n')
}
