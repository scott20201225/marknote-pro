// @vitest-environment node
import { createHash } from 'crypto'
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

import { parseHostKey, TerminalHostKeyStore } from '../../../src/main/terminal/hostKeyStore'
import { SshEngineSession } from '../../../src/main/terminal/sshEngine'

function makeHostKeyBuffer(keyType: string, payload: Buffer): Buffer {
  const typeBuf = Buffer.from(keyType, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(typeBuf.length, 0)
  return Buffer.concat([lenBuf, typeBuf, payload])
}

function expectedFingerprint(buf: Buffer): string {
  return `SHA256:${createHash('sha256').update(buf).digest('base64').replace(/=+$/, '')}`
}

const tempDirs: string[] = []

function makeTempStore(): { dir: string; filePath: string; store: TerminalHostKeyStore } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-hostkey-test-'))
  tempDirs.push(dir)
  const filePath = path.join(dir, 'terminal_known_hosts.json')
  return { dir, filePath, store: new TerminalHostKeyStore(filePath) }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('parseHostKey', () => {
  it('parses RFC 4251 ed25519, rsa, and ecdsa host key buffers', () => {
    for (const keyType of ['ssh-ed25519', 'ssh-rsa', 'ecdsa-sha2-nistp256']) {
      const buf = makeHostKeyBuffer(keyType, Buffer.from(`payload-for-${keyType}`))
      const parsed = parseHostKey(buf)
      expect(parsed.keyType).toBe(keyType)
      expect(parsed.fingerprint).toBe(expectedFingerprint(buf))
      expect(parsed.fingerprint).not.toMatch(/=+$/)
    }
  })

  it('degrades safely on malformed or non-buffer inputs without throwing', () => {
    expect(parseHostKey(Buffer.alloc(0))).toEqual({ keyType: 'unknown', fingerprint: 'unknown' })
    expect(parseHostKey('not-a-buffer')).toEqual({ keyType: 'unknown', fingerprint: 'unknown' })

    // Invalid length header exceeding buffer length
    const badLen = Buffer.from([0x00, 0x00, 0x01, 0x00, 0x61, 0x62])
    const badLenParsed = parseHostKey(badLen)
    expect(badLenParsed.keyType).toBe('unknown')
    expect(badLenParsed.fingerprint).toBe(expectedFingerprint(badLen))

    // Non-ASCII / illegal characters in key type
    const badChars = makeHostKeyBuffer('bad type\n!', Buffer.from([1, 2, 3]))
    const badCharsParsed = parseHostKey(badChars)
    expect(badCharsParsed.keyType).toBe('unknown')
    expect(badCharsParsed.fingerprint).toBe(expectedFingerprint(badChars))
  })
})

describe('TerminalHostKeyStore', () => {
  it('checks unknown -> trust (0o600 atomic write) -> match -> mismatch -> update', () => {
    const { dir, filePath, store } = makeTempStore()
    const key1 = makeHostKeyBuffer('ssh-ed25519', Buffer.from('key-one'))
    const key2 = makeHostKeyBuffer('ssh-ed25519', Buffer.from('key-two'))
    const fp1 = expectedFingerprint(key1)
    const fp2 = expectedFingerprint(key2)

    expect(store.check('Example.COM', 22, key1)).toEqual({
      status: 'unknown',
      keyType: 'ssh-ed25519',
      fingerprint: fp1
    })

    const saved = store.trust('  EXAMPLE.com ', 22, 'ssh-ed25519', fp1)
    expect(saved.host).toBe('example.com')
    expect(saved.port).toBe(22)
    expect(saved.fingerprint).toBe(fp1)

    // Verify 0o600 mode and no leftover temp files
    const stat = fs.statSync(filePath)
    expect(stat.mode & 0o777).toBe(0o600)
    expect(fs.readdirSync(dir)).toEqual(['terminal_known_hosts.json'])

    // Case-insensitive host match
    expect(store.check('example.com', 22, key1)).toEqual({
      status: 'match',
      keyType: 'ssh-ed25519',
      fingerprint: fp1
    })

    // Mismatch returns previousFingerprint
    expect(store.check('example.com', 22, key2)).toEqual({
      status: 'mismatch',
      keyType: 'ssh-ed25519',
      fingerprint: fp2,
      previousFingerprint: fp1
    })

    // Updating trust overwrites cleanly
    store.trust('example.com', 22, 'ssh-ed25519', fp2)
    expect(store.check('example.com', 22, key2)).toEqual({
      status: 'match',
      keyType: 'ssh-ed25519',
      fingerprint: fp2
    })
  })

  it('degrades gracefully when stored JSON is corrupted', () => {
    const { filePath, store } = makeTempStore()
    fs.writeFileSync(filePath, '{not valid json', { encoding: 'utf-8', mode: 0o600 })
    const key = makeHostKeyBuffer('ssh-ed25519', Buffer.from('abc'))
    expect(store.getAll()).toEqual({})
    expect(store.check('host.local', 22, key).status).toBe('unknown')
  })
})

describe('SshEngineSession hostVerifier', () => {
  function createSession(
    store: TerminalHostKeyStore,
    onHostKeyPrompt?: (payload: any) => Promise<'trust' | 'once' | 'reject'>
  ): SshEngineSession {
    return new SshEngineSession(
      'sess-1',
      { id: 'c1', name: 'Test', type: 'ssh', host: 'example.com', port: 22, username: 'root', authType: 'password' },
      {
        onData: () => {},
        onStatus: () => {},
        onStats: () => {},
        onStatsStatus: () => {},
        on2faPrompt: async () => '',
        onHostKeyPrompt,
        onTransferProgress: () => {}
      },
      store
    )
  }

  function runVerifier(
    session: SshEngineSession,
    key: Buffer,
    options?: {
      isJumpHost?: boolean
      isActive?: () => boolean
      pauseTimer?: () => void
      resumeTimer?: () => void
    }
  ): Promise<{ valid: boolean; rejectReason: string | null }> {
    return new Promise((resolve) => {
      let rejectReason: string | null = null
      const verifier = (session as any).createHostVerifier(
        'example.com',
        22,
        options?.isJumpHost ?? false,
        options?.isActive ?? (() => true),
        (reason: string) => {
          rejectReason = reason
        },
        options?.pauseTimer,
        options?.resumeTimer
      )
      verifier(key, (valid: boolean) => resolve({ valid, rejectReason }))
    })
  }

  it('silently accepts known matching host key without prompting', async () => {
    const { store } = makeTempStore()
    const key = makeHostKeyBuffer('ssh-ed25519', Buffer.from('trusted'))
    store.trust('example.com', 22, 'ssh-ed25519', expectedFingerprint(key))
    const promptFn = vi.fn(async () => 'reject' as const)
    const session = createSession(store, promptFn)

    const res = await runVerifier(session, key)
    expect(res).toEqual({ valid: true, rejectReason: null })
    expect(promptFn).not.toHaveBeenCalled()
  })

  it('pauses timer, persists on trust, skips disk on once, and rejects cleanly', async () => {
    const { store } = makeTempStore()
    const key = makeHostKeyBuffer('ssh-ed25519', Buffer.from('new-host'))
    const fp = expectedFingerprint(key)

    // 1. once: allowed, NOT persisted
    const pauseOnce = vi.fn()
    const resumeOnce = vi.fn()
    const promptOnce = vi.fn(async () => 'once' as const)
    const onceRes = await runVerifier(createSession(store, promptOnce), key, {
      isJumpHost: true,
      pauseTimer: pauseOnce,
      resumeTimer: resumeOnce
    })
    expect(onceRes).toEqual({ valid: true, rejectReason: null })
    expect(pauseOnce).toHaveBeenCalledTimes(1)
    expect(resumeOnce).toHaveBeenCalledTimes(1)
    expect(promptOnce).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'sess-1',
        host: 'example.com',
        port: 22,
        keyType: 'ssh-ed25519',
        fingerprint: fp,
        status: 'unknown',
        isJumpHost: true
      })
    )
    expect(store.check('example.com', 22, key).status).toBe('unknown')

    // 2. reject unknown
    const rejRes = await runVerifier(createSession(store, async () => 'reject'), key)
    expect(rejRes).toEqual({ valid: false, rejectReason: 'Host key verification cancelled' })

    // 3. trust unknown -> persisted
    const trustRes = await runVerifier(createSession(store, async () => 'trust'), key)
    expect(trustRes).toEqual({ valid: true, rejectReason: null })
    expect(store.check('example.com', 22, key).status).toBe('match')

    // 4. mismatch reject
    const changed = makeHostKeyBuffer('ssh-ed25519', Buffer.from('changed-host'))
    const promptMismatch = vi.fn(async () => 'reject' as const)
    const misRes = await runVerifier(createSession(store, promptMismatch), changed)
    expect(misRes).toEqual({ valid: false, rejectReason: 'Host key mismatch rejected' })
    expect(promptMismatch).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'mismatch',
        previousFingerprint: fp,
        fingerprint: expectedFingerprint(changed)
      })
    )

    // 5. mismatch trust -> updates stored key
    const updateRes = await runVerifier(createSession(store, async () => 'trust'), changed)
    expect(updateRes).toEqual({ valid: true, rejectReason: null })
    expect(store.check('example.com', 22, changed).status).toBe('match')
  })

  it('ignores late prompt resolution after session becomes inactive', async () => {
    const { store } = makeTempStore()
    const key = makeHostKeyBuffer('ssh-ed25519', Buffer.from('stale'))
    let active = true
    let resolvePrompt!: (action: 'trust' | 'once' | 'reject') => void
    const promptPromise = new Promise<'trust' | 'once' | 'reject'>((r) => {
      resolvePrompt = r
    })
    const session = createSession(store, () => promptPromise)

    const resultPromise = runVerifier(session, key, { isActive: () => active })
    active = false
    resolvePrompt('trust')
    const res = await resultPromise
    expect(res.valid).toBe(false)
    expect(store.check('example.com', 22, key).status).toBe('unknown')
  })

  it('rejects safely when callback is missing or throws', async () => {
    const { store } = makeTempStore()
    const key = makeHostKeyBuffer('ssh-ed25519', Buffer.from('err-host'))

    const missingRes = await runVerifier(createSession(store, undefined), key)
    expect(missingRes).toEqual({ valid: false, rejectReason: 'Host key verification cancelled' })

    const throwRes = await runVerifier(
      createSession(store, async () => {
        throw new Error('dialog closed')
      }),
      key
    )
    expect(throwRes).toEqual({ valid: false, rejectReason: 'Host key verification cancelled' })
  })
})
