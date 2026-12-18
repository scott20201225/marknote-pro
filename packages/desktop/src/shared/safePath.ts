/**
 * Shared path & identifier safety helpers usable in both main and renderer processes.
 */

const SAFE_FILE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/

/**
 * Validate and split a remote-supplied relative path into safe non-empty segments.
 * Rejects empty paths, null bytes, leading slashes, Windows drive letters, `.` and `..`.
 */
export function normalizeSafeRelativeSegments(rawPath: string): string[] {
  if (typeof rawPath !== 'string' || !rawPath || rawPath.includes('\0')) {
    throw new Error('Invalid empty or null-byte relative path')
  }
  const normalizedPosix = rawPath.replace(/\\/g, '/')
  if (normalizedPosix.startsWith('/') || /^[a-zA-Z]:/.test(normalizedPosix)) {
    throw new Error(`Invalid absolute or drive-letter relative path: ${rawPath}`)
  }
  const segments = normalizedPosix.split('/').filter(Boolean)
  if (segments.length === 0) {
    throw new Error(`Invalid empty relative path: ${rawPath}`)
  }
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      throw new Error(`Path traversal segment detected in relative path: ${rawPath}`)
    }
  }
  return segments
}

/**
 * Validate and normalize a remote relative path to clean POSIX form (`a/b/c`).
 */
export function normalizeSafeRelativePosix(rawPath: string): string {
  return normalizeSafeRelativeSegments(rawPath).join('/')
}

/**
 * Validate a LanShare fileId before interpolating into HTTP URL paths or query params.
 */
export function isSafeFileId(fileId: unknown): fileId is string {
  return typeof fileId === 'string' && SAFE_FILE_ID_RE.test(fileId)
}

const FORBIDDEN_FILENAME_CHARS_RE = /[\\/:*?"<>|\x00-\x1f\x7f]/g
const WINDOWS_RESERVED_NAME_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i

export function hasInvalidKdbxeFileNameChars(raw: string): boolean {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (!trimmed) return false
  if (/[\\/:*?"<>|\x00-\x1f\x7f]/.test(trimmed)) return true
  const bare = trimmed.replace(/\.kdbxe$/i, '').trim()
  if (!bare || bare === '.' || bare === '..' || WINDOWS_RESERVED_NAME_RE.test(bare)) return true
  return false
}

/**
 * Sanitize a user- or entry-supplied name into a cross-platform safe `.kdbxe` filename stem.
 */
export function sanitizeKdbxeFileStem(raw: string, fallback = 'keys'): string {
  const safeFallback =
    String(fallback || 'keys')
      .replace(/\.kdbxe$/i, '')
      .replace(FORBIDDEN_FILENAME_CHARS_RE, '_')
      .trim() || 'keys'
  const stripped = String(raw || '')
    .replace(/\.kdbxe$/i, '')
    .replace(FORBIDDEN_FILENAME_CHARS_RE, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '')
  let stem = stripped.slice(0, 100).trim().replace(/^[.\s]+|[.\s]+$/g, '')
  if (!stem || stem === '.' || stem === '..') {
    return safeFallback
  }
  if (WINDOWS_RESERVED_NAME_RE.test(stem)) {
    stem = `${stem}_key`
  }
  return stem
}
