import { isUsageLimit, reportedLimitResetAt } from './providers/failures'

export function runFailureCause(error: string | null | undefined): string {
  if (!error) return 'run failed'
  if (isUsageLimit(error)) return 'provider limit'
  if (/provider stalled/i.test(error)) return 'provider stopped responding'
  if (/harness restarted while run was active/i.test(error)) return 'restart interrupted the run'
  if (/timed out after/i.test(error)) return 'run timed out'
  if (/\btool\b.{0,80}\b(error|failed|failure)\b|\b(error|failed|failure)\b.{0,80}\btool\b/i.test(error)) return 'tool failed'
  return 'run failed'
}

export function runFailureReply(error: string | null | undefined): string {
  switch (runFailureCause(error)) {
    case 'provider limit': {
      const reset = reportedLimitResetAt(error ?? '')
      return reset
        ? `I hit a provider limit that resets around ${new Date(reset).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}.`
        : 'I hit a provider limit before I could finish.'
    }
    case 'provider stopped responding': return 'The model stopped responding before I could finish.'
    case 'restart interrupted the run': return 'I restarted before I could finish.'
    case 'run timed out': return 'I ran out of time before I could finish.'
    case 'tool failed': return 'A tool failed before I could finish.'
    default: return 'I couldn’t finish that run, but the details are in Jarvis.'
  }
}
