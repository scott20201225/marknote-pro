// @vitest-environment node
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() },
  BrowserWindow: {
    getFocusedWindow: () => null,
    getAllWindows: () => []
  }
}))

import {
  SENSITIVE_SERVER_FIELDS,
  TerminalServerStore,
  hasSensitiveServerFields,
  stripSensitiveServerFields
} from '../../../src/main/terminal/serverStore'
import { SshEngineSession } from '../../../src/main/terminal/sshEngine'
import type { ITerminalConnectionConfig } from '../../../src/shared/types/terminal'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-server-store-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
  vi.restoreAllMocks()
})

const FULL_SECRET_CONFIG: ITerminalConnectionConfig = {
  id: 'srv_secret_1',
  name: 'Prod Bastion',
  type: 'ssh',
  host: '10.0.0.10',
  port: 2222,
  username: 'ops',
  authType: 'privateKey',
  group: 'Production',
  isBastion: true,
  keepaliveInterval: 30,
  jumpHost: 'jump.example.com',
  jumpPort: 22022,
  jumpUsername: 'jumper',
  password: 'pw-value',
  privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----',
  passphrase: 'pp-value',
  totpSecret: 'JBSWY3DPEHPK3PXP',
  jumpPassword: 'jpw-value',
  jumpPrivateKey: '-----BEGIN JUMP KEY-----',
  jumpPassphrase: 'jpp-value',
  jumpTotpSecret: 'JUMPSECRET123456'
}

describe('stripSensitiveServerFields & hasSensitiveServerFields', () => {
  it('defines all 8 sensitive credential keys and strips them without mutating input', () => {
    expect(SENSITIVE_SERVER_FIELDS).toEqual([
      'password',
      'privateKey',
      'passphrase',
      'totpSecret',
      'jumpPassword',
      'jumpPrivateKey',
      'jumpPassphrase',
      'jumpTotpSecret'
    ])

    const input: Record<string, any> = {
      ...FULL_SECRET_CONFIG,
      password: '',
      jumpTotpSecret: undefined
    }
    expect(hasSensitiveServerFields(input)).toBe(true)

    const stripped = stripSensitiveServerFields(input)
    expect(hasSensitiveServerFields(stripped)).toBe(false)
    for (const key of SENSITIVE_SERVER_FIELDS) {
      expect(Object.prototype.hasOwnProperty.call(stripped, key)).toBe(false)
    }
    // Original object untouched
    expect(input.privateKey).toBe(FULL_SECRET_CONFIG.privateKey)
    expect(stripped.host).toBe('10.0.0.10')
    expect(stripped.jumpHost).toBe('jump.example.com')
    expect(stripped.isBastion).toBe(true)
  })
})

describe('TerminalServerStore credential-free persistence', () => {
  it('save() strips all 8 sensitive fields, keeps metadata, and writes atomically with 0o600', () => {
    const dir = makeTempDir()
    const filePath = path.join(dir, 'terminal_servers.json')
    const store = new TerminalServerStore(filePath)

    const returned = store.save({ ...FULL_SECRET_CONFIG })
    expect(hasSensitiveServerFields(returned)).toBe(false)
    expect(returned).toMatchObject({
      id: 'srv_secret_1',
      name: 'Prod Bastion',
      type: 'ssh',
      host: '10.0.0.10',
      port: 2222,
      username: 'ops',
      authType: 'privateKey',
      group: 'Production',
      isBastion: true,
      keepaliveInterval: 30,
      jumpHost: 'jump.example.com',
      jumpPort: 22022,
      jumpUsername: 'jumper'
    })

    const raw = fs.readFileSync(filePath, 'utf-8')
    const disk = JSON.parse(raw)
    expect(disk).toHaveLength(1)
    for (const key of SENSITIVE_SERVER_FIELDS) {
      expect(Object.prototype.hasOwnProperty.call(disk[0], key)).toBe(false)
    }
    expect(raw).not.toContain('pw-value')
    expect(raw).not.toContain('OPENSSH PRIVATE KEY')
    expect(raw).not.toContain('JBSWY3DPEHPK3PXP')
    expect(fs.readdirSync(dir)).toEqual(['terminal_servers.json'])
    if (process.platform !== 'win32') {
      expect(fs.statSync(filePath).mode & 0o777).toBe(0o600)
    }
  })

  it('startup constructor sanitizes legacy plaintext file and tightens 0o644 -> 0o600 without getAll()/save()', () => {
    const dir = makeTempDir()
    const filePath = path.join(dir, 'terminal_servers.json')
    const legacy = [
      {
        ...FULL_SECRET_CONFIG,
        password: 'legacy-plain-password',
        jumpPassword: ''
      }
    ]
    fs.writeFileSync(filePath, JSON.stringify(legacy, null, 2), { encoding: 'utf-8', mode: 0o644 })
    if (process.platform !== 'win32') {
      fs.chmodSync(filePath, 0o644)
      expect(fs.statSync(filePath).mode & 0o777).toBe(0o644)
    }

    // Only construct — do NOT call save() or getAll()
    new TerminalServerStore(filePath)

    const raw = fs.readFileSync(filePath, 'utf-8')
    const disk = JSON.parse(raw)
    expect(disk).toHaveLength(1)
    expect(disk[0].id).toBe('srv_secret_1')
    expect(disk[0].host).toBe('10.0.0.10')
    expect(disk[0].jumpHost).toBe('jump.example.com')
    for (const key of SENSITIVE_SERVER_FIELDS) {
      expect(Object.prototype.hasOwnProperty.call(disk[0], key)).toBe(false)
    }
    expect(raw).not.toContain('legacy-plain-password')
    if (process.platform !== 'win32') {
      expect(fs.statSync(filePath).mode & 0o777).toBe(0o600)
    }
  })

  it('startup constructor tightens permissions on a clean 0o644 file and skips absent files', () => {
    const dir = makeTempDir()
    const missingPath = path.join(dir, 'missing_servers.json')
    new TerminalServerStore(missingPath)
    expect(fs.existsSync(missingPath)).toBe(false)

    const cleanPath = path.join(dir, 'clean_servers.json')
    const cleanContent = JSON.stringify([{ id: 's1', name: 'Clean', type: 'ssh', host: '1.2.3.4' }], null, 2)
    fs.writeFileSync(cleanPath, cleanContent, { encoding: 'utf-8', mode: 0o644 })
    if (process.platform !== 'win32') {
      fs.chmodSync(cleanPath, 0o644)
    }
    new TerminalServerStore(cleanPath)
    if (process.platform !== 'win32') {
      expect(fs.statSync(cleanPath).mode & 0o777).toBe(0o600)
    }
    expect(fs.readFileSync(cleanPath, 'utf-8')).toBe(cleanContent)
  })

  it('startup constructor handles corrupted JSON safely without throwing or logging file contents', () => {
    const dir = makeTempDir()
    const filePath = path.join(dir, 'corrupt_servers.json')
    const secretSnippet = 'CORRUPT_SECRET_TOKEN_98765'
    fs.writeFileSync(filePath, `{bad json ${secretSnippet}`, { encoding: 'utf-8', mode: 0o644 })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    expect(() => new TerminalServerStore(filePath)).not.toThrow()
    expect(warnSpy).toHaveBeenCalled()
    for (const call of warnSpy.mock.calls) {
      expect(call.join(' ')).not.toContain(secretSnippet)
    }
  })

  it('getAll() strips legacy sensitive fields injected after construction and immediately rewrites disk', () => {
    const dir = makeTempDir()
    const filePath = path.join(dir, 'terminal_servers.json')
    const store = new TerminalServerStore(filePath)

    // Simulate external write of legacy plaintext after construction
    fs.writeFileSync(
      filePath,
      JSON.stringify([{ ...FULL_SECRET_CONFIG, passphrase: '' }], null, 2),
      { encoding: 'utf-8', mode: 0o644 }
    )

    const items = store.getAll()
    expect(items).toHaveLength(1)
    expect(hasSensitiveServerFields(items[0])).toBe(false)
    expect(items[0].host).toBe('10.0.0.10')

    const raw = fs.readFileSync(filePath, 'utf-8')
    const disk = JSON.parse(raw)
    for (const key of SENSITIVE_SERVER_FIELDS) {
      expect(Object.prototype.hasOwnProperty.call(disk[0], key)).toBe(false)
    }
    expect(raw).not.toContain('pw-value')
    if (process.platform !== 'win32') {
      expect(fs.statSync(filePath).mode & 0o777).toBe(0o600)
    }
  })
})

describe('SshEngineSession memory credential clearing', () => {
  it('never leaks sensitive fields in getSessionInfo() and clears all 8 fields on cleanup()', () => {
    const session = new SshEngineSession(
      'sess-mem-1',
      { ...FULL_SECRET_CONFIG },
      {
        onData: () => {},
        onStatus: () => {},
        onStats: () => {},
        onStatsStatus: () => {},
        on2faPrompt: async () => '',
        onTransferProgress: () => {}
      }
    )

    const infoBefore = session.getSessionInfo()
    expect(infoBefore.has2fa).toBe(true)
    expect(hasSensitiveServerFields(infoBefore.config)).toBe(false)
    expect(infoBefore.config.host).toBe('10.0.0.10')

    session.cleanup()
    expect(hasSensitiveServerFields(session.config)).toBe(false)
    for (const key of SENSITIVE_SERVER_FIELDS) {
      expect(Object.prototype.hasOwnProperty.call(session.config, key)).toBe(false)
    }
    expect(session.has2fa).toBe(true)
    expect(session.config.host).toBe('10.0.0.10')
    expect(session.config.name).toBe('Prod Bastion')
  })
})
