import { randomBytes } from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import { PassThrough } from 'stream'

export type ShellFileCommandRunner = (command: string, timeoutMs: number, options?: { fast?: boolean }) => Promise<string>

export interface ShellZmodemBridge {
  canUseZmodem: () => boolean
  runDownload: (options: {
    command: string
    localPath: string
    remoteSize?: number
    onProgress?: (transferredBytes: number, totalBytes: number) => void
    signal?: AbortSignal
  }) => Promise<void>
  runUpload: (options: {
    command: string
    localPath: string
    remoteName: string
    onProgress?: (transferredBytes: number, totalBytes: number) => void
    signal?: AbortSignal
  }) => Promise<void>
}

interface ZmodemToolCapability {
  available: boolean
  args: string
}

const READ_CHUNK_SIZE = 128 * 1024
// Interactive shells are usually in canonical mode with a line limit around 4096
// bytes, so each base64 upload chunk must stay well below that.
const WRITE_CHUNK_BYTES = 1800
const SENTINEL_PREFIX = '__MTRC_'

const isTransientShellError = (err: any): boolean => {
  const message = err?.message || String(err)
  return (
    err?.code === 'BUSY' ||
    err?.code === 'MONITOR_BUSY' ||
    err?.code === 'BASTION' ||
    /timed out|interrupted|cancelled|disposed|ended|busy/i.test(message)
  )
}

const isZmodemFallbackError = (err: any): boolean => {
  const code = err?.code
  if (code === 'SFTP_TRANSFER_CANCELLED') return false
  if (code === 'BUSY') return true
  // Any ZMODEM-side protocol/handshake/timeout/stall failure is non-fatal:
  // fall back to the original shell chunk mode so downloads/uploads always
  // complete even when the pty is not binary-safe end-to-end.
  return typeof code === 'string' && code.startsWith('ZMODEM_')
}

const isZmodemSessionDisableError = (err: any): boolean => {
  const code = err?.code
  return typeof code === 'string' && code.startsWith('ZMODEM_')
}

const isBusyError = (err: any): boolean => {
  const message = err?.message || String(err)
  return err?.code === 'BUSY' && !/timed out|interrupted|cancelled|disposed/i.test(message)
}

export function quoteShellPath(value: string): string {
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new Error('Invalid remote path: control characters are not allowed')
  }
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * Builds a POSIX-sh command that replaces `remotePath` with `tempPath`:
 * - refuses real directories and symlinks (including broken symlinks)
 * - refuses other non-regular files
 * - preserves mode/ownership (best effort) on existing regular files, then atomically renames via `mv -f`
 */
export function buildAtomicReplaceCommand(tempPath: string, remotePath: string): string {
  const temp = quoteShellPath(tempPath)
  const target = quoteShellPath(remotePath)
  return (
    `( set -- ${temp} ${target} && ` +
    `if [ -d "$2" ] && [ ! -L "$2" ]; then printf '%s' 'Is a directory'; false; ` +
    `elif [ -L "$2" ]; then printf '%s' 'Refusing to overwrite symlink'; false; ` +
    `elif [ -e "$2" ] && [ ! -f "$2" ]; then printf '%s' 'Refusing to overwrite non-regular file'; false; ` +
    `elif [ -e "$2" ]; then ` +
    `{ chmod --reference="$2" -- "$1" 2>/dev/null || { _m=$(stat -c '%a' -- "$2" 2>/dev/null || stat -f '%Lp' -- "$2" 2>/dev/null); [ -n "$_m" ] && chmod "$_m" -- "$1" 2>/dev/null; } || true; } && ` +
    `{ chown --reference="$2" -- "$1" 2>/dev/null || true; } && ` +
    `mv -f -- "$1" "$2"; ` +
    `else mv -f -- "$1" "$2"; fi )`
  )
}

/**
 * Minimal ssh2 SFTP-compatible facade implemented through the active interactive
 * shell. Used for bastion entries where TCP forwarding/SFTP is blocked or would
 * otherwise operate on the bastion itself instead of the nested target shell.
 */
export class ShellSftpClient {
  public readonly isShellSftp = true
  private queue: Promise<void> = Promise.resolve()
  private aborted = false
  private ddFullblockSupport: boolean | null = null
  private szCapability: ZmodemToolCapability | null = null
  private rzCapability: ZmodemToolCapability | null = null
  private szSessionDisabled = false
  private rzSessionDisabled = false

  constructor(
    private readonly runner: ShellFileCommandRunner,
    private readonly onTransferActivity?: (delta: 1 | -1) => void,
    private readonly zmodemBridge?: ShellZmodemBridge
  ) {}

  public resetProbeCache(): void {
    this.ddFullblockSupport = null
    this.szCapability = null
    this.rzCapability = null
    this.szSessionDisabled = false
    this.rzSessionDisabled = false
  }

  public end(): void {
    this.aborted = true
    // The adapter owns no transport; the terminal session owns the shell channel.
  }

  public realpath(rawPath: string, callback: (err: any, resolved?: string) => void): void {
    try {
      const target = rawPath || '.'
      // Run in a subshell so browsing SFTP never changes the interactive shell's cwd.
      this.execOk(`( CDPATH='' cd -- ${this.quote(target)} 2>/dev/null && pwd -P )`, 15000).then(
        (output) => callback(null, output.trim()),
        (err) => callback(err)
      )
    } catch (err) {
      callback(err)
    }
  }

  public readdir(resolvedPath: string, callback: (err: any, list?: any[]) => void): void {
    try {
      const dir = resolvedPath || '.'
      // Avoid piping through `tr`, which would mask upstream `find`/`base64` exit codes.
      const command =
        `( set -- ${this.quote(dir)}; ` +
        `if [ ! -e "$1" ]; then printf '%s' 'No such file or directory'; exit 1; ` +
        `elif [ ! -d "$1" ]; then printf '%s' 'Not a directory'; exit 1; ` +
        `elif [ ! -r "$1" ] || [ ! -x "$1" ]; then printf '%s' 'Permission denied'; exit 1; ` +
        `elif ! command -v base64 >/dev/null 2>&1; then printf '%s' 'Remote base64 command not found'; exit 1; ` +
        `elif ! find -- "$1" -maxdepth 0 -printf '' >/dev/null 2>&1; then printf '%s' 'Remote find does not support -printf'; exit 1; ` +
        `else _t=$(mktemp 2>/dev/null || mktemp -t mtrc 2>/dev/null) || { printf '%s' 'Failed to create temp file for directory listing'; exit 1; }; ` +
        `trap 'rm -f -- "$_t"' EXIT; ` +
        `LC_ALL=C find -- "$1" -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%T@\\t%m\\t%f\\0' > "$_t" 2>/dev/null || { printf '%s' 'Failed to list directory'; exit 1; }; ` +
        `base64 < "$_t" 2>/dev/null || { printf '%s' 'Remote base64 command failed'; exit 1; }; fi )`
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
    } catch (err) {
      callback(err)
    }
  }

  public fastPut(
    localPath: string,
    remotePath: string,
    options: { step?: (transferred: number, chunk: number, total: number) => void; signal?: AbortSignal } | undefined,
    callback: (err: any) => void
  ): void {
    this.uploadLocalFile(localPath, remotePath, options?.step, options?.signal).then(
      () => callback(null),
      (err) => callback(err)
    )
  }

  public fastGet(
    remotePath: string,
    localPath: string,
    options: { step?: (transferred: number, chunk: number, total: number) => void; signal?: AbortSignal } | undefined,
    callback: (err: any) => void
  ): void {
    this.downloadFile(remotePath, localPath, options?.step, options?.signal).then(
      () => callback(null),
      (err) => callback(err)
    )
  }

  public mkdir(remotePath: string, callback: (err: any) => void): void {
    try {
      this.execOk(`mkdir -- ${this.quote(remotePath)}`, 15000).then(
        () => callback(null),
        (err) => callback(err)
      )
    } catch (err) {
      callback(err)
    }
  }

  public rmdir(remotePath: string, callback: (err: any) => void): void {
    try {
      this.execOk(`rmdir -- ${this.quote(remotePath)}`, 15000).then(
        () => callback(null),
        (err) => callback(err)
      )
    } catch (err) {
      callback(err)
    }
  }

  public unlink(remotePath: string, callback: (err: any) => void): void {
    try {
      this.execOk(`rm -f -- ${this.quote(remotePath)}`, 15000).then(
        () => callback(null),
        (err) => callback(err)
      )
    } catch (err) {
      callback(err)
    }
  }

  public rename(oldPath: string, newPath: string, callback: (err: any) => void): void {
    try {
      this.execOk(`mv -f -- ${this.quote(oldPath)} ${this.quote(newPath)}`, 15000).then(
        () => callback(null),
        (err) => callback(err)
      )
    } catch (err) {
      callback(err)
    }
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
      this.onTransferActivity?.(1)
      try {
        if (this.aborted) {
          if (!stream.destroyed) stream.destroy(new Error('SFTP session ended'))
          return
        }
        const total = await this.fileSize(remotePath)
        if (this.aborted) {
          if (!stream.destroyed) stream.destroy(new Error('SFTP session ended'))
          return
        }
        let offset = 0
        let chunkIndex = 0
        while (offset < total) {
          if (stream.destroyed) return
          if (this.aborted) {
            stream.destroy(new Error('SFTP session ended'))
            return
          }
          const expectedSize = Math.min(READ_CHUNK_SIZE, total - offset)
          const chunk = await this.readChunk(remotePath, chunkIndex, expectedSize)
          if (stream.destroyed) return
          if (this.aborted) {
            stream.destroy(new Error('SFTP session ended'))
            return
          }
          stream.write(chunk)
          offset += chunk.length
          chunkIndex++
        }
        if (!stream.destroyed) stream.end()
      } catch (err) {
        if (!stream.destroyed) stream.destroy(err as Error)
      } finally {
        this.onTransferActivity?.(-1)
      }
    })()
    return stream
  }

  private atomicReplaceCommand(tempPath: string, remotePath: string): string {
    return buildAtomicReplaceCommand(tempPath, remotePath)
  }

  private quote(value: string): string {
    return quoteShellPath(value)
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task)
    this.queue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private execOk(command: string, timeoutMs = 30000, idleWaitMs = 20000, fast = false): Promise<string> {
    return this.enqueue(async () => {
      if (this.aborted) throw new Error('SFTP session ended')
      const token = randomBytes(6).toString('hex')
      const wrapped = `{ ${command}; }; printf '\\n${SENTINEL_PREFIX}${token}:%s\\n' "$?"`
      const deadline = Date.now() + idleWaitMs
      let raw = ''
      for (;;) {
        if (this.aborted) throw new Error('SFTP session ended')
        try {
          raw = await this.runner(wrapped, timeoutMs, fast ? { fast: true } : undefined)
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
      const rawExitCode = lines[markerIndex].slice(`${SENTINEL_PREFIX}${token}:`.length).trim()
      if (!/^\d+$/.test(rawExitCode)) {
        throw new Error('Shell file channel returned invalid exit code')
      }
      const exitCode = Number(rawExitCode)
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

  private async probeZmodemTool(tool: 'sz' | 'rz'): Promise<ZmodemToolCapability> {
    if (tool === 'sz' ? this.szSessionDisabled : this.rzSessionDisabled) {
      return { available: false, args: '' }
    }
    const cached = tool === 'sz' ? this.szCapability : this.rzCapability
    if (cached !== null) return cached

    try {
      const output = await this.execOk(
        `( command -v ${tool} >/dev/null 2>&1 || { printf '__MT_NO_ZMODEM__'; exit 0; }; ` +
          `(${tool} --help 2>&1 || ${tool} -V 2>&1 || true) | head -n 25 )`,
        5000
      )
      if (output.includes('__MT_NO_ZMODEM__')) {
        const res = { available: false, args: '' }
        if (tool === 'sz') this.szCapability = res
        else this.rzCapability = res
        return res
      }
      const flags: string[] = []
      if (/--quiet|(?:^|[\s,])-[a-zA-Z]*q\b/i.test(output)) flags.push('-q')
      if (/--binary|(?:^|[\s,])-[a-zA-Z]*b\b/i.test(output)) flags.push('-b')
      if (/--escape|(?:^|[\s,])-[a-zA-Z]*e\b/i.test(output)) flags.push('-e')
      if (tool === 'rz' && /--overwrite|(?:^|[\s,])-[a-zA-Z]*y\b/i.test(output)) flags.push('-y')
      const res = { available: true, args: flags.join(' ') }
      if (tool === 'sz') this.szCapability = res
      else this.rzCapability = res
      return res
    } catch (err: any) {
      if (!isTransientShellError(err)) {
        const res = { available: false, args: '' }
        if (tool === 'sz') this.szCapability = res
        else this.rzCapability = res
      }
      return { available: false, args: '' }
    }
  }

  private async supportsDdFullblock(): Promise<boolean> {
    if (this.ddFullblockSupport !== null) return this.ddFullblockSupport
    try {
      await this.execOk('dd if=/dev/null bs=1 count=1 iflag=fullblock >/dev/null 2>&1', 5000)
      this.ddFullblockSupport = true
    } catch (err: any) {
      const message = err?.message || String(err)
      const transient =
        err?.code === 'BUSY' ||
        err?.code === 'MONITOR_BUSY' ||
        err?.code === 'BASTION' ||
        /timed out|interrupted|cancelled|disposed|ended|busy/i.test(message)
      if (!transient) {
        this.ddFullblockSupport = false
      }
      return false
    }
    return this.ddFullblockSupport
  }

  private async readChunk(remotePath: string, chunkIndex: number, expectedSize?: number): Promise<Buffer> {
    const useFullblock = await this.supportsDdFullblock()
    const fullblockArg = useFullblock ? ' iflag=fullblock' : ''
    const output = await this.execOk(
      `( set -- ${this.quote(remotePath)}; ` +
        `command -v base64 >/dev/null 2>&1 || { printf '%s' 'Remote base64 command not found'; exit 1; }; ` +
        `_t=$(mktemp 2>/dev/null || mktemp -t mtrc 2>/dev/null) || { printf '%s' 'Failed to create temp file for read'; exit 1; }; ` +
        `trap 'rm -f -- "$_t"' EXIT; ` +
        `dd if="$1" bs=${READ_CHUNK_SIZE} skip=${chunkIndex} count=1${fullblockArg} > "$_t" 2>/dev/null || { printf '%s' 'Failed to read remote file'; exit 1; }; ` +
        `base64 < "$_t" 2>/dev/null || { printf '%s' 'Remote base64 command failed'; exit 1; } )`,
      60000,
      20000,
      chunkIndex > 0
    )
    const chunk = Buffer.from(output.replace(/\s+/g, ''), 'base64')
    if (expectedSize !== undefined && chunk.length !== expectedSize) {
      throw new Error(`Remote read returned ${chunk.length} bytes, expected ${expectedSize}`)
    }
    return chunk
  }

  private async uploadLocalFile(
    localPath: string,
    remotePath: string,
    step?: (transferred: number, chunk: number, total: number) => void,
    signal?: AbortSignal
  ): Promise<void> {
    const stats = await fs.promises.stat(localPath)
    if (!stats.isFile()) throw new Error('Only regular files can be uploaded')
    const total = stats.size
    const tempPath = `${remotePath}.mt-upload-${randomBytes(4).toString('hex')}.tmp`
    this.onTransferActivity?.(1)
    try {
      if (total > 0 && this.zmodemBridge?.canUseZmodem()) {
        const rzCap = await this.probeZmodemTool('rz')
        if (rzCap.available && !this.aborted && !signal?.aborted) {
          const remoteDir = path.posix.dirname(tempPath)
          const remoteName = path.posix.basename(tempPath)
          const rzCmd = ['rz', rzCap.args].filter(Boolean).join(' ')
          const command = `cd -- ${this.quote(remoteDir)} && ${rzCmd}`
          try {
            await this.enqueue(async () => {
              if (this.aborted || signal?.aborted) {
                throw new Error(signal?.aborted ? 'Transfer cancelled' : 'SFTP session ended')
              }
              await this.zmodemBridge!.runUpload({
                command,
                localPath,
                remoteName,
                onProgress: (sent, size) => step?.(sent, 0, size || total),
                signal
              })
            })
            if (this.aborted || signal?.aborted) {
              throw new Error(signal?.aborted ? 'Transfer cancelled' : 'SFTP session ended')
            }
            await this.execOk(this.atomicReplaceCommand(tempPath, remotePath), 30000, 20000, true)
            return
          } catch (zmodemErr: any) {
            if (this.aborted || signal?.aborted || !isZmodemFallbackError(zmodemErr)) {
              throw zmodemErr
            }
            if (isZmodemSessionDisableError(zmodemErr)) {
              this.rzSessionDisabled = true
            }
            try {
              await this.execOk(`rm -f -- ${this.quote(tempPath)}`, 5000, 5000, true)
            } catch {
              // ignore cleanup before fallback
            }
            console.warn('[ShellSftpClient] ZMODEM rz upload failed, falling back to shell chunks:', zmodemErr?.code || '', zmodemErr?.message || zmodemErr)
          }
        }
      }

      const fd = await fs.promises.open(localPath, 'r')
      try {
        await this.execOk(`: > ${this.quote(tempPath)}`, 15000)
        if (total === 0) {
          step?.(0, 0, 0)
        } else {
          const buffer = Buffer.allocUnsafe(WRITE_CHUNK_BYTES)
          let offset = 0
          while (offset < total) {
            if (this.aborted || signal?.aborted) throw new Error(signal?.aborted ? 'Transfer cancelled' : 'SFTP session ended')
            const { bytesRead } = await fd.read(buffer, 0, WRITE_CHUNK_BYTES, offset)
            if (bytesRead <= 0) throw new Error('Local file read was incomplete')
            const encoded = buffer.subarray(0, bytesRead).toString('base64')
            await this.execOk(
              `printf '%s' ${this.quote(encoded)} | base64 -d >> ${this.quote(tempPath)} 2>/dev/null`,
              20000,
              20000,
              offset > 0
            )
            offset += bytesRead
            step?.(offset, bytesRead, total)
          }
        }
        if (this.aborted || signal?.aborted) throw new Error(signal?.aborted ? 'Transfer cancelled' : 'SFTP session ended')
        await this.execOk(this.atomicReplaceCommand(tempPath, remotePath), 30000)
      } finally {
        await fd.close().catch(() => {})
      }
    } catch (err) {
      if (!this.aborted) {
        try {
          await this.execOk(`rm -f -- ${this.quote(tempPath)}`, 5000, 5000, true)
        } catch {
          // ignore cleanup failure
        }
      }
      throw err
    } finally {
      this.onTransferActivity?.(-1)
    }
  }

  private async writeBufferAtomic(
    remotePath: string,
    data: Buffer,
    step?: (transferred: number, chunk: number, total: number) => void
  ): Promise<void> {
    const tempPath = `${remotePath}.mt-upload-${randomBytes(4).toString('hex')}.tmp`
    this.onTransferActivity?.(1)
    try {
      await this.execOk(`: > ${this.quote(tempPath)}`, 15000)
      if (data.length === 0) {
        step?.(0, 0, 0)
      } else {
        let offset = 0
        while (offset < data.length) {
          if (this.aborted) throw new Error('SFTP session ended')
          const end = Math.min(offset + WRITE_CHUNK_BYTES, data.length)
          const chunk = data.subarray(offset, end)
          const encoded = chunk.toString('base64')
          await this.execOk(
            `printf '%s' ${this.quote(encoded)} | base64 -d >> ${this.quote(tempPath)} 2>/dev/null`,
            20000,
            20000,
            offset > 0
          )
          offset = end
          step?.(offset, chunk.length, data.length)
        }
      }
      if (this.aborted) throw new Error('SFTP session ended')
      await this.execOk(this.atomicReplaceCommand(tempPath, remotePath), 30000)
    } catch (err) {
      if (!this.aborted) {
        try {
          await this.execOk(`rm -f -- ${this.quote(tempPath)}`, 5000, 2000)
        } catch {
          // ignore cleanup failure
        }
      }
      throw err
    } finally {
      this.onTransferActivity?.(-1)
    }
  }

  private async downloadFile(
    remotePath: string,
    localPath: string,
    step?: (transferred: number, chunk: number, total: number) => void,
    signal?: AbortSignal
  ): Promise<void> {
    this.onTransferActivity?.(1)
    let stream: fs.WriteStream | null = null
    try {
      const total = await this.fileSize(remotePath)
      if (this.aborted || signal?.aborted) throw new Error(signal?.aborted ? 'Transfer cancelled' : 'SFTP session ended')

      if (total > 0 && this.zmodemBridge?.canUseZmodem()) {
        const szCap = await this.probeZmodemTool('sz')
        if (szCap.available && !this.aborted && !signal?.aborted) {
          const command = `${['sz', szCap.args, this.quote(remotePath)].filter(Boolean).join(' ')}`
          try {
            await this.enqueue(async () => {
              if (this.aborted || signal?.aborted) {
                throw new Error(signal?.aborted ? 'Transfer cancelled' : 'SFTP session ended')
              }
              await this.zmodemBridge!.runDownload({
                command,
                localPath,
                remoteSize: total,
                onProgress: (transferred, size) => step?.(transferred, 0, size || total),
                signal
              })
            })
            return
          } catch (zmodemErr: any) {
            if (this.aborted || signal?.aborted || !isZmodemFallbackError(zmodemErr)) {
              throw zmodemErr
            }
            if (isZmodemSessionDisableError(zmodemErr)) {
              this.szSessionDisabled = true
            }
            console.warn('[ShellSftpClient] ZMODEM sz download failed, falling back to shell chunks:', zmodemErr?.code || '', zmodemErr?.message || zmodemErr)
          }
        }
      }

      stream = fs.createWriteStream(localPath)
      const activeStream = stream
      let streamError: Error | null = null
      activeStream.on('error', (err) => {
        streamError = err
      })
      const writeChunk = (chunk: Buffer): Promise<void> =>
        new Promise((resolve, reject) => {
          if (streamError) return reject(streamError)
          activeStream.write(chunk, (err) => (err || streamError ? reject(err || streamError) : resolve()))
        })
      const finish = (): Promise<void> =>
        new Promise((resolve, reject) => {
          activeStream.end((err?: Error | null) => (err ? reject(err) : resolve()))
        })
      if (total === 0) {
        step?.(0, 0, 0)
        await finish()
        return
      }
      let offset = 0
      let chunkIndex = 0
      while (offset < total) {
        if (this.aborted || signal?.aborted) throw new Error(signal?.aborted ? 'Transfer cancelled' : 'SFTP session ended')
        if (streamError) throw streamError
        const expectedSize = Math.min(READ_CHUNK_SIZE, total - offset)
        const chunk = await this.readChunk(remotePath, chunkIndex, expectedSize)
        if (this.aborted || signal?.aborted) throw new Error(signal?.aborted ? 'Transfer cancelled' : 'SFTP session ended')
        await writeChunk(chunk)
        offset += chunk.length
        chunkIndex++
        step?.(Math.min(offset, total), chunk.length, total)
      }
      await finish()
    } catch (err) {
      stream?.destroy()
      throw err
    } finally {
      this.onTransferActivity?.(-1)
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
  private lastUseNative: boolean | null = null

  constructor(
    runner: ShellFileCommandRunner,
    private readonly getNativeSftp: () => Promise<any>,
    private readonly shouldUseNative: () => boolean,
    private readonly closeNativeSftp: () => void,
    onTransferActivity?: (delta: 1 | -1) => void,
    zmodemBridge?: ShellZmodemBridge
  ) {
    this.shell = new ShellSftpClient(runner, onTransferActivity, zmodemBridge)
  }

  public end(): void {
    this.shell.end()
    this.closeNativeSftp()
  }

  /**
   * Pins the backend route (`native` vs `shell`) for a compound operation such
   * as `realpath` -> `readdir` or a single file transfer so mid-operation host
   * state changes cannot split steps across different hosts.
   */
  public withPinnedRoute<T>(fn: (pinnedSftp: any) => Promise<T>): Promise<T> {
    const state = { useNative: this.shouldUseNative() }
    if (this.lastUseNative !== null && this.lastUseNative !== state.useNative) {
      this.shell.resetProbeCache()
    }
    this.lastUseNative = state.useNative

    const dispatchPinned = (method: string, args: any[], callback: SftpCallback): void => {
      const routeNative = state.useNative
      const clientPromise: Promise<any> = routeNative ? this.getNativeSftp() : Promise.resolve(this.shell)
      const readOnlyFallback = method === 'realpath' || method === 'readdir'
      clientPromise.then(
        (client) => {
          try {
            client[method](...args, (err: any, ...results: any[]) => {
              if (!routeNative && err?.code === 'BASTION' && readOnlyFallback) {
                state.useNative = true
                dispatchPinned(method, args, callback)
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

    const pinned: Record<string, any> = {
      isShellSftp: !state.useNative,
      realpath: (rawPath: string, callback: SftpCallback) => dispatchPinned('realpath', [rawPath], callback),
      readdir: (resolvedPath: string, callback: SftpCallback) => dispatchPinned('readdir', [resolvedPath], callback),
      fastPut: (localPath: string, remotePath: string, options: any, callback: SftpCallback) =>
        dispatchPinned('fastPut', [localPath, remotePath, options], callback),
      fastGet: (remotePath: string, localPath: string, options: any, callback: SftpCallback) =>
        dispatchPinned('fastGet', [remotePath, localPath, options], callback),
      mkdir: (remotePath: string, callback: SftpCallback) => dispatchPinned('mkdir', [remotePath], callback),
      rmdir: (remotePath: string, callback: SftpCallback) => dispatchPinned('rmdir', [remotePath], callback),
      unlink: (remotePath: string, callback: SftpCallback) => dispatchPinned('unlink', [remotePath], callback),
      rename: (oldPath: string, newPath: string, callback: SftpCallback) =>
        dispatchPinned('rename', [oldPath, newPath], callback),
      writeFile: (remotePath: string, content: string, encoding: string, callback: SftpCallback) =>
        dispatchPinned('writeFile', [remotePath, content, encoding], callback),
      createReadStream: (remotePath: string) => this.createReadStreamWithRoute(remotePath, () => state.useNative)
    }

    if (state.useNative) {
      pinned.open = (remotePath: string, flags: string, callback: SftpCallback) =>
        dispatchPinned('open', [remotePath, flags], callback)
      pinned.close = (handle: any, callback: SftpCallback) => dispatchPinned('close', [handle], callback)
      pinned.read = (handle: any, buf: Buffer, off: number, len: number, pos: number, callback: SftpCallback) =>
        dispatchPinned('read', [handle, buf, off, len, pos], callback)
      pinned.write = (handle: any, buf: Buffer, off: number, len: number, pos: number, callback: SftpCallback) =>
        dispatchPinned('write', [handle, buf, off, len, pos], callback)
      pinned.fstat = (handle: any, callback: SftpCallback) => dispatchPinned('fstat', [handle], callback)
      pinned.stat = (remotePath: string, callback: SftpCallback) => dispatchPinned('stat', [remotePath], callback)
      pinned.ext_openssh_rename = (oldPath: string, newPath: string, callback: SftpCallback) =>
        dispatchPinned('ext_openssh_rename', [oldPath, newPath], callback)
    }

    return fn(pinned)
  }

  private dispatch(method: string, args: any[], callback: SftpCallback, forceNative = false): void {
    const useNative = forceNative || this.shouldUseNative()
    if (!forceNative && this.lastUseNative !== null && this.lastUseNative !== useNative) {
      this.shell.resetProbeCache()
    }
    if (!forceNative) {
      this.lastUseNative = useNative
    }
    const clientPromise: Promise<any> = useNative ? this.getNativeSftp() : Promise.resolve(this.shell)
    const readOnlyFallback = method === 'realpath' || method === 'readdir'
    clientPromise.then(
      (client) => {
        try {
          client[method](...args, (err: any, ...results: any[]) => {
            if (!useNative && err?.code === 'BASTION' && !forceNative && readOnlyFallback) {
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
    return this.createReadStreamWithRoute(remotePath, () => this.shouldUseNative())
  }

  private createReadStreamWithRoute(remotePath: string, resolveUseNative: () => boolean): PassThrough {
    const stream = new PassThrough()
    const start = (): void => {
      if (stream.destroyed) return
      const useNative = resolveUseNative()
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
    start()
    return stream
  }
}
