import fs from 'fs-extra'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  executePasteTransfer,
  inspectPastePaths,
  resolveUniqueTargetPath
} from '../../../src/main/ipc/pasteTransfer'

const moveEntry = async (srcPath: string, destPath: string): Promise<void> => {
  await fs.move(srcPath, destPath, { overwrite: false })
}

describe('pasteTransfer — conflict inspection, folder merge, and resolution', () => {
  let tmpRoot = ''

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'marktextpro-paste-'))
  })

  afterEach(async () => {
    if (tmpRoot) {
      await fs.remove(tmpRoot)
    }
  })

  it('treats same-directory matching folders with disjoint files or different subdirs as non-conflicting merge', async () => {
    const src = path.join(tmpRoot, 'A', 'Notes')
    const dest = path.join(tmpRoot, 'B', 'Notes')

    await fs.outputFile(path.join(src, 'sub1', 'same.md'), 'from-src')
    await fs.outputFile(path.join(src, 'only-src.md'), 'src')
    await fs.outputFile(path.join(dest, 'sub2', 'same.md'), 'from-dest')
    await fs.outputFile(path.join(dest, 'only-dest.md'), 'dest')

    const inspection = await inspectPastePaths(src, dest)
    expect(inspection.srcExists).toBe(true)
    expect(inspection.destExists).toBe(true)
    expect(inspection.srcIsDirectory).toBe(true)
    expect(inspection.destIsDirectory).toBe(true)
    expect(inspection.conflicts).toEqual([])

    const result = await executePasteTransfer({
      type: 'cut',
      srcPath: src,
      destPath: dest,
      moveEntry
    })

    expect(result.merged).toBe(true)
    expect(result.removedSrc).toBe(true)
    expect(result.skippedCount).toBe(0)
    expect(await fs.pathExists(src)).toBe(false)
    expect(await fs.readFile(path.join(dest, 'sub1', 'same.md'), 'utf8')).toBe('from-src')
    expect(await fs.readFile(path.join(dest, 'sub2', 'same.md'), 'utf8')).toBe('from-dest')
    expect(await fs.readFile(path.join(dest, 'only-src.md'), 'utf8')).toBe('src')
    expect(await fs.readFile(path.join(dest, 'only-dest.md'), 'utf8')).toBe('dest')
  })

  it('detects only same-directory + same-name conflicts across merged subdirectories', async () => {
    const src = path.join(tmpRoot, 'A', 'Docs')
    const dest = path.join(tmpRoot, 'B', 'Docs')

    await fs.outputFile(path.join(src, 'shared', 'dup.md'), 'new')
    await fs.outputFile(path.join(src, 'shared', 'extra.md'), 'extra')
    await fs.outputFile(path.join(dest, 'shared', 'dup.md'), 'old')

    const inspection = await inspectPastePaths(src, dest)
    expect(inspection.conflicts).toHaveLength(1)
    expect(inspection.conflicts[0]).toMatchObject({
      relativePath: path.join('shared', 'dup.md'),
      srcType: 'file',
      destType: 'file'
    })
  })

  it('supports rename resolution when merging conflicting files on copy', async () => {
    const src = path.join(tmpRoot, 'A', 'Docs')
    const dest = path.join(tmpRoot, 'B', 'Docs')

    await fs.outputFile(path.join(src, 'note.md'), 'incoming')
    await fs.outputFile(path.join(dest, 'note.md'), 'existing')

    const result = await executePasteTransfer({
      type: 'copy',
      srcPath: src,
      destPath: dest,
      resolution: 'rename',
      moveEntry
    })

    expect(result.merged).toBe(true)
    expect(result.copiedItems).toEqual([
      {
        src: path.join(src, 'note.md'),
        dest: path.join(dest, 'note (1).md'),
        isDirectory: false
      }
    ])
    expect(await fs.readFile(path.join(dest, 'note.md'), 'utf8')).toBe('existing')
    expect(await fs.readFile(path.join(dest, 'note (1).md'), 'utf8')).toBe('incoming')
  })

  it('supports overwrite resolution when merging folders on cut', async () => {
    const src = path.join(tmpRoot, 'A', 'Docs')
    const dest = path.join(tmpRoot, 'B', 'Docs')

    await fs.outputFile(path.join(src, 'note.md'), 'incoming-overwrite')
    await fs.outputFile(path.join(dest, 'note.md'), 'existing-old')

    const result = await executePasteTransfer({
      type: 'cut',
      srcPath: src,
      destPath: dest,
      resolution: 'overwrite',
      moveEntry
    })

    expect(result.merged).toBe(true)
    expect(result.removedSrc).toBe(true)
    expect(await fs.pathExists(src)).toBe(false)
    expect(await fs.readFile(path.join(dest, 'note.md'), 'utf8')).toBe('incoming-overwrite')
  })

  it('supports skip resolution while preserving skipped source files on cut', async () => {
    const src = path.join(tmpRoot, 'A', 'Docs')
    const dest = path.join(tmpRoot, 'B', 'Docs')

    await fs.outputFile(path.join(src, 'conflict.md'), 'src-conflict')
    await fs.outputFile(path.join(src, 'fresh.md'), 'src-fresh')
    await fs.outputFile(path.join(dest, 'conflict.md'), 'dest-conflict')

    const result = await executePasteTransfer({
      type: 'cut',
      srcPath: src,
      destPath: dest,
      resolution: 'skip',
      moveEntry
    })

    expect(result.merged).toBe(true)
    expect(result.removedSrc).toBe(false)
    expect(result.skippedCount).toBe(1)
    expect(result.movedItems).toEqual([
      {
        src: path.join(src, 'fresh.md'),
        dest: path.join(dest, 'fresh.md'),
        isDirectory: false
      }
    ])
    expect(await fs.readFile(path.join(dest, 'conflict.md'), 'utf8')).toBe('dest-conflict')
    expect(await fs.readFile(path.join(src, 'conflict.md'), 'utf8')).toBe('src-conflict')
    expect(await fs.readFile(path.join(dest, 'fresh.md'), 'utf8')).toBe('src-fresh')
    expect(await fs.pathExists(path.join(src, 'fresh.md'))).toBe(false)
  })

  it('duplicates into a suffixed folder when copying into the same parent with rename', async () => {
    const folder = path.join(tmpRoot, 'Folder')
    await fs.outputFile(path.join(folder, 'a.md'), 'hello')

    const inspection = await inspectPastePaths(folder, folder)
    expect(inspection.samePath).toBe(true)
    expect(inspection.conflicts).toHaveLength(1)

    const result = await executePasteTransfer({
      type: 'copy',
      srcPath: folder,
      destPath: folder,
      resolution: 'rename',
      moveEntry
    })

    expect(result.merged).toBe(false)
    expect(result.copiedItems[0]).toEqual({
      src: folder,
      dest: path.join(tmpRoot, 'Folder (1)'),
      isDirectory: true
    })
    expect(await fs.readFile(path.join(tmpRoot, 'Folder (1)', 'a.md'), 'utf8')).toBe('hello')
  })

  it('rejects pasting a folder into itself or a descendant subfolder', async () => {
    const src = path.join(tmpRoot, 'Folder')
    const nestedDest = path.join(tmpRoot, 'Folder', 'Sub', 'Folder')
    await fs.ensureDir(path.join(src, 'Sub'))

    await expect(
      executePasteTransfer({
        type: 'copy',
        srcPath: src,
        destPath: nestedDest,
        moveEntry
      })
    ).rejects.toThrow('Cannot paste a folder into itself or a subfolder.')
  })

  it('increments numeric suffix when generating unique target paths', async () => {
    await fs.outputFile(path.join(tmpRoot, 'doc.md'), '0')
    await fs.outputFile(path.join(tmpRoot, 'doc (1).md'), '1')
    expect(await resolveUniqueTargetPath(path.join(tmpRoot, 'doc.md'), false)).toBe(
      path.join(tmpRoot, 'doc (2).md')
    )
  })
})
