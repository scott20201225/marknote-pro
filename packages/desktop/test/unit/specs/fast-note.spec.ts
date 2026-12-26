import fs from 'fs-extra'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  buildFastNoteFilename,
  createFastNoteFile,
  formatFastNoteDate,
  getNextFastNoteSequence,
  parseFastNoteSequence,
  resolveFastNoteDirectory
} from '../../../src/main/filesystem/fastNote'

describe('fastNote — directory resolution and sequential naming', () => {
  let tmpRoot = ''

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'marktextpro-fastnote-'))
  })

  afterEach(async () => {
    if (tmpRoot) {
      await fs.remove(tmpRoot)
    }
  })

  it('prefers <workspace>/GROUP_Documents/AREA_FastNotes when workspace exists and falls back to Documents/FastNotes otherwise', async () => {
    const workspaceDir = path.join(tmpRoot, 'Workspace')
    const fallbackDocs = path.join(tmpRoot, 'UserDocuments')
    await fs.ensureDir(workspaceDir)

    expect(resolveFastNoteDirectory(workspaceDir, fallbackDocs)).toEqual({
      targetDir: path.join(workspaceDir, 'GROUP_Documents', 'AREA_FastNotes'),
      usedWorkspace: true
    })

    expect(resolveFastNoteDirectory(null, fallbackDocs)).toEqual({
      targetDir: path.join(fallbackDocs, 'FastNotes'),
      usedWorkspace: false
    })

    expect(resolveFastNoteDirectory(path.join(tmpRoot, 'MissingWorkspace'), fallbackDocs)).toEqual({
      targetDir: path.join(fallbackDocs, 'FastNotes'),
      usedWorkspace: false
    })
  })

  it('formats local dates and computes next daily 4-digit sequence safely', () => {
    const sampleDate = new Date(2026, 11, 26, 21, 30, 0)
    const dateStr = formatFastNoteDate(sampleDate)
    expect(dateStr).toBe('20261226')
    expect(buildFastNoteFilename(dateStr, 1)).toBe('FastNote202612260001.md')
    expect(buildFastNoteFilename(dateStr, 10000)).toBe('FastNote2026122610000.md')

    expect(parseFastNoteSequence('FastNote202612260003.md', '20261226')).toBe(3)
    expect(parseFastNoteSequence('FastNote202612250009.md', '20261226')).toBeNull()
    expect(parseFastNoteSequence('random.md', '20261226')).toBeNull()

    expect(
      getNextFastNoteSequence(
        ['FastNote202612250009.md', 'FastNote202612260001.md', 'FastNote202612260004.md', 'notes.md'],
        '20261226'
      )
    ).toBe(5)
  })

  it('creates sequential FastNote files in workspace GROUP_Documents/AREA_FastNotes and fallback Documents/FastNotes', async () => {
    const workspaceDir = path.join(tmpRoot, 'Workspace')
    const fallbackDocs = path.join(tmpRoot, 'UserDocuments')
    await fs.ensureDir(workspaceDir)
    const fixedDate = new Date(2026, 11, 26, 21, 35, 0)

    const first = await createFastNoteFile({
      workspaceRoot: workspaceDir,
      fallbackDocumentsDir: fallbackDocs,
      date: fixedDate
    })
    const second = await createFastNoteFile({
      workspaceRoot: workspaceDir,
      fallbackDocumentsDir: fallbackDocs,
      date: fixedDate
    })

    expect(first.usedWorkspace).toBe(true)
    expect(first.filename).toBe('FastNote202612260001.md')
    expect(first.filePath).toBe(path.join(workspaceDir, 'GROUP_Documents', 'AREA_FastNotes', 'FastNote202612260001.md'))
    expect(second.filename).toBe('FastNote202612260002.md')
    expect(await fs.pathExists(first.filePath)).toBe(true)
    expect(await fs.pathExists(second.filePath)).toBe(true)

    const fallback = await createFastNoteFile({
      workspaceRoot: undefined,
      fallbackDocumentsDir: fallbackDocs,
      date: fixedDate
    })
    expect(fallback.usedWorkspace).toBe(false)
    expect(fallback.filePath).toBe(path.join(fallbackDocs, 'FastNotes', 'FastNote202612260001.md'))
    expect(await fs.pathExists(fallback.filePath)).toBe(true)
  })
})
