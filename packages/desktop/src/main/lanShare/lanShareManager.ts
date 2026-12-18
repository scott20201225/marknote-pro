import fs from 'fs'
import fsPromises from 'fs/promises'
import path from 'path'
import os from 'os'
import http from 'http'
import { app } from 'electron'
import { EventEmitter } from 'events'
import crypto from 'crypto'
import type {
  LanShareRecord,
  LanShareFileItem,
  LanShareConflictPreview,
  LanShareConflictPreviewRequest,
  LanShareDownloadBatchRequest,
  LanShareDownloadBatchResult,
  CreateLanShareOptions,
  ResumeLanShareOptions,
  DiscoveredLanShare
} from '../../shared/types/lanShare'
import { isSafeFileId } from '../../shared/safePath'
import { buildTransferPlan } from '../utils/transferConflictResolver'
import { LanShareServer } from './lanShareServer'
import { LanDiscovery } from './lanDiscovery'
import { getCurrentLanguage, t } from '../i18n'

export const MIN_LAN_SHARE_DURATION_MINUTES = 1
export const MAX_LAN_SHARE_DURATION_MINUTES = 60
export const DEFAULT_LAN_SHARE_DURATION_MINUTES = 60
export const MAX_LAN_SHARE_TOTAL_BYTES = 500 * 1024 * 1024
export const MAX_LAN_SHARE_FILES = 5000
export const MAX_LAN_SHARE_FILES_LIST_BYTES = 5 * 1024 * 1024
export const MAX_LAN_SHARE_VERIFY_BODY_BYTES = 64 * 1024

export function normalizeLanShareDurationMinutes(input?: number): number {
  if (typeof input !== 'number' || !Number.isFinite(input)) {
    return DEFAULT_LAN_SHARE_DURATION_MINUTES
  }
  return Math.min(
    MAX_LAN_SHARE_DURATION_MINUTES,
    Math.max(MIN_LAN_SHARE_DURATION_MINUTES, Math.round(input))
  )
}

export class LanShareManager extends EventEmitter {
  private shares: Map<string, LanShareRecord> = new Map()
  private servers: Map<string, LanShareServer> = new Map()
  private autoCloseTimers: Map<string, ReturnType<typeof setTimeout>> = new Map()
  private discovery: LanDiscovery
  private storagePath: string
  private appType: 'marknotepro' | 'marktextpro'
  private defaultPort: number

  constructor(appType: 'marknotepro' | 'marktextpro' = 'marknotepro') {
    super()
    this.appType = appType
    this.defaultPort = appType === 'marktextpro' ? 9627 : 9527
    this.storagePath = path.join(app.getPath('userData'), 'lan-shares.json')
    this.discovery = new LanDiscovery({ appType }, () => this.getMyShares())

    this.discovery.on('discovered-updated', (list) => {
      this.emit('discovered-updated', list)
    })
  }

  public async init(): Promise<void> {
    await this.loadPersistedShares()
    this.discovery.start()
  }

  public async cleanup(): Promise<void> {
    this.discovery.stop()
    for (const timer of this.autoCloseTimers.values()) {
      clearTimeout(timer)
    }
    this.autoCloseTimers.clear()
    for (const server of this.servers.values()) {
      try {
        await server.stop()
      } catch {}
    }
    this.servers.clear()
  }

  private clearAutoCloseTimer(id: string): void {
    const existing = this.autoCloseTimers.get(id)
    if (existing) {
      clearTimeout(existing)
      this.autoCloseTimers.delete(id)
    }
  }

  private scheduleAutoCloseTimer(record: LanShareRecord, durationMinutes?: number): void {
    this.clearAutoCloseTimer(record.id)
    const minutes = normalizeLanShareDurationMinutes(durationMinutes ?? record.durationMinutes)
    record.durationMinutes = minutes
    const delayMs = minutes * 60 * 1000
    record.expiresAt = Date.now() + delayMs
    const timer = setTimeout(() => {
      this.autoCloseTimers.delete(record.id)
      void this.stopShare(record.id).catch((err) => {
        console.warn('[LanShareManager] Auto-close stopShare failed:', record.id, err)
      })
    }, delayMs)
    timer.unref?.()
    this.autoCloseTimers.set(record.id, timer)
  }

  public getMyShares(): LanShareRecord[] {
    const list = Array.from(this.shares.values()).sort((a, b) => b.createdAt - a.createdAt)
    return JSON.parse(JSON.stringify(list))
  }

  public getDiscoveredShares(): DiscoveredLanShare[] {
    return JSON.parse(JSON.stringify(this.discovery.getDiscoveredShares()))
  }

  public async createShare(options: CreateLanShareOptions): Promise<LanShareRecord> {
    const id = `share_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`
    const fileItems: LanShareFileItem[] = []
    let totalBytes = 0

    for (const filePath of options.filePaths) {
      try {
        const stat = await fsPromises.stat(filePath)
        if (stat.isFile()) {
          if (fileItems.length >= MAX_LAN_SHARE_FILES) {
            throw new Error(t('lanShare.errTooManyFilesToShare', { max: MAX_LAN_SHARE_FILES }))
          }
          totalBytes += stat.size
          if (totalBytes > MAX_LAN_SHARE_TOTAL_BYTES) {
            throw new Error(t('lanShare.errTotalSizeExceedsLimit'))
          }
          const relPath = options.isFolder
            ? path.relative(options.rootPath, filePath)
            : path.basename(filePath)
          fileItems.push({
            id: `f_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`,
            name: path.basename(filePath),
            relativePath: relPath,
            absolutePath: filePath,
            size: stat.size,
            isDirectory: false,
            extension: path.extname(filePath),
            updatedAt: stat.mtimeMs
          })
        }
      } catch (e: any) {
        if (
          e?.message === t('lanShare.errTotalSizeExceedsLimit') ||
          e?.message === t('lanShare.errTooManyFilesToShare', { max: MAX_LAN_SHARE_FILES })
        ) {
          throw e
        }
        console.warn('[LanShareManager] Skip stat file error:', filePath, e)
      }
    }

    if (fileItems.length === 0) {
      throw new Error(t('lanShare.errNoValidFilesToShare'))
    }

    const ip = this.getLocalLanIp()
    const durationMinutes = normalizeLanShareDurationMinutes(options.durationMinutes)
    const record: LanShareRecord = {
      id,
      title: (options.title || '').trim(),
      rootPath: options.rootPath,
      isFolder: options.isFolder,
      files: fileItems,
      password: (options.password || '').trim(),
      port: this.defaultPort,
      ip,
      url: `http://${ip}:${this.defaultPort}`,
      status: 'stopped',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      durationMinutes,
      expiresAt: 0,
      requiresPasswordSetup: false
    }

    const server = new LanShareServer(record, this.appType)
    const boundPort = await server.start(record.port)
    record.port = boundPort
    record.url = `http://${ip}:${boundPort}`
    record.status = 'running'
    this.scheduleAutoCloseTimer(record, durationMinutes)

    this.shares.set(id, record)
    this.servers.set(id, server)

    this.discovery.broadcastShareOnline(record)
    await this.persistShares()
    this.emit('my-shares-updated', this.getMyShares())

    return JSON.parse(JSON.stringify(record))
  }

  public async stopShare(id: string): Promise<void> {
    this.clearAutoCloseTimer(id)
    const record = this.shares.get(id)
    const server = this.servers.get(id)
    if (server) {
      await server.stop()
      this.servers.delete(id)
    }

    if (record) {
      record.status = 'stopped'
      record.expiresAt = 0
      record.updatedAt = Date.now()
      this.discovery.broadcastShareOffline(id)
      await this.persistShares()
      this.emit('my-shares-updated', this.getMyShares())
    }
  }

  public async resumeShare(id: string, options?: ResumeLanShareOptions): Promise<LanShareRecord> {
    const record = this.shares.get(id)
    if (!record) throw new Error(t('lanShare.errShareRecordNotFound'))

    if (record.requiresPasswordSetup && options?.password === undefined) {
      throw new Error(t('lanShare.errPasswordSetupRequiredOnRestart'))
    }

    if (options?.password !== undefined) {
      record.password = options.password.trim()
      record.requiresPasswordSetup = false
    }

    // Stop existing if any
    this.clearAutoCloseTimer(id)
    const existingServer = this.servers.get(id)
    if (existingServer) {
      await existingServer.stop()
      this.servers.delete(id)
    }

    // Refresh valid file items (in case files were removed)
    const validFiles: LanShareFileItem[] = []
    let totalBytes = 0
    for (const f of record.files) {
      try {
        const stat = await fsPromises.stat(f.absolutePath)
        if (stat.isFile()) {
          if (validFiles.length >= MAX_LAN_SHARE_FILES) {
            throw new Error(t('lanShare.errTooManyFilesToShare', { max: MAX_LAN_SHARE_FILES }))
          }
          totalBytes += stat.size
          if (totalBytes > MAX_LAN_SHARE_TOTAL_BYTES) {
            throw new Error(t('lanShare.errTotalSizeExceedsLimit'))
          }
          f.size = stat.size
          f.updatedAt = stat.mtimeMs
          validFiles.push(f)
        }
      } catch (e: any) {
        if (
          e?.message === t('lanShare.errTotalSizeExceedsLimit') ||
          e?.message === t('lanShare.errTooManyFilesToShare', { max: MAX_LAN_SHARE_FILES })
        ) {
          throw e
        }
      }
    }
    if (validFiles.length === 0) {
      throw new Error(t('lanShare.errAllSharedFilesMissing'))
    }
    record.files = validFiles

    const ip = this.getLocalLanIp()
    record.ip = ip
    const server = new LanShareServer(record, this.appType)
    const port = await server.start(record.port || this.defaultPort)
    record.port = port
    record.url = `http://${ip}:${port}`
    record.status = 'running'
    record.updatedAt = Date.now()
    this.scheduleAutoCloseTimer(record, options?.durationMinutes ?? record.durationMinutes)

    this.servers.set(id, server)
    this.discovery.broadcastShareOnline(record)
    await this.persistShares()
    this.emit('my-shares-updated', this.getMyShares())

    return JSON.parse(JSON.stringify(record))
  }

  public async updateShareDuration(id: string, durationMinutes: number): Promise<LanShareRecord> {
    const record = this.shares.get(id)
    if (!record) throw new Error(t('lanShare.errShareRecordNotFound'))

    const minutes = normalizeLanShareDurationMinutes(durationMinutes)
    record.durationMinutes = minutes
    record.updatedAt = Date.now()

    if (record.status === 'running') {
      this.scheduleAutoCloseTimer(record, minutes)
    }

    await this.persistShares()
    this.emit('my-shares-updated', this.getMyShares())

    return JSON.parse(JSON.stringify(record))
  }

  public async deleteShare(id: string): Promise<void> {
    await this.stopShare(id)
    this.shares.delete(id)
    await this.persistShares()
    this.emit('my-shares-updated', this.getMyShares())
  }

  public async scanFolderFiles(targetPath: string): Promise<LanShareFileItem[]> {
    const stat = await fsPromises.stat(targetPath)
    if (stat.isFile()) {
      return [
        {
          id: `f_${Date.now()}_0`,
          name: path.basename(targetPath),
          relativePath: path.basename(targetPath),
          absolutePath: targetPath,
          size: stat.size,
          isDirectory: false,
          extension: path.extname(targetPath),
          updatedAt: stat.mtimeMs
        }
      ]
    }

    const results: LanShareFileItem[] = []

    async function walk(dir: string) {
      const entries = await fsPromises.readdir(dir, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          await walk(full)
        } else if (entry.isFile()) {
          try {
            const fileStat = await fsPromises.stat(full)
            results.push({
              id: `f_${Math.random().toString(36).substring(2, 9)}`,
              name: entry.name,
              relativePath: path.relative(targetPath, full),
              absolutePath: full,
              size: fileStat.size,
              isDirectory: false,
              extension: path.extname(entry.name),
              updatedAt: fileStat.mtimeMs
            })
          } catch {}
        }
      }
    }

    await walk(targetPath)
    return results.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
  }

  public async verifyRemotePassword(remoteUrl: string, password: string): Promise<{ success: boolean; token?: string; error?: string }> {
    return new Promise((resolve) => {
      try {
        const url = new URL('/api/verify', remoteUrl)
        const postData = JSON.stringify({ password })
        const req = http.request(
          url,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(postData),
              'Accept-Language': getCurrentLanguage()
            },
            timeout: 5000
          },
          (res) => {
            const contentLength = Number(res.headers['content-length'])
            if (Number.isFinite(contentLength) && contentLength > MAX_LAN_SHARE_VERIFY_BODY_BYTES) {
              req.destroy()
              resolve({ success: false, error: t('lanShare.errResponseTooLarge') })
              return
            }
            const chunks: Buffer[] = []
            let receivedBytes = 0
            let settled = false
            res.on('data', (c: Buffer | string) => {
              if (settled) return
              const buf = Buffer.isBuffer(c) ? c : Buffer.from(c)
              receivedBytes += buf.length
              if (receivedBytes > MAX_LAN_SHARE_VERIFY_BODY_BYTES) {
                settled = true
                req.destroy()
                resolve({ success: false, error: t('lanShare.errResponseTooLarge') })
                return
              }
              chunks.push(buf)
            })
            res.on('end', () => {
              if (settled) return
              settled = true
              const data = Buffer.concat(chunks).toString('utf8')
              try {
                const json = JSON.parse(data)
                resolve(json)
              } catch {
                if (res.statusCode === 200) {
                  resolve({ success: true })
                } else if (res.statusCode === 429) {
                  resolve({
                    success: false,
                    error: t('lanShare.errIpLocked30Min'),
                    locked: true
                  })
                } else {
                  resolve({ success: false, error: t('lanShare.errWrongPassword') })
                }
              }
            })
          }
        )

        req.on('error', (err) => {
          resolve({
            success: false,
            error: t('lanShare.errNetworkConnectFailed', { error: err.message })
          })
        })
        req.on('timeout', () => {
          req.destroy()
          resolve({ success: false, error: t('lanShare.errConnectionTimeout') })
        })
        req.write(postData)
        req.end()
      } catch (err: any) {
        resolve({ success: false, error: err.message })
      }
    })
  }

  public async fetchRemoteFiles(
    remoteUrl: string,
    token?: string
  ): Promise<{ title: string; isFolder?: boolean; rootFolderName?: string; files: any[] }> {
    return new Promise((resolve, reject) => {
      try {
        const url = new URL('/api/files', remoteUrl)
        if (token) url.searchParams.set('token', token)

        const req = http.get(
          url,
          { headers: { 'Accept-Language': getCurrentLanguage() }, timeout: 6000 },
          (res) => {
          if (res.statusCode === 429) {
            reject(new Error(t('lanShare.errIpLocked30Min')))
            return
          }
          if (res.statusCode === 401) {
            reject(new Error(t('lanShare.errPasswordRequired')))
            return
          }
          if (res.statusCode !== 200) {
            reject(new Error(t('lanShare.errRequestFailedHttp', { status: res.statusCode ?? 0 })))
            return
          }
          const contentLength = Number(res.headers['content-length'])
          if (Number.isFinite(contentLength) && contentLength > MAX_LAN_SHARE_FILES_LIST_BYTES) {
            req.destroy()
            reject(new Error(t('lanShare.errFilesListTooLarge')))
            return
          }
          const chunks: Buffer[] = []
          let receivedBytes = 0
          let settled = false
          res.on('data', (c: Buffer | string) => {
            if (settled) return
            const buf = Buffer.isBuffer(c) ? c : Buffer.from(c)
            receivedBytes += buf.length
            if (receivedBytes > MAX_LAN_SHARE_FILES_LIST_BYTES) {
              settled = true
              req.destroy()
              reject(new Error(t('lanShare.errFilesListTooLarge')))
              return
            }
            chunks.push(buf)
          })
          res.on('end', () => {
            if (settled) return
            settled = true
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
              if (!parsed || !Array.isArray(parsed.files)) {
                reject(new Error('Invalid files manifest'))
                return
              }
              if (parsed.files.length > MAX_LAN_SHARE_FILES) {
                reject(new Error(t('lanShare.errTooManyFilesToShare', { max: MAX_LAN_SHARE_FILES })))
                return
              }
              resolve(parsed)
            } catch (e) {
              reject(e)
            }
          })
        })

        req.on('error', reject)
        req.on('timeout', () => {
          req.destroy()
          reject(new Error(t('lanShare.errRequestTimeout')))
        })
      } catch (err) {
        reject(err)
      }
    })
  }

  public previewRemoteDownloadConflicts(
    request: LanShareConflictPreviewRequest
  ): LanShareConflictPreview {
    const resolvedDir = path.resolve(request.targetDir)
    const plan = buildTransferPlan({
      receiverAppType: this.appType,
      senderAppType: request.senderAppType || 'marktextpro',
      chosenDir: resolvedDir,
      workspaceRoot: request.workspaceRoot,
      pathMode: request.pathMode || 'preserve',
      conflictStrategy: 'rename',
      items: request.files.map((f) => ({
        id: f.id,
        relativePath: f.relativePath || f.name || 'shared-file',
        name: f.name || path.basename(f.relativePath || 'shared-file'),
        isDirectory: false
      }))
    })
    return {
      totalFiles: plan.totalFiles,
      conflictCount: plan.conflictCount,
      conflictSamples: plan.conflictSamples
    }
  }

  public async downloadRemoteFilesBatch(
    request: LanShareDownloadBatchRequest,
    onProgress?: (progress: { current: number; total: number; fileName: string }) => void
  ): Promise<LanShareDownloadBatchResult> {
    const resolvedDir = path.resolve(request.targetDir)
    await fsPromises.mkdir(resolvedDir, { recursive: true })

    const plan = buildTransferPlan({
      receiverAppType: this.appType,
      senderAppType: request.senderAppType || 'marktextpro',
      chosenDir: resolvedDir,
      workspaceRoot: request.workspaceRoot,
      pathMode: request.pathMode || 'preserve',
      conflictStrategy: request.conflictStrategy || 'rename',
      items: request.files.map((f) => ({
        id: f.id,
        relativePath: f.relativePath || f.name || 'shared-file',
        name: f.name || path.basename(f.relativePath || 'shared-file'),
        isDirectory: false
      }))
    })

    if (request.files.length > MAX_LAN_SHARE_FILES) {
      throw new Error(t('lanShare.errTooManyFilesToShare', { max: MAX_LAN_SHARE_FILES }))
    }

    let declaredBatchBytes = 0
    for (const f of request.files) {
      const sz = typeof f.size === 'number' && Number.isFinite(f.size) && f.size > 0 ? f.size : 0
      declaredBatchBytes += sz
      if (declaredBatchBytes > MAX_LAN_SHARE_TOTAL_BYTES) {
        throw new Error(t('lanShare.errDownloadExceedsLimit'))
      }
    }

    let downloadedCount = 0
    let renamedCount = 0
    let overwrittenCount = 0
    let skippedCount = 0
    let remainingBudget = MAX_LAN_SHARE_TOTAL_BYTES
    const total = request.files.length

    for (let i = 0; i < total; i++) {
      const file = request.files[i]!
      const decision = plan.decisions.get(file.id)
      onProgress?.({ current: i + 1, total, fileName: file.name || file.relativePath })

      if (!decision || decision.action === 'skip') {
        skippedCount++
        continue
      }

      if (remainingBudget <= 0) {
        throw new Error(t('lanShare.errDownloadExceedsLimit'))
      }

      await this.downloadRemoteFile(
        request.remoteUrl,
        file.id,
        decision.destAbsPath,
        request.token,
        request.password,
        remainingBudget,
        file.size
      )
      try {
        const st = await fsPromises.stat(decision.destAbsPath)
        remainingBudget = Math.max(0, remainingBudget - st.size)
      } catch {}

      if (decision.action === 'rename') renamedCount++
      else if (decision.action === 'overwrite') overwrittenCount++
      else downloadedCount++
    }

    return {
      totalFiles: total,
      downloadedCount,
      renamedCount,
      overwrittenCount,
      skippedCount
    }
  }

  public async downloadRemoteFile(
    remoteUrl: string,
    fileId: string,
    destPath: string,
    token?: string,
    password?: string,
    maxBytes: number = MAX_LAN_SHARE_TOTAL_BYTES,
    expectedSize?: number
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      let partPath = ''
      let settled = false
      let req: http.ClientRequest | null = null
      let resStream: http.IncomingMessage | null = null
      let fileStream: fs.WriteStream | null = null
      const fail = (err: unknown): void => {
        if (settled) return
        settled = true
        resStream?.destroy()
        req?.destroy()
        const cleanupAndReject = (): void => {
          if (partPath) {
            void fsPromises
              .rm(partPath, { force: true })
              .catch(() => {})
              .finally(() => reject(err))
          } else {
            reject(err)
          }
        }
        if (fileStream) {
          const fsToClose = fileStream
          fileStream = null
          if (fsToClose.closed) {
            cleanupAndReject()
          } else {
            fsToClose.once('close', cleanupAndReject)
            fsToClose.destroy()
          }
        } else {
          cleanupAndReject()
        }
      }

      try {
        if (!isSafeFileId(fileId)) {
          throw new Error(t('lanShare.errInvalidFileIdHeading'))
        }
        const safeMaxBytes =
          typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes >= 0
            ? maxBytes
            : MAX_LAN_SHARE_TOTAL_BYTES
        const declaredExpectedSize =
          typeof expectedSize === 'number' && Number.isFinite(expectedSize) && expectedSize >= 0
            ? expectedSize
            : undefined
        const url = new URL(`/api/download/${encodeURIComponent(fileId)}`, remoteUrl)
        const headers: Record<string, string> = {
          'Accept-Language': getCurrentLanguage(),
          'x-checksum-trailer': '1'
        }
        if (password) headers['x-share-password'] = password
        if (token) headers['x-share-token'] = token

        req = http.get(url, { headers, timeout: 30000 }, (res) => {
          resStream = res
          if (res.statusCode === 429) {
            res.resume()
            fail(new Error(t('lanShare.errIpLockedDownload')))
            return
          }
          if (res.statusCode !== 200) {
            res.resume()
            fail(new Error(t('lanShare.errDownloadFailedHttp', { status: res.statusCode ?? 0 })))
            return
          }

          const rawHeaderSize = res.headers['x-expected-size'] ?? res.headers['content-length']
          const parsedHeaderSize =
            rawHeaderSize !== undefined ? Number(String(rawHeaderSize).trim()) : NaN
          const headerExpectedSize =
            Number.isFinite(parsedHeaderSize) && parsedHeaderSize >= 0
              ? parsedHeaderSize
              : undefined

          if (headerExpectedSize !== undefined && headerExpectedSize > safeMaxBytes) {
            fail(new Error(t('lanShare.errDownloadExceedsLimit')))
            return
          }
          if (
            declaredExpectedSize !== undefined &&
            headerExpectedSize !== undefined &&
            headerExpectedSize !== declaredExpectedSize
          ) {
            fail(new Error(t('lanShare.errDownloadIntegrityFailed')))
            return
          }

          try {
            fs.mkdirSync(path.dirname(destPath), { recursive: true })
            partPath = `${destPath}.tmp.${crypto.randomBytes(4).toString('hex')}.part`
            fileStream = fs.createWriteStream(partPath)
            const sha256 = crypto.createHash('sha256')
            let receivedBytes = 0

            res.on('data', (chunk: Buffer | string) => {
              if (settled) return
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
              receivedBytes += buf.length
              if (receivedBytes > safeMaxBytes) {
                fail(new Error(t('lanShare.errDownloadExceedsLimit')))
                return
              }
              sha256.update(buf)
              if (fileStream && !fileStream.write(buf)) {
                res.pause()
              }
            })

            fileStream.on('drain', () => {
              if (!settled) res.resume()
            })

            res.on('end', () => {
              if (settled) return
              if (!res.complete) {
                fail(new Error(t('lanShare.errDownloadIncomplete')))
                return
              }
              if (headerExpectedSize !== undefined && receivedBytes !== headerExpectedSize) {
                fail(new Error(t('lanShare.errDownloadIntegrityFailed')))
                return
              }
              if (declaredExpectedSize !== undefined && receivedBytes !== declaredExpectedSize) {
                fail(new Error(t('lanShare.errDownloadIntegrityFailed')))
                return
              }
              const actualSha = sha256.digest('hex')
              const rawServerSha = res.trailers['x-content-sha256'] ?? res.headers['x-content-sha256']
              if (rawServerSha !== undefined) {
                const expectedSha = String(rawServerSha).trim().toLowerCase()
                if (!/^[a-f0-9]{64}$/.test(expectedSha) || expectedSha !== actualSha) {
                  fail(new Error(t('lanShare.errDownloadIntegrityFailed')))
                  return
                }
              }
              if (fileStream) {
                fileStream.end()
              }
            })

            res.on('aborted', () => {
              fail(new Error(t('lanShare.errDownloadIncomplete')))
            })

            res.on('close', () => {
              if (!settled && !res.complete) {
                fail(new Error(t('lanShare.errDownloadIncomplete')))
              }
            })

            res.on('error', (err) => {
              fail(err)
            })
            fileStream.on('finish', () => {
              if (!fileStream) return
              fileStream.close(() => {
                if (settled) return
                fsPromises
                  .stat(partPath)
                  .then((partStat) => {
                    if (partStat.size !== receivedBytes) {
                      throw new Error(t('lanShare.errDownloadIntegrityFailed'))
                    }
                    return fsPromises.rename(partPath, destPath)
                  })
                  .then(() => {
                    settled = true
                    resolve(destPath)
                  })
                  .catch(fail)
              })
            })
            fileStream.on('error', fail)
          } catch (ioErr) {
            fail(ioErr)
          }
        })

        req.on('error', fail)
        req.on('timeout', () => {
          fail(new Error(t('lanShare.errDownloadTimeout')))
        })
      } catch (err) {
        fail(err)
      }
    })
  }

  public getLocalLanIp(): string {
    const ifaces = os.networkInterfaces()
    for (const name of Object.keys(ifaces)) {
      const entries = ifaces[name]
      if (!entries) continue
      for (const net of entries) {
        if (net.family === 'IPv4' && !net.internal) {
          if (
            net.address.startsWith('192.168.') ||
            net.address.startsWith('10.') ||
            /^172\.(1[6-9]|2\d|3[01])\./.test(net.address)
          ) {
            return net.address
          }
        }
      }
    }
    return '127.0.0.1'
  }

  private async loadPersistedShares(): Promise<void> {
    try {
      if (fs.existsSync(this.storagePath)) {
        const content = await fsPromises.readFile(this.storagePath, 'utf8')
        const rawList = JSON.parse(content)
        let hadStalePasswords = false
        if (Array.isArray(rawList)) {
          for (const item of rawList) {
            if (typeof item?.password === 'string' && item.password.length > 0) {
              hadStalePasswords = true
            }
            // Memory-only passwords: never restore from disk; require re-setup on resume after restart
            item.status = 'stopped'
            item.password = ''
            item.expiresAt = 0
            item.durationMinutes = normalizeLanShareDurationMinutes(item.durationMinutes)
            item.requiresPasswordSetup = true
            this.shares.set(item.id, item)
          }
        }
        if (hadStalePasswords) {
          await this.persistShares()
        }
      }
    } catch (err) {
      console.warn('[LanShareManager] Failed to load persisted shares:', err)
    }
  }

  private async persistShares(): Promise<void> {
    try {
      const list = Array.from(this.shares.values()).map((record) => {
        const { password: _omittedPassword, requiresPasswordSetup: _omittedReq, ...persisted } = record
        return persisted
      })
      await fsPromises.mkdir(path.dirname(this.storagePath), { recursive: true })
      await fsPromises.writeFile(this.storagePath, JSON.stringify(list, null, 2), {
        encoding: 'utf8',
        mode: 0o600
      })
      await fsPromises.chmod(this.storagePath, 0o600).catch(() => {})
    } catch (err) {
      console.warn('[LanShareManager] Failed to persist shares:', err)
    }
  }
}

let managerInstance: LanShareManager | null = null

export function getLanShareManager(appType: 'marknotepro' | 'marktextpro' = 'marknotepro'): LanShareManager {
  if (!managerInstance) {
    managerInstance = new LanShareManager(appType)
  }
  return managerInstance
}
