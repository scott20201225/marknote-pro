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
import { IpLockManager, LanShareServer } from '../../../src/main/lanShare/lanShareServer'
import { LanShareManager } from '../../../src/main/lanShare/lanShareManager'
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
})
