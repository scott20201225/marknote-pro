import { randomBytes } from 'crypto'
import * as fs from 'fs'
import { PassThrough } from 'stream'

export type ShellFileCommandRunner = (command: string, timeoutMs: number) => Promise<string>

const READ_CHUNK_SIZE = 128 * 1024
// Interactive shells are usually in canonical mode with a line limit around 4096
// bytes, so each base64 upload chunk must stay well below that.
const WRITE_CHUNK_BYTES = 1800
const SENTINEL_PREFIX = '__MTRC_'

const isBusyError = (err: any): boolean => {
  const message = err?.message || String(err)
  return err?.code === 'BUSY' && !/timed out|interrupted|cancelled|disposed/i.test(message)
}

/**
 * Minimal ssh2 SFTP-compatible facade implemented through the active interactive
 * shell. Used for bastion entries where TCP forwarding/SFTP is blocked or would
 * otherwise operate on the bastion itself instead of the nested target shell.
 */
export class ShellSftpClient {
  private queue: Promise<void> = Promise.resolve()

  constructor(private readonly runner: ShellFileCommandRunner) {}

  public end(): void {
    // The adapter owns no transport; the terminal session owns the shell channel.
  }

  public realpath(rawPath: string, callback: (err: any, resolved?: string) => void): void {
    const target = rawPath || '.'
    // Run in a subshell so browsing SFTP never changes the interactive shell's cwd.
    this.execOk(`( CDPATH='' cd -- ${this.quote(target)} 2>/dev/null && pwd -P )`, 15000).then(
      (output) => callback(null, output.trim()),
      (err) => callback(err)
    )
  }

  public readdir(resolvedPath: string, callback: (err: any, list?: any[]) => void): void {
    const dir = resolvedPath || '.'
    const command =
      `if [ -r ${this.quote(dir)} ] && [ -x ${this.quote(dir)} ]; then ` +
      `LC_ALL=C find -- ${this.quote(dir)} -mindepth 1 -maxdepth 1 ` +
      `-printf '%y\\t%s\\t%T@\\t%m\\t%f\\0' 2>/dev/null | base64 | tr -d '\\r\\n'; ` +
      `else printf '%s' 'Permission denied'; false; fi`
    this.execOk(command, 60000).then(
      (output) => {
        const decoded = Buffer.from(output.replace(/\s+/g, ''), 'base64').toString('utf8')
        const list: any[] = []
        for (const entry of decoded.split('\0')) {
          if (!entry) continue
          const parts = entry.split('\t')
          if (parts.length < 5) continue
          const type = parts[0]
          const size = Number(parts[1]) || 0
          const mtime = Number(parts[2]) || 0
          const mode = parts[3] || ''
          const filename = parts.slice(4).join('\t')
          const typeChar = type === 'l' ? 'l' : type === 'd' ? 'd' : '-'
          list.push({
            filename,
            longname: `${typeChar}${mode} 0 0 0 ${size} 0 ${filename}`,
            attrs: {
              size,
              mtime
            }
          })
        }
        callback(null, list)
      },
      (err) => callback(err)
    )
  }

  public fastPut(
    localPath: string,
    remotePath: string,
    options: { step?: (transferred: number, chunk: number, total: number) => void } | undefined,
    callback: (err: any) => void
  ): void {
    this.uploadLocalFile(localPath, remotePath, options?.step).then(
      () => callback(null),
      (err) => callback(err)
    )
  }

  public fastGet(
    remotePath: string,
    localPath: string,
    options: { step?: (transferred: number, chunk: number, total: number) => void } | undefined,
    callback: (err: any) => void
  ): void {
    this.downloadFile(remotePath, localPath, options?.step).then(
      () => callback(null),
      (err) => callback(err)
    )
  }

  public mkdir(remotePath: string, callback: (err: any) => void): void {
    this.execOk(`mkdir -- ${this.quote(remotePath)}`, 15000).then(
      () => callback(null),
      (err) => callback(err)
    )
  }

  public rmdir(remotePath: string, callback: (err: any) => void): void {
    this.execOk(`rmdir -- ${this.quote(remotePath)}`, 15000).then(
      () => callback(null),
      (err) => callback(err)
    )
  }

  public unlink(remotePath: string, callback: (err: any) => void): void {
    this.execOk(`rm -f -- ${this.quote(remotePath)}`, 15000).then(
      () => callback(null),
      (err) => callback(err)
    )
  }

  public rename(oldPath: string, newPath: string, callback: (err: any) => void): void {
    this.execOk(`mv -f -- ${this.quote(oldPath)} ${this.quote(newPath)}`, 15000).then(
      () => callback(null),
      (err) => callback(err)
    )
  }

  public writeFile(
    remotePath: string,
    content: string,
    _encoding: string,
    callback: (err: any) => void
  ): void {
    this.writeBufferAtomic(remotePath, Buffer.from(content || '', 'utf8')).then(
      () => callback(null),
      (err) => callback(err)
    )
  }

  public createReadStream(remotePath: string): PassThrough {
    const stream = new PassThrough()
    void (async () => {
      try {
        const total = await this.fileSize(remotePath)
        let offset = 0
        let chunkIndex = 0
        while (offset < total) {
          if (stream.destroyed) return
          const chunk = await this.readChunk(remotePath, chunkIndex)
          if (stream.destroyed) return
          if (chunk.length === 0) throw new Error('读取远程文件时返回空数据')
          stream.write(chunk)
          offset += chunk.length
          chunkIndex++
        }
        if (!stream.destroyed) stream.end()
      } catch (err) {
        if (!stream.destroyed) stream.destroy(err as Error)
      }
    })()
    return stream
  }

  private quote(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task)
    this.queue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private execOk(command: string, timeoutMs = 30000, idleWaitMs = 20000): Promise<string> {
    return this.enqueue(async () => {
      const token = randomBytes(6).toString('hex')
      const wrapped = `{ ${command}; }; printf '\\n${SENTINEL_PREFIX}${token}:%s\\n' "$?"`
      const deadline = Date.now() + idleWaitMs
      let raw = ''
      for (;;) {
        try {
          raw = await this.runner(wrapped, timeoutMs)
          break
        } catch (err) {
          if (isBusyError(err) && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 200))
            continue
          }
          throw err
        }
      }
      const clean = raw.replace(/\r/g, '')
      const lines = clean.split('\n')
      let markerIndex = -1
      for (let index = lines.length - 1; index >= 0; index--) {
        if (lines[index].startsWith(`${SENTINEL_PREFIX}${token}:`)) {
          markerIndex = index
          break
        }
      }
      if (markerIndex < 0) {
        throw new Error('Shell file channel returned unexpected output')
      }
      const exitCode = Number(lines[markerIndex].slice(`${SENTINEL_PREFIX}${token}:`.length)) || 0
      const body = lines.slice(0, markerIndex).join('\n')
      if (exitCode !== 0) {
        const detail = body.trim()
        throw new Error(detail || `Remote command failed (exit ${exitCode})`)
      }
      return body
    })
  }

  private async fileSize(remotePath: string): Promise<number> {
    const output = await this.execOk(`LC_ALL=C wc -c < ${this.quote(remotePath)}`, 15000)
    const size = Number(output.trim())
    if (!Number.isFinite(size) || size < 0) throw new Error('无法读取远程文件大小')
    return size
  }

  private async readChunk(remotePath: string, chunkIndex: number): Promise<Buffer> {
    const output = await this.execOk(
      `dd if=${this.quote(remotePath)} bs=${READ_CHUNK_SIZE} skip=${chunkIndex} count=1 2>/dev/null | base64 | tr -d '\\r\\n'`,
      60000
    )
    return Buffer.from(output.replace(/\s+/g, ''), 'base64')
  }

  private async uploadLocalFile(
    localPath: string,
    remotePath: string,
    step?: (transferred: number, chunk: number, total: number) => void
  ): Promise<void> {
    const data = await fs.promises.readFile(localPath)
    await this.writeBufferAtomic(remotePath, data, step)
  }

  private async writeBufferAtomic(
    remotePath: string,
    data: Buffer,
    step?: (transferred: number, chunk: number, total: number) => void
  ): Promise<void> {
    const tempPath = `${remotePath}.mt-upload-${randomBytes(4).toString('hex')}.tmp`
    try {
      if (data.length === 0) {
        await this.execOk(`: > ${this.quote(tempPath)}`, 15000)
        step?.(0, 0, 0)
      } else {
        let offset = 0
        let first = true
        while (offset < data.length) {
          const end = Math.min(offset + WRITE_CHUNK_BYTES, data.length)
          const chunk = data.subarray(offset, end)
          const encoded = chunk.toString('base64')
          const prefix = first ? `: > ${this.quote(tempPath)}; ` : ''
          await this.execOk(`${prefix}printf '%s' ${this.quote(encoded)} | base64 -d >> ${this.quote(tempPath)} 2>/dev/null`, 20000)
          first = false
          offset = end
          step?.(offset, chunk.length, data.length)
        }
      }
      await this.execOk(`mv -f -- ${this.quote(tempPath)} ${this.quote(remotePath)}`, 15000)
    } catch (err) {
      try {
        await this.execOk(`rm -f -- ${this.quote(tempPath)}`, 5000, 2000)
      } catch {
        // ignore cleanup failure
      }
      throw err
    }
  }

  private async downloadFile(
    remotePath: string,
    localPath: string,
    step?: (transferred: number, chunk: number, total: number) => void
  ): Promise<void> {
    const total = await this.fileSize(remotePath)
    const stream = fs.createWriteStream(localPath)
    const writeChunk = (chunk: Buffer): Promise<void> =>
      new Promise((resolve, reject) => {
        stream.write(chunk, (err) => (err ? reject(err) : resolve()))
      })
    const finish = (): Promise<void> =>
      new Promise((resolve, reject) => {
        stream.end((err?: Error | null) => (err ? reject(err) : resolve()))
      })
    try {
      if (total === 0) {
        step?.(0, 0, 0)
        await finish()
        return
      }
      let offset = 0
      let chunkIndex = 0
      while (offset < total) {
        const chunk = await this.readChunk(remotePath, chunkIndex)
        if (chunk.length === 0) throw new Error('读取远程文件时返回空数据')
        await writeChunk(chunk)
        offset += chunk.length
        chunkIndex++
        step?.(Math.min(offset, total), chunk.length, total)
      }
      await finish()
    } catch (err) {
      stream.destroy()
      throw err
    }
  }
}

type SftpCallback = (err: any, ...results: any[]) => void

/**
 * SFTP facade for direct bastion entries.
 *
 * - While the terminal is still on the bastion menu, use the native SFTP
 *   subsystem on the SSH transport (the bastion host itself may allow SFTP
 *   with limited permissions).
 * - Once the user has entered a target shell, route operations through the
 *   interactive shell so SFTP follows the active target host.
 */
export class BastionSftpClient {
  private readonly shell: ShellSftpClient

  constructor(
    runner: ShellFileCommandRunner,
    private readonly getNativeSftp: () => Promise<any>,
    private readonly shouldUseNative: () => boolean,
    private readonly closeNativeSftp: () => void
  ) {
    this.shell = new ShellSftpClient(runner)
  }

  public end(): void {
    this.closeNativeSftp()
  }

  private dispatch(method: string, args: any[], callback: SftpCallback, forceNative = false): void {
    const useNative = forceNative || this.shouldUseNative()
    const clientPromise: Promise<any> = useNative ? this.getNativeSftp() : Promise.resolve(this.shell)
    clientPromise.then(
      (client) => {
        try {
          client[method](...args, (err: any, ...results: any[]) => {
            if (!useNative && err?.code === 'BASTION' && !forceNative) {
              this.dispatch(method, args, callback, true)
              return
            }
            callback(err, ...results)
          })
        } catch (err) {
          callback(err)
        }
      },
      (err) => callback(err)
    )
  }

  public realpath(rawPath: string, callback: SftpCallback): void {
    this.dispatch('realpath', [rawPath], callback)
  }

  public readdir(resolvedPath: string, callback: SftpCallback): void {
    this.dispatch('readdir', [resolvedPath], callback)
  }

  public fastPut(localPath: string, remotePath: string, options: any, callback: SftpCallback): void {
    this.dispatch('fastPut', [localPath, remotePath, options], callback)
  }

  public fastGet(remotePath: string, localPath: string, options: any, callback: SftpCallback): void {
    this.dispatch('fastGet', [remotePath, localPath, options], callback)
  }

  public mkdir(remotePath: string, callback: SftpCallback): void {
    this.dispatch('mkdir', [remotePath], callback)
  }

  public rmdir(remotePath: string, callback: SftpCallback): void {
    this.dispatch('rmdir', [remotePath], callback)
  }

  public unlink(remotePath: string, callback: SftpCallback): void {
    this.dispatch('unlink', [remotePath], callback)
  }

  public rename(oldPath: string, newPath: string, callback: SftpCallback): void {
    this.dispatch('rename', [oldPath, newPath], callback)
  }

  public writeFile(remotePath: string, content: string, encoding: string, callback: SftpCallback): void {
    this.dispatch('writeFile', [remotePath, content, encoding], callback)
  }

  public createReadStream(remotePath: string): PassThrough {
    const stream = new PassThrough()
    const start = (forceNative: boolean): void => {
      if (stream.destroyed) return
      const useNative = forceNative || this.shouldUseNative()
      const clientPromise: Promise<any> = useNative ? this.getNativeSftp() : Promise.resolve(this.shell)
      clientPromise.then(
        (client) => {
          if (stream.destroyed) return
          let inner: any
          try {
            inner = client.createReadStream(remotePath)
          } catch (err) {
            stream.destroy(err as Error)
            return
          }
          inner.on('data', (chunk: Buffer) => {
            if (!stream.destroyed) stream.write(chunk)
          })
          inner.on('end', () => {
            if (!stream.destroyed) stream.end()
          })
          inner.on('error', (err: any) => {
            if (!useNative && !forceNative && err?.code === 'BASTION') {
              start(true)
              return
            }
            if (!stream.destroyed) stream.destroy(err)
          })
          stream.once('close', () => {
            try {
              inner.destroy()
            } catch {
              // ignore
            }
          })
        },
        (err) => {
          if (!stream.destroyed) stream.destroy(err)
        }
      )
    }
    start(false)
    return stream
  }
}
