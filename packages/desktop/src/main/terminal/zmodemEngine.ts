import * as fs from 'fs'
import * as path from 'path'
import { StringDecoder } from 'string_decoder'
import { dialog, BrowserWindow, app } from 'electron'
// @ts-ignore
import * as ZModem from 'zmodem.js'
import { t } from '../i18n'

// Standard ZMODEM abort sequence: 8 CAN (0x18) + 10 BS (0x08) to cleanly cancel both 5-CAN and 8-CAN peers
const ZMODEM_ABORT_BYTES = Buffer.from([
  0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18,
  0x08, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08
])

// Exit any accidental DCS/OSC/APC/PM string state (ST), DEC graphics charset (SI), and reset SGR
const TERMINAL_RESET_SEQUENCE = '\x1b\\\x0f\x1b[0m'

const DRAIN_MIN_MS = 250
const DRAIN_QUIET_MS = 320
const DRAIN_MAX_MS = 2500
const DEFAULT_QUEUED_SEND_TTL_MS = 12000

function buildTempDownloadPath(targetPath: string): string {
  return `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
}

async function closeStreamAndDeleteTemp(stream: fs.WriteStream | null, tempPath: string | null): Promise<void> {
  if (stream) {
    await new Promise<void>((resolve) => {
      if (stream.closed) {
        resolve()
        return
      }
      const timer = setTimeout(resolve, 500)
      stream.once('close', () => {
        clearTimeout(timer)
        resolve()
      })
      try {
        stream.destroy()
      } catch {
        clearTimeout(timer)
        resolve()
      }
    })
  }
  if (tempPath) {
    await fs.promises.unlink(tempPath).catch(() => {})
  }
}

function hasZmodemBinaryNoise(chunk: Buffer): boolean {
  for (let i = 0; i < chunk.length; i++) {
    const b = chunk[i]
    // Allow printable ASCII, high bytes (checked via UTF-8 below), and standard terminal controls
    if (b < 0x20) {
      if (b !== 0x07 && b !== 0x08 && b !== 0x09 && b !== 0x0a && b !== 0x0d && b !== 0x1b) {
        return true
      }
    }
  }

  // ZMODEM hex/binary frame header or trailing OO ("Over and Out")
  if (
    ZModem.ZMLIB.find_subarray(Array.from(chunk), [42, 42, 24, 66]) !== -1 ||
    ZModem.ZMLIB.find_subarray(Array.from(chunk), [42, 42, 66, 48]) !== -1
  ) {
    return true
  }

  const decoded = chunk.toString('utf-8')
  const badChars = decoded.match(/\uFFFD/g)
  if (badChars && (badChars.length >= 2 || chunk.length <= 4)) {
    return true
  }

  const trimmed = decoded.replace(/[\r\n\x08\x18]+/g, '')
  if (trimmed === 'OO') {
    return true
  }

  return false
}

export class ZModemSessionHandler {
  private sentry: any
  private isActive = false
  private activeSession: any = null
  private sessionGeneration = 0
  private activeDownloads = new Map<fs.WriteStream, string>()
  private abortWaiters = new Set<() => void>()
  private utf8Decoder = new StringDecoder('utf8')
  private queuedSendFilePaths: string[] | null = null
  private queuedSendExpireAt = 0
  private queuedSendTimer: NodeJS.Timeout | null = null

  private isDraining = false
  private drainSilent = false
  private drainMinUntil = 0
  private drainMaxUntil = 0
  private drainQuietTimer: NodeJS.Timeout | null = null
  private drainMaxTimer: NodeJS.Timeout | null = null

  private onTerminalData: (data: string) => void
  private sendToSession: (data: Buffer | string) => void
  private getWindow: () => BrowserWindow | null
  private onAbortDrainComplete?: () => void

  constructor(options: {
    onTerminalData: (data: string) => void
    sendToSession: (data: Buffer | string) => void
    getWindow: () => BrowserWindow | null
    onAbortDrainComplete?: () => void
  }) {
    this.onTerminalData = options.onTerminalData
    this.sendToSession = options.sendToSession
    this.getWindow = options.getWindow
    this.onAbortDrainComplete = options.onAbortDrainComplete

    this.sentry = this.createSentry()
  }

  private createSentry(): any {
    return new ZModem.Sentry({
      to_terminal: (octets: number[] | Uint8Array) => {
        const arr = Array.from(octets)
        let idx = ZModem.ZMLIB.find_subarray(arr, [42, 42, 24, 66])
        if (idx === -1) {
          idx = ZModem.ZMLIB.find_subarray(arr, [42, 42, 66, 48])
        }
        if (idx !== -1) {
          // 剥离 ZMODEM 原始握手序列，保留握手前的换行等字符
          const before = arr.slice(0, idx)
          if (before.length > 0) {
            this.onTerminalData(this.utf8Decoder.write(Buffer.from(before)))
          }
          return
        }

        let text = this.utf8Decoder.write(Buffer.from(octets))
        // 兜底正则过滤
        text = text.replace(/\*{1,2}\x18?B[0-9a-fA-F]{14}[^\r\n]*[\r\n]*/g, '')
        if (text) {
          this.onTerminalData(text)
        }
      },
      sender: (octets: number[] | Uint8Array) => {
        this.sendToSession(Buffer.from(octets))
      },
      on_detect: async (detection: any) => {
        if (this.isDraining) {
          return
        }
        this.isActive = true
        // 握手捕获时立即清理当前行残留，保持界面整洁
        this.onTerminalData('\r\x1b[2K')
        await this.handleDetection(detection)
      },
      on_retract: () => {
        this.onTerminalData('\r\x1b[2K\x1b[33m[ZMODEM] 传输已取消\x1b[0m\r\n')
        this.activeSession = null
        this.isActive = false
      }
    })
  }

  public consume(chunk: Buffer): void {
    if (this.isDraining) {
      const now = Date.now()
      // In-flight ZMODEM binary bytes can keep arriving for seconds after the
      // cancel sequence is sent (large pty/TCP buffers). Never let them leak
      // into the interactive shell/terminal output; keep draining while the
      // stream still looks like binary protocol noise.
      if (hasZmodemBinaryNoise(chunk)) {
        this.drainMaxUntil = Math.max(this.drainMaxUntil, now + DRAIN_MAX_MS)
        this.scheduleDrainQuietTimer()
        return
      }
      if (now >= this.drainMaxUntil) {
        this.finishPostAbortDrain()
      } else if (now < this.drainMinUntil) {
        this.scheduleDrainQuietTimer()
        return
      } else {
        this.finishPostAbortDrain()
      }
    }

    if (this.isActive || this.activeSession) {
      try {
        this.sentry.consume(chunk)
      } catch (err: any) {
        console.error('[ZMODEM] Protocol error:', err)
        this.onTerminalData(`\r\n\x1b[31;1m[ZMODEM 错误] ${err?.message || err}\x1b[0m\r\n`)
        this.abort({ silent: true, sendCancelSequence: true })
      }
    } else {
      try {
        this.sentry.consume(chunk)
      } catch {
        // Fallback: forward decoded text safely if sentry detection fails
        const fallbackText = this.utf8Decoder.write(chunk)
        if (fallbackText) {
          this.onTerminalData(fallbackText)
        }
      }
    }
  }

  private waitForSessionAbort(gen: number): Promise<void> {
    if (gen !== this.sessionGeneration) {
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      const waiter = (): void => {
        this.abortWaiters.delete(waiter)
        resolve()
      }
      this.abortWaiters.add(waiter)
    })
  }

  private resolveAbortWaiters(): void {
    for (const waiter of Array.from(this.abortWaiters)) {
      waiter()
    }
    this.abortWaiters.clear()
  }

  private clearDrainTimers(): void {
    if (this.drainQuietTimer) {
      clearTimeout(this.drainQuietTimer)
      this.drainQuietTimer = null
    }
    if (this.drainMaxTimer) {
      clearTimeout(this.drainMaxTimer)
      this.drainMaxTimer = null
    }
  }

  private scheduleDrainQuietTimer(): void {
    if (this.drainQuietTimer) {
      clearTimeout(this.drainQuietTimer)
    }
    const remaining = Math.max(0, this.drainMaxUntil - Date.now())
    const delay = Math.min(DRAIN_QUIET_MS, remaining)
    this.drainQuietTimer = setTimeout(() => {
      this.finishPostAbortDrain()
    }, delay)
  }

  private enterPostAbortDrain(silent: boolean): void {
    this.clearDrainTimers()
    const now = Date.now()
    this.isDraining = true
    this.drainSilent = silent
    this.drainMinUntil = now + DRAIN_MIN_MS
    this.drainMaxUntil = now + DRAIN_MAX_MS
    this.drainMaxTimer = setTimeout(() => {
      this.finishPostAbortDrain()
    }, DRAIN_MAX_MS)
    this.scheduleDrainQuietTimer()
  }

  private finishPostAbortDrain(): void {
    if (!this.isDraining) return
    this.clearDrainTimers()
    this.isDraining = false
    const silent = this.drainSilent
    this.drainSilent = false

    this.onTerminalData(TERMINAL_RESET_SEQUENCE)
    if (!silent) {
      this.onTerminalData('\r\x1b[2K\x1b[33m[ZMODEM] 传输已中止\x1b[0m\r\n')
    }
    this.onAbortDrainComplete?.()
  }

  private async handleDetection(detection: any): Promise<void> {
    const gen = this.sessionGeneration
    let zsession: any
    try {
      zsession = detection.confirm()
      this.activeSession = zsession
    } catch (err) {
      console.error('[ZMODEM] Confirm error:', err)
      this.isActive = false
      return
    }

    try {
      if (zsession.type === 'receive') {
        // Remote initiated send to us (sz); discard any leftover queued upload paths
        this.clearQueuedSendFilePaths()
        await this.handleReceive(zsession, gen)
      } else if (zsession.type === 'send') {
        // Remote is waiting for our file upload (rz)
        await this.handleSend(zsession, gen)
      }
    } catch (err: any) {
      if (gen !== this.sessionGeneration) {
        return
      }
      console.error('[ZMODEM] Session error:', err)
      this.onTerminalData(`\r\n\x1b[31;1m[ZMODEM 失败] ${err?.message || err}\x1b[0m\r\n`)
      this.abort({ silent: true, sendCancelSequence: true })
    } finally {
      if (gen === this.sessionGeneration) {
        this.activeSession = null
        this.isActive = false
      }
    }
  }

  private async handleReceive(zsession: any, gen: number): Promise<void> {
    const pendingReceives: Promise<void>[] = []

    zsession.on('offer', (xfer: any) => {
      pendingReceives.push(this.receiveFile(xfer, zsession, gen))
    })

    zsession.start()

    const sessionEndPromise = new Promise<void>((resolve) => zsession.on('session_end', resolve))
    await Promise.race([sessionEndPromise, this.waitForSessionAbort(gen)])
    if (gen !== this.sessionGeneration) {
      return
    }
    await Promise.race([Promise.all(pendingReceives), this.waitForSessionAbort(gen)])
  }

  private async receiveFile(xfer: any, zsession: any, gen: number): Promise<void> {
    let writeStream: fs.WriteStream | null = null
    let tempPath: string | null = null
    try {
      const details = xfer.get_details()
      const rawName = String(details.name || 'download.bin').replace(/\\/g, '/')
      const baseName = path.posix.basename(rawName).replace(/[\x00-\x1f\x7f]/g, '')
      const defaultName = baseName && baseName !== '.' && baseName !== '..' ? baseName : 'download.bin'
      const win = this.getWindow() || BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0]

      let defaultPath = defaultName
      try {
        defaultPath = path.join(app.getPath('downloads'), defaultName)
      } catch {
        if (process.env.HOME) {
          defaultPath = path.join(process.env.HOME, 'Downloads', defaultName)
        }
      }

      const dialogOpts = {
        title: t('terminal.zmodem.downloadTitle', { name: defaultName }),
        defaultPath,
        buttonLabel: t('terminal.zmodem.save')
      }

      if (win && !win.isDestroyed()) {
        try {
          win.focus()
        } catch {
          // ignore
        }
      }

      const { canceled, filePath } = win && !win.isDestroyed()
        ? await dialog.showSaveDialog(win, dialogOpts)
        : await dialog.showSaveDialog(dialogOpts)

      // Session may have been aborted (e.g. Ctrl+C) while the save dialog was open
      if (gen !== this.sessionGeneration || zsession._aborted) {
        return
      }

      if (canceled || !filePath) {
        this.onTerminalData(`\r\x1b[2K\x1b[33m${t('terminal.zmodem.userRejected', { name: defaultName })}\x1b[0m\r\n`)
        try {
          xfer.skip()
        } catch {
          // ignore
        }
        return
      }

      this.onTerminalData(`\r\x1b[2K\x1b[36m${t('terminal.zmodem.startReceive', { name: defaultName, size: this.formatBytes(details.size || 0) })}\x1b[0m\r\n`)

      // Write to a sibling .tmp file first so aborted/failed downloads never corrupt or overwrite existing target files
      const stagedPath = buildTempDownloadPath(filePath)
      tempPath = stagedPath
      writeStream = fs.createWriteStream(stagedPath)
      const activeStream = writeStream
      let writeError: Error | null = null
      this.activeDownloads.set(activeStream, stagedPath)
      const cleanupDownloadRef = (): void => {
        this.activeDownloads.delete(activeStream)
      }
      activeStream.once('close', cleanupDownloadRef)
      activeStream.on('error', (err: Error) => {
        if (!writeError) writeError = err
        cleanupDownloadRef()
      })

      let receivedBytes = 0
      let lastReport = Date.now()

      await Promise.race([
        xfer.accept({
          on_input: (chunk: Uint8Array | number[]) => {
            if (gen !== this.sessionGeneration || activeStream.destroyed || writeError) {
              return
            }
            const buf = Buffer.from(chunk)
            activeStream.write(buf)
            receivedBytes += buf.length

            const now = Date.now()
            if (now - lastReport > 300 || (details.size && receivedBytes >= details.size)) {
              lastReport = now
              const pct = details.size > 0 ? Math.round((receivedBytes / details.size) * 100) : 0
              this.onTerminalData(`\r\x1b[33m${t('terminal.zmodem.progress', { pct, received: this.formatBytes(receivedBytes), total: this.formatBytes(details.size || 0) })}\x1b[0m`)
            }
          }
        }),
        this.waitForSessionAbort(gen)
      ])

      if (writeError) {
        throw writeError
      }

      if (gen !== this.sessionGeneration || zsession._aborted) {
        this.activeDownloads.delete(activeStream)
        await closeStreamAndDeleteTemp(activeStream, stagedPath)
        tempPath = null
        return
      }

      await new Promise<void>((resStream, rejStream) => {
        let settled = false
        const finish = (err?: Error): void => {
          if (settled) return
          settled = true
          if (err) rejStream(err)
          else resStream()
        }
        activeStream.once('error', (e) => finish(e))
        activeStream.once('close', () => finish())
        activeStream.end()
      })

      if (gen !== this.sessionGeneration || zsession._aborted) {
        this.activeDownloads.delete(activeStream)
        await closeStreamAndDeleteTemp(null, stagedPath)
        tempPath = null
        return
      }

      await fs.promises.rename(stagedPath, filePath)
      this.activeDownloads.delete(activeStream)
      tempPath = null

      this.onTerminalData(`\r\n\x1b[32;1m${t('terminal.zmodem.complete', { path: filePath })}\x1b[0m\r\n`)
    } catch (err: any) {
      if (writeStream) {
        this.activeDownloads.delete(writeStream)
      }
      await closeStreamAndDeleteTemp(writeStream, tempPath)
      tempPath = null
      if (gen !== this.sessionGeneration) {
        return
      }
      console.error('[ZMODEM] receiveFile error:', err)
      this.onTerminalData(`\r\n\x1b[31;1m${t('terminal.zmodem.error', { error: err?.message || err })}\x1b[0m\r\n`)
      try {
        xfer.skip()
      } catch {
        // ignore
      }
    }
  }

  public clearQueuedSendFilePaths(): void {
    this.queuedSendFilePaths = null
    this.queuedSendExpireAt = 0
    if (this.queuedSendTimer) {
      clearTimeout(this.queuedSendTimer)
      this.queuedSendTimer = null
    }
  }

  public hasQueuedSendFilePaths(): boolean {
    if (!this.queuedSendFilePaths || this.queuedSendFilePaths.length === 0) {
      return false
    }
    if (Date.now() > this.queuedSendExpireAt) {
      this.clearQueuedSendFilePaths()
      return false
    }
    return true
  }

  public setQueuedSendFilePaths(filePaths: string[] | null, ttlMs = DEFAULT_QUEUED_SEND_TTL_MS): void {
    this.clearQueuedSendFilePaths()
    if (!filePaths || filePaths.length === 0) {
      return
    }
    const safeTtlMs = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_QUEUED_SEND_TTL_MS
    this.queuedSendFilePaths = [...filePaths]
    this.queuedSendExpireAt = Date.now() + safeTtlMs
    this.queuedSendTimer = setTimeout(() => {
      this.clearQueuedSendFilePaths()
    }, safeTtlMs)
    this.queuedSendTimer.unref?.()
  }

  private consumeQueuedSendFilePaths(): string[] | null {
    if (!this.hasQueuedSendFilePaths()) {
      return null
    }
    const paths = this.queuedSendFilePaths
    this.clearQueuedSendFilePaths()
    return paths
  }

  private async handleSend(zsession: any, gen: number): Promise<void> {
    const presetPaths = this.consumeQueuedSendFilePaths()

    let canceled = false
    let filePaths: string[] = []
    if (presetPaths && presetPaths.length > 0) {
      filePaths = presetPaths
    } else {
      const win = this.getWindow() || BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0]

      if (win && !win.isDestroyed()) {
        try {
          win.focus()
        } catch {
          // ignore
        }
      }

      const res = win && !win.isDestroyed()
        ? await dialog.showOpenDialog(win, {
            title: t('terminal.zmodem.uploadTitle'),
            properties: ['openFile', 'multiSelections'],
            buttonLabel: t('terminal.zmodem.upload')
          })
        : await dialog.showOpenDialog({
            title: t('terminal.zmodem.uploadTitle'),
            properties: ['openFile', 'multiSelections'],
            buttonLabel: t('terminal.zmodem.upload')
          })
      canceled = res.canceled
      filePaths = res.filePaths || []
    }

    // Session may have been aborted while the open dialog was open
    if (gen !== this.sessionGeneration || zsession._aborted) {
      return
    }

    if (canceled || !filePaths || filePaths.length === 0) {
      this.onTerminalData(`\r\x1b[2K\x1b[33m${t('terminal.zmodem.canceled')}\x1b[0m\r\n`)
      this.abort({ silent: true, sendCancelSequence: true })
      return
    }

    for (const filePath of filePaths) {
      if (gen !== this.sessionGeneration || zsession._aborted) {
        return
      }

      const stats = await fs.promises.stat(filePath)
      const fileName = path.basename(filePath)

      this.onTerminalData(`\r\x1b[2K\x1b[36m${t('terminal.zmodem.prepareSend', { name: fileName, size: this.formatBytes(stats.size) })}\x1b[0m\r\n`)

      const offer = {
        name: fileName,
        size: stats.size,
        mode: stats.mode,
        mtime: stats.mtime
      }

      const xfer = await Promise.race([zsession.send_offer(offer), this.waitForSessionAbort(gen)])
      if (gen !== this.sessionGeneration || zsession._aborted) {
        return
      }
      if (!xfer) {
        this.onTerminalData(`\r\n\x1b[31m[ZMODEM] 远程拒绝接收: ${fileName}\x1b[0m\r\n`)
        continue
      }

      const chunkSize = 8192
      const chunkBuf = Buffer.allocUnsafe(chunkSize)
      let sentBytes = 0
      let lastReport = Date.now()
      const fd = await fs.promises.open(filePath, 'r')

      try {
        while (sentBytes < stats.size) {
          if (gen !== this.sessionGeneration || zsession._aborted) {
            return
          }
          const { bytesRead } = await fd.read(chunkBuf, 0, chunkSize, sentBytes)
          if (bytesRead === 0) break

          xfer.send(chunkBuf.subarray(0, bytesRead))
          sentBytes += bytesRead

          const now = Date.now()
          if (now - lastReport > 300 || sentBytes >= stats.size) {
            lastReport = now
            const pct = stats.size > 0 ? Math.round((sentBytes / stats.size) * 100) : 100
            this.onTerminalData(`\r\x1b[33m${t('terminal.zmodem.progress', { pct, received: this.formatBytes(sentBytes), total: this.formatBytes(stats.size) })}\x1b[0m`)
          }

          // Yield to the macrotask queue so Electron IPC (e.g. Ctrl+C) is never starved on large uploads
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
      } finally {
        await fd.close().catch(() => {})
      }

      if (gen !== this.sessionGeneration || zsession._aborted) {
        return
      }

      await Promise.race([xfer.end(), this.waitForSessionAbort(gen)])
    }

    if (gen !== this.sessionGeneration || zsession._aborted) {
      return
    }

    this.onTerminalData(`\r\n\x1b[32;1m${t('terminal.zmodem.uploadComplete')}\x1b[0m\r\n`)

    try {
      await Promise.race([zsession.close(), this.waitForSessionAbort(gen)])
    } catch {
      // ignore
    }
  }

  public isSessionActive(): boolean {
    return this.isActive || this.activeSession !== null || this.isDraining
  }

  public abort(options?: {
    silent?: boolean
    sendCancelSequence?: boolean
    skipDrain?: boolean
  }): boolean {
    this.clearQueuedSendFilePaths()
    const hadActiveSession = this.isActive || this.activeSession !== null
    if (!hadActiveSession) {
      if (options?.skipDrain && this.isDraining) {
        this.clearDrainTimers()
        this.isDraining = false
      }
      return false
    }

    this.sessionGeneration++
    this.isActive = false
    const session = this.activeSession
    this.activeSession = null

    for (const [stream, tempPath] of Array.from(this.activeDownloads.entries())) {
      this.activeDownloads.delete(stream)
      void closeStreamAndDeleteTemp(stream, tempPath)
    }

    if (session) {
      try {
        // Neutralize internal sender so zsession.abort() does not emit a duplicate shorter 5-CAN sequence
        session._sender = () => {}
        session.abort()
      } catch {
        // ignore
      }
    }

    if (options?.sendCancelSequence !== false) {
      this.sendToSession(ZMODEM_ABORT_BYTES)
    }

    this.sentry = this.createSentry()
    this.utf8Decoder = new StringDecoder('utf8')
    this.resolveAbortWaiters()

    if (options?.skipDrain) {
      this.clearDrainTimers()
      this.isDraining = false
      if (!options?.silent) {
        this.onTerminalData(`${TERMINAL_RESET_SEQUENCE}\r\x1b[2K\x1b[33m[ZMODEM] 传输已中止\x1b[0m\r\n`)
      }
    } else {
      this.enterPostAbortDrain(Boolean(options?.silent))
    }

    return true
  }

  private formatBytes(bytes: number): string {
    if (bytes === 0) return '0 B'
    const k = 1024
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB']
    const i = Math.floor(Math.log(bytes) / Math.log(k))
    return `${(bytes / Math.pow(k, i)).toFixed(1)} ${sizes[i]}`
  }
}
