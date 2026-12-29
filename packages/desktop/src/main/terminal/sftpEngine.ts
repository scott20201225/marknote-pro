import { createHash } from 'crypto'
import * as path from 'path'
import * as fs from 'fs'
import { pipeline } from 'stream/promises'
import type { ISftpItem, ISftpTransferProgress } from '../../shared/types/terminal'

const MAX_FILENAME_BYTES = 255
const SFTP_CONCURRENT_WORKERS = 64
const SFTP_CHUNK_SIZE = 32 * 1024
const PROGRESS_EMIT_INTERVAL_MS = 200
const SPEED_SAMPLE_INTERVAL_MS = 500

function buildTempTransferPath(targetPath: string, pathImpl: typeof path | typeof path.posix): string {
  const dir = pathImpl.dirname(targetPath)
  const base = pathImpl.basename(targetPath)
  const suffix = `.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  const candidate = `${base}${suffix}`
  if (Buffer.byteLength(candidate, 'utf8') <= MAX_FILENAME_BYTES) {
    return pathImpl.join(dir, candidate)
  }
  const hash = createHash('sha256').update(base).digest('hex').slice(0, 16)
  const safeSuffix = `-${hash}${suffix}`
  const maxPrefixBytes = Math.max(8, MAX_FILENAME_BYTES - Buffer.byteLength(safeSuffix, 'utf8'))
  let prefix = base
  while (prefix.length > 0 && Buffer.byteLength(prefix, 'utf8') > maxPrefixBytes) {
    prefix = prefix.slice(0, -1)
  }
  return pathImpl.join(dir, `${prefix}${safeSuffix}`)
}

/**
 * Generates a sibling `.tmp` download path in the same directory as `localPath`
 * while guaranteeing the temp basename stays within 255 UTF-8 bytes.
 */
export function buildTempDownloadPath(localPath: string): string {
  return buildTempTransferPath(localPath, path)
}

/**
 * Generates a sibling `.tmp` upload path in the same POSIX remote directory
 * while guaranteeing the temp basename stays within 255 UTF-8 bytes.
 */
export function buildTempUploadPath(remotePath: string): string {
  return buildTempTransferPath(remotePath, path.posix)
}

function createTransferCancelledError(): Error & { code: string } {
  const err = new Error('Transfer cancelled') as Error & { code: string }
  err.code = 'SFTP_TRANSFER_CANCELLED'
  return err
}

function clampTransferringPercent(transferred: number, total: number): number {
  if (total <= 0) return 0
  return Math.min(99, Math.round((transferred / total) * 100))
}

interface TransferProgressReporter {
  transferring: (transferredBytes: number, totalBytes: number, force?: boolean) => void
  completed: (totalBytes: number) => void
  error: (err: unknown, totalBytes: number, transferredBytes: number) => void
}

function createTransferProgressReporter(options: {
  id: string
  type: 'upload' | 'download'
  localPath: string
  remotePath: string
  fileName: string
  onProgress: (progress: ISftpTransferProgress) => void
}): TransferProgressReporter {
  const { id, type, localPath, remotePath, fileName, onProgress } = options
  let lastEmitTime = 0
  let lastSpeedTime = Date.now()
  let lastSpeedBytes = 0
  let speedStr = '0 B/s'

  const base = {
    id,
    type,
    localPath,
    remotePath,
    fileName,
    name: fileName
  }

  return {
    transferring(transferredBytes: number, totalBytes: number, force = false): void {
      const now = Date.now()
      const speedElapsed = (now - lastSpeedTime) / 1000
      if (speedElapsed >= SPEED_SAMPLE_INTERVAL_MS / 1000) {
        const byteDiff = Math.max(0, transferredBytes - lastSpeedBytes)
        speedStr = `${SftpManager.formatBytes(byteDiff / speedElapsed)}/s`
        lastSpeedTime = now
        lastSpeedBytes = transferredBytes
      }

      if (!force && lastEmitTime !== 0 && now - lastEmitTime < PROGRESS_EMIT_INTERVAL_MS) {
        return
      }
      lastEmitTime = now
      onProgress({
        ...base,
        totalBytes,
        transferredBytes,
        percent: clampTransferringPercent(transferredBytes, totalBytes),
        speedFormatted: speedStr,
        status: 'transferring'
      })
    },
    completed(totalBytes: number): void {
      onProgress({
        ...base,
        totalBytes,
        transferredBytes: totalBytes,
        percent: 100,
        speedFormatted: '完成',
        status: 'completed'
      })
    },
    error(err: unknown, totalBytes: number, transferredBytes: number): void {
      const message = err instanceof Error ? err.message : String((err as any)?.message ?? err ?? 'Unknown error')
      onProgress({
        ...base,
        totalBytes,
        transferredBytes,
        percent: 0,
        speedFormatted: '0 B/s',
        status: 'error',
        error: message
      })
    }
  }
}

async function sftpOpen(sftp: any, remotePath: string, flags: string): Promise<any> {
  return new Promise((resolve, reject) => {
    sftp.open(remotePath, flags, (err: any, handle: any) => {
      if (err) return reject(err)
      resolve(handle)
    })
  })
}

async function sftpClose(sftp: any, handle: any): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.close(handle, (err: any) => {
      if (err) return reject(err)
      resolve()
    })
  })
}

async function sftpCloseSafe(sftp: any, handle: any): Promise<void> {
  if (!handle || typeof sftp?.close !== 'function') return
  await new Promise<void>((resolve) => {
    let settled = false
    const done = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(done, 500)
    try {
      sftp.close(handle, done)
    } catch {
      done()
    }
  })
}

async function sftpStatSize(sftp: any, handle: any, remotePath: string): Promise<number | null> {
  if (typeof sftp?.fstat === 'function') {
    const size = await new Promise<number | null>((resolve) => {
      try {
        sftp.fstat(handle, (err: any, stats: any) => {
          if (!err && stats && Number.isFinite(stats.size) && stats.size >= 0) {
            return resolve(stats.size)
          }
          resolve(null)
        })
      } catch {
        resolve(null)
      }
    })
    if (size !== null) return size
  }
  if (typeof sftp?.stat === 'function') {
    return new Promise<number | null>((resolve) => {
      try {
        sftp.stat(remotePath, (err: any, stats: any) => {
          if (!err && stats && Number.isFinite(stats.size) && stats.size >= 0) {
            return resolve(stats.size)
          }
          resolve(null)
        })
      } catch {
        resolve(null)
      }
    })
  }
  return null
}

async function sftpReadExact(
  sftp: any,
  handle: any,
  buf: Buffer,
  len: number,
  position: number,
  isStopped: () => boolean
): Promise<number> {
  let totalRead = 0
  while (totalRead < len) {
    if (isStopped()) throw createTransferCancelledError()
    const bytesRead = await new Promise<number>((resolve, reject) => {
      sftp.read(handle, buf, totalRead, len - totalRead, position + totalRead, (err: any, nb: number, data?: Buffer) => {
        if (err) return reject(err)
        const n = typeof nb === 'number' ? nb : 0
        if (n > 0 && Buffer.isBuffer(data) && data.buffer !== buf.buffer) {
          data.copy(buf, totalRead, 0, n)
        }
        resolve(n)
      })
    })
    if (bytesRead <= 0) {
      throw new Error('Unexpected EOF during SFTP download')
    }
    totalRead += bytesRead
  }
  return totalRead
}

async function sftpWriteAll(
  sftp: any,
  handle: any,
  buf: Buffer,
  len: number,
  position: number
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    sftp.write(handle, buf, 0, len, position, (err: any) => {
      if (err) return reject(err)
      resolve()
    })
  })
}

async function readLocalExact(
  handle: fs.promises.FileHandle,
  buf: Buffer,
  len: number,
  position: number,
  trackOp: <T>(promise: Promise<T>) => Promise<T>
): Promise<number> {
  let totalRead = 0
  while (totalRead < len) {
    const { bytesRead } = await trackOp(handle.read(buf, totalRead, len - totalRead, position + totalRead))
    if (bytesRead <= 0) {
      throw new Error('Unexpected EOF while reading local file')
    }
    totalRead += bytesRead
  }
  return totalRead
}

async function writeLocalExact(
  handle: fs.promises.FileHandle,
  buf: Buffer,
  len: number,
  position: number,
  trackOp: <T>(promise: Promise<T>) => Promise<T>
): Promise<void> {
  let totalWritten = 0
  while (totalWritten < len) {
    const { bytesWritten } = await trackOp(handle.write(buf, totalWritten, len - totalWritten, position + totalWritten))
    if (bytesWritten <= 0) {
      throw new Error('Failed to write downloaded bytes to local temp file')
    }
    totalWritten += bytesWritten
  }
}

async function drainPendingOps(pendingOps: Set<Promise<unknown>>): Promise<void> {
  while (pendingOps.size > 0) {
    await Promise.allSettled(Array.from(pendingOps))
  }
}

async function runConcurrentTransferPool(options: {
  totalBytes: number
  chunkSize?: number
  maxWorkers?: number
  signal?: AbortSignal
  processChunk: (offset: number, len: number, buf: Buffer, isStopped: () => boolean) => Promise<void>
}): Promise<void> {
  const { totalBytes, signal, processChunk } = options
  const chunkSize = options.chunkSize ?? SFTP_CHUNK_SIZE
  const maxWorkers = options.maxWorkers ?? SFTP_CONCURRENT_WORKERS

  if (signal?.aborted) {
    throw createTransferCancelledError()
  }
  if (totalBytes <= 0) return

  const workerCount = Math.min(maxWorkers, Math.max(1, Math.ceil(totalBytes / chunkSize)))
  let nextOffset = 0
  let stopped = false
  let abortReject: ((err: Error) => void) | null = null

  const abortPromise = new Promise<never>((_resolve, reject) => {
    abortReject = reject
  })
  const onAbort = (): void => {
    stopped = true
    abortReject?.(createTransferCancelledError())
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  const runWorker = async (): Promise<void> => {
    const buf = Buffer.allocUnsafe(Math.min(chunkSize, totalBytes))
    while (!stopped && !signal?.aborted) {
      const offset = nextOffset
      if (offset >= totalBytes) break
      const len = Math.min(chunkSize, totalBytes - offset)
      nextOffset = offset + len
      await processChunk(offset, len, buf, () => stopped || Boolean(signal?.aborted))
    }
  }

  const workersPromise = Promise.all(
    Array.from({ length: workerCount }, () =>
      runWorker().catch((err) => {
        stopped = true
        throw err
      })
    )
  )
  // Prevent unhandled rejection if a worker fails after abortPromise already rejected
  workersPromise.catch(() => {})

  try {
    await Promise.race([workersPromise, abortPromise])
  } finally {
    stopped = true
    signal?.removeEventListener('abort', onAbort)
  }
}

async function closeStreamSafe(stream: any): Promise<void> {
  if (!stream) return
  if ('isClosed' in stream && stream.isClosed) return

  await new Promise<void>((resolve) => {
    let settled = false
    const done = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(done, 'isClosed' in stream ? 500 : 20)
    try {
      if (typeof stream.once === 'function') {
        stream.once('close', done)
        stream.once('error', done)
      }
      if (typeof stream.close === 'function' && !stream.destroyed) {
        stream.close(done)
      } else {
        stream.destroy?.()
        if (!('isClosed' in stream)) {
          done()
        }
      }
    } catch {
      done()
    }
  })
}

async function unlinkRemoteSafe(sftp: any, remotePath: string): Promise<void> {
  if (typeof sftp?.unlink !== 'function') return
  await new Promise<void>((resolve) => {
    try {
      sftp.unlink(remotePath, () => resolve())
    } catch {
      resolve()
    }
  })
}

async function statRemoteExists(sftp: any, remotePath: string): Promise<boolean> {
  if (typeof sftp?.stat !== 'function') return true
  return new Promise<boolean>((resolve) => {
    try {
      sftp.stat(remotePath, (err: any) => resolve(!err))
    } catch {
      resolve(false)
    }
  })
}

async function promoteRemoteTempFile(sftp: any, tempPath: string, remotePath: string): Promise<void> {
  if (typeof sftp?.ext_openssh_rename === 'function') {
    const extOk = await new Promise<boolean>((resolve) => {
      try {
        sftp.ext_openssh_rename(tempPath, remotePath, (err: any) => resolve(!err))
      } catch {
        resolve(false)
      }
    })
    if (extOk) return
  }

  try {
    await SftpManager.rename(sftp, tempPath, remotePath)
  } catch (renameErr) {
    // Standard SFTPv3 rename fails when destination already exists. Move the
    // existing target to a backup name first so a failed replacement cannot
    // destroy the previous file; restore it on failure.
    const exists = await statRemoteExists(sftp, remotePath)
    if (!exists) {
      await unlinkRemoteSafe(sftp, tempPath)
      throw renameErr
    }
    const backupPath = buildTempUploadPath(remotePath)
    try {
      await SftpManager.rename(sftp, remotePath, backupPath)
    } catch (backupErr) {
      await unlinkRemoteSafe(sftp, tempPath)
      throw backupErr
    }
    try {
      await SftpManager.rename(sftp, tempPath, remotePath)
    } catch (replaceErr) {
      try {
        await SftpManager.rename(sftp, backupPath, remotePath)
      } catch (restoreErr) {
        // Leave the backup file in place if restoration also fails so data is recoverable.
        await unlinkRemoteSafe(sftp, tempPath)
        throw restoreErr
      }
      await unlinkRemoteSafe(sftp, tempPath)
      throw replaceErr
    }
    await unlinkRemoteSafe(sftp, backupPath)
  }
}

export class SftpManager {
  public static async listDir(sftp: any, dirPath: string): Promise<ISftpItem[]> {
    const run = async (client: any): Promise<ISftpItem[]> => {
      const rawPath = (!dirPath || dirPath === '.') ? '.' : dirPath
      const resolvedPath = await new Promise<string>((resolve) => {
        client.realpath(rawPath, (err: any, target: string) => {
          if (err || !target) resolve(rawPath === '.' ? '/' : rawPath)
          else resolve(target)
        })
      })

      return new Promise((resolve, reject) => {
        client.readdir(resolvedPath, (err: any, list: any[]) => {
          if (err) return reject(err)

          const items: ISftpItem[] = (list || []).map((file) => {
            const isDir = file.longname ? file.longname.startsWith('d') : false
            const isSymlink = file.longname ? file.longname.startsWith('l') : false
            const size = file.attrs?.size || 0
            const modifyTime = (file.attrs?.mtime || 0) * 1000

            return {
              name: file.filename,
              path: path.posix.join(resolvedPath, file.filename),
              isDirectory: isDir,
              isSymlink,
              size,
              sizeFormatted: SftpManager.formatBytes(size),
              modifyTime,
              permissions: file.longname ? file.longname.split(' ')[0] : ''
            }
          })

          // Sort folders first, then alphabetically
          items.sort((a, b) => {
            if (a.isDirectory && !b.isDirectory) return -1
            if (!a.isDirectory && b.isDirectory) return 1
            return a.name.localeCompare(b.name)
          })

          ;(items as any).currentPath = resolvedPath
          resolve(items)
        })
      })
    }

    if (typeof sftp?.withPinnedRoute === 'function') {
      return sftp.withPinnedRoute(run)
    }
    return run(sftp)
  }

  public static async uploadFile(
    sftp: any,
    localPath: string,
    remotePath: string,
    onProgress: (progress: ISftpTransferProgress) => void,
    options?: { transferId?: string; signal?: AbortSignal }
  ): Promise<void> {
    const run = async (client: any): Promise<void> => SftpManager.uploadFileWithClient(client, localPath, remotePath, onProgress, options)
    if (typeof sftp?.withPinnedRoute === 'function') {
      return sftp.withPinnedRoute(run)
    }
    return run(sftp)
  }

  private static async uploadFileWithClient(
    sftp: any,
    localPath: string,
    remotePath: string,
    onProgress: (progress: ISftpTransferProgress) => void,
    options?: { transferId?: string; signal?: AbortSignal }
  ): Promise<void> {
    const stats = await fs.promises.stat(localPath)
    if (!stats.isFile()) {
      throw new Error('Only regular files can be uploaded')
    }
    const totalBytes = stats.size
    const fileName = path.basename(localPath)
    const transferId = options?.transferId || `up_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    const signal = options?.signal
    const reporter = createTransferProgressReporter({
      id: transferId,
      type: 'upload',
      localPath,
      remotePath,
      fileName,
      onProgress
    })
    const canConcurrent =
      !sftp?.isShellSftp
      && typeof sftp?.open === 'function'
      && typeof sftp?.write === 'function'
      && typeof sftp?.close === 'function'

    if (canConcurrent) {
      if (signal?.aborted) {
        const error = createTransferCancelledError()
        reporter.error(error, totalBytes, 0)
        throw error
      }
      const canRename = typeof sftp?.rename === 'function' || typeof sftp?.ext_openssh_rename === 'function'
      const tempRemotePath = canRename ? buildTempUploadPath(remotePath) : remotePath
      const pendingLocalOps = new Set<Promise<unknown>>()
      const trackLocalOp = <T>(p: Promise<T>): Promise<T> => {
        pendingLocalOps.add(p)
        p.finally(() => pendingLocalOps.delete(p)).catch(() => {})
        return p
      }
      let localHandle: fs.promises.FileHandle | null = null
      let remoteHandle: any = null
      let transferred = 0

      try {
        localHandle = await fs.promises.open(localPath, 'r')
        remoteHandle = await sftpOpen(sftp, tempRemotePath, 'w')
        reporter.transferring(0, totalBytes, true)

        await runConcurrentTransferPool({
          totalBytes,
          signal,
          processChunk: async (offset, len, buf, isStopped) => {
            if (isStopped() || !localHandle) throw createTransferCancelledError()
            const readLen = await readLocalExact(localHandle, buf, len, offset, trackLocalOp)
            if (isStopped()) throw createTransferCancelledError()
            await sftpWriteAll(sftp, remoteHandle, buf, readLen, offset)
            if (isStopped()) throw createTransferCancelledError()
            transferred += readLen
            reporter.transferring(transferred, totalBytes)
          }
        })

        await drainPendingOps(pendingLocalOps)
        await localHandle.close()
        localHandle = null
        await sftpClose(sftp, remoteHandle)
        remoteHandle = null

        if (canRename) {
          await promoteRemoteTempFile(sftp, tempRemotePath, remotePath)
        }
      } catch (err: any) {
        const cancelled = signal?.aborted || /abort/i.test(String(err?.name || err?.message || '')) || err?.code === 'SFTP_TRANSFER_CANCELLED'
        const error = cancelled ? createTransferCancelledError() : err
        await drainPendingOps(pendingLocalOps)
        if (localHandle) {
          await localHandle.close().catch(() => {})
          localHandle = null
        }
        if (remoteHandle) {
          await sftpCloseSafe(sftp, remoteHandle)
          remoteHandle = null
        }
        if (canRename || cancelled) {
          await unlinkRemoteSafe(sftp, tempRemotePath)
        }
        reporter.error(error, totalBytes, transferred)
        throw error
      }

      reporter.completed(totalBytes)
      return
    }

    const canStream =
      !sftp?.isShellSftp
      && typeof sftp?.createReadStream === 'function'
      && typeof sftp?.createWriteStream === 'function'

    if (signal && canStream) {
      if (signal.aborted) {
        const error = createTransferCancelledError()
        reporter.error(error, totalBytes, 0)
        throw error
      }
      const canRename = typeof sftp?.rename === 'function' || typeof sftp?.ext_openssh_rename === 'function'
      const tempRemotePath = canRename ? buildTempUploadPath(remotePath) : remotePath
      const readStream = fs.createReadStream(localPath)
      const writeStream = sftp.createWriteStream(tempRemotePath)
      let transferred = 0
      readStream.on('data', (chunk: Buffer | string) => {
        transferred += Buffer.byteLength(chunk)
        reporter.transferring(transferred, totalBytes)
      })
      try {
        await pipeline(readStream, writeStream, { signal })
        await closeStreamSafe(writeStream)
        if (canRename) {
          await promoteRemoteTempFile(sftp, tempRemotePath, remotePath)
        }
      } catch (err: any) {
        const cancelled = signal.aborted || /abort/i.test(String(err?.name || err?.message || ''))
        const error = cancelled ? createTransferCancelledError() : err
        readStream.destroy()
        await closeStreamSafe(writeStream)
        if (canRename || cancelled) {
          await unlinkRemoteSafe(sftp, tempRemotePath)
        }
        reporter.error(error, totalBytes, transferred)
        throw error
      }
      reporter.completed(totalBytes)
      return
    }

    return new Promise((resolve, reject) => {
      sftp.fastPut(
        localPath,
        remotePath,
        {
          ...(signal ? { signal } : {}),
          step: (transferred: number, _chunk: number, total: number) => {
            reporter.transferring(transferred, total)
          }
        },
        (err: any) => {
          if (err) {
            const error = signal?.aborted ? createTransferCancelledError() : err
            reporter.error(error, totalBytes, 0)
            return reject(error)
          }

          reporter.completed(totalBytes)
          resolve()
        }
      )
    })
  }

  public static async downloadFile(
    sftp: any,
    remotePath: string,
    localPath: string,
    onProgress: (progress: ISftpTransferProgress) => void,
    options?: { transferId?: string; signal?: AbortSignal }
  ): Promise<void> {
    const run = async (client: any): Promise<void> => SftpManager.downloadFileWithClient(client, remotePath, localPath, onProgress, options)
    if (typeof sftp?.withPinnedRoute === 'function') {
      return sftp.withPinnedRoute(run)
    }
    return run(sftp)
  }

  private static async downloadFileWithClient(
    sftp: any,
    remotePath: string,
    localPath: string,
    onProgress: (progress: ISftpTransferProgress) => void,
    options?: { transferId?: string; signal?: AbortSignal }
  ): Promise<void> {
    const fileName = path.posix.basename(remotePath)
    const transferId = options?.transferId || `down_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    const signal = options?.signal
    // Download into a sibling .tmp file first so failed/aborted transfers never overwrite existing files
    const tempPath = buildTempDownloadPath(localPath)
    const reporter = createTransferProgressReporter({
      id: transferId,
      type: 'download',
      localPath,
      remotePath,
      fileName,
      onProgress
    })
    const canConcurrent =
      !sftp?.isShellSftp
      && typeof sftp?.open === 'function'
      && typeof sftp?.read === 'function'
      && typeof sftp?.close === 'function'
      && (typeof sftp?.fstat === 'function' || typeof sftp?.stat === 'function')

    if (canConcurrent) {
      if (signal?.aborted) {
        const error = createTransferCancelledError()
        reporter.error(error, 0, 0)
        throw error
      }

      const pendingLocalOps = new Set<Promise<unknown>>()
      const trackLocalOp = <T>(p: Promise<T>): Promise<T> => {
        pendingLocalOps.add(p)
        p.finally(() => pendingLocalOps.delete(p)).catch(() => {})
        return p
      }
      let remoteHandle: any = null
      let localHandle: fs.promises.FileHandle | null = null
      let total = 0
      let transferred = 0
      let fellBackToStream = false

      try {
        remoteHandle = await sftpOpen(sftp, remotePath, 'r')
        const remoteSize = await sftpStatSize(sftp, remoteHandle, remotePath)
        if (remoteSize === null) {
          fellBackToStream = true
          await sftpCloseSafe(sftp, remoteHandle)
          remoteHandle = null
        } else {
          total = remoteSize
          localHandle = await fs.promises.open(tempPath, 'w')
          reporter.transferring(0, total, true)

          await runConcurrentTransferPool({
            totalBytes: total,
            signal,
            processChunk: async (offset, len, buf, isStopped) => {
              if (isStopped() || !localHandle) throw createTransferCancelledError()
              const readLen = await sftpReadExact(sftp, remoteHandle, buf, len, offset, isStopped)
              if (isStopped() || !localHandle) throw createTransferCancelledError()
              await writeLocalExact(localHandle, buf, readLen, offset, trackLocalOp)
              if (isStopped()) throw createTransferCancelledError()
              transferred += readLen
              reporter.transferring(transferred, total)
            }
          })

          await drainPendingOps(pendingLocalOps)
          await localHandle.close()
          localHandle = null
          await sftpClose(sftp, remoteHandle)
          remoteHandle = null

          await fs.promises.rename(tempPath, localPath)
          reporter.completed(total)
          return
        }
      } catch (err: any) {
        const cancelled = signal?.aborted || /abort/i.test(String(err?.name || err?.message || '')) || err?.code === 'SFTP_TRANSFER_CANCELLED'
        const error = cancelled ? createTransferCancelledError() : err
        await drainPendingOps(pendingLocalOps)
        if (localHandle) {
          await localHandle.close().catch(() => {})
          localHandle = null
        }
        if (remoteHandle) {
          await sftpCloseSafe(sftp, remoteHandle)
          remoteHandle = null
        }
        await fs.promises.unlink(tempPath).catch(() => {})
        reporter.error(error, total, transferred)
        throw error
      }
      if (!fellBackToStream) return
    }

    const canStream =
      !sftp?.isShellSftp
      && typeof sftp?.createReadStream === 'function'
      && typeof sftp?.createWriteStream === 'function'

    if (signal && canStream) {
      if (signal.aborted) {
        const error = createTransferCancelledError()
        reporter.error(error, 0, 0)
        throw error
      }
      const total = await new Promise<number>((resolve) => {
        try {
          sftp.stat(remotePath, (err: any, stats: any) => resolve(!err && stats && Number.isFinite(stats.size) ? stats.size : 0))
        } catch {
          resolve(0)
        }
      })
      const readStream = sftp.createReadStream(remotePath)
      const writeStream = fs.createWriteStream(tempPath)
      let transferred = 0
      readStream.on('data', (chunk: Buffer | string) => {
        transferred += Buffer.byteLength(chunk)
        reporter.transferring(transferred, total)
      })
      try {
        await pipeline(readStream, writeStream, { signal })
      } catch (err: any) {
        const cancelled = signal.aborted || /abort/i.test(String(err?.name || err?.message || ''))
        const error = cancelled ? createTransferCancelledError() : err
        readStream.destroy()
        writeStream.destroy()
        await fs.promises.unlink(tempPath).catch(() => {})
        reporter.error(error, total, transferred)
        throw error
      }
      try {
        await fs.promises.rename(tempPath, localPath)
      } catch (renameErr: any) {
        await fs.promises.unlink(tempPath).catch(() => {})
        reporter.error(renameErr, total, transferred)
        throw renameErr
      }
      reporter.completed(total || transferred)
      return
    }

    return new Promise((resolve, reject) => {
      let latestTotal = 0
      let latestTransferred = 0

      sftp.fastGet(
        remotePath,
        tempPath,
        {
          ...(signal ? { signal } : {}),
          step: (transferred: number, _chunk: number, total: number) => {
            latestTotal = total
            latestTransferred = transferred
            reporter.transferring(transferred, total)
          }
        },
        async (err: any) => {
          let renamed = false
          try {
            if (err) {
              const error = signal?.aborted ? createTransferCancelledError() : err
              await fs.promises.unlink(tempPath).catch(() => {})
              reporter.error(error, latestTotal, latestTransferred)
              return reject(error)
            }

            try {
              await fs.promises.rename(tempPath, localPath)
              renamed = true
            } catch (renameErr: any) {
              await fs.promises.unlink(tempPath).catch(() => {})
              reporter.error(renameErr, latestTotal, latestTransferred)
              return reject(renameErr)
            }

            reporter.completed(latestTotal)
            resolve()
          } catch (callbackErr) {
            if (!renamed) {
              await fs.promises.unlink(tempPath).catch(() => {})
            }
            reject(callbackErr)
          }
        }
      )
    })
  }

  public static async mkdir(sftp: any, remotePath: string): Promise<void> {
    return new Promise((resolve, reject) => {
      sftp.mkdir(remotePath, (err: any) => {
        if (err) return reject(err)
        resolve()
      })
    })
  }

  public static async deleteItem(sftp: any, remotePath: string, isDirectory: boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      if (isDirectory) {
        sftp.rmdir(remotePath, (err: any) => {
          if (err) return reject(err)
          resolve()
        })
      } else {
        sftp.unlink(remotePath, (err: any) => {
          if (err) return reject(err)
          resolve()
        })
      }
    })
  }

  public static async rename(sftp: any, oldPath: string, newPath: string): Promise<void> {
    return new Promise((resolve, reject) => {
      sftp.rename(oldPath, newPath, (err: any) => {
        if (err) return reject(err)
        resolve()
      })
    })
  }

  public static async readFile(sftp: any, remotePath: string, maxBytes = 2 * 1024 * 1024): Promise<string> {
    return new Promise((resolve, reject) => {
      const stream = sftp.createReadStream(remotePath)
      const chunks: Buffer[] = []
      let total = 0
      stream.on('data', (chunk: Buffer) => {
        chunks.push(chunk)
        total += chunk.length
        if (total > maxBytes) {
          stream.destroy()
          reject(new Error('File exceeds editable size limit (2MB)'))
        }
      })
      stream.on('error', (err: any) => reject(err))
      stream.on('end', () => {
        resolve(Buffer.concat(chunks).toString('utf-8'))
      })
    })
  }

  public static async writeFile(sftp: any, remotePath: string, content: string): Promise<void> {
    return new Promise((resolve, reject) => {
      sftp.writeFile(remotePath, content || '', 'utf8', (err: any) => {
        if (err) return reject(err)
        resolve()
      })
    })
  }

  public static formatBytes(bytes: number): string {
    if (bytes === 0) return '0 B'
    const k = 1024
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB']
    const i = Math.floor(Math.log(bytes) / Math.log(k))
    return `${(bytes / Math.pow(k, i)).toFixed(1)} ${sizes[i]}`
  }
}
