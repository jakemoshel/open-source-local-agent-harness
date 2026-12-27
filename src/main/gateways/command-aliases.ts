// Only translate known command heads. Preserve the exact arguments and leave ordinary chat alone.
export function normalizeCommandAlias(text: string): string {
  return text
    .replace(/^(HELP(?:[ \t]+(?:MORE|more))?|MODE|CHATS|USAGE|RESET|RESETS)(?=$)/, '/$1')
    .replace(/^(CHAT)(?=$|[ \t]+\d+$)/, '/$1')
    .replace(/^(CONNECT|RESUME|TERM|SEND(?:-PREVIEW|-CONFIRM)?)(?=$|\s)/, '/$1')
    .replace(/^(JARVIS)(?=\s+\S)/, '/$1')
    .replace(/^(CODEX-RESET|CLAUDE-RESET)(?=\s+\d+$)/, '/$1')
    .replace(/^\/(?:new-code|new[ \t]+code)(?=$|[.!\s])/i, 'NEW CODE')
    .replace(/^\/view[ \t]+resets$/i, '/resets')
    .replace(/^\/claude[ \t]+reset(?=\s+\d+$)/i, '/claude-reset')
    .replace(/^\/default$/i, '/model default')
}
