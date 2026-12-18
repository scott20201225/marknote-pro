/**
 * Strips Electron's IPC wrapper prefix (`Error invoking remote method '...': Error:`)
 * so user-facing notices and form validation display the clean message directly.
 */
export function extractIpcErrorMessage(err: unknown, fallback = ''): string {
  const raw =
    err instanceof Error ? err.message : typeof err === 'string' ? err : String(err ?? '')
  const cleaned = raw
    .replace(/^Error invoking remote method (?:'[^']+'|"[^"]+"|[^:\s]+):\s*(?:Error:\s*)?/i, '')
    .replace(/^Remote error:\s*(?:Error:\s*)?/i, '')
    .replace(/^Error:\s*/i, '')
    .trim()
  return cleaned || fallback
}
