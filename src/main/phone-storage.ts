import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, lstatSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
export const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
export function durableDirectory(path: string): void {
  if (existsSync(path)) { if (!lstatSync(path).isDirectory() || lstatSync(path).isSymbolicLink()) throw new Error('Unsafe storage directory'); return }
  durableDirectory(dirname(path))
  mkdirSync(path, { mode: 0o700 })
  const fd = openSync(dirname(path), 'r'); try { fsyncSync(fd) } finally { closeSync(fd) }
}
export function syncDirectory(path: string): void {
  const fd = openSync(path, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}
export function atomic(path: string, data: string | Buffer): void {
  durableDirectory(dirname(path))
  const tmp = join(dirname(path), `.write-${randomUUID()}`)
  try {
    const fd = openSync(tmp, 'wx', 0o600)
    try { writeFileSync(fd, data); fsyncSync(fd) } finally { closeSync(fd) }
    renameSync(tmp, path)
    syncDirectory(dirname(path))
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp)
  }
}
export function read<T = any>(path: string, fallback: any): T {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return fallback; throw e }
}
export const write = (path: string, value: unknown) => atomic(path, JSON.stringify(value, null, 2) + '\n')
