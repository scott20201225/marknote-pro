import { createHash } from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import { app } from 'electron'
import type { HostKeyStatus } from '../../shared/types/terminal'

export interface IHostKeyRecord {
  host: string
  port: number
  keyType: string
  fingerprint: string
  updatedAt: number
}

export interface IHostKeyCheckResult {
  status: HostKeyStatus
  keyType: string
  fingerprint: string
  previousFingerprint?: string
}

/**
 * Parses a raw RFC 4251 SSH host key buffer into its key type and OpenSSH-style
 * `SHA256:<base64-no-pad>` fingerprint. Malformed buffers degrade safely to
 * `'unknown'` without throwing.
 */
export function parseHostKey(key: Buffer | string): { keyType: string; fingerprint: string } {
  if (!Buffer.isBuffer(key) || key.length === 0) {
    return { keyType: 'unknown', fingerprint: 'unknown' }
  }

  let keyType = 'unknown'
  if (key.length >= 4) {
    const typeLen = key.readUInt32BE(0)
    if (typeLen > 0 && typeLen <= 256 && 4 + typeLen <= key.length) {
      const candidate = key.subarray(4, 4 + typeLen).toString('ascii')
      if (/^[A-Za-z0-9._@+-]+$/.test(candidate)) {
        keyType = candidate
      }
    }
  }

  const fingerprint = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`
  return { keyType, fingerprint }
}

/**
 * Independent local known_hosts store (`terminal_known_hosts.json` in Electron
 * `userData`). Never modifies the user's `~/.ssh/known_hosts`.
 */
export class TerminalHostKeyStore {
  private readonly filePath: string

  constructor(filePath?: string) {
    if (filePath) {
      this.filePath = filePath
    } else {
      const userDataPath = app.getPath('userData')
      this.filePath = path.join(userDataPath, 'terminal_known_hosts.json')
    }
  }

  private makeKey(host: string, port: number, keyType: string): string {
    return `${host.trim().toLowerCase()}:${Number(port) || 22}:${keyType}`
  }

  private writeAtomic(records: Record<string, IHostKeyRecord>): void {
    const dir = path.dirname(this.filePath)
    fs.mkdirSync(dir, { recursive: true })
    const tempPath = `${this.filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
    try {
      fs.writeFileSync(tempPath, JSON.stringify(records, null, 2), { encoding: 'utf-8', mode: 0o600 })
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

  public getAll(): Record<string, IHostKeyRecord> {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf-8')
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, IHostKeyRecord>
        }
      }
    } catch {
      // ignore corrupted/unreadable file and treat as empty
    }
    return {}
  }

  public check(host: string, port: number, key: Buffer): IHostKeyCheckResult {
    const { keyType, fingerprint } = parseHostKey(key)
    const id = this.makeKey(host, port, keyType)
    const existing = this.getAll()[id]
    if (!existing) {
      return { status: 'unknown', keyType, fingerprint }
    }
    if (existing.fingerprint === fingerprint) {
      return { status: 'match', keyType, fingerprint }
    }
    return {
      status: 'mismatch',
      keyType,
      fingerprint,
      previousFingerprint: existing.fingerprint
    }
  }

  public trust(host: string, port: number, keyType: string, fingerprint: string): IHostKeyRecord {
    const normalizedHost = host.trim().toLowerCase()
    const normalizedPort = Number(port) || 22
    const records = this.getAll()
    const id = this.makeKey(normalizedHost, normalizedPort, keyType)
    const record: IHostKeyRecord = {
      host: normalizedHost,
      port: normalizedPort,
      keyType,
      fingerprint,
      updatedAt: Date.now()
    }
    records[id] = record
    this.writeAtomic(records)
    return record
  }
}
