import { afterEach, describe, expect, it } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { writeFile } from '../../../src/main/filesystem'

describe('writeFile birthtime preservation', () => {
  let tempDir = ''

  afterEach(() => {
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true })
      tempDir = ''
    }
  })

  it.skipIf(process.platform !== 'darwin')(
    'preserves original birthtimeMs on macOS while updating mtimeMs after atomic save',
    async () => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marknotepro-writefile-'))
      const filePath = path.join(tempDir, 'sample.md')
      fs.writeFileSync(filePath, '# v1\n', 'utf8')

      const backdatedSec = Math.floor((Date.now() - 86_400_000) / 1000)
      fs.utimesSync(filePath, backdatedSec, backdatedSec)
      const beforeStat = fs.statSync(filePath)

      await writeFile(filePath, '# v2 updated content\n', '.md', 'utf8')
      const afterStat = fs.statSync(filePath)

      expect(Math.abs(afterStat.birthtimeMs - beforeStat.birthtimeMs)).toBeLessThan(1000)
      expect(afterStat.mtimeMs).toBeGreaterThan(beforeStat.birthtimeMs + 10_000)
      expect(fs.readFileSync(filePath, 'utf8')).toBe('# v2 updated content\n')
    }
  )
})
