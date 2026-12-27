/**
 * Splits decoded text chunks into LF-terminated lines, searching and copying each character once.
 * Appending every chunk to one string makes V8 re-flatten and re-scan the whole unfinished line per chunk.
 */
export class LineFramer {
  private parts: string[] = []
  private length = 0

  /** Characters held for the line that has no LF yet. */
  get pendingLength(): number { return this.length }

  /** Lines completed by this chunk, without their LF; CR and empty lines are left to the caller. */
  push(chunk: string): string[] {
    const lines: string[] = []
    let start = 0
    for (let end = chunk.indexOf('\n'); end !== -1; end = chunk.indexOf('\n', start)) {
      const text = chunk.slice(start, end)
      if (this.length) {
        this.hold(text)
        lines.push(this.take())
      } else lines.push(text)
      start = end + 1
    }
    this.hold(start ? chunk.slice(start) : chunk)
    return lines
  }

  /** Removes and returns the unfinished line, for streams whose last line may lack an LF. */
  take(): string {
    const line = this.parts.length === 1 ? this.parts[0] : this.parts.join('')
    this.parts = []
    this.length = 0
    return line
  }

  private hold(text: string): void {
    if (!text) return
    this.parts.push(text)
    this.length += text.length
  }
}
