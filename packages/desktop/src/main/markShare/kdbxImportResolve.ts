import fsPromises from 'fs/promises'
import path from 'path'

export interface ResolveKdbxImportInput {
  offerId?: string
  candidates?: string[]
  hasMemoryStream?: (offerId: string) => boolean
}

export interface ResolveKdbxImportResult {
  exists: boolean
  mode?: 'file' | 'stream'
  filePath?: string
  streamOfferId?: string
}

/**
 * Resolve a KDBXE import source from disk file candidates first, then fall back
 * to an active in-memory transfer stream when no saved file exists.
 */
export async function resolveKdbxImportTarget(
  input: ResolveKdbxImportInput
): Promise<ResolveKdbxImportResult> {
  const rawCandidates = Array.isArray(input.candidates) ? input.candidates : []
  const cleaned = [
    ...new Set(rawCandidates.map((p) => String(p || '').trim()).filter(Boolean))
  ]
  const prioritized = [
    ...cleaned.filter((p) => /\.kdbxe$/i.test(p)),
    ...cleaned.filter((p) => !/\.kdbxe$/i.test(p))
  ]

  for (const candidate of prioritized) {
    const resolved = path.resolve(candidate)
    try {
      const st = await fsPromises.stat(resolved)
      if (st.isFile()) {
        return { exists: true, mode: 'file', filePath: resolved }
      }
    } catch {
      // Missing or inaccessible file; continue checking remaining candidates
    }
  }

  const offerId = String(input.offerId || '').trim()
  if (offerId && input.hasMemoryStream?.(offerId)) {
    return { exists: true, mode: 'stream', streamOfferId: offerId }
  }

  return { exists: false }
}
