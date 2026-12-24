import fs from 'fs-extra'
import path from 'path'
import { isChildOfDirectory, isSamePathSync } from 'common/filesystem/paths'
import type {
  ExecutePasteResult,
  InspectPasteResult,
  PasteConflictItem,
  PasteConflictResolution,
  PasteTransferItem
} from '../../shared/types/files'

export type MoveEntryFn = (srcPath: string, destPath: string) => Promise<void>

const collectMergeConflicts = async (
  srcDir: string,
  destDir: string,
  relPrefix: string,
  conflicts: PasteConflictItem[]
): Promise<void> => {
  const entries = await fs.readdir(srcDir)
  for (const entryName of entries) {
    const srcEntry = path.join(srcDir, entryName)
    const destEntry = path.join(destDir, entryName)
    const rel = relPrefix ? path.join(relPrefix, entryName) : entryName

    if (!(await fs.pathExists(destEntry))) {
      continue
    }

    const [srcStat, destStat] = await Promise.all([fs.lstat(srcEntry), fs.lstat(destEntry)])
    if (srcStat.isDirectory() && destStat.isDirectory()) {
      await collectMergeConflicts(srcEntry, destEntry, rel, conflicts)
      continue
    }

    conflicts.push({
      relativePath: rel,
      srcPath: srcEntry,
      destPath: destEntry,
      srcType: srcStat.isDirectory() ? 'directory' : 'file',
      destType: destStat.isDirectory() ? 'directory' : 'file'
    })
  }
}

export const resolveUniqueTargetPath = async (
  targetPath: string,
  isDirectory: boolean
): Promise<string> => {
  const dir = path.dirname(targetPath)
  const base = path.basename(targetPath)

  let stem = base
  let ext = ''
  if (!isDirectory) {
    const parsedExt = path.extname(base)
    if (parsedExt && !(base.startsWith('.') && base.indexOf('.', 1) === -1)) {
      stem = base.slice(0, base.length - parsedExt.length)
      ext = parsedExt
    }
  }

  let index = 1
  let candidate = path.join(dir, `${stem} (${index})${ext}`)
  while (await fs.pathExists(candidate)) {
    index += 1
    candidate = path.join(dir, `${stem} (${index})${ext}`)
  }
  return candidate
}

/**
 * Inspect whether pasting `src` into `dest` triggers any same-directory + same-name conflicts.
 * Matching folder + folder pairs are merged rather than treated as conflicts.
 */
export const inspectPastePaths = async (
  srcPath: string,
  destPath: string
): Promise<InspectPasteResult> => {
  if (!(await fs.pathExists(srcPath))) {
    return {
      srcExists: false,
      destExists: false,
      srcIsDirectory: false,
      destIsDirectory: false,
      samePath: false,
      conflicts: []
    }
  }

  const srcStat = await fs.lstat(srcPath)
  const srcIsDirectory = srcStat.isDirectory()

  if (!(await fs.pathExists(destPath))) {
    return {
      srcExists: true,
      destExists: false,
      srcIsDirectory,
      destIsDirectory: false,
      samePath: false,
      conflicts: []
    }
  }

  const destStat = await fs.lstat(destPath)
  const destIsDirectory = destStat.isDirectory()
  const samePath = isSamePathSync(srcPath, destPath)
  const conflicts: PasteConflictItem[] = []

  if (samePath) {
    conflicts.push({
      relativePath: path.basename(srcPath),
      srcPath,
      destPath,
      srcType: srcIsDirectory ? 'directory' : 'file',
      destType: destIsDirectory ? 'directory' : 'file'
    })
  } else if (srcIsDirectory && destIsDirectory) {
    await collectMergeConflicts(srcPath, destPath, '', conflicts)
  } else {
    conflicts.push({
      relativePath: path.basename(srcPath),
      srcPath,
      destPath,
      srcType: srcIsDirectory ? 'directory' : 'file',
      destType: destIsDirectory ? 'directory' : 'file'
    })
  }

  return {
    srcExists: true,
    destExists: true,
    srcIsDirectory,
    destIsDirectory,
    samePath,
    conflicts
  }
}

export const executePasteTransfer = async ({
  type,
  srcPath,
  destPath,
  resolution,
  moveEntry
}: {
  type: 'cut' | 'copy'
  srcPath: string
  destPath: string
  resolution?: PasteConflictResolution
  moveEntry: MoveEntryFn
}): Promise<ExecutePasteResult> => {
  const isCut = type === 'cut'
  if (!(await fs.pathExists(srcPath))) {
    throw new Error(`Source path does not exist: ${srcPath}`)
  }

  const destDir = path.dirname(destPath)
  if (isSamePathSync(srcPath, destDir) || isChildOfDirectory(srcPath, destDir)) {
    throw new Error('Cannot paste a folder into itself or a subfolder.')
  }

  const samePath = isSamePathSync(srcPath, destPath)
  if (isCut && samePath) {
    throw new Error('Source and destination must not be the same.')
  }

  if (!isCut && samePath) {
    const srcStat = await fs.lstat(srcPath)
    if (resolution === 'rename') {
      const uniqueDest = await resolveUniqueTargetPath(destPath, srcStat.isDirectory())
      await fs.copy(srcPath, uniqueDest)
      return {
        merged: false,
        removedSrc: false,
        movedItems: [],
        copiedItems: [{ src: srcPath, dest: uniqueDest, isDirectory: srcStat.isDirectory() }],
        skippedCount: 0,
        conflictCount: 1
      }
    }
    return {
      merged: false,
      removedSrc: false,
      movedItems: [],
      copiedItems: [],
      skippedCount: 1,
      conflictCount: 1
    }
  }

  let merged = false
  let removedSrc = false
  let skippedCount = 0
  let conflictCount = 0
  const movedItems: PasteTransferItem[] = []
  const copiedItems: PasteTransferItem[] = []

  const recordTransfer = async (
    itemSrc: string,
    itemDest: string,
    isDirectory: boolean
  ): Promise<void> => {
    if (isCut) {
      await moveEntry(itemSrc, itemDest)
      movedItems.push({ src: itemSrc, dest: itemDest, isDirectory })
      if (isSamePathSync(itemSrc, srcPath)) {
        removedSrc = true
      }
    } else {
      await fs.copy(itemSrc, itemDest)
      copiedItems.push({ src: itemSrc, dest: itemDest, isDirectory })
    }
  }

  const transferEntry = async (curSrc: string, curDest: string): Promise<void> => {
    const curSrcStat = await fs.lstat(curSrc)
    const curSrcIsDir = curSrcStat.isDirectory()

    if (!(await fs.pathExists(curDest))) {
      await recordTransfer(curSrc, curDest, curSrcIsDir)
      return
    }

    const curDestStat = await fs.lstat(curDest)
    if (curSrcIsDir && curDestStat.isDirectory()) {
      merged = true
      const entries = await fs.readdir(curSrc)
      for (const entryName of entries) {
        await transferEntry(path.join(curSrc, entryName), path.join(curDest, entryName))
      }
      if (isCut) {
        const remaining = await fs.readdir(curSrc)
        if (remaining.length === 0) {
          await fs.remove(curSrc)
          if (isSamePathSync(curSrc, srcPath)) {
            removedSrc = true
          }
        }
      }
      return
    }

    conflictCount += 1
    if (!resolution) {
      throw new Error(`Conflict at destination: ${curDest}`)
    }
    if (resolution === 'skip') {
      skippedCount += 1
      return
    }
    if (resolution === 'rename') {
      const uniqueDest = await resolveUniqueTargetPath(curDest, curSrcIsDir)
      await recordTransfer(curSrc, uniqueDest, curSrcIsDir)
      return
    }
    await fs.remove(curDest)
    await recordTransfer(curSrc, curDest, curSrcIsDir)
  }

  await transferEntry(srcPath, destPath)

  return {
    merged,
    removedSrc,
    movedItems,
    copiedItems,
    skippedCount,
    conflictCount
  }
}
