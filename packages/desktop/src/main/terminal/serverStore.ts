import * as fs from 'fs'
import * as path from 'path'
import * as net from 'net'
import { app } from 'electron'
import {
  SENSITIVE_SERVER_FIELDS,
  hasSensitiveServerFields,
  stripSensitiveServerFields,
  type ITerminalConnectionConfig
} from '../../shared/types/terminal'

export { SENSITIVE_SERVER_FIELDS, hasSensitiveServerFields, stripSensitiveServerFields }

export class TerminalServerStore {
  private filePath: string

  constructor(filePath?: string) {
    if (filePath) {
      this.filePath = filePath
    } else {
      const userDataPath = app.getPath('userData')
      this.filePath = path.join(userDataPath, 'terminal_servers.json')
    }
    this.sanitizeStoredFile()
  }

  private writeAtomic(list: ITerminalConnectionConfig[]): void {
    const dir = path.dirname(this.filePath)
    fs.mkdirSync(dir, { recursive: true })
    const tempPath = `${this.filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
    try {
      fs.writeFileSync(tempPath, JSON.stringify(list, null, 2), { encoding: 'utf-8', mode: 0o600 })
      fs.chmodSync(tempPath, 0o600)
      fs.renameSync(tempPath, this.filePath)
      try {
        fs.chmodSync(this.filePath, 0o600)
      } catch {
        // ignore chmod fallback errors on filesystems without POSIX permissions
      }
    } catch (err) {
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath)
      } catch {
        // ignore temp cleanup failure
      }
      throw err
    }
  }

  /**
   * Proactively strips any legacy sensitive credential keys and tightens
   * file permissions to 0o600 if terminal_servers.json already exists.
   * Never creates the file when absent and never logs file contents.
   */
  public sanitizeStoredFile(): void {
    if (!fs.existsSync(this.filePath)) return
    try {
      const stat = fs.statSync(this.filePath)
      if (!stat.isFile()) return
      const needsChmod = process.platform !== 'win32' && (stat.mode & 0o777) !== 0o600
      const raw = fs.readFileSync(this.filePath, 'utf-8')
      const parsed = JSON.parse(raw)
      if (!Array.isArray(parsed)) {
        if (needsChmod) {
          try {
            fs.chmodSync(this.filePath, 0o600)
          } catch {
            // ignore chmod fallback errors
          }
        }
        return
      }
      const hasSensitive = parsed.some((item) => hasSensitiveServerFields(item))
      if (hasSensitive) {
        const sanitized = parsed.map((item) =>
          item && typeof item === 'object' && !Array.isArray(item)
            ? stripSensitiveServerFields(item)
            : item
        )
        this.writeAtomic(sanitized)
      } else if (needsChmod) {
        try {
          fs.chmodSync(this.filePath, 0o600)
        } catch {
          // ignore chmod fallback errors
        }
      }
    } catch {
      console.warn('[Terminal/ServerStore] Failed to sanitize terminal_servers.json')
    }
  }

  public getAll(): ITerminalConnectionConfig[] {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf-8')
        const parsed = JSON.parse(raw)
        if (!Array.isArray(parsed)) return []
        let dirty = false
        const sanitized = parsed.map((item) => {
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            if (hasSensitiveServerFields(item)) dirty = true
            return stripSensitiveServerFields(item)
          }
          return item
        })
        if (dirty) {
          try {
            this.writeAtomic(sanitized)
          } catch {
            console.warn('[Terminal/ServerStore] Failed to rewrite sanitized terminal_servers.json')
          }
        }
        return sanitized
      }
    } catch {
      console.warn('[Terminal/ServerStore] Failed to read terminal_servers.json')
    }
    return []
  }

  public save(config: ITerminalConnectionConfig): ITerminalConnectionConfig {
    const list = this.getAll()
    const sanitized = stripSensitiveServerFields(config)
    if (!sanitized.id) {
      sanitized.id = `srv_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`
    }
    const index = list.findIndex((s) => s.id === sanitized.id)
    if (index >= 0) {
      list[index] = sanitized
    } else {
      list.push(sanitized)
    }

    try {
      this.writeAtomic(list)
    } catch {
      console.error('[Terminal/ServerStore] Failed to write terminal_servers.json')
    }
    return sanitized
  }

  public delete(id: string): void {
    let list = this.getAll()
    list = list.filter((s) => s.id !== id)
    try {
      this.writeAtomic(list)
    } catch (e) {
      console.error('Failed to update terminal_servers.json', e)
    }
  }

  public static async testLatency(host: string, port = 22, timeoutMs = 4000): Promise<number> {
    return new Promise((resolve, reject) => {
      const start = Date.now()
      const socket = new net.Socket()

      socket.setTimeout(timeoutMs)

      socket.connect(port, host, () => {
        const latency = Date.now() - start
        socket.destroy()
        resolve(latency)
      })

      socket.on('error', (err) => {
        socket.destroy()
        reject(err)
      })

      socket.on('timeout', () => {
        socket.destroy()
        reject(new Error('Connection timed out'))
      })
    })
  }
}
