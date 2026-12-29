// @vitest-environment node
import { execFile } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { promisify } from 'util'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() },
  BrowserWindow: {
    getFocusedWindow: vi.fn(() => null),
    getAllWindows: vi.fn(() => [])
  }
}))

vi.mock('../../../src/main/i18n', () => ({
  t: (key: string) => key
}))

import { BastionSftpClient, ShellSftpClient, buildAtomicReplaceCommand } from '../../../src/main/terminal/shellSftpClient'
import { SftpManager } from '../../../src/main/terminal/sftpEngine'
import { SshEngineSession } from '../../../src/main/terminal/sshEngine'
import { ZModemSessionHandler } from '../../../src/main/terminal/zmodemEngine'

const execFileAsync = promisify(execFile)

const wrapSentinel = (command: string, body: string, exitCode = 0): string => {
  const match = command.match(/__MTRC_([a-f0-9]+):%s/)
  const token = match ? match[1] : 'deadbeef'
  return `${body}\n__MTRC_${token}:${exitCode}\n`
}

async function runPosixSh(command: string): Promise<{ code: number; stdout: string }> {
  try {
    const { stdout } = await execFileAsync('/bin/sh', ['-c', command])
    return { code: 0, stdout }
  } catch (err: any) {
    return { code: typeof err?.code === 'number' ? err.code : 1, stdout: String(err?.stdout || '') }
  }
}

describe('buildAtomicReplaceCommand', () => {
  it('does not use output redirection truncation against the target path', () => {
    const cmd = buildAtomicReplaceCommand('/tmp/a.tmp', '/tmp/target.txt')
    expect(cmd).not.toMatch(/cat\s+--.*>/)
    expect(cmd).not.toMatch(/>\s*"?\$2"?/)
    expect(cmd).toContain('mv -f -- "$1" "$2"')
    expect(cmd).toContain('Is a directory')
    expect(cmd).toContain('Refusing to overwrite symlink')
  })

  it('refuses directories, symlinks, and broken symlinks while preserving temp', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sftp-replace-refuse-'))
    try {
      const tempFile = path.join(dir, 'upload.tmp')
      const subDir = path.join(dir, 'subdir')
      const realTarget = path.join(dir, 'real.txt')
      const linkPath = path.join(dir, 'link.txt')
      const brokenLinkPath = path.join(dir, 'broken.txt')

      await fs.promises.writeFile(tempFile, 'new-data')
      await fs.promises.mkdir(subDir)
      await fs.promises.writeFile(realTarget, 'old-data')
      await fs.promises.symlink(realTarget, linkPath)
      await fs.promises.symlink(path.join(dir, 'missing.txt'), brokenLinkPath)

      const dirRes = await runPosixSh(buildAtomicReplaceCommand(tempFile, subDir))
      expect(dirRes.code).not.toBe(0)
      expect(dirRes.stdout).toContain('Is a directory')
      expect(fs.existsSync(tempFile)).toBe(true)

      const linkRes = await runPosixSh(buildAtomicReplaceCommand(tempFile, linkPath))
      expect(linkRes.code).not.toBe(0)
      expect(linkRes.stdout).toContain('Refusing to overwrite symlink')
      expect(await fs.promises.readFile(realTarget, 'utf8')).toBe('old-data')
      expect(fs.existsSync(tempFile)).toBe(true)

      const brokenRes = await runPosixSh(buildAtomicReplaceCommand(tempFile, brokenLinkPath))
      expect(brokenRes.code).not.toBe(0)
      expect(brokenRes.stdout).toContain('Refusing to overwrite symlink')
      expect(fs.existsSync(path.join(dir, 'missing.txt'))).toBe(false)
      expect(fs.existsSync(tempFile)).toBe(true)
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true })
    }
  })

  it('atomically replaces existing regular files and preserves mode bits', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sftp-replace-ok-'))
    try {
      const tempFile = path.join(dir, 'upload.tmp')
      const targetFile = path.join(dir, 'script.sh')
      await fs.promises.writeFile(targetFile, 'echo old\n', { mode: 0o755 })
      const oldInode = (await fs.promises.stat(targetFile)).ino
      await fs.promises.writeFile(tempFile, 'echo new\n', { mode: 0o600 })
      const tempInode = (await fs.promises.stat(tempFile)).ino

      const res = await runPosixSh(buildAtomicReplaceCommand(tempFile, targetFile))
      expect(res.code).toBe(0)
      expect(await fs.promises.readFile(targetFile, 'utf8')).toBe('echo new\n')
      const newStat = await fs.promises.stat(targetFile)
      expect(newStat.mode & 0o777).toBe(0o755)
      // mv -f swaps the inode instead of truncating in place.
      expect(newStat.ino).toBe(tempInode)
      expect(newStat.ino).not.toBe(oldInode)
      expect(fs.existsSync(tempFile)).toBe(false)
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true })
    }
  })
})

describe('ShellSftpClient abort semantics', () => {
  it('destroys createReadStream with an error when aborted after readChunk', async () => {
    let client: ShellSftpClient
    client = new ShellSftpClient(async (command) => {
      if (command.includes('wc -c')) {
        return wrapSentinel(command, '5')
      }
      client.end()
      return wrapSentinel(command, Buffer.from('hello').toString('base64'))
    })

    const stream = client.createReadStream('/remote/file.txt')
    const chunks: Buffer[] = []
    const err = await new Promise<Error | null>((resolve) => {
      stream.on('data', (chunk: Buffer) => chunks.push(chunk))
      stream.on('error', (e) => resolve(e))
      stream.on('end', () => resolve(null))
    })

    expect(err?.message).toBe('SFTP session ended')
    expect(chunks).toHaveLength(0)
  })

  it('does not write chunk in downloadFile when aborted after readChunk', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sftp-abort-dl-'))
    const localPath = path.join(dir, 'out.bin')
    try {
      let client: ShellSftpClient
      client = new ShellSftpClient(async (command) => {
        if (command.includes('wc -c')) {
          return wrapSentinel(command, '5')
        }
        client.end()
        return wrapSentinel(command, Buffer.from('hello').toString('base64'))
      })

      await expect(
        new Promise<void>((resolve, reject) => {
          client.fastGet('/remote/file.txt', localPath, undefined, (err) => (err ? reject(err) : resolve()))
        })
      ).rejects.toThrow('SFTP session ended')

      const written = fs.existsSync(localPath) ? await fs.promises.readFile(localPath) : Buffer.alloc(0)
      expect(written.length).toBe(0)
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true })
    }
  })

  it('does not retry in execOk when monitorProbePending times out', async () => {
    vi.useFakeTimers()
    try {
      const session = new SshEngineSession(
        's1',
        { id: 'c1', name: 'bastion', type: 'ssh', host: '127.0.0.1', port: 22, isBastion: true },
        {
          onData: () => {},
          onStatus: () => {},
          onStats: () => {},
          onStatsStatus: () => {},
          on2faPrompt: async () => '',
          onTransferProgress: () => {}
        }
      )
      ;(session as any).status = 'connected'
      ;(session as any).monitorProbeCount = 1
      const spy = vi.spyOn(session as any, 'runShellSftpCommand')
      const client = new ShellSftpClient((command, timeoutMs, options) =>
        (session as any).runShellSftpCommand(command, timeoutMs, options)
      )

      const resultPromise = new Promise<any>((resolve) => {
        client.mkdir('/tmp/x', (err) => resolve(err))
      })

      await vi.advanceTimersByTimeAsync(11000)
      const err = await resultPromise
      expect(err?.message).toBe('Timed out waiting for active monitor probe')
      expect(err?.code).toBe('MONITOR_BUSY')
      expect(spy).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('SshEngineSession.getNativeSftpClient generation safety', () => {
  it('ends stale sftp channel and preserves newer sftpPromise on generation mismatch', async () => {
    const session = new SshEngineSession(
      's1',
      { id: 'c1', name: 'host', type: 'ssh', host: '127.0.0.1', port: 22 },
      {
        onData: () => {},
        onStatus: () => {},
        onStats: () => {},
        onStatsStatus: () => {},
        on2faPrompt: async () => '',
        onTransferProgress: () => {}
      }
    )

    let staleCallback: ((err: any, sftp: any) => void) | null = null
    const oldClient = {
      sftp: (cb: (err: any, sftp: any) => void) => {
        staleCallback = cb
      }
    }
    const newClient = {
      sftp: () => {}
    }

    ;(session as any).client = oldClient
    ;(session as any).status = 'connected'
    const firstPromise = (session as any).getNativeSftpClient()

    // Simulate reconnect swapping client and starting a newer sftpPromise.
    ;(session as any).client = newClient
    const newerPromise = new Promise(() => {})
    ;(session as any).sftpPromise = newerPromise

    const staleSftp = {
      end: vi.fn(),
      on: vi.fn()
    }
    staleCallback!(null, staleSftp)

    await expect(firstPromise).rejects.toThrow('SSH 连接未就绪或已断开')
    expect(staleSftp.end).toHaveBeenCalledTimes(1)
    expect((session as any).sftpPromise).toBe(newerPromise)
    expect((session as any).nativeSftpClient).toBeNull()
  })
})

describe('SftpManager.downloadFile async callback error handling', () => {
  it('rejects cleanly when onProgress throws after fastGet error', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sftp-cb-err-'))
    const localPath = path.join(dir, 'file.bin')
    try {
      const fakeSftp = {
        fastGet: (_remote: string, dest: string, _opts: any, cb: (err?: Error) => void) => {
          fs.writeFileSync(dest, 'partial')
          cb(new Error('network error'))
        }
      }
      await expect(
        SftpManager.downloadFile(fakeSftp, '/remote/file.bin', localPath, () => {
          throw new Error('progress listener boom')
        })
      ).rejects.toThrow('progress listener boom')
      expect(await fs.promises.readdir(dir)).toEqual([])
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true })
    }
  })
})

describe('BastionSftpClient mode routing & SshEngineSession ZMODEM trigger', () => {
  it('routes BastionSftpClient between concurrent native SFTP and shell chunk download based on host state', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sftp-bastion-route-'))
    const nativePayload = Buffer.from('native-fast-bytes')
    const nativeOut = path.join(dir, 'native.bin')
    const shellOut = path.join(dir, 'shell.bin')
    let useNative = true

    const nativeSftp = {
      open: (_p: string, _f: string, cb: any) => cb(null, Buffer.from('h1')),
      fstat: (_h: Buffer, cb: any) => cb(null, { size: nativePayload.length }),
      read: (_h: Buffer, buf: Buffer, off: number, len: number, pos: number, cb: any) => {
        const n = Math.min(len, Math.max(0, nativePayload.length - pos))
        nativePayload.copy(buf, off, pos, pos + n)
        cb(null, n)
      },
      close: (_h: Buffer, cb: any) => cb(null)
    }

    const shellCommands: string[] = []
    try {
      const bastion = new BastionSftpClient(
        async (command) => {
          shellCommands.push(command)
          if (command.includes('wc -c')) return wrapSentinel(command, '15')
          if (command.includes('dd if=/dev/null')) return wrapSentinel(command, '')
          return wrapSentinel(command, Buffer.from('shell-dd-bytes!').toString('base64'))
        },
        async () => nativeSftp,
        () => useNative,
        () => {}
      )

      // 1) On bastion host: pins native SFTP concurrent engine without running shell commands
      await SftpManager.downloadFile(bastion, '/bastion/file.bin', nativeOut, () => {}, {
        signal: new AbortController().signal
      })
      expect(await fs.promises.readFile(nativeOut, 'utf8')).toBe('native-fast-bytes')
      expect(shellCommands).toHaveLength(0)

      // 2) Inside nested target shell: pins ShellSftpClient chunk transfer
      useNative = false
      await SftpManager.downloadFile(bastion, '/target/file.bin', shellOut, () => {}, {
        signal: new AbortController().signal
      })
      expect(await fs.promises.readFile(shellOut, 'utf8')).toBe('shell-dd-bytes!')
      expect(shellCommands.some((cmd) => cmd.includes('dd if='))).toBe(true)
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true })
    }
  })

  it('detects nested bastion shell state and writes sz command to main shell on triggerZmodemDownload', () => {
    const callbacks = {
      onData: () => {},
      onStatus: () => {},
      onStats: () => {},
      onStatsStatus: () => {},
      on2faPrompt: async () => '',
      onTransferProgress: () => {}
    }

    const directSession = new SshEngineSession(
      'direct',
      { id: 'c1', name: 'direct', type: 'ssh', host: '1.2.3.4', port: 22, isBastion: false },
      callbacks
    )
    expect(directSession.isNestedBastionShellActive()).toBe(false)

    const proxyJumpSession = new SshEngineSession(
      'jump',
      { id: 'c2', name: 'jump', type: 'ssh', host: '1.2.3.4', port: 22, isBastion: true, jumpHost: '5.6.7.8' },
      callbacks
    )
    expect(proxyJumpSession.isNestedBastionShellActive()).toBe(false)

    const bastionSession = new SshEngineSession(
      'bastion',
      { id: 'c3', name: 'bastion', type: 'ssh', host: '10.0.0.1', port: 22, isBastion: true },
      callbacks
    )
    expect(bastionSession.isNestedBastionShellActive()).toBe(false)

    ;(bastionSession as any).probeMode = 'bastion'
    ;(bastionSession as any).lastHardwareStats = { onBastionHost: true }
    expect(bastionSession.isNestedBastionShellActive()).toBe(false)

    ;(bastionSession as any).lastHardwareStats = { onBastionHost: false }
    expect(bastionSession.isNestedBastionShellActive()).toBe(true)

    const writes: string[] = []
    const cancelActiveProbe = vi.fn()
    ;(bastionSession as any).status = 'connected'
    ;(bastionSession as any).shellStream = {
      writable: true,
      write: (data: string) => writes.push(data)
    }
    ;(bastionSession as any).probeChannel = {
      isAtBastionMenu: () => false,
      getShellDialect: () => 'posix',
      cancelActiveProbe
    }
    ;(bastionSession as any).zmodemHandler = {
      isSessionActive: () => false
    }

    bastionSession.triggerZmodemDownload("/var/log/app's file.log")
    expect(cancelActiveProbe).toHaveBeenCalledTimes(1)
    expect(writes).toEqual(["sz '/var/log/app'\\''s file.log'\r"])

    expect(() => bastionSession.triggerZmodemDownload('/tmp/bad\nfile')).toThrow(
      'Invalid remote path: control characters are not allowed'
    )

    ;(bastionSession as any).zmodemHandler = { isSessionActive: () => true }
    expect(() => bastionSession.triggerZmodemDownload('/tmp/ok.log')).toThrow(
      'Terminal is busy with a file transfer'
    )
  })

  it('writes subshell cd+rz command and passes queued file paths on triggerZmodemUpload', async () => {
    const callbacks = {
      onData: () => {},
      onStatus: () => {},
      onStats: () => {},
      onStatsStatus: () => {},
      on2faPrompt: async () => '',
      onTransferProgress: () => {}
    }

    const session = new SshEngineSession(
      'bastion-up',
      { id: 'c4', name: 'bastion', type: 'ssh', host: '10.0.0.1', port: 22, isBastion: true },
      callbacks
    )
    const writes: string[] = []
    const cancelActiveProbe = vi.fn()
    const setQueuedSendFilePaths = vi.fn()
    ;(session as any).status = 'connected'
    ;(session as any).shellStream = {
      writable: true,
      write: (data: string) => writes.push(data)
    }
    ;(session as any).probeChannel = {
      isAtBastionMenu: () => false,
      getShellDialect: () => 'posix',
      cancelActiveProbe
    }
    ;(session as any).zmodemHandler = {
      isSessionActive: () => false,
      setQueuedSendFilePaths
    }

    session.triggerZmodemUpload("/var/tmp/my'dir", ['/local/a.bin', '/local/b.bin'])
    expect(cancelActiveProbe).toHaveBeenCalledTimes(1)
    expect(setQueuedSendFilePaths).toHaveBeenCalledWith(['/local/a.bin', '/local/b.bin'])
    expect(writes).toEqual(["(cd -- '/var/tmp/my'\\''dir' && rz)\r"])

    // Without preset paths, queuedSendFilePaths is cleared so interactive open dialog is shown
    session.triggerZmodemUpload('/var/tmp/plain')
    expect(setQueuedSendFilePaths).toHaveBeenLastCalledWith(null)
    expect(writes[1]).toBe("(cd -- '/var/tmp/plain' && rz)\r")

    // Verify ZModemSessionHandler consumes queued paths once and clears on abort
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sftp-zmodem-queue-'))
    const localSrc = path.join(dir, 'preset.bin')
    await fs.promises.writeFile(localSrc, 'preset-zmodem-data')
    try {
      const handler = new ZModemSessionHandler({
        onTerminalData: () => {},
        sendToSession: () => {},
        getWindow: () => null
      })
      handler.setQueuedSendFilePaths([localSrc])
      const sentNames: string[] = []
      const fakeXfer = {
        send: vi.fn(),
        end: vi.fn().mockResolvedValue(undefined)
      }
      const fakeSession = {
        _aborted: false,
        send_offer: vi.fn(async (offer: any) => {
          sentNames.push(offer.name)
          return fakeXfer
        }),
        close: vi.fn().mockResolvedValue(undefined)
      }
      await (handler as any).handleSend(fakeSession, (handler as any).sessionGeneration)
      expect(sentNames).toEqual(['preset.bin'])
      expect(fakeXfer.send).toHaveBeenCalledTimes(1)
      expect((handler as any).queuedSendFilePaths).toBeNull()
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true })
    }
  })
})
