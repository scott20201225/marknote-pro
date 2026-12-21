// @vitest-environment node
import http from 'http'
import fsPromises from 'fs/promises'
import os from 'os'
import path from 'path'
import vm from 'vm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let tempUserDataDir = ''

vi.mock('electron', () => ({
  app: {
    getPath: () => tempUserDataDir,
    getVersion: () => '1.4.4'
  }
}))

import {
  LAN_SHARE_SEGMENTED_THRESHOLD_BYTES,
  splitMarkdownIntoSafeChunks
} from '../../../src/main/lanShare/previewSanitizer'
import { IpLockManager, LanShareServer } from '../../../src/main/lanShare/lanShareServer'
import type { LanShareRecord } from '../../../src/shared/types/lanShare'

function requestHttp(url: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'GET' }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        resolve({
          status: res.statusCode || 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8')
        })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

describe('LanShare Segmented Markdown Preview (>= 10KB)', () => {
  beforeEach(async () => {
    tempUserDataDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lanshare-seg-'))
    IpLockManager.reset()
  })

  afterEach(async () => {
    if (tempUserDataDir) {
      await fsPromises.rm(tempUserDataDir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('splits >= 10KB markdown safely without cutting inside fenced code blocks or tables', () => {
    const block = [
      '## Section Title',
      '',
      'Some explanatory markdown paragraph with `inline code` and details.',
      '',
      '```sql',
      'SELECT * FROM orders',
      'WHERE status = "paid";',
      '```',
      '',
      '| Col A | Col B |',
      '| --- | --- |',
      '| row 1 | val 1 |',
      '| row 2 | val 2 |',
      ''
    ].join('\n')

    const largeMd = block.repeat(60) // > 12KB
    expect(Buffer.byteLength(largeMd, 'utf8')).toBeGreaterThan(LAN_SHARE_SEGMENTED_THRESHOLD_BYTES)

    const chunks = splitMarkdownIntoSafeChunks(largeMd, 4 * 1024)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) {
      const fenceCount = (chunk.match(/^```/gm) || []).length
      expect(fenceCount % 2).toBe(0)
    }
  })

  it('serves initial chunk + nonced CSP + safe fragments on >= 10KB markdown files', async () => {
    const section = (i: number) =>
      `## Chapter ${i}\n\nParagraph ${i} <script>alert(${i})</script> and normal content for segmentation testing.\n\n\`\`\`js\nconsole.log(${i})\n\`\`\`\n\n`
      const bigMd = Array.from({ length: 180 }, (_, i) => section(i + 1)).join('') // ~24KB
    const midMd = Array.from({ length: 90 }, (_, i) => section(i + 1)).join('') // ~11-12KB (just above 10KB threshold)
    expect(Buffer.byteLength(bigMd, 'utf8')).toBeGreaterThan(LAN_SHARE_SEGMENTED_THRESHOLD_BYTES)
    expect(Buffer.byteLength(midMd, 'utf8')).toBeGreaterThan(LAN_SHARE_SEGMENTED_THRESHOLD_BYTES)

    const smallMd = '# Small Note\n\nJust a short note under 10KB.'
    const bigFile = path.join(tempUserDataDir, 'big.md')
    const midFile = path.join(tempUserDataDir, 'mid.md')
    const smallFile = path.join(tempUserDataDir, 'small.md')
    await fsPromises.writeFile(bigFile, bigMd, 'utf8')
    await fsPromises.writeFile(midFile, midMd, 'utf8')
    await fsPromises.writeFile(smallFile, smallMd, 'utf8')

    const record: LanShareRecord = {
      id: 'share_seg_1',
      title: 'Segmented',
      rootPath: tempUserDataDir,
      isSingleFile: false,
      files: [
        { id: 'f_big', name: 'big.md', relativePath: 'big.md', absolutePath: bigFile, size: Buffer.byteLength(bigMd), extension: '.md' },
        { id: 'f_mid', name: 'mid.md', relativePath: 'mid.md', absolutePath: midFile, size: Buffer.byteLength(midMd), extension: '.md' },
        { id: 'f_small', name: 'small.md', relativePath: 'small.md', absolutePath: smallFile, size: Buffer.byteLength(smallMd), extension: '.md' }
      ],
      totalSize: Buffer.byteLength(bigMd) + Buffer.byteLength(midMd) + Buffer.byteLength(smallMd),
      status: 'running',
      port: 0,
      createdAt: Date.now()
    }

    const server = new LanShareServer(record, 'marktextpro')
    const port = await server.start(19560)
    try {
      const smallRes = await requestHttp(`http://127.0.0.1:${port}/api/preview/f_small`)
      expect(smallRes.status).toBe(200)
      expect(smallRes.body).not.toContain('id="segment-bar"')
      expect(smallRes.headers['content-security-policy']).toContain("default-src 'none'")

      const midRes = await requestHttp(`http://127.0.0.1:${port}/api/preview/f_mid`)
      expect(midRes.status).toBe(200)
      expect(midRes.body).toContain('id="segment-bar"')

      const firstRes = await requestHttp(`http://127.0.0.1:${port}/api/preview/f_big`)
      expect(firstRes.status).toBe(200)
      expect(firstRes.headers['content-security-policy']).toContain("default-src 'none'")
      expect(firstRes.headers['content-security-policy']).toMatch(/script-src 'nonce-[A-Za-z0-9+/=]+'/)
      expect(firstRes.headers['x-content-type-options']).toBe('nosniff')
      expect(firstRes.body).toContain('id="segment-bar"')
      expect(firstRes.body).toContain('runDehydratePass')
      expect(firstRes.body).toContain('hydrateChunkEl')
      expect(firstRes.body).toContain('loadRemainingSyncForPrint')
      expect(firstRes.body).toContain('releaseFindLock')
      expect(firstRes.body).toContain('selectionchange')
      expect(firstRes.body).toContain('MAX_COPY_CHARS = 50000')
      const scriptMatch = firstRes.body.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)
      expect(scriptMatch).toBeTruthy()
      expect(() => new vm.Script(scriptMatch![1]!)).not.toThrow()
      expect(firstRes.body).toContain('Chapter 1')
      expect(firstRes.body).not.toContain('Chapter 180')
      expect(firstRes.body).not.toContain('<script>alert(')

      const fragRes = await requestHttp(`http://127.0.0.1:${port}/api/preview/f_big?format=fragment&chunk=2`)
      expect(fragRes.status).toBe(200)
      expect(fragRes.headers['content-security-policy']).toContain("default-src 'none'")
      expect(fragRes.body).toContain('class="article-chunk" data-chunk="2"')
      expect(fragRes.body).not.toContain('<script>alert(')

      const allFragRes = await requestHttp(`http://127.0.0.1:${port}/api/preview/f_big?format=fragment&from=2&to=all`)
      expect(allFragRes.status).toBe(200)
      expect(allFragRes.body).toContain('Chapter 180')
      expect(allFragRes.body).not.toContain('<script>alert(')

      const printAllRes = await requestHttp(`http://127.0.0.1:${port}/api/preview/f_big?view=all&print=1`)
      expect(printAllRes.status).toBe(200)
      expect(printAllRes.body).toContain('Chapter 180')
      expect(printAllRes.body).toContain('window.print()')
      expect(printAllRes.headers['content-security-policy']).toMatch(/script-src 'nonce-[A-Za-z0-9+/=]+'/)
    } finally {
      await server.stop()
    }
  })

  it('resolves cross-chunk reference links via AST lexing and enforces byte budget in previewCache', async () => {
    const { renderSegmentedMarkdownChunks, LAN_SHARE_CHUNK_TARGET_BYTES } = await import(
      '../../../src/main/lanShare/previewSanitizer'
    )
    const { LanShareServer, MAX_PREVIEW_CACHE_BYTES } = await import(
      '../../../src/main/lanShare/lanShareServer'
    )

    const refDoc = [
      'Here is [Cross Chunk Guide][shared_doc] and ![Img][shared_img].',
      '',
      ...Array.from({ length: 220 }, (_, i) => `## Sec ${i}\n\nLong paragraph ${i} with enough padding to cross 5KB chunks cleanly.`),
      '',
      '[shared_doc]: https://example.com/cross-chunk',
      '[shared_img]: https://example.com/pic.png'
    ].join('\n\n')

    const htmlChunks = renderSegmentedMarkdownChunks(refDoc, LAN_SHARE_CHUNK_TARGET_BYTES)
    expect(htmlChunks.length).toBeGreaterThan(2)
    expect(htmlChunks[0]).toContain('href="https://example.com/cross-chunk"')
    expect(htmlChunks[0]).toContain('src="https://example.com/pic.png"')

    const srv = new LanShareServer({} as any, 'marktextpro') as any
    expect(MAX_PREVIEW_CACHE_BYTES).toBe(50 * 1024 * 1024)
    const bigHtml = 'x'.repeat(20 * 1024 * 1024)
    srv.setPreviewCacheEntry('k1', [bigHtml])
    srv.setPreviewCacheEntry('k2', [bigHtml])
    srv.setPreviewCacheEntry('k3', [bigHtml])
    expect(srv.previewCacheBytes).toBeLessThanOrEqual(MAX_PREVIEW_CACHE_BYTES)
    expect(srv.previewCache.has('k1')).toBe(false)
    expect(srv.previewCache.has('k2')).toBe(true)
    expect(srv.previewCache.has('k3')).toBe(true)
    await srv.stop()
    expect(srv.previewCache.size).toBe(0)
    expect(srv.previewCacheBytes).toBe(0)
  })
})
