import * as net from 'net'
import { StringDecoder } from 'string_decoder'
import { t } from '../i18n'
import type { ITerminalConnectionConfig, ITerminalSessionInfo } from '../../shared/types/terminal'

const IAC = 255
const DONT = 254
const DO = 253
const WONT = 252
const WILL = 251
const SB = 250
const SE = 240
const OPT_NAWS = 31

export class TelnetEngineSession {
  public id: string
  public config: ITerminalConnectionConfig
  public socket: net.Socket | null = null
  public status: ITerminalSessionInfo['status'] = 'connecting'

  private onDataCallback: (data: string) => void
  private onStatusCallback: (info: ITerminalSessionInfo) => void
  private currentCols = 80
  private currentRows = 24
  private nawsEnabled = false
  private utf8Decoder = new StringDecoder('utf8')

  constructor(
    id: string,
    config: ITerminalConnectionConfig,
    callbacks: {
      onData: (data: string) => void
      onStatus: (info: ITerminalSessionInfo) => void
    }
  ) {
    this.id = id
    this.config = config
    this.onDataCallback = callbacks.onData
    this.onStatusCallback = callbacks.onStatus
  }

  public async connect(cols = 80, rows = 24): Promise<void> {
    if (cols > 0 && rows > 0) {
      this.currentCols = cols
      this.currentRows = rows
    }
    this.nawsEnabled = false
    this.utf8Decoder = new StringDecoder('utf8')

    return new Promise<void>((resolve, reject) => {
      let isResolved = false
      const socket = new net.Socket()
      this.socket = socket

      socket.setTimeout(this.config.readyTimeout || 15000)

      socket.connect(this.config.port || 23, this.config.host || 'localhost', () => {
        this.status = 'connected'
        this.onStatusCallback(this.getSessionInfo())
        if (!isResolved) {
          isResolved = true
          resolve()
        }
      })

      socket.on('data', (chunk: Buffer) => {
        const clean = this.processTelnetOptions(chunk)
        if (clean.length > 0) {
          const text = this.utf8Decoder.write(clean)
          if (text) this.onDataCallback(text)
        }
      })

      const target = `Telnet: ${this.config.host}:${this.config.port || 23}`
      this.onDataCallback(`\x1b[90m${t('terminal.connecting', { target })}\x1b[0m\r\n`)

      socket.on('error', (err) => {
        this.status = 'error'
        this.onDataCallback(`\r\n\x1b[31;1m${t('terminal.connectionFailed', { error: err.message || String(err) })}\x1b[0m\r\n`)
        this.onStatusCallback({ ...this.getSessionInfo(), error: err.message })
        if (!isResolved) {
          isResolved = true
          reject(err)
        }
      })

      socket.on('close', () => {
        this.status = 'disconnected'
        this.onStatusCallback(this.getSessionInfo())
        this.cleanup()
      })
    })
  }

  public write(data: string): void {
    if (this.socket && this.socket.writable) {
      this.socket.write(data)
    }
  }

  public resize(cols: number, rows: number): void {
    if (cols > 0 && rows > 0) {
      this.currentCols = cols
      this.currentRows = rows
    }
    if (this.nawsEnabled) {
      this.sendNaws()
    }
  }

  private sendNaws(): void {
    if (!this.socket || !this.socket.writable) return
    const cols = Math.max(1, Math.min(65535, this.currentCols))
    const rows = Math.max(1, Math.min(65535, this.currentRows))
    const bytes: number[] = [IAC, SB, OPT_NAWS]
    for (const val of [(cols >> 8) & 0xff, cols & 0xff, (rows >> 8) & 0xff, rows & 0xff]) {
      bytes.push(val)
      if (val === IAC) bytes.push(IAC)
    }
    bytes.push(IAC, SE)
    this.socket.write(Buffer.from(bytes))
  }

  public getSessionInfo(): ITerminalSessionInfo {
    return {
      id: this.id,
      title: this.config.name || `Telnet: ${this.config.host}:${this.config.port || 23}`,
      type: 'telnet',
      name: this.config.name,
      status: this.status,
      host: this.config.host,
      port: this.config.port,
      kdbxEntryId: this.config.kdbxEntryId,
      config: this.config
    }
  }

  public cleanup(): void {
    if (this.socket) {
      this.socket.destroy()
      this.socket = null
    }
  }

  private processTelnetOptions(buf: Buffer): Buffer {
    const out: number[] = []
    let i = 0
    while (i < buf.length) {
      if (buf[i] === IAC && i + 2 < buf.length) {
        const cmd = buf[i + 1]
        const opt = buf[i + 2]
        // Support NAWS (window resize) and refuse unsupported options to avoid blocking
        if (cmd === DO && opt === OPT_NAWS) {
          this.socket?.write(Buffer.from([IAC, WILL, OPT_NAWS]))
          this.nawsEnabled = true
          this.sendNaws()
        } else if (cmd === DO) {
          this.socket?.write(Buffer.from([IAC, WONT, opt]))
        } else if (cmd === WILL) {
          this.socket?.write(Buffer.from([IAC, DONT, opt]))
        }
        i += 3
      } else {
        out.push(buf[i])
        i++
      }
    }
    return Buffer.from(out)
  }
}
