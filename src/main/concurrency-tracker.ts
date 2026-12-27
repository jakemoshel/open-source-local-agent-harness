import { realpathSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { expandHome } from './paths'

export type FileMode = 'read' | 'write'

export interface FileLease {
  runId: string
  path: string
  mode: FileMode
  startedAt: number
}

export interface FileConflict {
  path: string
  requestedByRunId: string
  requestedMode: FileMode
  conflictingRunId: string
  conflictingMode: FileMode
  type: 'write-write' | 'write-read' | 'read-write'
}

class ConcurrencyTracker {
  private leases = new Map<string, FileLease[]>() // normalizedPath -> FileLease[]
  private runLeases = new Map<string, Set<string>>() // runId -> Set<normalizedPath>
  private conflictLog: FileConflict[] = []

  normalize(filePath: string, cwd?: string): string {
    const expanded = expandHome(filePath)
    const absolute = cwd ? resolve(cwd, expanded) : resolve(expanded)
    let parent = absolute
    for (;;) {
      try {
        // Writes may target missing files/directories. Resolve the existing
        // ancestor so aliases still share a lease before the target is created.
        // native: on a case-insensitive volume "Notes.md" and "notes.md" are one file and must share a lease.
        return resolve(realpathSync.native(parent), relative(parent, absolute))
      } catch {
        const next = dirname(parent)
        if (next === parent) return absolute
        parent = next
      }
    }
  }

  /**
   * Check if accessing a file conflicts with another active run.
   * - write-write: another run is actively writing to this file.
   * - write-read: another run is actively reading while this run attempts to write.
   * - read-write: another run is actively writing while this run attempts to read.
   * `exempt` names runs that cannot race this one (an ancestor waiting on its sub-run's result).
   */
  checkConflict(runId: string, filePath: string, mode: FileMode, cwd?: string, exempt?: (runId: string) => boolean): FileConflict | null {
    return this.checkNormalizedConflict(runId, this.normalize(filePath, cwd), mode, exempt)
  }

  private checkNormalizedConflict(runId: string, norm: string, mode: FileMode, exempt?: (runId: string) => boolean): FileConflict | null {
    const others = (this.leases.get(norm) ?? []).filter((l) => l.runId !== runId && !exempt?.(l.runId))
    // A writer conflicts with any other lease (writers first); a reader only with another writer.
    const held = others.find((l) => l.mode === 'write') ?? (mode === 'write' ? others.find((l) => l.mode === 'read') : undefined)
    if (!held) return null
    const conflict: FileConflict = {
      path: norm,
      requestedByRunId: runId,
      requestedMode: mode,
      conflictingRunId: held.runId,
      conflictingMode: held.mode,
      type: mode === 'read' ? 'read-write' : held.mode === 'write' ? 'write-write' : 'write-read'
    }
    this.recordConflict(conflict)
    return conflict
  }

  /**
   * Acquire a file lease for a run. `path` is the normalized path; for a granted write, `readers` are the other runs whose
   * copy of the file it makes stale.
   */
  acquire(runId: string, filePath: string, mode: FileMode, cwd?: string, exempt?: (runId: string) => boolean): { conflict: FileConflict | null; path: string; readers: string[] } {
    const norm = this.normalize(filePath, cwd)
    const conflict = this.checkNormalizedConflict(runId, norm, mode, exempt)

    if (conflict?.type === 'write-write') {
      return { conflict, path: norm, readers: [] }
    }
    const readers = mode === 'write' ? (this.leases.get(norm) ?? []).filter((l) => l.runId !== runId && l.mode === 'read').map((l) => l.runId) : []

    const list = this.leases.get(norm) ?? []
    const existingIndex = list.findIndex((l) => l.runId === runId)
    if (existingIndex >= 0) {
      const existingMode = list[existingIndex].mode
      const effectiveMode: FileMode = existingMode === 'write' ? 'write' : mode
      list[existingIndex] = { runId, path: norm, mode: effectiveMode, startedAt: Date.now() }
    } else {
      list.push({ runId, path: norm, mode, startedAt: Date.now() })
    }
    this.leases.set(norm, list)

    let runSet = this.runLeases.get(runId)
    if (!runSet) {
      runSet = new Set()
      this.runLeases.set(runId, runSet)
    }
    runSet.add(norm)

    return { conflict, path: norm, readers }
  }

  /**
   * Release a specific file lease for a run.
   */
  release(runId: string, filePath: string, cwd?: string): void {
    const norm = this.normalize(filePath, cwd)
    const list = this.leases.get(norm)
    if (list) {
      const remaining = list.filter((l) => l.runId !== runId)
      if (remaining.length) this.leases.set(norm, remaining)
      else this.leases.delete(norm)
    }

    const runSet = this.runLeases.get(runId)
    if (runSet) {
      runSet.delete(norm)
      if (!runSet.size) this.runLeases.delete(runId)
    }
  }

  /**
   * Release all leases held by a finished or cancelled run.
   */
  releaseAllForRun(runId: string): void {
    const runSet = this.runLeases.get(runId)
    if (!runSet) return

    for (const norm of runSet) {
      const list = this.leases.get(norm)
      if (list) {
        const remaining = list.filter((l) => l.runId !== runId)
        if (remaining.length) this.leases.set(norm, remaining)
        else this.leases.delete(norm)
      }
    }

    this.runLeases.delete(runId)
  }

  private recordConflict(conflict: FileConflict): void {
    this.conflictLog.unshift(conflict)
    if (this.conflictLog.length > 50) this.conflictLog.pop()
  }

  /**
   * Get active files currently being touched across all active runs.
   */
  getActiveFiles(): FileLease[] {
    const out: FileLease[] = []
    for (const list of this.leases.values()) {
      out.push(...list)
    }
    return out
  }

  /**
   * Get recent conflict events.
   */
  getConflicts(): FileConflict[] {
    return [...this.conflictLog]
  }

  /**
   * Clear all leases (e.g. for test cleanup).
   */
  reset(): void {
    this.leases.clear()
    this.runLeases.clear()
    this.conflictLog = []
  }
}

export const concurrencyTracker = new ConcurrencyTracker()
