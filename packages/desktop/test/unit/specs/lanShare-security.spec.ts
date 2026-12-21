// @vitest-environment node
import http from 'http'
import fs from 'fs'
import fsPromises from 'fs/promises'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let tempUserDataDir = ''

vi.mock('electron', () => ({
  app: {
    getPath: () => tempUserDataDir,
    getVersion: () => '1.4.3'
  }
}))

import { renderSafeMarkdownHtml, sanitizePreviewHtml, sanitizePreviewUrl } from '../../../src/main/lanShare/previewSanitizer'
import { IpLockManager, LanShareServer, MAX_LAN_SHARE_PREVIEW_BYTES } from '../../../src/main/lanShare/lanShareServer'
import {
  LanShareManager,
  MAX_LAN_SHARE_FILES_LIST_BYTES,
  MAX_LAN_SHARE_TOTAL_BYTES
} from '../../../src/main/lanShare/lanShareManager'
import { buildTransferPlan } from '../../../src/main/utils/transferConflictResolver'
import { isSafeFileId, normalizeSafeRelativeSegments } from '../../../src/shared/safePath'
import { clampLanShareDuration, formatRemainingCountdown, validateLanSharePassword } from '../../../src/renderer/src/utils/lanShareHelpers'
import type { LanShareRecord } from '../../../src/shared/types/lanShare'

function requestHttp(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      { method: options.method || 'GET', headers: options.headers },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8')
          })
        })
      }
    )
    req.on('error', reject)
    if (options.body) req.write(options.body)
    req.end()
  })
}

describe('LanShare Security & Auto-Close', () => {
  beforeEach(async () => {
    tempUserDataDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lanshare-sec-'))
    IpLockManager.reset()
  })

  afterEach(async () => {
    vi.useRealTimers()
    if (tempUserDataDir) {
      await fsPromises.rm(tempUserDataDir, { recursive: true, force: true })
      tempUserDataDir = ''
    }
  })

  it('H-01: strips XSS payloads in Markdown preview while keeping safe formatting', () => {
    const malicious = [
      '# Title',
      '',
      '<script>alert("xss")</script>',
      '',
      '<img src=x onerror="alert(1)">',
      '',
      '<svg onload="alert(2)"></svg>',
      '',
      '[click](javascript:alert(3))',
      '[obf](&#106;avascript:alert(4))',
      '![bad](data:image/svg+xml;base64,PHN2Zz4=)',
      '[safe](https://example.com)',
      '',
      '- [x] done'
    ].join('\n')

    const rendered = renderSafeMarkdownHtml(malicious)
    expect(rendered).not.toContain('<script>')
    expect(rendered).not.toContain('<img ')
    expect(rendered).not.toContain('<svg ')
    expect(rendered).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;')
    expect(rendered).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;')
    expect(rendered).not.toContain('javascript:')
    expect(rendered).not.toContain('data:image/svg+xml')
    expect(rendered).toContain('<h1>Title</h1>')
    expect(rendered).toContain('href="https://example.com"')
    expect(rendered).toContain('rel="noopener noreferrer"')

    const postSanitized = sanitizePreviewHtml('<div onclick="evil()" style="color:red"><iframe src="http://x"></iframe><b>ok</b></div>')
    expect(postSanitized).toBe('<div><b>ok</b></div>')
    expect(sanitizePreviewUrl('JaVaScRiPt:alert(1)')).toBe('#')
    expect(sanitizePreviewUrl('//evil.com/a.js')).toBe('#')
    expect(sanitizePreviewUrl('data:image/png;base64,iVBORw0KGgo=', true)).toBe(
      'data:image/png;base64,iVBORw0KGgo='
    )
  })

  it('H-02: rejects path traversal in relativePath, buildTransferPlan, and invalid fileIds', async () => {
    expect(() => normalizeSafeRelativeSegments('../secret.txt')).toThrow()
    expect(() => normalizeSafeRelativeSegments('a\\..\\b.md')).toThrow()
    expect(() => normalizeSafeRelativeSegments('./nested/a.md')).toThrow()
    expect(() => normalizeSafeRelativeSegments('/etc/passwd')).toThrow()
    expect(() => normalizeSafeRelativeSegments('C:\\Windows\\win.ini')).toThrow()
    expect(() => normalizeSafeRelativeSegments('bad\0name.md')).toThrow()
    expect(normalizeSafeRelativeSegments('folder\\note.md')).toEqual(['folder', 'note.md'])

    expect(isSafeFileId('file_123-abc')).toBe(true)
    expect(isSafeFileId('../secret')).toBe(false)
    expect(isSafeFileId('a/b')).toBe(false)

    const destDir = path.join(tempUserDataDir, 'recv')
    expect(() =>
      buildTransferPlan({
        receiverAppType: 'marknotepro',
        senderAppType: 'marktextpro',
        chosenDir: destDir,
        items: [{ id: '1', relativePath: '../../escape.md', name: 'escape.md', isDirectory: false }],
        conflictStrategy: 'rename'
      })
    ).toThrow()
  })

  it('H-01 & M-01: enforces CSP, removes wildcard CORS, ignores X-Forwarded-For, and clears ?pwd=', async () => {
    const sampleFile = path.join(tempUserDataDir, 'note.md')
    await fsPromises.writeFile(sampleFile, '# Hello\n<script>alert(1)</script>', 'utf8')

    const record: LanShareRecord = {
      id: 'share_test_1',
      title: 'Test',
      rootPath: tempUserDataDir,
      isFolder: false,
      files: [
        {
          id: 'file_1',
          name: 'note.md',
          relativePath: 'note.md',
          absolutePath: sampleFile,
          size: 36,
          isDirectory: false,
          extension: '.md',
          updatedAt: Date.now()
        }
      ],
      password: 'SecretPass12',
      port: 0,
      ip: '127.0.0.1',
      url: '',
      status: 'running',
      createdAt: Date.now(),
      updatedAt: Date.now()
    }

    const server = new LanShareServer(record, 'marknotepro')
    const port = await server.start(19527)
    try {
      const baseUrl = `http://127.0.0.1:${port}`
      const portalRes = await requestHttp(`${baseUrl}/`)
      expect(portalRes.headers['access-control-allow-origin']).toBeUndefined()
      expect(portalRes.body).toContain("cleanUrl.searchParams.delete('pwd')")

      const verifyOk = await requestHttp(`${baseUrl}/api/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'SecretPass12' })
      })
      const token = JSON.parse(verifyOk.body).token as string
      expect(token).toBeTruthy()

      const previewRes = await requestHttp(`${baseUrl}/api/preview/file_1?token=${token}`)
      expect(previewRes.status).toBe(200)
      expect(previewRes.headers['content-security-policy']).toContain("default-src 'none'")
      expect(previewRes.headers['x-content-type-options']).toBe('nosniff')
      expect(previewRes.body).not.toContain('<script>alert(1)</script>')

      // X-Forwarded-For spoofing must NOT bypass 5-attempt lockout on 127.0.0.1
      for (let i = 0; i < 4; i++) {
        const failRes = await requestHttp(`${baseUrl}/api/verify`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Forwarded-For': `10.0.0.${i + 1}`
          },
          body: JSON.stringify({ password: 'wrong' })
        })
        expect(failRes.status).toBe(401)
      }
      const lockedRes = await requestHttp(`${baseUrl}/api/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '10.0.0.99'
        },
        body: JSON.stringify({ password: 'wrong' })
      })
      expect(lockedRes.status).toBe(429)
    } finally {
      await server.stop()
    }
  })

  it('M-02 & Auto-Close: keeps passwords memory-only, enforces <=60m cap, updates duration, and auto-stops', async () => {
    const sharedFile = path.join(tempUserDataDir, 'shared.md')
    await fsPromises.writeFile(sharedFile, 'hello', 'utf8')

    expect(clampLanShareDuration(undefined)).toBe(60)
    expect(clampLanShareDuration(120)).toBe(60)
    expect(clampLanShareDuration(0)).toBe(1)
    expect(validateLanSharePassword('AbcDef1234')).toBeNull()
    expect(formatRemainingCountdown(Date.now() + 125_000, Date.now())).toBe('02:05')

    const manager1 = new LanShareManager('marknotepro')
    await manager1.init()

    const created = await manager1.createShare({
      title: 'MemOnly',
      rootPath: sharedFile,
      isFolder: false,
      filePaths: [sharedFile],
      password: 'MemPassword99',
      durationMinutes: 120 // clamped to max 60
    })

    expect(created.durationMinutes).toBe(60)
    expect(created.expiresAt).toBeGreaterThan(Date.now())
    expect(created.expiresAt! - Date.now()).toBeLessThanOrEqual(60 * 60 * 1000 + 2000)

    // Verify password is NEVER persisted to lan-shares.json
    const diskJson = JSON.parse(
      await fsPromises.readFile(path.join(tempUserDataDir, 'lan-shares.json'), 'utf8')
    ) as Array<Record<string, unknown>>
    expect(diskJson).toHaveLength(1)
    expect(diskJson[0].password).toBeUndefined()
    expect(diskJson[0].durationMinutes).toBe(60)

    const updated = await manager1.updateShareDuration(created.id, 15)
    expect(updated.durationMinutes).toBe(15)
    expect(updated.expiresAt! - Date.now()).toBeLessThanOrEqual(15 * 60 * 1000 + 2000)

    await manager1.cleanup()

    // Simulate app restart with a fresh manager loading persisted shares
    const manager2 = new LanShareManager('marknotepro')
    await manager2.init()
    const reloaded = manager2.getMyShares()
    expect(reloaded).toHaveLength(1)
    expect(reloaded[0].password).toBe('')
    expect(reloaded[0].status).toBe('stopped')
    expect(reloaded[0].requiresPasswordSetup).toBe(true)

    await expect(manager2.resumeShare(reloaded[0].id)).rejects.toThrow()

    // Now test auto-close timer using fake timers on resume
    vi.useFakeTimers()
    const resumed = await manager2.resumeShare(reloaded[0].id, {
      password: 'NewRestartPwd1',
      durationMinutes: 2
    })
    expect(resumed.status).toBe('running')
    expect(resumed.password).toBe('NewRestartPwd1')
    expect(resumed.requiresPasswordSetup).toBe(false)
    expect(resumed.durationMinutes).toBe(2)

    await vi.advanceTimersByTimeAsync(2 * 60 * 1000 + 100)
    const afterExpiry = manager2.getMyShares()
    expect(afterExpiry[0].status).toBe('stopped')
    expect(afterExpiry[0].expiresAt).toBe(0)

    await manager2.cleanup()
  })

  it('M-07: enforces 500MB share cap, /api/files size cap, download byte cap, and streaming /api/download-all ZIP', async () => {
    const manager = new LanShareManager('marknotepro')
    await manager.init()

    // 1. Reject creating a share larger than 500MB (sparse file via truncate)
    const hugeFile = path.join(tempUserDataDir, 'oversize.bin')
    await fsPromises.writeFile(hugeFile, '')
    await fsPromises.truncate(hugeFile, MAX_LAN_SHARE_TOTAL_BYTES + 1)

    await expect(
      manager.createShare({
        title: 'TooBig',
        rootPath: hugeFile,
        isFolder: false,
        filePaths: [hugeFile],
        password: 'ValidPass123'
      })
    ).rejects.toThrow(/500MB|500 MB/)

    // 2. Mock server: /api/files exceeds 5MB limit
    const bigListServer = http.createServer((req, res) => {
      if (req.url?.startsWith('/api/files')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        const chunk = Buffer.alloc(1024 * 1024, 0x61) // 1MB 'a'
        for (let i = 0; i < 6; i++) {
          if (res.destroyed) break
          res.write(chunk)
        }
        res.end()
        return
      }
      if (req.url?.startsWith('/api/download/oversize_stream')) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        // Send chunked > maxBytes without Content-Length
        res.write(Buffer.alloc(700, 0x42))
        res.write(Buffer.alloc(700, 0x43))
        res.end()
        return
      }
      if (req.url?.startsWith('/api/download/oversize_header')) {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': '2048'
        })
        res.end(Buffer.alloc(2048, 0x44))
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise<void>((resolve) => bigListServer.listen(0, '127.0.0.1', resolve))
    const mockAddr = bigListServer.address() as { port: number }
    const mockBaseUrl = `http://127.0.0.1:${mockAddr.port}`

    try {
      expect(MAX_LAN_SHARE_FILES_LIST_BYTES).toBe(5 * 1024 * 1024)
      await expect(manager.fetchRemoteFiles(mockBaseUrl)).rejects.toThrow()

      const destDir = path.join(tempUserDataDir, 'downloads')
      const outHeader = path.join(destDir, 'header.bin')
      await expect(
        manager.downloadRemoteFile(mockBaseUrl, 'oversize_header', outHeader, undefined, undefined, 1024)
      ).rejects.toThrow(/500MB|500 MB|limit|上限/)
      expect(fs.existsSync(outHeader)).toBe(false)

      const outStream = path.join(destDir, 'stream.bin')
      await expect(
        manager.downloadRemoteFile(mockBaseUrl, 'oversize_stream', outStream, undefined, undefined, 1024)
      ).rejects.toThrow(/500MB|500 MB|limit|上限/)
      expect(fs.existsSync(outStream)).toBe(false)
      if (fs.existsSync(destDir)) {
        const leftovers = fs.readdirSync(destDir)
        expect(leftovers.filter((n) => n.includes('.part'))).toHaveLength(0)
      }
    } finally {
      bigListServer.close()
    }

    // 3. Real LanShareServer streaming /api/download-all produces valid extractable PKZip
    const f1 = path.join(tempUserDataDir, 'hello.txt')
    const f2Dir = path.join(tempUserDataDir, 'nested')
    await fsPromises.mkdir(f2Dir, { recursive: true })
    const f2 = path.join(f2Dir, '中文笔记.md')
    const f3 = path.join(f2Dir, 'empty.md')
    const fBigMd = path.join(tempUserDataDir, 'huge-preview.md')
    await fsPromises.writeFile(f1, 'Hello streaming zip world!'.repeat(200), 'utf8')
    await fsPromises.writeFile(f2, '# 标题\n内容测试 123', 'utf8')
    await fsPromises.writeFile(f3, '', 'utf8')
    await fsPromises.writeFile(fBigMd, '')
    await fsPromises.truncate(fBigMd, MAX_LAN_SHARE_PREVIEW_BYTES + 1)

    const zipRecord: LanShareRecord = {
      id: 'share_zip_test',
      title: 'ZipStreamTest',
      rootPath: tempUserDataDir,
      isFolder: true,
      files: [
        {
          id: 'f_1',
          name: 'hello.txt',
          relativePath: 'hello.txt',
          absolutePath: f1,
          size: fs.statSync(f1).size,
          isDirectory: false,
          extension: '.txt',
          updatedAt: Date.now()
        },
        {
          id: 'f_2',
          name: '中文笔记.md',
          relativePath: 'nested/中文笔记.md',
          absolutePath: f2,
          size: fs.statSync(f2).size,
          isDirectory: false,
          extension: '.md',
          updatedAt: Date.now()
        },
        {
          id: 'f_3',
          name: 'empty.md',
          relativePath: 'nested/empty.md',
          absolutePath: f3,
          size: 0,
          isDirectory: false,
          extension: '.md',
          updatedAt: Date.now()
        },
        {
          id: 'f_big_md',
          name: 'huge-preview.md',
          relativePath: 'huge-preview.md',
          absolutePath: fBigMd,
          size: MAX_LAN_SHARE_PREVIEW_BYTES + 1,
          isDirectory: false,
          extension: '.md',
          updatedAt: Date.now()
        }
      ],
      password: '',
      port: 0,
      ip: '127.0.0.1',
      url: '',
      status: 'running',
      createdAt: Date.now(),
      updatedAt: Date.now()
    }

    const server = new LanShareServer(zipRecord, 'marknotepro')
    const port = await server.start(19538)
    try {
      // Files > 100KB must not show preview button in portal HTML and /api/preview returns 413
      const portalRes = await requestHttp(`http://127.0.0.1:${port}/`)
      expect(portalRes.status).toBe(200)
      expect(portalRes.body).toContain('/api/preview/f_2')
      expect(portalRes.body).not.toContain('/api/preview/f_big_md')

      const bigPreviewRes = await requestHttp(`http://127.0.0.1:${port}/api/preview/f_big_md`)
      expect(bigPreviewRes.status).toBe(413)
      expect(bigPreviewRes.body).toContain('100KB')
    } finally {
      await server.stop()
    }

    // Now test streaming /api/download-all with normal non-sparse files
    const zipOnlyRecord: LanShareRecord = {
      ...zipRecord,
      files: zipRecord.files.filter((f) => f.id !== 'f_big_md')
    }
    const zipServer = new LanShareServer(zipOnlyRecord, 'marknotepro')
    const zipPort = await zipServer.start(19539)
    try {
      const zipBuf = await new Promise<Buffer>((resolve, reject) => {
        http
          .get(`http://127.0.0.1:${zipPort}/api/download-all`, (res) => {
            expect(res.statusCode).toBe(200)
            expect(res.headers['content-type']).toBe('application/zip')
            const chunks: Buffer[] = []
            res.on('data', (c: Buffer) => chunks.push(c))
            res.on('end', () => resolve(Buffer.concat(chunks)))
          })
          .on('error', reject)
      })

      const zipPath = path.join(tempUserDataDir, 'out.zip')
      await fsPromises.writeFile(zipPath, zipBuf)

      // Verify EOCD signature & parse using unzip -p / python zipfile via child_process
      const { execFileSync } = await import('child_process')
      const outJson = execFileSync(
        'python3',
        [
          '-c',
          `import zipfile, json, sys
with zipfile.ZipFile(sys.argv[1], 'r') as z:
  assert z.testzip() is None
  print(json.dumps({name: z.read(name).decode('utf-8') for name in z.namelist()}))`,
          zipPath
        ],
        { encoding: 'utf8' }
      )
      const extracted = JSON.parse(outJson) as Record<string, string>
      expect(extracted['hello.txt']).toBe('Hello streaming zip world!'.repeat(200))
      expect(extracted['nested/中文笔记.md']).toBe('# 标题\n内容测试 123')
      expect(extracted['nested/empty.md']).toBe('')

      // End-to-end downloadRemoteFilesBatch with size + X-Content-Sha256 trailer verification
      const e2eDestDir = path.join(tempUserDataDir, 'e2e-downloads')
      const batchResult = await manager.downloadRemoteFilesBatch({
        remoteUrl: `http://127.0.0.1:${zipPort}`,
        targetDir: e2eDestDir,
        conflictStrategy: 'rename',
        files: [
          {
            id: 'f_1',
            name: 'hello.txt',
            relativePath: 'hello.txt',
            size: fs.statSync(f1).size
          },
          {
            id: 'f_3',
            name: 'empty.md',
            relativePath: 'nested/empty.md',
            size: 0
          }
        ]
      })
      expect(batchResult.downloadedCount).toBe(2)
      expect(await fsPromises.readFile(path.join(e2eDestDir, 'hello.txt'), 'utf8')).toBe(
        'Hello streaming zip world!'.repeat(200)
      )
      expect(await fsPromises.readFile(path.join(e2eDestDir, 'nested/empty.md'), 'utf8')).toBe('')
    } finally {
      await zipServer.stop()
      await manager.cleanup()
    }
  })

  it('Download Integrity: passes declared batch size guard and rejects truncated or tampered downloads', async () => {
    const manager = new LanShareManager('marknotepro')
    await manager.init()

    // 1. Declared batch total > 500MB is rejected before any HTTP call
    await expect(
      manager.downloadRemoteFilesBatch({
        remoteUrl: 'http://127.0.0.1:1',
        targetDir: path.join(tempUserDataDir, 'batch-oversize'),
        conflictStrategy: 'rename',
        files: [
          { id: 'f_a', name: 'a.bin', relativePath: 'a.bin', size: 300 * 1024 * 1024 },
          { id: 'f_b', name: 'b.bin', relativePath: 'b.bin', size: 250 * 1024 * 1024 }
        ]
      })
    ).rejects.toThrow(/500MB|500 MB/)

    const mockServer = http.createServer((req, res) => {
      if (req.url?.startsWith('/api/download/truncated_size')) {
        // Claims 100 bytes but closes socket after sending only 20 bytes
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': '100'
        })
        res.write(Buffer.alloc(20, 0x41))
        res.socket?.destroy()
        return
      }
      if (req.url?.startsWith('/api/download/wrong_expected')) {
        // Valid HTTP 200 of 16 bytes, but frontend expectedSize is 32
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': '16'
        })
        res.end(Buffer.alloc(16, 0x42))
        return
      }
      if (req.url?.startsWith('/api/download/bad_sha_trailer')) {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'X-Expected-Size': '12',
          Trailer: 'X-Content-Sha256'
        })
        res.write(Buffer.from('hello-world!', 'utf8'))
        res.addTrailers({ 'X-Content-Sha256': '0'.repeat(64) })
        res.end()
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve))
    const addr = mockServer.address() as { port: number }
    const baseUrl = `http://127.0.0.1:${addr.port}`
    const outDir = path.join(tempUserDataDir, 'integrity-out')

    try {
      await expect(
        manager.downloadRemoteFile(baseUrl, 'truncated_size', path.join(outDir, 't.bin'))
      ).rejects.toThrow()
      expect(fs.existsSync(path.join(outDir, 't.bin'))).toBe(false)

      await expect(
        manager.downloadRemoteFile(
          baseUrl,
          'wrong_expected',
          path.join(outDir, 'w.bin'),
          undefined,
          undefined,
          MAX_LAN_SHARE_TOTAL_BYTES,
          32
        )
      ).rejects.toThrow(/完整性|integrity/i)
      expect(fs.existsSync(path.join(outDir, 'w.bin'))).toBe(false)

      await expect(
        manager.downloadRemoteFile(
          baseUrl,
          'bad_sha_trailer',
          path.join(outDir, 's.bin'),
          undefined,
          undefined,
          MAX_LAN_SHARE_TOTAL_BYTES,
          12
        )
      ).rejects.toThrow(/完整性|integrity/i)
      expect(fs.existsSync(path.join(outDir, 's.bin'))).toBe(false)

      if (fs.existsSync(outDir)) {
        expect(fs.readdirSync(outDir).filter((n) => n.includes('.part'))).toHaveLength(0)
      }
    } finally {
      mockServer.close()
      await manager.cleanup()
    }
  })
})
