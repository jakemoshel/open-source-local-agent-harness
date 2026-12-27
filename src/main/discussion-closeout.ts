// Idle is a quiet period after the last reply, not a model guess or a chat reset.
export const DISCUSSION_IDLE_MS = 15 * 60_000

type Cleanup = (stillIdle: () => boolean) => Promise<void>

export function discussionCloseout(schedule = setTimeout, cancel = clearTimeout) {
  const pending = new Map<string, { jobs: Set<Cleanup>; timer?: ReturnType<typeof setTimeout> }>()

  function pause(key: string) {
    const state = pending.get(key)
    if (!state) return
    cancel(state.timer)
    state.timer = undefined
  }

  return {
    pause,
    add(key: string, job: Cleanup) {
      const state = pending.get(key) ?? { jobs: new Set<Cleanup>() }
      state.jobs.add(job)
      pending.set(key, state)
    },
    idle(key: string) {
      const state = pending.get(key)
      if (!state) return
      pause(key)
      const timer = schedule(async () => {
        const stillIdle = () => state.timer === timer
        for (const job of state.jobs) {
          if (!stillIdle()) return
          await job(stillIdle)
          if (stillIdle()) state.jobs.delete(job)
        }
        if (stillIdle()) pending.delete(key)
      }, DISCUSSION_IDLE_MS)
      state.timer = timer
      timer.unref()
    }
  }
}
