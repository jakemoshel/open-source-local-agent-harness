import type { RunUsage } from '@shared/types'

const phases = ['queuedMs', 'prepMs', 'spawnMs', 'mcpReadyMs', 'firstOutputMs', 'totalMs', 'deliveredMs'] as const
type Phase = typeof phases[number]
type Samples = Partial<Record<Phase, number[]>>

export function summarizeRunTimings(rows: Iterable<{ trigger: string; usage: RunUsage }>) {
  const groups = new Map<string, Samples>()
  for (const { trigger, usage } of rows) {
    if (!usage.runPath) continue
    const key = `${trigger}:${usage.runPath}:${usage.warmHit === undefined ? 'unknown' : usage.warmHit ? 'warm' : 'cold'}`
    const group = groups.get(key) ?? {}
    groups.set(key, group)
    for (const phase of phases) {
      const value = usage[phase]
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) (group[phase] ??= []).push(value)
    }
  }
  return Object.fromEntries([...groups].map(([key, group]) => [key, Object.fromEntries(phases.flatMap(phase => {
    const samples = group[phase]?.sort((a, b) => a - b)
    return samples?.length ? [[phase, {
      n: samples.length, p50: samples[Math.ceil(samples.length * 0.5) - 1], p95: samples[Math.ceil(samples.length * 0.95) - 1]
    }]] : []
  }))]))
}
