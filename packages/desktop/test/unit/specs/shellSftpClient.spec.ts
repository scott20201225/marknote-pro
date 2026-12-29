// @vitest-environment node
import { execFile } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { promisify } from 'util'
import { describe, expect, it, vi } from 'vitest'

const { mockShowOpenDialog } = vi.hoisted(() => ({
  mockShowOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] as string[] }))
}))

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() },
  dialog: { showOpenDialog: mockShowOpenDialog },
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
import { TerminalProbeChannel } from '../../../src/main/terminal/terminalProbeChannel'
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

  it('detects nested bastion shell state and writes sz command to main shell on triggerZmodemDownload', async () => {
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
      isIdleAtPrompt: () => true,
      hasActiveOperation: () => false,
      getShellDialect: () => 'posix',
      handleUserInput: (data: string) => writes.push(data),
      cancelActiveProbe
    }
    ;(bastionSession as any).zmodemHandler = {
      isSessionActive: () => false
    }

    await bastionSession.triggerZmodemDownload("/var/log/app's file.log")
    expect(cancelActiveProbe).not.toHaveBeenCalled()
    expect(writes).toEqual(["sz '/var/log/app'\\''s file.log'\r"])
    ;(bastionSession as any).clearPendingZmodemState()

    await expect(bastionSession.triggerZmodemDownload('/tmp/bad\nfile')).rejects.toThrow(
      'Invalid remote path: control characters are not allowed'
    )

    ;(bastionSession as any).zmodemHandler = { isSessionActive: () => true }
    await expect(bastionSession.triggerZmodemDownload('/tmp/ok.log')).rejects.toThrow(
      'terminal.sftp.zmodemBusy'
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
    const clearQueuedSendFilePaths = vi.fn()
    ;(session as any).status = 'connected'
    ;(session as any).shellStream = {
      writable: true,
      write: (data: string) => writes.push(data)
    }
    ;(session as any).probeChannel = {
      isAtBastionMenu: () => false,
      isIdleAtPrompt: () => true,
      hasActiveOperation: () => false,
      getShellDialect: () => 'posix',
      handleUserInput: (data: string) => writes.push(data),
      cancelActiveProbe
    }
    ;(session as any).zmodemHandler = {
      isSessionActive: () => false,
      setQueuedSendFilePaths,
      clearQueuedSendFilePaths
    }

    await session.triggerZmodemUpload("/var/tmp/my'dir", ['/local/a.bin', '/local/b.bin'])
    expect(cancelActiveProbe).not.toHaveBeenCalled()
    expect(setQueuedSendFilePaths).toHaveBeenCalledWith(['/local/a.bin', '/local/b.bin'])
    expect(writes).toEqual(["(cd -- '/var/tmp/my'\\''dir' && rz)\r"])
    ;(session as any).clearPendingZmodemState()

    // Without preset paths, queuedSendFilePaths is cleared so interactive open dialog is shown
    await session.triggerZmodemUpload('/var/tmp/plain')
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

  it('waits for an in-flight monitor probe instead of cancelling it, blocks new probes, and writes via probeChannel', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    try {
      const writes: string[] = []
      const forwarded: string[] = []
      const stream = {
        writable: true,
        write: (data: string) => {
          writes.push(data)
          return true
        }
      }
      const channel = new TerminalProbeChannel(stream as any, {
        onTerminalData: (text) => forwarded.push(text)
      })
      channel.handleTerminalData('root@target:~# ')
      await vi.advanceTimersByTimeAsync(800)

      const session = new SshEngineSession(
        'race-1',
        { id: 'c5', name: 'bastion', type: 'ssh', host: '10.0.0.1', port: 22, isBastion: true },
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
      ;(session as any).shellStream = stream
      ;(session as any).probeChannel = channel
      ;(session as any).zmodemHandler = { isSessionActive: () => false }

      const cancelSpy = vi.spyOn(channel, 'cancelActiveProbe')

      // Start an active monitor probe on the shared probeChannel
      const monitorPromise = (session as any).runBastionMonitorProbe('echo ok', 5000)
      expect(writes).toHaveLength(1)
      const wrapped = writes[0]
      const begin = wrapped.match(/__[A-Z0-9_]+_BEGIN__/)![0]
      const end = begin.replace('_BEGIN__', '_END__')

      // Trigger ZMODEM download while monitor probe is in flight
      const dlPromise = session.triggerZmodemDownload('/tmp/probe-safe.log')

      // Must NOT cancel the in-flight probe or inject `sz` while probe is active
      expect(cancelSpy).not.toHaveBeenCalled()
      expect(writes).toHaveLength(1)

      // Any new monitor probe scheduled during ZMODEM launch is rejected as BUSY
      await expect((session as any).runBastionMonitorProbe('echo race', 5000)).rejects.toMatchObject({
        code: 'BUSY'
      })

      // Complete the in-flight monitor probe cleanly
      channel.handleTerminalData(wrapped.slice(0, -1) + '\r\n')
      channel.handleTerminalData(`${begin}\r\nok\r\n${end}\r\nroot@target:~# `)
      await expect(monitorPromise).resolves.toContain('ok')

      // Advance timer so triggerZmodemDownload finishes polling & sends `sz`
      await vi.advanceTimersByTimeAsync(100)
      await dlPromise

      expect(cancelSpy).not.toHaveBeenCalled()
      expect(writes[1]).toBe("sz '/tmp/probe-safe.log'\r")
      expect(forwarded.join('')).not.toContain(begin)
      expect(forwarded.join('')).not.toContain(end)
      // probeChannel recorded the submitted command so another probe sees busy terminal
      expect(channel.isIdleAtPrompt(Date.now(), true)).toBe(false)
      ;(session as any).clearPendingZmodemState()

      // Also verify stuck monitor probe times out and releases lock cleanly
      channel.handleTerminalData('\r\nroot@target:~# ')
      await vi.advanceTimersByTimeAsync(800)
      ;(session as any).monitorProbeCount = 1
      const stuckPromise = session.triggerZmodemUpload('/tmp', ['/tmp/file.bin'])
      const stuckCatch = stuckPromise.catch((e) => e)
      await vi.advanceTimersByTimeAsync(5100)
      const stuckErr = await stuckCatch
      expect(stuckErr).toBeInstanceOf(Error)
      expect(stuckErr.message).toBe('terminal.sftp.zmodemWaitMonitorTimeout')
      expect((session as any).interactiveZmodemPending).toBe(false)
      channel.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects ZMODEM launch when terminal has unsubmitted input or running command and clears queued paths', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    try {
      const writes: string[] = []
      const stream = {
        writable: true,
        write: (data: string) => {
          writes.push(data)
          return true
        }
      }
      const channel = new TerminalProbeChannel(stream as any, { onTerminalData: () => {} })
      channel.handleTerminalData('root@target:~# ')
      await vi.advanceTimersByTimeAsync(800)

      const session = new SshEngineSession(
        'race-busy',
        { id: 'c6', name: 'bastion', type: 'ssh', host: '10.0.0.1', port: 22, isBastion: true },
        {
          onData: () => {},
          onStatus: () => {},
          onStats: () => {},
          onStatsStatus: () => {},
          on2faPrompt: async () => '',
          onTransferProgress: () => {}
        }
      )
      const handler = new ZModemSessionHandler({
        onTerminalData: () => {},
        sendToSession: () => {},
        getWindow: () => null
      })
      ;(session as any).status = 'connected'
      ;(session as any).shellStream = stream
      ;(session as any).probeChannel = channel
      ;(session as any).zmodemHandler = handler

      // 1) Partial user input in terminal
      channel.handleUserInput('rm -rf ')
      await vi.advanceTimersByTimeAsync(800)
      await expect(session.triggerZmodemUpload('/tmp', ['/local/secret.txt'])).rejects.toThrow(
        'terminal.sftp.zmodemTerminalBusy'
      )
      expect(writes).toEqual(['rm -rf '])
      expect(handler.hasQueuedSendFilePaths()).toBe(false)
      expect((session as any).interactiveZmodemPending).toBe(false)

      // 2) Active running command (submitted Enter, no prompt returned yet)
      channel.handleUserInput('\r')
      await expect(session.triggerZmodemDownload('/tmp/out.txt')).rejects.toThrow(
        'terminal.sftp.zmodemTerminalBusy'
      )
      expect(writes).toEqual(['rm -rf ', '\r'])
      expect((session as any).interactiveZmodemPending).toBe(false)
      channel.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('expires or clears queuedSendFilePaths after missing rz so manual rz opens dialog instead of resending old files', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    mockShowOpenDialog.mockClear()
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sftp-zmodem-ttl-'))
    const localSrc = path.join(dir, 'stale.bin')
    await fs.promises.writeFile(localSrc, 'stale-data')
    try {
      // 1) TTL expiration causes manual handleSend to prompt dialog instead of using stale path
      const handler = new ZModemSessionHandler({
        onTerminalData: () => {},
        sendToSession: () => {},
        getWindow: () => null
      })
      handler.setQueuedSendFilePaths([localSrc], 12000)
      expect(handler.hasQueuedSendFilePaths()).toBe(true)

      await vi.advanceTimersByTimeAsync(12001)
      expect(handler.hasQueuedSendFilePaths()).toBe(false)

      const fakeSession = {
        _aborted: false,
        send_offer: vi.fn(),
        close: vi.fn()
      }
      await (handler as any).handleSend(fakeSession, (handler as any).sessionGeneration)
      expect(mockShowOpenDialog).toHaveBeenCalledTimes(1)
      expect(fakeSession.send_offer).not.toHaveBeenCalled()

      // 2) Prompt return after failed `rz` (e.g. command not found) and manual `rz\r` both clear preset queue
      const writes: string[] = []
      const stream = {
        writable: true,
        write: (data: string) => {
          writes.push(data)
          return true
        }
      }
      const channel = new TerminalProbeChannel(stream as any, { onTerminalData: () => {} })
      channel.handleTerminalData('root@target:~# ')
      await vi.advanceTimersByTimeAsync(800)

      const sessionHandler = new ZModemSessionHandler({
        onTerminalData: (text) => channel.handleTerminalData(text),
        sendToSession: () => {},
        getWindow: () => null
      })

      const session = new SshEngineSession(
        'race-rz-missing',
        { id: 'c7', name: 'bastion', type: 'ssh', host: '10.0.0.1', port: 22, isBastion: true },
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
      ;(session as any).shellStream = stream
      ;(session as any).probeChannel = channel
      ;(session as any).zmodemHandler = sessionHandler

      await session.triggerZmodemUpload('/tmp/up', [localSrc])
      expect(sessionHandler.hasQueuedSendFilePaths()).toBe(true)

      // 1) Simulate remote returning `rz: command not found` and prompt via real shell chunk handler
      const chunk = Buffer.from("(cd -- '/tmp/up' && rz)\r\n-bash: rz: command not found\r\nroot@target:~# ")
      ;(session as any).handleShellDataChunk(chunk)
      expect(sessionHandler.hasQueuedSendFilePaths()).toBe(false)
      expect((session as any).interactiveZmodemPending).toBe(false)

      // And subsequent manual handleSend without preset opens dialog instead of reusing stale path
      mockShowOpenDialog.mockClear()
      await (sessionHandler as any).handleSend(fakeSession, (sessionHandler as any).sessionGeneration)
      expect(mockShowOpenDialog).toHaveBeenCalledTimes(1)

      // 2) Verify manual command submission via session.write clears any stale queue,
      // protects manual `rz` against concurrent monitor probes, and resets on non-ZMODEM commands
      sessionHandler.setQueuedSendFilePaths([localSrc], 12000)
      session.write('rz\r')
      expect(sessionHandler.hasQueuedSendFilePaths()).toBe(false)
      expect((session as any).interactiveZmodemPending).toBe(true)
      await expect((session as any).runBastionMonitorProbe('echo race', 5000)).rejects.toMatchObject({
        code: 'BUSY'
      })

      // Non-ZMODEM command clears interactiveZmodemPending and never leaves lock active
      session.write('cat rz.txt\r')
      expect((session as any).interactiveZmodemPending).toBe(false)

      // Char-by-char typing of `sz a.bin` followed by Enter also acquires launch lock
      for (const ch of ['s', 'z', ' ', 'a', '.', 'b', 'i', 'n']) {
        session.write(ch)
      }
      expect((session as any).interactiveZmodemPending).toBe(false)
      session.write('\r')
      expect((session as any).interactiveZmodemPending).toBe(true)
      ;(session as any).clearPendingZmodemState()
      channel.dispose()
    } finally {
      vi.useRealTimers()
      await fs.promises.rm(dir, { recursive: true, force: true })
    }
  })

  it('resolves nested bastion target immediately when lastHardwareStats is missing, stale, or prompt-detected', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    try {
      const callbacks = {
        onData: () => {},
        onStatus: () => {},
        onStats: () => {},
        onStatsStatus: () => {},
        on2faPrompt: async () => '',
        onTransferProgress: () => {}
      }

      const writes: string[] = []
      const stream = {
        writable: true,
        write: (data: string) => {
          writes.push(data)
          return true
        }
      }
      const channel = new TerminalProbeChannel(stream as any, { onTerminalData: () => {} })
      channel.handleTerminalData('[root@target-db ~]$ ')
      await vi.advanceTimersByTimeAsync(800)

      const session = new SshEngineSession(
        'bastion-fresh-target',
        { id: 'c8', name: 'bastion', type: 'ssh', host: '10.0.0.1', port: 22, isBastion: true },
        callbacks
      )
      ;(session as any).status = 'connected'
      ;(session as any).shellStream = stream
      ;(session as any).probeChannel = channel
      ;(session as any).probeMode = 'bastion'
      ;(session as any).lastHardwareStats = null

      // 1) Even with lastHardwareStats === null, quick identity probe identifies target host
      const resolvePromise = session.resolveNestedBastionShellActive()
      expect(writes).toHaveLength(1)
      const wrapped = writes[0]
      const begin = wrapped.match(/__[A-Z0-9_]+_BEGIN__/)![0]
      const end = begin.replace('_BEGIN__', '_END__')
      channel.handleTerminalData(wrapped.slice(0, -1) + '\r\n')
      channel.handleTerminalData(`${begin}\r\ntarget-db\r\n192.168.50.10\r\n${end}\r\n[root@target-db ~]$ `)

      await expect(resolvePromise).resolves.toBe(true)
      expect(session.isNestedBastionShellActive()).toBe(true)

      // 2) Once lastBastionHostVerdict expires (or session runs `exit`), sync check no longer pins to target forever
      await vi.advanceTimersByTimeAsync(10001)
      expect(session.isNestedBastionShellActive()).toBe(false)
      expect((session as any).lastBastionHostVerdict).toBeNull()

      // Fresh verdict invalidated immediately when user submits `exit`
      ;(session as any).lastBastionHostVerdict = { onBastionHost: false, checkedAt: Date.now() }
      ;(session as any).lastHardwareStats = { onBastionHost: false }
      expect(session.isNestedBastionShellActive()).toBe(true)
      session.write('exit\r')
      expect((session as any).lastBastionHostVerdict).toBeNull()
      expect((session as any).lastHardwareStats).toBeNull()
      expect(session.isNestedBastionShellActive()).toBe(false)

      // 3) If quick probe fails while at a shell prompt (e.g. non-Linux or monitor error), falls back to prompt state
      channel.handleTerminalData('\r\n[root@target-db ~]$ ')
      ;(session as any).lastHardwareStats = null
      ;(session as any).lastBastionHostVerdict = null
      vi.spyOn(channel, 'runCommand').mockRejectedValueOnce(new Error('probe unavailable'))
      await expect(session.resolveNestedBastionShellActive()).resolves.toBe(true)

      // 4) On bastion menu prompt (`Opt> `), resolves to false
      channel.handleTerminalData('\r\nOpt> ')
      await expect(session.resolveNestedBastionShellActive()).resolves.toBe(false)

      channel.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})
