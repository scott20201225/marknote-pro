import fs from 'fs-extra'
import fsPromises from 'fs/promises'
import path from 'path'

/**
 * Relative directory segments inside an active workspace root for FastNote storage.
 * NOTE: Keep isolated as a constant because MarkNotePro uses GROUP_/AREA_ naming.
 */
export const FAST_NOTE_WORKSPACE_SEGMENTS = ['GROUP_Documents', 'AREA_FastNotes'] as const
export const FAST_NOTE_FALLBACK_SUBDIR = 'FastNotes'
export const FAST_NOTE_PREFIX = 'FastNote'

const FAST_NOTE_FILENAME_REGEX = /^FastNote(\d{8})(\d+)\.md$/i
const MAX_CREATE_ATTEMPTS = 100

export interface CreateFastNoteOptions {
  workspaceRoot?: string | null
  fallbackDocumentsDir: string
  date?: Date
}

export interface CreatedFastNoteResult {
  filePath: string
  targetDir: string
  filename: string
  usedWorkspace: boolean
  birthTime: number
  mtimeMs: number
}

export const formatFastNoteDate = (date: Date = new Date()): string => {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}${month}${day}`
}

export const parseFastNoteSequence = (filename: string, dateStr: string): number | null => {
  const match = FAST_NOTE_FILENAME_REGEX.exec(filename)
  if (!match || match[1] !== dateStr) return null
  const seq = Number.parseInt(match[2], 10)
  return Number.isSafeInteger(seq) && seq > 0 ? seq : null
}

export const getNextFastNoteSequence = (entries: readonly string[], dateStr: string): number => {
  let maxSeq = 0
  for (const entry of entries) {
    const seq = parseFastNoteSequence(entry, dateStr)
    if (seq !== null && seq > maxSeq) {
      maxSeq = seq
    }
  }
  return maxSeq + 1
}

export const buildFastNoteFilename = (dateStr: string, sequence: number): string => {
  return `${FAST_NOTE_PREFIX}${dateStr}${String(sequence).padStart(4, '0')}.md`
}

export const resolveFastNoteDirectory = (
  workspaceRoot: string | null | undefined,
  fallbackDocumentsDir: string
): { targetDir: string; usedWorkspace: boolean } => {
  const trimmedRoot = typeof workspaceRoot === 'string' ? workspaceRoot.trim() : ''
  if (trimmedRoot && fs.existsSync(trimmedRoot)) {
    return {
      targetDir: path.join(trimmedRoot, ...FAST_NOTE_WORKSPACE_SEGMENTS),
      usedWorkspace: true
    }
  }
  return {
    targetDir: path.join(fallbackDocumentsDir, FAST_NOTE_FALLBACK_SUBDIR),
    usedWorkspace: false
  }
}

export const createFastNoteFile = async ({
  workspaceRoot,
  fallbackDocumentsDir,
  date = new Date()
}: CreateFastNoteOptions): Promise<CreatedFastNoteResult> => {
  const dateStr = formatFastNoteDate(date)
  const { targetDir, usedWorkspace } = resolveFastNoteDirectory(workspaceRoot, fallbackDocumentsDir)
  await fs.ensureDir(targetDir)

  const entries = await fsPromises.readdir(targetDir)
  let seq = getNextFastNoteSequence(entries, dateStr)

  for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt++) {
    const filename = buildFastNoteFilename(dateStr, seq)
    const filePath = path.join(targetDir, filename)
    try {
      await fsPromises.writeFile(filePath, '', { flag: 'wx', encoding: 'utf8' })
      const stat = await fsPromises.stat(filePath)
      const nowMs = Date.now()
      const mtimeMs = Number.isFinite(stat.mtimeMs) && stat.mtimeMs > 0 ? stat.mtimeMs : nowMs
      const birthTime =
        Number.isFinite(stat.birthtimeMs) && stat.birthtimeMs > 0 ? stat.birthtimeMs : mtimeMs
      return {
        filePath,
        targetDir,
        filename,
        usedWorkspace,
        birthTime,
        mtimeMs
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (code === 'EEXIST') {
        seq += 1
        continue
      }
      throw err
    }
  }

  throw new Error(`Unable to allocate unique FastNote filename in "${targetDir}"`)
}
