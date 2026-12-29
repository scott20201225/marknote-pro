import { createHash } from 'crypto'
import * as path from 'path'
import * as fs from 'fs'
import { pipeline } from 'stream/promises'
import type { ISftpItem, ISftpTransferProgress } from '../../shared/types/terminal'

const MAX_FILENAME_BYTES = 255

/**
 * Generates a sibling `.tmp` download path in the same directory as `localPath`
 * while guaranteeing the temp basename stays within 255 UTF-8 bytes.
 */
export function buildTempDownloadPath(localPath: string): string {
  const dir = path.dirname(localPath)
  const base = path.basename(localPath)
  const suffix = `.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  const candidate = `${base}${suffix}`
  if (Buffer.byteLength(candidate, 'utf8') <= MAX_FILENAME_BYTES) {
    return path.join(dir, candidate)
  }
  const hash = createHash('sha256').update(base).digest('hex').slice(0, 16)
  const safeSuffix = `-${hash}${suffix}`
  const maxPrefixBytes = Math.max(8, MAX_FILENAME_BYTES - Buffer.byteLength(safeSuffix, 'utf8'))
  let prefix = base
  while (prefix.length > 0 && Buffer.byteLength(prefix, 'utf8') > maxPrefixBytes) {
    prefix = prefix.slice(0, -1)
  }
  return path.join(dir, `${prefix}${safeSuffix}`)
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
    const stats = await fs.promises.stat(localPath)
    if (!stats.isFile()) {
      throw new Error('Only regular files can be uploaded')
    }
    const totalBytes = stats.size
    const fileName = path.basename(localPath)
    const transferId = options?.transferId || `up_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    const signal = options?.signal
    const canStream =
      !sftp?.isShellSftp
      && typeof sftp?.createReadStream === 'function'
      && typeof sftp?.createWriteStream === 'function'

    if (signal && canStream) {
      const readStream = fs.createReadStream(localPath)
      const writeStream = sftp.createWriteStream(remotePath)
      let transferred = 0
      let lastTime = Date.now()
      let lastBytes = 0
      readStream.on('data', (chunk: Buffer | string) => {
        transferred += Buffer.byteLength(chunk)
        const now = Date.now()
        const timeDiff = (now - lastTime) / 1000
        let speedStr = '0 B/s'
        if (timeDiff > 0.5) {
          const byteDiff = transferred - lastBytes
          speedStr = `${SftpManager.formatBytes(byteDiff / timeDiff)}/s`
          lastTime = now
          lastBytes = transferred
        }
        const percent = totalBytes > 0 ? Math.round((transferred / totalBytes) * 100) : 0
        onProgress({
          id: transferId,
          type: 'upload',
          localPath,
          remotePath,
          fileName,
          name: fileName,
          totalBytes,
          transferredBytes: transferred,
          percent,
          speedFormatted: speedStr,
          status: 'transferring'
        })
      })
      try {
        await pipeline(readStream, writeStream, { signal })
      } catch (err: any) {
        const cancelled = signal.aborted || /abort/i.test(String(err?.name || err?.message || ''))
        const error = cancelled ? new Error('Transfer cancelled') : err
        readStream.destroy()
        writeStream.destroy?.()
        onProgress({
          id: transferId,
          type: 'upload',
          localPath,
          remotePath,
          fileName,
          name: fileName,
          totalBytes,
          transferredBytes: transferred,
          percent: 0,
          speedFormatted: '0 B/s',
          status: 'error',
          error: error?.message || String(error)
        })
        throw error
      }
      onProgress({
        id: transferId,
        type: 'upload',
        localPath,
        remotePath,
        fileName,
        name: fileName,
        totalBytes,
        transferredBytes: totalBytes,
        percent: 100,
        speedFormatted: '完成',
        status: 'completed'
      })
      return
    }

    return new Promise((resolve, reject) => {
      let lastTime = Date.now()
      let lastBytes = 0

      sftp.fastPut(
        localPath,
        remotePath,
        {
          ...(signal ? { signal } : {}),
          step: (transferred: number, _chunk: number, total: number) => {
            const now = Date.now()
            const timeDiff = (now - lastTime) / 1000
            let speedStr = '0 B/s'

            if (timeDiff > 0.5) {
              const byteDiff = transferred - lastBytes
              speedStr = `${SftpManager.formatBytes(byteDiff / timeDiff)}/s`
              lastTime = now
              lastBytes = transferred
            }

            const percent = total > 0 ? Math.round((transferred / total) * 100) : 0

            onProgress({
              id: transferId,
              type: 'upload',
              localPath,
              remotePath,
              fileName,
              name: fileName,
              totalBytes: total,
              transferredBytes: transferred,
              percent,
              speedFormatted: speedStr,
              status: 'transferring'
            })
          }
        },
        (err: any) => {
          if (err) {
            const error = signal?.aborted ? new Error('Transfer cancelled') : err
            onProgress({
              id: transferId,
              type: 'upload',
              localPath,
              remotePath,
              fileName,
              name: fileName,
              totalBytes,
              transferredBytes: 0,
              percent: 0,
              speedFormatted: '0 B/s',
              status: 'error',
              error: error?.message || String(error)
            })
            return reject(error)
          }

          onProgress({
            id: transferId,
            type: 'upload',
            localPath,
            remotePath,
            fileName,
            name: fileName,
            totalBytes,
            transferredBytes: totalBytes,
            percent: 100,
            speedFormatted: '完成',
            status: 'completed'
          })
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
    const fileName = path.posix.basename(remotePath)
    const transferId = options?.transferId || `down_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    const signal = options?.signal
    // Download into a sibling .tmp file first so failed/aborted transfers never overwrite existing files
    const tempPath = buildTempDownloadPath(localPath)
    const canStream =
      !sftp?.isShellSftp
      && typeof sftp?.createReadStream === 'function'
      && typeof sftp?.createWriteStream === 'function'

    if (signal && canStream) {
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
      let lastTime = Date.now()
      let lastBytes = 0
      readStream.on('data', (chunk: Buffer | string) => {
        transferred += Buffer.byteLength(chunk)
        const now = Date.now()
        const timeDiff = (now - lastTime) / 1000
        let speedStr = '0 B/s'
        if (timeDiff > 0.5) {
          const byteDiff = transferred - lastBytes
          speedStr = `${SftpManager.formatBytes(byteDiff / timeDiff)}/s`
          lastTime = now
          lastBytes = transferred
        }
        const percent = total > 0 ? Math.round((transferred / total) * 100) : 0
        onProgress({
          id: transferId,
          type: 'download',
          localPath,
          remotePath,
          fileName,
          name: fileName,
          totalBytes: total,
          transferredBytes: transferred,
          percent,
          speedFormatted: speedStr,
          status: 'transferring'
        })
      })
      try {
        await pipeline(readStream, writeStream, { signal })
      } catch (err: any) {
        const cancelled = signal.aborted || /abort/i.test(String(err?.name || err?.message || ''))
        const error = cancelled ? new Error('Transfer cancelled') : err
        readStream.destroy()
        writeStream.destroy()
        await fs.promises.unlink(tempPath).catch(() => {})
        onProgress({
          id: transferId,
          type: 'download',
          localPath,
          remotePath,
          fileName,
          name: fileName,
          totalBytes: total,
          transferredBytes: transferred,
          percent: 0,
          speedFormatted: '0 B/s',
          status: 'error',
          error: error?.message || String(error)
        })
        throw error
      }
      try {
        await fs.promises.rename(tempPath, localPath)
      } catch (renameErr: any) {
        await fs.promises.unlink(tempPath).catch(() => {})
        onProgress({
          id: transferId,
          type: 'download',
          localPath,
          remotePath,
          fileName,
          name: fileName,
          totalBytes: total,
          transferredBytes: transferred,
          percent: 0,
          speedFormatted: '0 B/s',
          status: 'error',
          error: renameErr?.message || String(renameErr)
        })
        throw renameErr
      }
      onProgress({
        id: transferId,
        type: 'download',
        localPath,
        remotePath,
        fileName,
        name: fileName,
        totalBytes: total || transferred,
        transferredBytes: total || transferred,
        percent: 100,
        speedFormatted: '完成',
        status: 'completed'
      })
      return
    }

    return new Promise((resolve, reject) => {
      let lastTime = Date.now()
      let lastBytes = 0
      let latestTotal = 0
      let latestTransferred = 0

      sftp.fastGet(
        remotePath,
        tempPath,
        {
          ...(signal ? { signal } : {}),
          step: (transferred: number, _chunk: number, total: number) => {
            const now = Date.now()
            const timeDiff = (now - lastTime) / 1000
            let speedStr = '0 B/s'

            if (timeDiff > 0.5) {
              const byteDiff = transferred - lastBytes
              speedStr = `${SftpManager.formatBytes(byteDiff / timeDiff)}/s`
              lastTime = now
              lastBytes = transferred
            }

            latestTotal = total
            latestTransferred = transferred
            const percent = total > 0 ? Math.round((transferred / total) * 100) : 0

            onProgress({
              id: transferId,
              type: 'download',
              localPath,
              remotePath,
              fileName,
              name: fileName,
              totalBytes: total,
              transferredBytes: transferred,
              percent,
              speedFormatted: speedStr,
              status: 'transferring'
            })
          }
        },
        async (err: any) => {
          let renamed = false
          try {
            if (err) {
              const error = signal?.aborted ? new Error('Transfer cancelled') : err
              await fs.promises.unlink(tempPath).catch(() => {})
              onProgress({
                id: transferId,
                type: 'download',
                localPath,
                remotePath,
                fileName,
                name: fileName,
                totalBytes: latestTotal,
                transferredBytes: latestTransferred,
                percent: 0,
                speedFormatted: '0 B/s',
                status: 'error',
                error: error?.message || String(error)
              })
              return reject(error)
            }

            try {
              await fs.promises.rename(tempPath, localPath)
              renamed = true
            } catch (renameErr: any) {
              await fs.promises.unlink(tempPath).catch(() => {})
              onProgress({
                id: transferId,
                type: 'download',
                localPath,
                remotePath,
                fileName,
                name: fileName,
                totalBytes: latestTotal,
                transferredBytes: latestTransferred,
                percent: 0,
                speedFormatted: '0 B/s',
                status: 'error',
                error: renameErr?.message || String(renameErr)
              })
              return reject(renameErr)
            }

            onProgress({
              id: transferId,
              type: 'download',
              localPath,
              remotePath,
              fileName,
              name: fileName,
              totalBytes: latestTotal,
              transferredBytes: latestTotal,
              percent: 100,
              speedFormatted: '完成',
              status: 'completed'
            })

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

  private static formatBytes(bytes: number): string {
    if (bytes === 0) return '0 B'
    const k = 1024
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB']
    const i = Math.floor(Math.log(bytes) / Math.log(k))
    return `${(bytes / Math.pow(k, i)).toFixed(1)} ${sizes[i]}`
  }
}
