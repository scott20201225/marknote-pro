import http from 'http'
import type { Socket } from 'net'
import fs from 'fs'
import fsPromises from 'fs/promises'
import path from 'path'
import crypto from 'crypto'
import type { LanShareRecord, LanShareFileItem } from '../../shared/types/lanShare'
import { streamZipToResponse } from './zipUtil'
import { getTranslation, SUPPORTED_LANGUAGES } from 'common/i18n'
import { getCurrentLanguage } from '../i18n'
import {
  escapeHtml,
  LAN_SHARE_CHUNK_TARGET_BYTES,
  renderSafeMarkdownHtml,
  renderSegmentedMarkdownChunks
} from './previewSanitizer'

interface IpLockRecord {
  failedAttempts: number
  lockedUntil: number // timestamp ms
  lastAttemptAt: number // timestamp ms
}

const MAX_IP_ATTEMPTS_ENTRIES = 2000
const IP_ATTEMPT_IDLE_TTL_MS = 30 * 60 * 1000
const TOKEN_TTL_MS = 2 * 60 * 60 * 1000
const MAX_VALID_TOKENS = 500
export const MAX_LAN_SHARE_SERVER_TOTAL_BYTES = 500 * 1024 * 1024
export const MAX_LAN_SHARE_PREVIEW_BYTES = 20 * 1024 * 1024
export const MAX_CONCURRENT_ZIP_DOWNLOADS = 2
export const MAX_PREVIEW_CACHE_ENTRIES = 20
export const MAX_PREVIEW_CACHE_BYTES = 50 * 1024 * 1024

/**
 * 局域网 IP 防暴力破解锁定管理器
 * 规则：同一个 IP 连续密码输入错误 5 次，该 IP 被锁定 30 分钟，不允许访问和下载分享。
 */
export class IpLockManager {
  private static attempts: Map<string, IpLockRecord> = new Map()
  private static cleanupTimer: ReturnType<typeof setInterval> | null = null

  private static ensureCleanupTimer(): void {
    if (this.cleanupTimer) return
    this.cleanupTimer = setInterval(() => {
      this.cleanupExpired()
    }, 5 * 60 * 1000)
    this.cleanupTimer.unref?.()
  }

  public static cleanupExpired(now = Date.now()): void {
    for (const [ip, record] of this.attempts.entries()) {
      if (record.lockedUntil > 0 && record.lockedUntil <= now) {
        this.attempts.delete(ip)
      } else if (record.lockedUntil === 0 && now - record.lastAttemptAt > IP_ATTEMPT_IDLE_TTL_MS) {
        this.attempts.delete(ip)
      }
    }
    if (this.attempts.size > MAX_IP_ATTEMPTS_ENTRIES) {
      const sorted = Array.from(this.attempts.entries()).sort(
        (a, b) => a[1].lastAttemptAt - b[1].lastAttemptAt
      )
      const excess = this.attempts.size - MAX_IP_ATTEMPTS_ENTRIES
      for (let i = 0; i < excess; i++) {
        this.attempts.delete(sorted[i][0])
      }
    }
  }

  public static reset(): void {
    this.attempts.clear()
  }

  public static normalizeIp(rawIp?: string): string {
    if (!rawIp) return '127.0.0.1'
    let ip = rawIp.trim()
    if (ip.startsWith('::ffff:')) {
      ip = ip.substring(7)
    }
    return ip
  }

  public static checkLock(ip: string): { locked: boolean; remainingMinutes: number } {
    const record = this.attempts.get(ip)
    if (!record) return { locked: false, remainingMinutes: 0 }
    const now = Date.now()
    if (record.lockedUntil > now) {
      const remainingMinutes = Math.ceil((record.lockedUntil - now) / 60000)
      return { locked: true, remainingMinutes }
    }
    if (record.lockedUntil > 0 && record.lockedUntil <= now) {
      this.attempts.delete(ip)
    }
    return { locked: false, remainingMinutes: 0 }
  }

  public static recordFailure(ip: string): { locked: boolean; remainingAttempts: number; remainingMinutes: number } {
    this.ensureCleanupTimer()
    const now = Date.now()
    this.cleanupExpired(now)
    let record = this.attempts.get(ip)
    if (!record) {
      if (this.attempts.size >= MAX_IP_ATTEMPTS_ENTRIES) {
        const oldestKey = this.attempts.keys().next().value
        if (oldestKey) this.attempts.delete(oldestKey)
      }
      record = { failedAttempts: 0, lockedUntil: 0, lastAttemptAt: now }
      this.attempts.set(ip, record)
    }
    record.lastAttemptAt = now
    record.failedAttempts += 1
    if (record.failedAttempts >= 5) {
      record.lockedUntil = now + 30 * 60 * 1000 // 锁定 30 分钟
      return { locked: true, remainingAttempts: 0, remainingMinutes: 30 }
    }
    return { locked: false, remainingAttempts: 5 - record.failedAttempts, remainingMinutes: 0 }
  }

  public static recordSuccess(ip: string): void {
    this.attempts.delete(ip)
  }
}

export class LanShareServer {
  public share: LanShareRecord
  private readonly appType: 'marknotepro' | 'marktextpro'
  private server: http.Server | null = null
  private openSockets: Set<Socket> = new Set()
  private validTokens: Map<string, number> = new Map()
  private serverSecret: string = crypto.randomBytes(32).toString('hex')
  private activeZipStreams = 0
  private previewCache: Map<
    string,
    { htmlChunks: string[]; byteSize: number }
  > = new Map()
  private previewCacheBytes = 0

  constructor(share: LanShareRecord, appType: 'marknotepro' | 'marktextpro' = 'marknotepro') {
    this.share = share
    this.appType = appType
  }

  private setPreviewCacheEntry(cacheKey: string, htmlChunks: string[]): { htmlChunks: string[]; byteSize: number } {
    const existing = this.previewCache.get(cacheKey)
    if (existing) {
      this.previewCacheBytes = Math.max(0, this.previewCacheBytes - existing.byteSize)
      this.previewCache.delete(cacheKey)
    }
    let byteSize = 0
    for (const part of htmlChunks) {
      byteSize += Buffer.byteLength(part, 'utf8')
    }
    while (
      this.previewCache.size > 0 &&
      (this.previewCache.size >= MAX_PREVIEW_CACHE_ENTRIES ||
        this.previewCacheBytes + byteSize > MAX_PREVIEW_CACHE_BYTES)
    ) {
      const oldestKey = this.previewCache.keys().next().value
      if (!oldestKey) break
      const oldest = this.previewCache.get(oldestKey)
      this.previewCache.delete(oldestKey)
      if (oldest) {
        this.previewCacheBytes = Math.max(0, this.previewCacheBytes - oldest.byteSize)
      }
    }
    const entry = { htmlChunks, byteSize }
    if (byteSize <= MAX_PREVIEW_CACHE_BYTES) {
      this.previewCache.set(cacheKey, entry)
      this.previewCacheBytes += byteSize
    }
    return entry
  }

  private get brandName(): string {
    return this.appType === 'marktextpro' ? 'MarkTextPro' : 'MarkNotePro'
  }

  private resolveRequestLanguage(req?: http.IncomingMessage): string {
    const header = String(req?.headers['accept-language'] || '').trim()
    if (header) {
      const candidates = header
        .split(',')
        .map((part) => part.split(';')[0]?.trim())
        .filter((tag): tag is string => !!tag)
      for (const rawTag of candidates) {
        const lower = rawTag.toLowerCase()
        const exact = SUPPORTED_LANGUAGES.find((l) => l.toLowerCase() === lower)
        if (exact) return exact
        if (lower.startsWith('zh-tw') || lower.startsWith('zh-hk') || lower.startsWith('zh-mo') || lower.startsWith('zh-hant')) {
          return 'zh-TW'
        }
        if (lower.startsWith('zh')) {
          return 'zh-CN'
        }
        const base = lower.split('-')[0]
        const baseMatch = SUPPORTED_LANGUAGES.find((l) => l.toLowerCase() === base)
        if (baseMatch) return baseMatch
      }
    }
    return getCurrentLanguage()
  }

  private tr(lang: string, key: string, params: Record<string, string | number> = {}): string {
    return getTranslation(key, lang, params)
  }

  public async start(preferredPort: number = 9527): Promise<number> {
    const port = await this.findAvailablePort(preferredPort)
    this.share.port = port

    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        this.handleRequest(req, res).catch((err) => {
          console.error('[LanShareServer] Request error:', err)
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ error: 'Internal Server Error' }))
          }
        })
      })

      this.server.on('connection', (socket) => {
        this.openSockets.add(socket)
        socket.once('close', () => {
          this.openSockets.delete(socket)
        })
      })

      this.server.on('error', (err) => {
        reject(err)
      })

      this.server.listen(port, '0.0.0.0', () => {
        const addr = this.server?.address()
        const boundPort = typeof addr === 'object' && addr ? addr.port : port
        this.share.port = boundPort
        this.share.status = 'running'
        resolve(boundPort)
      })
    })
  }

  public async stop(): Promise<void> {
    return new Promise((resolve) => {
      this.validTokens.clear()
      this.previewCache.clear()
      this.previewCacheBytes = 0
      if (!this.server) {
        this.share.status = 'stopped'
        resolve()
        return
      }

      const s = this.server
      this.server = null
      this.share.status = 'stopped'

      // 1. Force close idle & keep-alive connections in Node 18+
      if (typeof (s as any).closeAllConnections === 'function') {
        try {
          (s as any).closeAllConnections()
        } catch {}
      }

      // 2. Destroy all active browser sockets to immediately release keep-alive
      for (const socket of this.openSockets) {
        try {
          socket.destroy()
        } catch {}
      }
      this.openSockets.clear()

      let resolved = false
      const done = () => {
        if (!resolved) {
          resolved = true
          resolve()
        }
      }

      try {
        s.close(() => {
          done()
        })
      } catch {
        done()
      }

      // 3. Fallback safety timer so pause never hangs
      setTimeout(done, 300)
    })
  }

  private async findAvailablePort(startPort: number): Promise<number> {
    for (let p = startPort; p < startPort + 50; p++) {
      const isAvailable = await new Promise<boolean>((resolve) => {
        const testServer = http.createServer()
        testServer.once('error', () => resolve(false))
        testServer.once('listening', () => {
          testServer.close(() => resolve(true))
        })
        testServer.listen(p, '0.0.0.0')
      })
      if (isAvailable) return p
    }
    return startPort
  }

  private verifyPassword(input: string): boolean {
    if (!this.share.password) return true
    if (typeof input !== 'string' || !input) return false
    const expectedDigest = crypto.createHash('sha256').update(this.share.password).digest()
    const inputDigest = crypto.createHash('sha256').update(input).digest()
    return crypto.timingSafeEqual(expectedDigest, inputDigest)
  }

  private pruneTokens(now = Date.now()): void {
    for (const [token, expiresAt] of this.validTokens.entries()) {
      if (expiresAt <= now) {
        this.validTokens.delete(token)
      }
    }
    while (this.validTokens.size > MAX_VALID_TOKENS) {
      const oldest = this.validTokens.keys().next().value
      if (!oldest) break
      this.validTokens.delete(oldest)
    }
  }

  private issueToken(): string {
    const now = Date.now()
    this.pruneTokens(now)
    const token = crypto
      .createHmac('sha256', this.serverSecret)
      .update(`${now}-${crypto.randomBytes(24).toString('hex')}`)
      .digest('hex')
    this.validTokens.set(token, now + TOKEN_TTL_MS)
    return token
  }

  private isValidToken(token: string | null | undefined): boolean {
    if (!token) return false
    const expiresAt = this.validTokens.get(token)
    if (!expiresAt) return false
    if (expiresAt <= Date.now()) {
      this.validTokens.delete(token)
      return false
    }
    return true
  }

  private isAuthenticated(req: http.IncomingMessage, url: URL): boolean {
    if (!this.share.password) return true

    // Check token query parameter or header
    const token = url.searchParams.get('token') || (req.headers['x-share-token'] as string)
    if (this.isValidToken(token)) {
      return true
    }

    // Check Authorization header for Basic auth or password
    const auth = req.headers['authorization']
    if (auth && auth.startsWith('Bearer ')) {
      const bToken = auth.slice(7)
      if (this.isValidToken(bToken)) return true
    }

    // Check cookie
    const cookie = req.headers['cookie']
    if (cookie) {
      const match = cookie.match(/share_token=([a-zA-Z0-9_-]+)/)
      if (match && this.isValidToken(match[1])) {
        return true
      }
    }

    return false
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    const host = req.headers.host || `localhost:${this.share.port}`
    const parsedUrl = new URL(req.url || '/', `http://${host}`)
    const pathname = decodeURIComponent(parsedUrl.pathname)

    const lang = this.resolveRequestLanguage(req)

    // Client IP extraction & lockout check (连续密码错误5次锁定30分钟)
    const clientIp = IpLockManager.normalizeIp(req.socket.remoteAddress)
    const lockStatus = IpLockManager.checkLock(clientIp)
    if (lockStatus.locked) {
      if (
        req.headers.accept &&
        req.headers.accept.includes('text/html') &&
        !pathname.startsWith('/api/')
      ) {
        res.writeHead(429, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(this.renderLockedHtml(lockStatus.remainingMinutes, lang))
      } else {
        res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(
          JSON.stringify({
            success: false,
            error: this.tr(lang, 'lanShare.errIpLockedRemaining', {
              minutes: lockStatus.remainingMinutes
            }),
            locked: true,
            remainingMinutes: lockStatus.remainingMinutes
          })
        )
      }
      return
    }

    // 1. API: Info
    if (pathname === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(
        JSON.stringify({
          id: this.share.id,
          title: this.share.title || '',
          fileCount: this.share.files.length,
          hasPassword: !!this.share.password,
          createdAt: this.share.createdAt
        })
      )
      return
    }

    // 2. API: Verify Password
    if (pathname === '/api/verify' && req.method === 'POST') {
      const body = await this.readRequestBody(req)
      let password = ''
      try {
        const json = JSON.parse(body)
        password = (json.password || '').trim()
      } catch {
        password = (body || '').trim()
      }

      if (this.verifyPassword(password)) {
        IpLockManager.recordSuccess(clientIp)
        const token = this.issueToken()

        res.setHeader('Set-Cookie', `share_token=${token}; Path=/; HttpOnly; SameSite=Lax`)
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ success: true, token }))
      } else {
        const failResult = IpLockManager.recordFailure(clientIp)
        if (failResult.locked) {
          res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(
            JSON.stringify({
              success: false,
              error: this.tr(lang, 'lanShare.errIpLocked30Min'),
              locked: true,
              remainingMinutes: failResult.remainingMinutes
            })
          )
        } else {
          res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(
            JSON.stringify({
              success: false,
              error: this.tr(lang, 'lanShare.errWrongPasswordAttempts', {
                attempts: failResult.remainingAttempts
              }),
              remainingAttempts: failResult.remainingAttempts
            })
          )
        }
      }
      return
    }

    // Check authentication for protected resources
    const isAuthed = this.isAuthenticated(req, parsedUrl)

    // 3. API: List Files
    if (pathname === '/api/files') {
      if (!isAuthed) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: this.tr(lang, 'lanShare.errPasswordRequired') }))
        return
      }

      const files = this.share.files.map((f) => ({
        id: f.id,
        name: f.name,
        relativePath: f.relativePath,
        size: f.size,
        extension: f.extension,
        updatedAt: f.updatedAt,
        isMarkdown: ['.md', '.markdown'].includes(f.extension.toLowerCase())
      }))

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(
        JSON.stringify({
          title: this.share.title,
          isFolder: !!this.share.isFolder,
          rootFolderName:
            this.share.isFolder && this.share.rootPath ? path.basename(this.share.rootPath) : '',
          files
        })
      )
      return
    }

    // 4. API: Download single file (只允许根据文件ID+密码/Token进行下载，严禁传入任何路径参数，防止路径遍历)
    if (pathname.startsWith('/api/download/')) {
      const fileId = pathname.replace('/api/download/', '').trim()

      // 安全校验：fileId 仅允许字母、数字、下划线和短横线，严禁任何路径分隔符或点号
      if (!fileId || !/^[a-zA-Z0-9_-]+$/.test(fileId)) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: this.tr(lang, 'lanShare.errInvalidFileId') }))
        return
      }

      // 严格仅在当前分享白名单列表中匹配文件
      const file = this.share.files.find((f) => f.id === fileId)
      if (!file) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end(this.tr(lang, 'lanShare.errFileNotInShare'))
        return
      }

      // 密码与权限校验（支持在请求中直接传入 password 参数或使用已校验 token）
      let authed = false
      if (!this.share.password) {
        authed = true
      } else {
        const reqPassword =
          parsedUrl.searchParams.get('password') ||
          parsedUrl.searchParams.get('pwd') ||
          (req.headers['x-share-password'] as string)

        if (reqPassword) {
          if (this.verifyPassword(reqPassword)) {
            IpLockManager.recordSuccess(clientIp)
            authed = true
          } else {
            const failResult = IpLockManager.recordFailure(clientIp)
            if (failResult.locked) {
              res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' })
              res.end(
                JSON.stringify({
                  error: this.tr(lang, 'lanShare.errIpLocked30Min'),
                  locked: true,
                  remainingMinutes: failResult.remainingMinutes
                })
              )
            } else {
              res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' })
              res.end(
                JSON.stringify({
                  error: this.tr(lang, 'lanShare.errWrongPasswordAttempts', {
                    attempts: failResult.remainingAttempts
                  }),
                  remainingAttempts: failResult.remainingAttempts
                })
              )
            }
            return
          }
        } else if (this.isAuthenticated(req, parsedUrl)) {
          authed = true
        }
      }

      if (!authed) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: this.tr(lang, 'lanShare.errDownloadAuthRequired') }))
        return
      }

      try {
        const resolvedPath = path.resolve(file.absolutePath)
        const stat = await fsPromises.stat(resolvedPath)
        if (stat.size > MAX_LAN_SHARE_SERVER_TOTAL_BYTES) {
          res.writeHead(413, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end(this.tr(lang, 'lanShare.errTotalSizeExceedsLimit'))
          return
        }
        const encodedName = encodeURIComponent(file.name)
        const wantsChecksumTrailer = req.headers['x-checksum-trailer'] === '1'
        const readStream = fs.createReadStream(resolvedPath)

        readStream.on('error', (streamErr) => {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
            res.end(this.tr(lang, 'lanShare.errReadFileFailed', { error: String(streamErr) }))
          } else {
            res.destroy(streamErr)
          }
        })
        res.on('close', () => {
          readStream.destroy()
        })

        if (wantsChecksumTrailer) {
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'X-Expected-Size': String(stat.size),
            Trailer: 'X-Content-Sha256',
            'Content-Disposition': `attachment; filename="${encodedName}"; filename*=UTF-8''${encodedName}`
          })
          const hash = crypto.createHash('sha256')
          readStream.on('data', (chunk: Buffer | string) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
            hash.update(buf)
            if (!res.write(buf)) {
              readStream.pause()
            }
          })
          res.on('drain', () => {
            readStream.resume()
          })
          readStream.on('end', () => {
            if (!res.destroyed && !res.writableEnded) {
              res.addTrailers({ 'X-Content-Sha256': hash.digest('hex') })
              res.end()
            }
          })
        } else {
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': stat.size,
            'Content-Disposition': `attachment; filename="${encodedName}"; filename*=UTF-8''${encodedName}`
          })
          readStream.pipe(res)
        }
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end(this.tr(lang, 'lanShare.errReadFileFailed', { error: String(err) }))
        } else {
          res.destroy()
        }
      }
      return
    }

    // 5. API: Download All as ZIP
    if (pathname === '/api/download-all') {
      let authed = isAuthed
      if (!authed && this.share.password) {
        const reqPassword =
          parsedUrl.searchParams.get('password') ||
          parsedUrl.searchParams.get('pwd') ||
          (req.headers['x-share-password'] as string)
        if (reqPassword) {
          if (this.verifyPassword(reqPassword)) {
            IpLockManager.recordSuccess(clientIp)
            authed = true
          } else {
            const failResult = IpLockManager.recordFailure(clientIp)
            if (failResult.locked) {
              res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' })
              res.end(
                JSON.stringify({
                  error: this.tr(lang, 'lanShare.errIpLocked30Min'),
                  locked: true,
                  remainingMinutes: failResult.remainingMinutes
                })
              )
            } else {
              res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' })
              res.end(
                JSON.stringify({
                  error: this.tr(lang, 'lanShare.errWrongPasswordAttempts', {
                    attempts: failResult.remainingAttempts
                  }),
                  remainingAttempts: failResult.remainingAttempts
                })
              )
            }
            return
          }
        }
      }

      if (!authed) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: this.tr(lang, 'lanShare.errPasswordRequired') }))
        return
      }

      if (this.activeZipStreams >= MAX_CONCURRENT_ZIP_DOWNLOADS) {
        res.writeHead(429, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end(this.tr(lang, 'lanShare.errTooManyConcurrentZips'))
        return
      }

      this.activeZipStreams++
      const abortController = new AbortController()
      const onClientClose = (): void => {
        abortController.abort()
      }
      req.on('close', onClientClose)
      res.on('close', onClientClose)

      try {
        const zipInputs: Array<{ name: string; absolutePath: string }> = []
        let totalZipSourceBytes = 0
        for (const file of this.share.files) {
          try {
            const stat = await fsPromises.stat(path.resolve(file.absolutePath))
            if (!stat.isFile()) continue
            totalZipSourceBytes += stat.size
            if (totalZipSourceBytes > MAX_LAN_SHARE_SERVER_TOTAL_BYTES) {
              res.writeHead(413, { 'Content-Type': 'text/plain; charset=utf-8' })
              res.end(this.tr(lang, 'lanShare.errTotalSizeExceedsLimit'))
              return
            }
            zipInputs.push({
              name: file.relativePath || file.name,
              absolutePath: file.absolutePath
            })
          } catch (e) {
            console.warn('[LanShareServer] Skip unreadable file:', file.absolutePath, e)
          }
        }

        const zipName = encodeURIComponent(`${this.share.title || 'shared-files'}.zip`)
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Disposition': `attachment; filename="${zipName}"; filename*=UTF-8''${zipName}`
        })

        await streamZipToResponse(zipInputs, res, {
          maxTotalBytes: MAX_LAN_SHARE_SERVER_TOTAL_BYTES,
          signal: abortController.signal
        })
        if (!res.writableEnded && !res.destroyed) {
          res.end()
        }
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end(this.tr(lang, 'lanShare.errZipFailed', { error: String(err) }))
        } else {
          res.destroy()
        }
      } finally {
        req.off('close', onClientClose)
        res.off('close', onClientClose)
        this.activeZipStreams = Math.max(0, this.activeZipStreams - 1)
      }
      return
    }

    // 6. API: Preview single file (for markdown / raw view)
    if (pathname.startsWith('/api/preview/')) {
      const fileId = pathname.replace('/api/preview/', '').trim()
      if (!fileId || !/^[a-zA-Z0-9_-]+$/.test(fileId)) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(`<h2>${this.escapeHtml(this.tr(lang, 'lanShare.errInvalidFileIdHeading'))}</h2>`)
        return
      }

      if (!isAuthed) {
        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(`<h2>${this.escapeHtml(this.tr(lang, 'lanShare.errPasswordRequiredHeading'))}</h2>`)
        return
      }

      const file = this.share.files.find((f) => f.id === fileId)
      if (!file) {
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(`<h2>${this.escapeHtml(this.tr(lang, 'lanShare.errFileNotFoundHeading'))}</h2>`)
        return
      }

      try {
        const stat = await fsPromises.stat(path.resolve(file.absolutePath))
        if (stat.size > MAX_LAN_SHARE_PREVIEW_BYTES) {
          res.writeHead(413, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end(`<h2>${this.escapeHtml(this.tr(lang, 'lanShare.errPreviewTooLarge'))}</h2>`)
          return
        }

        const cacheKey = `${file.id}:${stat.size}:${stat.mtimeMs}`
        let cached = this.previewCache.get(cacheKey)
        if (cached) {
          // Refresh LRU recency
          this.previewCache.delete(cacheKey)
          this.previewCache.set(cacheKey, cached)
        } else {
          const content = await fsPromises.readFile(file.absolutePath, 'utf8')
          const htmlChunks = renderSegmentedMarkdownChunks(content, LAN_SHARE_CHUNK_TARGET_BYTES)
          cached = this.setPreviewCacheEntry(cacheKey, htmlChunks)
        }

        const totalChunks = cached.htmlChunks.length
        const getChunkHtml = (idx: number): string => cached!.htmlChunks[idx] ?? ''

        const format = parsedUrl.searchParams.get('format')
        if (format === 'fragment') {
          const fromParam = parsedUrl.searchParams.get('from')
          const toParam = parsedUrl.searchParams.get('to')
          let fragmentHtml = ''
          if (fromParam !== null && toParam === 'all') {
            const startIdx = Math.max(0, Math.min(totalChunks, (Number.parseInt(fromParam, 10) || 1) - 1))
            const parts: string[] = []
            for (let i = startIdx; i < totalChunks; i++) {
              parts.push(`<section class="article-chunk" data-chunk="${i + 1}">${getChunkHtml(i)}</section>`)
            }
            fragmentHtml = parts.join('')
          } else {
            const requested = Number.parseInt(parsedUrl.searchParams.get('chunk') || '1', 10) || 1
            const idx = Math.max(0, Math.min(totalChunks - 1, requested - 1))
            fragmentHtml = `<section class="article-chunk" data-chunk="${idx + 1}">${getChunkHtml(idx)}</section>`
          }
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Security-Policy':
              "default-src 'none'; img-src 'self' data: https: http:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
            'X-Content-Type-Options': 'nosniff'
          })
          res.end(fragmentHtml)
          return
        }

        const viewAll = parsedUrl.searchParams.get('view') === 'all'
        const autoPrint = parsedUrl.searchParams.get('print') === '1'
        const requestedChunk = Math.max(
          1,
          Math.min(totalChunks, Number.parseInt(parsedUrl.searchParams.get('chunk') || '1', 10) || 1)
        )

        if (totalChunks <= 1 || viewAll) {
          const fullHtml =
            totalChunks <= 1
              ? getChunkHtml(0)
              : cached.htmlChunks.join('')
          const printNonce = autoPrint ? crypto.randomBytes(16).toString('base64') : ''
          const html = this.renderMarkdownReaderHtml(file.name, fullHtml, file.id, lang, autoPrint ? {
            segmented: false,
            currentChunk: 1,
            totalChunks: 1,
            nonce: printNonce,
            token: '',
            autoPrint: true
          } : undefined)
          const csp = autoPrint
            ? `default-src 'none'; img-src 'self' data: https: http:; style-src 'unsafe-inline'; script-src 'nonce-${printNonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
            : "default-src 'none'; img-src 'self' data: https: http:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Security-Policy': csp,
            'X-Content-Type-Options': 'nosniff'
          })
          res.end(html)
          return
        }

        const nonce = crypto.randomBytes(16).toString('base64')
        const firstChunkHtml = `<section class="article-chunk" data-chunk="${requestedChunk}">${getChunkHtml(requestedChunk - 1)}</section>`
        const html = this.renderMarkdownReaderHtml(file.name, firstChunkHtml, file.id, lang, {
          segmented: true,
          currentChunk: requestedChunk,
          totalChunks,
          nonce,
          token: parsedUrl.searchParams.get('token') || ''
        })
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy':
            `default-src 'none'; img-src 'self' data: https: http:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
          'X-Content-Type-Options': 'nosniff'
        })
        res.end(html)
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(`<h2>${this.escapeHtml(this.tr(lang, 'lanShare.errReadFailedHeading'))}</h2>`)
      }
      return
    }

    // 7. Web UI: Browser / Mobile Portal
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(this.renderPortalHtml(isAuthed, lang))
  }

  private readRequestBody(req: http.IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      let totalBytes = 0
      let settled = false
      req.on('data', (chunk: Buffer | string) => {
        if (settled) return
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        totalBytes += buf.length
        if (totalBytes > 1024 * 64) {
          settled = true
          req.destroy()
          reject(new Error('Payload too large'))
          return
        }
        chunks.push(buf)
      })
      req.on('end', () => {
        if (settled) return
        settled = true
        resolve(Buffer.concat(chunks).toString('utf8'))
      })
      req.on('error', (err) => {
        if (settled) return
        settled = true
        reject(err)
      })
    })
  }

  private renderPortalHtml(isAuthed: boolean, lang: string): string {
    const hasPassword = !!this.share.password
    let displayTitle = this.share.title
    if (!displayTitle) {
      if (hasPassword && !isAuthed) {
        displayTitle = this.tr(lang, 'lanShare.webEncryptedTitle')
      } else {
        displayTitle =
          this.share.files.length === 1
            ? this.share.files[0].name
            : this.share.files.length > 1
              ? this.tr(lang, 'lanShare.webTitleMore', {
                  first: this.share.files[0].name,
                  count: this.share.files.length
                })
              : this.tr(lang, 'lanShare.webDefaultTitle')
      }
    }
    const title = this.escapeHtml(displayTitle)
    const pageTitle = this.escapeHtml(
      this.tr(lang, 'lanShare.webPageTitle', {
        title: displayTitle,
        brand: this.brandName
      })
    )
    const fileCount = this.share.files.length

    return `<!DOCTYPE html>
<html lang="${this.escapeHtml(lang)}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <title>${pageTitle}</title>
  <style>
    :root {
      --primary: #2563eb;
      --primary-hover: #1d4ed8;
      --bg: #f8fafc;
      --card-bg: #ffffff;
      --text: #0f172a;
      --text-muted: #64748b;
      --border: #e2e8f0;
      --radius: 12px;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --primary: #3b82f6;
        --primary-hover: #2563eb;
        --bg: #0f172a;
        --card-bg: #1e293b;
        --text: #f8fafc;
        --text-muted: #94a3b8;
        --border: #334155;
      }
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      background-color: var(--bg);
      color: var(--text);
      line-height: 1.5;
      padding: 16px;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
    }
    .container {
      width: 100%;
      max-width: 640px;
      margin: 0 auto;
    }
    .header {
      text-align: center;
      margin-bottom: 20px;
      padding-top: 10px;
    }
    .badge {
      display: inline-block;
      font-size: 12px;
      font-weight: 600;
      padding: 4px 10px;
      border-radius: 9999px;
      background: #eff6ff;
      color: var(--primary);
      margin-bottom: 8px;
    }
    @media (prefers-color-scheme: dark) {
      .badge { background: #1e3a8a; }
    }
    h1 {
      font-size: 22px;
      font-weight: 700;
      margin-bottom: 6px;
      word-break: break-all;
    }
    .subtitle {
      font-size: 14px;
      color: var(--text-muted);
    }
    .card {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05);
      padding: 20px;
      margin-bottom: 20px;
    }
    .password-box {
      text-align: center;
      padding: 30px 16px;
    }
    .password-input {
      font-size: 18px;
      letter-spacing: 2px;
      text-align: center;
      width: 100%;
      max-width: 320px;
      padding: 10px 14px;
      border: 2px solid var(--border);
      border-radius: 8px;
      background: var(--bg);
      color: var(--text);
      outline: none;
      margin: 16px 0;
      transition: border-color 0.2s;
    }
    .password-input:focus {
      border-color: var(--primary);
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 10px 20px;
      border-radius: 8px;
      font-size: 15px;
      font-weight: 600;
      cursor: pointer;
      border: none;
      transition: background 0.2s;
      text-decoration: none;
    }
    .btn-primary {
      background: var(--primary);
      color: #fff;
    }
    .btn-primary:hover {
      background: var(--primary-hover);
    }
    .btn-sm {
      padding: 6px 12px;
      font-size: 13px;
    }
    .btn-outline {
      background: transparent;
      color: var(--primary);
      border: 1px solid var(--primary);
    }
    .error-msg {
      color: #ef4444;
      font-size: 13px;
      margin-top: 8px;
      min-height: 18px;
    }
    .actions-bar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 12px;
    }
    .file-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 12px 14px;
      border-radius: 8px;
      border: 1px solid var(--border);
      margin-bottom: 10px;
      background: var(--bg);
      gap: 12px;
    }
    .file-item:last-child {
      margin-bottom: 0;
    }
    .file-info {
      flex: 1;
      min-width: 0;
    }
    .file-name {
      font-size: 15px;
      font-weight: 500;
      word-break: break-all;
      color: var(--text);
    }
    .file-meta {
      font-size: 12px;
      color: var(--text-muted);
      margin-top: 2px;
    }
    .file-actions {
      display: flex;
      gap: 8px;
      flex-shrink: 0;
    }
    .footer {
      text-align: center;
      font-size: 12px;
      color: var(--text-muted);
      margin-top: 24px;
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="badge">${this.escapeHtml(this.tr(lang, 'lanShare.webBadge'))}</div>
      <h1>${title}</h1>
      <div class="subtitle">${this.escapeHtml(this.tr(lang, 'lanShare.webSubtitle', { count: fileCount }))}</div>
    </div>

    ${
      !isAuthed && hasPassword
        ? `
    <div class="card password-box">
      <div style="font-size: 40px; margin-bottom: 8px;">🔒</div>
      <h2 style="font-size: 18px; margin-bottom: 6px;">${this.escapeHtml(this.tr(lang, 'lanShare.webEnterPwdHeading'))}</h2>
      <p style="font-size: 13px; color: var(--text-muted);">${this.escapeHtml(this.tr(lang, 'lanShare.webEnterPwdDesc'))}</p>
      <input id="pwdInput" class="password-input" type="text" maxlength="18" placeholder="${this.escapeHtml(this.tr(lang, 'lanShare.webPwdPlaceholder'))}" autofocus autocomplete="off" />
      <div>
        <button id="verifyBtn" class="btn btn-primary" onclick="verifyPassword()">${this.escapeHtml(this.tr(lang, 'lanShare.webVerifyBtn'))}</button>
      </div>
      <div id="errMsg" class="error-msg"></div>
    </div>
    `
        : `
    <div class="card">
      <div class="actions-bar">
        <span style="font-size: 14px; font-weight: 600; color: var(--text-muted);">${this.escapeHtml(this.tr(lang, 'lanShare.webFileListCount', { count: fileCount }))}</span>
        <a href="/api/download-all" class="btn btn-primary btn-sm">${this.escapeHtml(this.tr(lang, 'lanShare.webDownloadAllZip'))}</a>
      </div>
      <div id="fileList">
        ${this.share.files
          .map((f) => {
            const isMd = ['.md', '.markdown'].includes(f.extension.toLowerCase())
            const sizeStr = this.formatSize(f.size)
            const safeName = this.escapeHtml(f.name)
            const fileExtLabel = this.escapeHtml(f.extension || this.tr(lang, 'lanShare.fileFallback'))
            return `
        <div class="file-item">
          <div class="file-info">
            <div class="file-name">${safeName}</div>
            <div class="file-meta">${sizeStr} · ${fileExtLabel}</div>
          </div>
          <div class="file-actions">
            ${
              isMd && f.size <= MAX_LAN_SHARE_PREVIEW_BYTES
                ? `<a href="/api/preview/${f.id}" class="btn btn-outline btn-sm">${this.escapeHtml(this.tr(lang, 'lanShare.webOnlineRead'))}</a>`
                : ''
            }
            <a href="/api/download/${f.id}" class="btn btn-primary btn-sm">${this.escapeHtml(this.tr(lang, 'lanShare.webDownload'))}</a>
          </div>
        </div>
        `
          })
          .join('')}
      </div>
    </div>
    `
    }

    <div class="footer">${this.escapeHtml(this.tr(lang, 'lanShare.webFooter', { brand: this.brandName }))}</div>
  </div>

  <script>
    const I18N = ${JSON.stringify({
      pwdEmpty: this.tr(lang, 'lanShare.webJsPwdEmpty'),
      pwdLength: this.tr(lang, 'lanShare.webJsPwdLength'),
      verifying: this.tr(lang, 'lanShare.webJsVerifying'),
      wrongPwd: this.tr(lang, 'lanShare.errWrongPassword'),
      locked: this.tr(lang, 'lanShare.webJsLocked'),
      verifyBtn: this.tr(lang, 'lanShare.webVerifyBtn'),
      connectError: this.tr(lang, 'lanShare.webJsConnectError')
    }).replace(/</g, '\\u003c')};

    const pwdInput = document.getElementById('pwdInput');
    if (pwdInput) {
      pwdInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') verifyPassword();
      });

      // 支持类似百度网盘直达链接：URL 携带 ?pwd=xxx 或 ?password=xxx 自动填入并验证
      try {
        const urlParams = new URLSearchParams(window.location.search);
        const autoPwd = (urlParams.get('pwd') || urlParams.get('password') || '').trim();
        if (autoPwd) {
          pwdInput.value = autoPwd;
          setTimeout(() => verifyPassword(), 200);
        }
      } catch (err) {}
    }

    async function verifyPassword() {
      const pwd = (pwdInput ? pwdInput.value : '').trim();
      const errMsg = document.getElementById('errMsg');
      const verifyBtn = document.getElementById('verifyBtn');
      if (!pwd) {
        errMsg.innerText = I18N.pwdEmpty;
        return;
      }
      if (pwd.length < 10 || pwd.length > 18) {
        errMsg.innerText = I18N.pwdLength;
        return;
      }
      errMsg.innerText = '';
      verifyBtn.disabled = true;
      verifyBtn.innerText = I18N.verifying;

      try {
        const res = await fetch('/api/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: pwd })
        });
        const data = await res.json();
        if (data.success) {
          const cleanUrl = new URL(window.location.href);
          cleanUrl.searchParams.delete('pwd');
          cleanUrl.searchParams.delete('password');
          cleanUrl.searchParams.delete('token');
          const nextHref = cleanUrl.pathname + cleanUrl.search + cleanUrl.hash;
          if (window.history && window.history.replaceState) {
            window.history.replaceState(null, '', nextHref);
          }
          window.location.replace(nextHref);
        } else {
          errMsg.innerText = data.error || I18N.wrongPwd;
          if (data.locked) {
            verifyBtn.disabled = true;
            verifyBtn.innerText = I18N.locked;
          } else {
            verifyBtn.disabled = false;
            verifyBtn.innerText = I18N.verifyBtn;
            if (pwdInput) pwdInput.select();
          }
        }
      } catch (e) {
        errMsg.innerText = I18N.connectError;
        verifyBtn.disabled = false;
        verifyBtn.innerText = I18N.verifyBtn;
      }
    }
  </script>
</body>
</html>`
  }

  private renderLockedHtml(remainingMinutes: number, lang: string): string {
    return `<!DOCTYPE html>
<html lang="${this.escapeHtml(lang)}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <title>${this.escapeHtml(this.tr(lang, 'lanShare.webLockedTitle'))}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; padding: 16px; box-sizing: border-box; text-align: center; }
    .box { background: #1e293b; padding: 36px 24px; border-radius: 14px; border: 1px solid #ef4444; max-width: 440px; box-shadow: 0 10px 25px -5px rgba(0,0,0,0.5); }
    h1 { font-size: 20px; color: #ef4444; margin-bottom: 12px; }
    p { color: #94a3b8; font-size: 14px; line-height: 1.6; margin-bottom: 12px; }
    .time { font-size: 26px; font-weight: bold; color: #f59e0b; margin: 18px 0; }
  </style>
</head>
<body>
  <div class="box">
    <div style="font-size: 52px; margin-bottom: 12px;">🚫</div>
    <h1>${this.escapeHtml(this.tr(lang, 'lanShare.webLockedHeading'))}</h1>
    <p>${this.escapeHtml(this.tr(lang, 'lanShare.webLockedDesc'))}</p>
    <div class="time">${this.escapeHtml(this.tr(lang, 'lanShare.webLockedRemaining', { minutes: remainingMinutes }))}</div>
    <p>${this.escapeHtml(this.tr(lang, 'lanShare.webLockedWait'))}</p>
  </div>
</body>
</html>`
  }

  private renderMarkdownReaderHtml(
    fileName: string,
    safeBody: string,
    fileId: string,
    lang: string,
    segmentOpts?: {
      segmented: boolean
      currentChunk: number
      totalChunks: number
      nonce: string
      token: string
      autoPrint?: boolean
    }
  ): string {
    const safeTitle = this.escapeHtml(fileName)
    const readerSuffix = this.escapeHtml(this.tr(lang, 'lanShare.webReaderSuffix'))
    const isSegmented = Boolean(segmentOpts?.segmented && segmentOpts.totalChunks > 1)
    const currentChunk = segmentOpts?.currentChunk ?? 1
    const totalChunks = segmentOpts?.totalChunks ?? 1
    const tokenQuery = segmentOpts?.token ? `&token=${encodeURIComponent(segmentOpts.token)}` : ''
    const isZh = lang.toLowerCase().startsWith('zh')
    const txtSegmentProgress = isZh ? `已加载 ${currentChunk} / ${totalChunks} 段` : `Loaded ${currentChunk} / ${totalChunks} sections`
    const txtLoadNext = isZh ? '加载下一段' : 'Load Next'
    const txtLoadAll = isZh ? '展开全部' : 'Load All'
    const txtPrintAll = isZh ? '🖨 打印全文' : '🖨 Print'
    const txtAllLoaded = isZh ? `全部 ${totalChunks} 段已加载` : `All ${totalChunks} sections loaded`
    const txtLoading = isZh ? '正在加载下一段…' : 'Loading next section…'
    const safeJsonForInlineScript = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c')

    const segmentedBannerHtml = isSegmented
      ? `<div class="segment-bar" id="segment-bar" data-current="${currentChunk}" data-total="${totalChunks}">
    <span class="segment-status" id="segment-status">${this.escapeHtml(txtSegmentProgress)}</span>
    <div class="segment-actions">
      ${currentChunk < totalChunks ? `<a class="nav-btn segment-link" id="load-next-btn" href="/api/preview/${fileId}?chunk=${currentChunk + 1}${tokenQuery}">${this.escapeHtml(txtLoadNext)}</a>` : ''}
      <a class="nav-btn segment-link" id="load-all-btn" href="/api/preview/${fileId}?view=all${tokenQuery}">${this.escapeHtml(txtLoadAll)}</a>
      <a class="nav-btn segment-link" id="print-all-btn" href="/api/preview/${fileId}?view=all&print=1${tokenQuery}">${this.escapeHtml(txtPrintAll)}</a>
    </div>
  </div>`
      : ''

    const segmentedFooterHtml = isSegmented && currentChunk < totalChunks
      ? `<div class="segment-sentinel" id="segment-sentinel" aria-live="polite">${this.escapeHtml(txtLoading)}</div>`
      : ''

    const autoPrintScriptHtml = segmentOpts?.autoPrint && segmentOpts.nonce
      ? `<script nonce="${segmentOpts.nonce}">window.addEventListener('load',function(){try{window.print();}catch(_e){}});</script>`
      : ''

    const segmentedScriptHtml = isSegmented
      ? `<script nonce="${segmentOpts!.nonce}">
(function () {
  var current = ${currentChunk};
  var total = ${totalChunks};
  var loading = false;
  var inFlightPromise = null;
  var loadedAll = current >= total;
  var fileId = ${safeJsonForInlineScript(fileId)};
  var token = ${safeJsonForInlineScript(segmentOpts!.token || '')};
  var article = document.getElementById('article-root');
  var statusEl = document.getElementById('segment-status');
  var sentinel = document.getElementById('segment-sentinel');
  var nextBtn = document.getElementById('load-next-btn');
  var allBtn = document.getElementById('load-all-btn');
  var tokenPart = token ? '&token=' + encodeURIComponent(token) : '';
  var allDoneText = ${safeJsonForInlineScript(txtAllLoaded)};
  var isZh = ${safeJsonForInlineScript(isZh)};
  var MAX_COPY_CHARS = 50000;
  var copyNoticeTimer = 0;

  var chunkHtmlCache = Object.create(null);
  var activeViewChunks = Object.create(null);
  var copyLock = false;
  var copyLockTimer = 0;
  var findOrPrintLock = false;
  var findLockTimer = 0;
  var dehydrateScheduled = false;
  var viewObserver = null;
  var lastViewportHeight = window.innerHeight || 800;
  var isActivelyScrolling = false;
  var scrollIdleTimer = 0;

  function clearFindLockTimer() {
    if (findLockTimer) {
      clearTimeout(findLockTimer);
      findLockTimer = 0;
    }
  }

  function releaseFindLock() {
    clearFindLockTimer();
    if (!findOrPrintLock) return;
    findOrPrintLock = false;
    scheduleDehydrate();
  }

  function engageFindLock() {
    findOrPrintLock = true;
    clearFindLockTimer();
    // Auto-release after 30s if user closes the browser Find bar via mouse X without pressing Esc.
    findLockTimer = setTimeout(releaseFindLock, 30000);
  }

  if (document.body) {
    document.body.setAttribute('data-loaded-all', loadedAll ? '1' : '0');
  }

  function withWindowScrollAnchor(fn) {
    if (!article || (window.scrollY || window.pageYOffset || 0) <= 0) {
      fn();
      return;
    }
    var chunks = article.querySelectorAll('.article-chunk[data-chunk]');
    var anchorEl = null;
    var anchorTopBefore = 0;
    for (var i = 0; i < chunks.length; i++) {
      var el = chunks[i];
      if (el.getAttribute('data-dehydrated') === '1') continue;
      var rect = el.getBoundingClientRect();
      if (rect.height > 0 && rect.bottom > 1) {
        anchorEl = el;
        anchorTopBefore = rect.top;
        break;
      }
    }
    fn();
    if (anchorEl && anchorEl.isConnected) {
      var anchorTopAfter = anchorEl.getBoundingClientRect().top;
      var delta = anchorTopAfter - anchorTopBefore;
      if (Math.abs(delta) >= 0.5) {
        window.scrollBy(0, delta);
      }
    }
  }

  function getHalfBufferPx() {
    var vh = window.innerHeight || 800;
    return Math.max(Math.round(vh * 2), 320);
  }

  function hasActiveSelection() {
    var sel = window.getSelection ? window.getSelection() : null;
    return !!(sel && sel.rangeCount > 0 && !sel.isCollapsed);
  }

  function isDehydrationPaused() {
    return copyLock || findOrPrintLock || hasActiveSelection();
  }

  function hydrateChunkEl(el) {
    if (!el || el.getAttribute('data-dehydrated') !== '1') return;
    var num = el.getAttribute('data-chunk');
    if (!num) return;
    var cachedHtml = chunkHtmlCache[num];
    if (cachedHtml !== undefined) {
      el.innerHTML = cachedHtml;
      el.removeAttribute('data-dehydrated');
      el.style.minHeight = '';
      return;
    }
    fetch('/api/preview/' + encodeURIComponent(fileId) + '?format=fragment&chunk=' + encodeURIComponent(num) + tokenPart)
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); })
      .then(function (html) {
        var box = document.createElement('div');
        box.innerHTML = html;
        var sec = box.querySelector('[data-chunk]');
        var inner = sec ? sec.innerHTML : html;
        chunkHtmlCache[num] = inner;
        if (el.getAttribute('data-dehydrated') === '1') {
          el.innerHTML = inner;
          el.removeAttribute('data-dehydrated');
          el.style.minHeight = '';
        }
      })
      .catch(function () {
        if (el.getAttribute('data-dehydrated') === '1') {
          el.textContent = '';
          var wrap = document.createElement('div');
          wrap.style.padding = '12px';
          wrap.style.textAlign = 'center';
          wrap.style.fontSize = '13px';
          wrap.style.color = 'var(--text-muted)';
          var txt = document.createTextNode(isZh ? '该段恢复失败，' : 'Failed to restore section, ');
          var retryBtn = document.createElement('button');
          retryBtn.type = 'button';
          retryBtn.className = 'nav-btn segment-link';
          retryBtn.textContent = isZh ? '点击重试' : 'Retry';
          retryBtn.addEventListener('click', function () {
            el.textContent = '';
            hydrateChunkEl(el);
          });
          wrap.appendChild(txt);
          wrap.appendChild(retryBtn);
          el.appendChild(wrap);
        }
      });
  }

  function hydrateAllChunks() {
    if (!article) return;
    var chunks = article.querySelectorAll('.article-chunk[data-dehydrated="1"]');
    for (var i = 0; i < chunks.length; i++) {
      hydrateChunkEl(chunks[i]);
    }
  }

  function runDehydratePass() {
    dehydrateScheduled = false;
    if (!article || isDehydrationPaused()) return;
    if (isActivelyScrolling) {
      var liveCount = article.querySelectorAll('.article-chunk[data-chunk]:not([data-dehydrated="1"])').length;
      if (liveCount < 25) return;
    }
    var margin = getHalfBufferPx();
    var vh = window.innerHeight || 800;
    var sel = window.getSelection ? window.getSelection() : null;
    var chunks = article.querySelectorAll('.article-chunk[data-chunk]');
    withWindowScrollAnchor(function () {
      for (var i = 0; i < chunks.length; i++) {
        var el = chunks[i];
        var num = el.getAttribute('data-chunk');
        if (!num || activeViewChunks[num]) continue;
        if (el.getAttribute('data-dehydrated') === '1') continue;
        var rect = el.getBoundingClientRect();
        if (rect.bottom >= -margin && rect.top <= vh + margin) continue;
        if (sel && sel.rangeCount > 0 && !sel.isCollapsed && sel.containsNode && sel.containsNode(el, true)) continue;
        var h = rect.height || el.offsetHeight;
        if (h > 0) {
          el.style.minHeight = (Math.round(h * 100) / 100) + 'px';
        }
        if (chunkHtmlCache[num] === undefined) {
          chunkHtmlCache[num] = el.innerHTML;
        }
        el.setAttribute('data-dehydrated', '1');
        el.innerHTML = '';
      }
    });
  }

  function scheduleDehydrate() {
    if (dehydrateScheduled || isDehydrationPaused()) return;
    dehydrateScheduled = true;
    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(runDehydratePass);
    } else {
      setTimeout(runDehydratePass, 16);
    }
  }

  function setupViewObserver() {
    if (typeof IntersectionObserver === 'undefined' || !article) return;
    if (viewObserver) {
      viewObserver.disconnect();
    }
    var margin = getHalfBufferPx();
    lastViewportHeight = window.innerHeight || 800;
    viewObserver = new IntersectionObserver(function (entries) {
      withWindowScrollAnchor(function () {
        for (var i = 0; i < entries.length; i++) {
          var entry = entries[i];
          var el = entry.target;
          var num = el.getAttribute('data-chunk');
          if (!num) continue;
          if (entry.isIntersecting) {
            activeViewChunks[num] = true;
            hydrateChunkEl(el);
          } else {
            delete activeViewChunks[num];
          }
        }
      });
      scheduleDehydrate();
    }, { rootMargin: margin + 'px 0px' });

    var existing = article.querySelectorAll('.article-chunk[data-chunk]');
    for (var i = 0; i < existing.length; i++) {
      var chunkEl = existing[i];
      var chunkNum = chunkEl.getAttribute('data-chunk');
      if (chunkNum && chunkHtmlCache[chunkNum] === undefined && chunkEl.getAttribute('data-dehydrated') !== '1') {
        chunkHtmlCache[chunkNum] = chunkEl.innerHTML;
      }
      viewObserver.observe(chunkEl);
    }
  }

  function appendSegmentHtml(html) {
    if (!article || !html) return;
    var temp = document.createElement('div');
    temp.innerHTML = html;
    var frag = document.createDocumentFragment();
    var added = [];
    while (temp.firstChild) {
      var node = temp.firstChild;
      if (node.nodeType === 1 && node.getAttribute && node.getAttribute('data-chunk')) {
        var cNum = node.getAttribute('data-chunk');
        chunkHtmlCache[cNum] = node.innerHTML;
        added.push(node);
      }
      frag.appendChild(node);
    }
    article.appendChild(frag);
    if (viewObserver) {
      for (var i = 0; i < added.length; i++) {
        viewObserver.observe(added[i]);
      }
    }
    if (findOrPrintLock) {
      hydrateAllChunks();
    } else {
      scheduleDehydrate();
    }
  }

  function updateStatus() {
    if (document.body) {
      document.body.setAttribute('data-loaded-all', loadedAll ? '1' : '0');
    }
    if (!statusEl) return;
    if (current >= total) {
      statusEl.textContent = allDoneText;
      if (nextBtn) nextBtn.style.display = 'none';
      if (allBtn) allBtn.style.display = 'none';
      if (sentinel) sentinel.style.display = 'none';
    } else {
      statusEl.textContent = isZh ? ('已加载 ' + current + ' / ' + total + ' 段') : ('Loaded ' + current + ' / ' + total + ' sections');
    }
  }

  function showSentinelRetry(targetChunk) {
    if (!sentinel || loadedAll) return;
    sentinel.textContent = '';
    var msg = document.createTextNode(isZh ? '加载失败，请检查网络或重新授权后 ' : 'Failed to load, check connection or re-authenticate and ');
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'nav-btn segment-link';
    btn.textContent = isZh ? '点击重试' : 'Retry';
    btn.addEventListener('click', function () {
      sentinel.textContent = isZh ? '正在重新加载…' : 'Retrying…';
      loadChunk(targetChunk);
    });
    sentinel.appendChild(msg);
    sentinel.appendChild(btn);
  }

  function loadChunk(chunkNum) {
    if (loading || loadedAll || chunkNum > total) return inFlightPromise || Promise.resolve(loadedAll);
    loading = true;
    var failed = false;
    var req = fetch('/api/preview/' + encodeURIComponent(fileId) + '?format=fragment&chunk=' + chunkNum + tokenPart)
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); })
      .then(function (html) {
        appendSegmentHtml(html);
        current = chunkNum;
        if (current >= total) loadedAll = true;
        updateStatus();
        return true;
      })
      .catch(function () {
        failed = true;
        showSentinelRetry(chunkNum);
        return false;
      })
      .finally(function () {
        loading = false;
        inFlightPromise = null;
        if (!failed && !loadedAll && sentinel && isNearBottom()) {
          loadChunk(current + 1);
        }
      });
    inFlightPromise = req;
    return req;
  }

  function loadRemaining() {
    if (loadedAll) return Promise.resolve(true);
    if (loading && inFlightPromise) {
      return inFlightPromise.then(function (ok) {
        return ok === false ? false : loadRemaining();
      });
    }
    loading = true;
    var start = current + 1;
    var req = fetch('/api/preview/' + encodeURIComponent(fileId) + '?format=fragment&from=' + start + '&to=all' + tokenPart)
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); })
      .then(function (html) {
        appendSegmentHtml(html);
        current = total;
        loadedAll = true;
        updateStatus();
        return true;
      })
      .catch(function () {
        showSentinelRetry(current + 1);
        return false;
      })
      .finally(function () {
        loading = false;
        inFlightPromise = null;
      });
    inFlightPromise = req;
    return req;
  }

  function isNearBottom() {
    if (!sentinel) return false;
    var rect = sentinel.getBoundingClientRect();
    return rect.top <= window.innerHeight + 500;
  }

  function engageCopyLock() {
    copyLock = true;
    if (copyLockTimer) clearTimeout(copyLockTimer);
    copyLockTimer = setTimeout(function () {
      copyLock = false;
      copyLockTimer = 0;
      scheduleDehydrate();
    }, 160);
  }

  function showCopyLimitNotice() {
    if (!statusEl) return;
    statusEl.textContent = isZh
      ? '单次最多复制 50,000 字符，已截取前部分；完整内容请点击「下载源文件」'
      : 'Copy capped at 50,000 characters; use "Download Source" for the full file.';
    if (copyNoticeTimer) clearTimeout(copyNoticeTimer);
    copyNoticeTimer = setTimeout(function () {
      copyNoticeTimer = 0;
      updateStatus();
    }, 4500);
  }

  function truncateSelectedText(rawText) {
    if (!rawText || rawText.length <= MAX_COPY_CHARS) return rawText;
    var end = MAX_COPY_CHARS;
    var prev = rawText.charCodeAt(end - 1);
    if (prev >= 0xD800 && prev <= 0xDBFF) end -= 1;
    var slice = rawText.slice(0, end);
    var minBreak = Math.floor(end * 0.7);
    var nl = slice.lastIndexOf(String.fromCharCode(10));
    return nl > minBreak ? slice.slice(0, nl) : slice;
  }

  function handleRestrictedCopy(e) {
    engageCopyLock();
    var sel = window.getSelection ? window.getSelection() : null;
    var text = sel ? sel.toString() : '';
    if (text && text.length > MAX_COPY_CHARS && e && e.clipboardData) {
      e.preventDefault();
      e.clipboardData.setData('text/plain', truncateSelectedText(text));
      showCopyLimitNotice();
    }
  }

  setupViewObserver();

  document.addEventListener('copy', handleRestrictedCopy);
  document.addEventListener('cut', handleRestrictedCopy);
  document.addEventListener('selectionchange', function () {
    if (!hasActiveSelection()) {
      scheduleDehydrate();
    }
  });

  function loadRemainingSyncForPrint() {
    if (loadedAll) return true;
    try {
      var xhr = new XMLHttpRequest();
      var start = current + 1;
      xhr.open('GET', '/api/preview/' + encodeURIComponent(fileId) + '?format=fragment&from=' + start + '&to=all' + tokenPart, false);
      xhr.send(null);
      if (xhr.status >= 200 && xhr.status < 300 && xhr.responseText) {
        appendSegmentHtml(xhr.responseText);
        current = total;
        loadedAll = true;
        updateStatus();
        return true;
      }
    } catch (_e) {}
    return false;
  }

  window.addEventListener('beforeprint', function () {
    findOrPrintLock = true;
    clearFindLockTimer();
    hydrateAllChunks();
    if (!loadedAll) {
      if (!loadRemainingSyncForPrint()) {
        loadRemaining();
      }
    }
  });
  window.addEventListener('afterprint', function () {
    findOrPrintLock = false;
    scheduleDehydrate();
  });
  document.addEventListener('pointerdown', function () {
    if (findOrPrintLock) {
      releaseFindLock();
    }
  }, { passive: true });

  var resizeTimer = 0;
  window.addEventListener('scroll', function () {
    isActivelyScrolling = true;
    if (scrollIdleTimer) clearTimeout(scrollIdleTimer);
    scrollIdleTimer = setTimeout(function () {
      scrollIdleTimer = 0;
      isActivelyScrolling = false;
      scheduleDehydrate();
      if (!loading && !loadedAll && isNearBottom()) {
        loadChunk(current + 1);
      }
    }, 120);
  }, { passive: true });
  window.addEventListener('resize', function () {
    if (Math.abs((window.innerHeight || 800) - lastViewportHeight) < 120) return;
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () {
      setupViewObserver();
      scheduleDehydrate();
    }, 150);
  });

  if (nextBtn) {
    nextBtn.addEventListener('click', function (e) {
      e.preventDefault();
      loadChunk(current + 1);
    });
  }
  if (allBtn) {
    allBtn.addEventListener('click', function (e) {
      e.preventDefault();
      loadRemaining();
    });
  }
  window.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && (e.key === 'p' || e.key === 'P')) {
      var hasDehydrated = !!(article && article.querySelector('.article-chunk[data-dehydrated="1"]'));
      if (!loadedAll || hasDehydrated) {
        e.preventDefault();
        window.location.href = '/api/preview/' + encodeURIComponent(fileId) + '?view=all&print=1' + tokenPart;
      }
    } else if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F')) {
      engageFindLock();
      hydrateAllChunks();
      loadRemaining();
    } else if (findOrPrintLock && (e.key === 'F3' || ((e.ctrlKey || e.metaKey) && (e.key === 'g' || e.key === 'G')))) {
      engageFindLock();
    } else if ((e.ctrlKey || e.metaKey) && (e.key === 'a' || e.key === 'A')) {
      if (total <= 10) {
        e.preventDefault();
        findOrPrintLock = true;
        clearFindLockTimer();
        hydrateAllChunks();
        loadRemaining().then(function (ok) {
          if (!ok) {
            findOrPrintLock = false;
            return;
          }
          if (article && window.getSelection && document.createRange) {
            var r = document.createRange();
            r.selectNodeContents(article);
            var s = window.getSelection();
            if (s) {
              s.removeAllRanges();
              s.addRange(r);
            }
          }
          // Release lock cleanly once selection clears so 1x5 dehydration resumes later.
          findOrPrintLock = false;
        });
      } else if (!loadedAll || (article && article.querySelector('.article-chunk[data-dehydrated="1"]'))) {
        e.preventDefault();
        if (statusEl) {
          statusEl.textContent = isZh
            ? '文档较大（>10段），网页全选已禁用，请拖动局部复制或点击「下载源文件」'
            : 'Large doc (>10 sections): Select All disabled; drag-select or Download Source.';
          if (copyNoticeTimer) clearTimeout(copyNoticeTimer);
          copyNoticeTimer = setTimeout(function () {
            copyNoticeTimer = 0;
            updateStatus();
          }, 4500);
        }
      }
    } else if (e.key === 'Escape' && findOrPrintLock) {
      releaseFindLock();
    }
  });

  if (typeof IntersectionObserver !== 'undefined' && sentinel) {
    var io = new IntersectionObserver(function (entries) {
      for (var i = 0; i < entries.length; i++) {
        if (entries[i].isIntersecting) {
          loadChunk(current + 1);
          break;
        }
      }
    }, { rootMargin: '500px 0px' });
    io.observe(sentinel);
  }
  if (!loadedAll && sentinel && isNearBottom()) {
    loadChunk(current + 1);
  }
})();
</script>`
      : ''

    return `<!DOCTYPE html>
<html lang="${this.escapeHtml(lang)}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <title>${safeTitle} - ${readerSuffix}</title>
  <style>
    :root {
      --primary: #2563eb;
      --primary-hover: #1d4ed8;
      --bg: #ffffff;
      --card-bg: #f8fafc;
      --text: #0f172a;
      --text-muted: #64748b;
      --border: #e2e8f0;
      --code-bg: #f1f5f9;
      --table-alt-bg: #f8fafc;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --primary: #3b82f6;
        --primary-hover: #60a5fa;
        --bg: #0f172a;
        --card-bg: #1e293b;
        --text: #f1f5f9;
        --text-muted: #94a3b8;
        --border: #334155;
        --code-bg: #1e293b;
        --table-alt-bg: #162032;
      }
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.75;
      padding: 16px 20px 60px;
      word-break: break-word;
    }
    .top-nav {
      max-width: 840px;
      margin: 0 auto 24px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding-bottom: 14px;
      border-bottom: 1px solid var(--border);
    }
    .nav-btn {
      font-size: 14px;
      color: var(--primary);
      text-decoration: none;
      font-weight: 500;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 14px;
      border-radius: 6px;
      background: var(--card-bg);
      border: 1px solid var(--border);
      transition: all 0.15s ease;
    }
    .nav-btn:hover {
      border-color: var(--primary);
      background: var(--bg);
    }
    .article {
      max-width: 840px;
      margin: 0 auto;
    }
    .article h1, .article h2, .article h3, .article h4, .article h5, .article h6 {
      margin-top: 1.6em;
      margin-bottom: 0.7em;
      font-weight: 700;
      line-height: 1.35;
      color: var(--text);
    }
    .article h1 { font-size: 26px; border-bottom: 1px solid var(--border); padding-bottom: 8px; margin-top: 0.4em; }
    .article h2 { font-size: 21px; border-bottom: 1px solid var(--border); padding-bottom: 6px; }
    .article h3 { font-size: 18px; }
    .article h4 { font-size: 16px; }
    .article p { margin-bottom: 1.1em; }

    /* Lists */
    .article ul, .article ol {
      margin-left: 24px;
      margin-bottom: 1.2em;
    }
    .article li {
      margin-bottom: 6px;
    }
    .article li > p {
      margin-bottom: 6px;
    }

    /* Task list items & inline checkboxes */
    .article li.task-list-item {
      list-style-type: none;
      margin-left: -18px;
      display: flex;
      align-items: baseline;
      gap: 8px;
    }
    .article input[type="checkbox"] {
      width: 15px;
      height: 15px;
      margin: 0 4px 0 0;
      vertical-align: -2px;
      cursor: default;
      accent-color: var(--primary);
    }
    .article input[type="checkbox"].task-checkbox {
      margin-top: 3px;
      flex-shrink: 0;
    }
    .article input[type="checkbox"].inline-checkbox {
      margin-left: 2px;
      margin-right: 4px;
    }

    /* Tables */
    .article .table-wrapper {
      width: 100%;
      overflow-x: auto;
      margin-bottom: 1.4em;
      border: 1px solid var(--border);
      border-radius: 8px;
      -webkit-overflow-scrolling: touch;
    }
    .article table {
      border-collapse: collapse;
      width: 100%;
      border-spacing: 0;
      font-size: 14px;
    }
    .article th, .article td {
      border: 1px solid var(--border);
      padding: 10px 14px;
      text-align: left;
    }
    .article th {
      background: var(--code-bg);
      font-weight: 600;
    }
    .article tr:nth-child(even) td {
      background: var(--table-alt-bg);
    }

    /* Code blocks */
    .article pre {
      background: var(--code-bg);
      border: 1px solid var(--border);
      padding: 14px 18px;
      border-radius: 8px;
      overflow-x: auto;
      font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, "Liberation Mono", monospace;
      font-size: 13.5px;
      line-height: 1.55;
      margin-bottom: 1.3em;
    }
    .article code {
      background: var(--code-bg);
      border: 1px solid var(--border);
      padding: 2px 6px;
      border-radius: 4px;
      font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, "Liberation Mono", monospace;
      font-size: 0.9em;
    }
    .article pre code {
      background: transparent;
      border: none;
      padding: 0;
      font-size: inherit;
    }

    /* Blockquote */
    .article blockquote {
      border-left: 4px solid var(--primary);
      padding: 10px 16px;
      color: var(--text-muted);
      background: var(--card-bg);
      border-radius: 0 8px 8px 0;
      margin: 1.2em 0;
    }

    /* Horizontal line */
    .article hr {
      border: none;
      border-top: 1px solid var(--border);
      margin: 2em 0;
    }

    /* Links & Images */
    .article a {
      color: var(--primary);
      text-decoration: underline;
      text-underline-offset: 3px;
    }
    .article img {
      max-width: 100%;
      height: auto;
      border-radius: 8px;
      margin: 1em 0;
      border: 1px solid var(--border);
    }
    .article-chunk {
      display: flow-root;
      box-sizing: border-box;
    }
    .article-chunk[data-dehydrated="1"] {
      box-sizing: border-box;
      overflow: hidden;
      contain: layout style;
    }
    .segment-bar {
      max-width: 840px;
      margin: 0 auto 18px;
      padding: 8px 12px;
      border-radius: 8px;
      background: var(--card-bg);
      border: 1px solid var(--border);
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      font-size: 13px;
      color: var(--text-muted);
    }
    .segment-actions {
      display: flex;
      gap: 8px;
    }
    .segment-link {
      padding: 4px 10px;
      font-size: 12px;
    }
    .segment-sentinel {
      max-width: 840px;
      margin: 20px auto 0;
      padding: 12px;
      text-align: center;
      font-size: 13px;
      color: var(--text-muted);
    }
    .print-incomplete-banner {
      display: none;
    }
    @media print {
      .top-nav, .segment-bar, .segment-sentinel {
        display: none !important;
      }
      body[data-loaded-all="0"] .print-incomplete-banner {
        display: block;
        margin: 0 0 14px;
        padding: 8px 12px;
        border: 1px solid #d97706;
        border-radius: 6px;
        font-size: 12px;
        color: #92400e;
        background: #fef3c7;
      }
    }
  </style>
</head>
<body>
  <div class="top-nav">
    <a href="/" class="nav-btn">${this.escapeHtml(this.tr(lang, 'lanShare.webBackToList'))}</a>
    <a href="/api/download/${fileId}" class="nav-btn">${this.escapeHtml(this.tr(lang, 'lanShare.webDownloadSource'))}</a>
  </div>
  ${segmentedBannerHtml}
  ${isSegmented ? `<div class="print-incomplete-banner">${this.escapeHtml(isZh ? '提示：后续分段尚未同步拉取完成，建议使用页面顶部「🖨 打印全文」按钮打印完整文档。' : 'Note: Remaining sections were not yet loaded; use the "Print All" button for full output.')}</div>` : ''}
  <div class="article" id="article-root">
    ${safeBody}
  </div>
  ${segmentedFooterHtml}
  ${segmentedScriptHtml}
  ${autoPrintScriptHtml}
</body>
</html>`
  }

  private convertMarkdownToHtml(md: string): string {
    return renderSafeMarkdownHtml(md)
  }

  private escapeHtml(str: string): string {
    return escapeHtml(str)
  }

  private formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  }
}
