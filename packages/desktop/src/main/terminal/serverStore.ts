import * as fs from 'fs'
import * as path from 'path'
import * as net from 'net'
import { app } from 'electron'
import type { ITerminalConnectionConfig } from '../../shared/types/terminal'

export class TerminalServerStore {
  private filePath: string

  constructor(filePath?: string) {
    if (filePath) {
      this.filePath = filePath
    } else {
      const userDataPath = app.getPath('userData')
      this.filePath = path.join(userDataPath, 'terminal_servers.json')
    }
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

  public getAll(): ITerminalConnectionConfig[] {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf-8')
        return JSON.parse(raw)
      }
    } catch {
      // ignore
    }
    return []
  }

  public save(config: ITerminalConnectionConfig): ITerminalConnectionConfig {
    const list = this.getAll()
    if (!config.id) {
      config.id = `srv_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`
    }
    const index = list.findIndex((s) => s.id === config.id)
    if (index >= 0) {
      list[index] = config
    } else {
      list.push(config)
    }

    try {
      this.writeAtomic(list)
    } catch (e) {
      console.error('Failed to write terminal_servers.json', e)
    }
    return config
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
