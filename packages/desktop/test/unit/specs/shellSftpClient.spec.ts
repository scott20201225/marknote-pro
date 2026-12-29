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

describe('ShellSftpClient ZMODEM priority, fallback, and bastion mode selection', () => {
  it('uses sz first for shell download when available and skips dd/base64', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sftp-sz-ok-'))
    const localPath = path.join(dir, 'out.bin')
    const seenCommands: string[] = []
    const runDownload = vi.fn(async (opts: any) => {
      await fs.promises.writeFile(opts.localPath, 'fast-zmodem-bytes')
      opts.onProgress?.(17, 17)
    })

    try {
      const client = new ShellSftpClient(
        async (command) => {
          seenCommands.push(command)
          if (command.includes('wc -c')) return wrapSentinel(command, '17')
          if (command.includes('command -v sz')) {
            return wrapSentinel(command, 'sz (lrzsz) 0.12.20\n  -b, --binary\n  -e, --escape\n  -q, --quiet')
          }
          throw new Error(`Unexpected fallback command: ${command}`)
        },
        undefined,
        {
          canUseZmodem: () => true,
          runDownload,
          runUpload: vi.fn()
        }
      )

      const steps: number[] = []
      await new Promise<void>((resolve, reject) => {
        client.fastGet(
          '/remote/out.bin',
          localPath,
          { step: (transferred: number) => steps.push(transferred) },
          (err) => (err ? reject(err) : resolve())
        )
      })

      expect(runDownload).toHaveBeenCalledTimes(1)
      expect(runDownload.mock.calls[0][0].command).toBe("sz -q -b -e '/remote/out.bin'")
      expect(await fs.promises.readFile(localPath, 'utf8')).toBe('fast-zmodem-bytes')
      expect(steps).toEqual([17])
      expect(seenCommands.some((cmd) => cmd.includes('dd if='))).toBe(false)
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true })
    }
  })

  it('falls back to dd+base64 when sz is absent or handshake times out, but aborts on cancel', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sftp-sz-fallback-'))
    const localPath = path.join(dir, 'fallback.bin')
    const runDownload = vi.fn(async () => {
      const err: any = new Error('ZMODEM handshake timed out')
      err.code = 'ZMODEM_HANDSHAKE_TIMEOUT'
      throw err
    })

    try {
      const client = new ShellSftpClient(
        async (command) => {
          if (command.includes('wc -c')) return wrapSentinel(command, '5')
          if (command.includes('command -v sz')) return wrapSentinel(command, 'sz --binary')
          if (command.includes('dd if=/dev/null')) return wrapSentinel(command, '')
          return wrapSentinel(command, Buffer.from('hello').toString('base64'))
        },
        undefined,
        {
          canUseZmodem: () => true,
          runDownload,
          runUpload: vi.fn()
        }
      )

      await new Promise<void>((resolve, reject) => {
        client.fastGet('/remote/fallback.bin', localPath, undefined, (err) => (err ? reject(err) : resolve()))
      })

      expect(runDownload).toHaveBeenCalledTimes(1)
      expect(await fs.promises.readFile(localPath, 'utf8')).toBe('hello')

      // Cancellation must NOT fall back to dd+base64
      const controller = new AbortController()
      const ddSpy = vi.fn()
      const cancelClient = new ShellSftpClient(
        async (command) => {
          if (command.includes('wc -c')) return wrapSentinel(command, '10')
          if (command.includes('command -v sz')) return wrapSentinel(command, 'sz -b')
          ddSpy(command)
          return wrapSentinel(command, '')
        },
        undefined,
        {
          canUseZmodem: () => true,
          runDownload: async () => {
            controller.abort()
            const err: any = new Error('Transfer cancelled')
            err.code = 'SFTP_TRANSFER_CANCELLED'
            throw err
          },
          runUpload: vi.fn()
        }
      )

      await expect(
        new Promise<void>((resolve, reject) => {
          cancelClient.fastGet('/remote/a.bin', localPath, { signal: controller.signal }, (err) =>
            err ? reject(err) : resolve()
          )
        })
      ).rejects.toThrow('Transfer cancelled')
      expect(ddSpy).not.toHaveBeenCalled()
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true })
    }
  })

  it('falls back to dd+base64 when a mid-transfer ZMODEM protocol error occurs, and still logs real error', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sftp-sz-proto-fallback-'))
    const localPath = path.join(dir, 'proto-fallback.bin')
    const runDownload = vi.fn(async () => {
      const err: any = new Error('ZMODEM transfer failed: ZEOF offset mismatch')
      err.code = 'ZMODEM_PROTOCOL_ERROR'
      throw err
    })

    try {
      const client = new ShellSftpClient(
        async (command) => {
          if (command.includes('wc -c')) return wrapSentinel(command, '9')
          if (command.includes('command -v sz')) return wrapSentinel(command, 'sz --binary')
          if (command.includes('dd if=/dev/null')) return wrapSentinel(command, '')
          return wrapSentinel(command, Buffer.from('proto-ok!').toString('base64'))
        },
        undefined,
        {
          canUseZmodem: () => true,
          runDownload,
          runUpload: vi.fn()
        }
      )

      await new Promise<void>((resolve, reject) => {
        client.fastGet('/remote/proto.bin', localPath, undefined, (err) => (err ? reject(err) : resolve()))
      })

      expect(runDownload).toHaveBeenCalledTimes(1)
      expect(await fs.promises.readFile(localPath, 'utf8')).toBe('proto-ok!')

      // Second download in the same shell session should skip ZMODEM immediately
      // without waiting for another ZMODEM handshake/stall failure, until resetProbeCache().
      await new Promise<void>((resolve, reject) => {
        client.fastGet('/remote/proto2.bin', localPath, undefined, (err) => (err ? reject(err) : resolve()))
      })
      expect(runDownload).toHaveBeenCalledTimes(1)
      expect(await fs.promises.readFile(localPath, 'utf8')).toBe('proto-ok!')

      client.resetProbeCache()
      await new Promise<void>((resolve, reject) => {
        client.fastGet('/remote/proto3.bin', localPath, undefined, (err) => (err ? reject(err) : resolve()))
      })
      expect(runDownload).toHaveBeenCalledTimes(2)
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true })
    }
  })

  it('uses rz first for shell upload and atomically replaces destination', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sftp-rz-ok-'))
    const localPath = path.join(dir, 'up.bin')
    await fs.promises.writeFile(localPath, 'upload-payload')
    const seenCommands: string[] = []
    const runUpload = vi.fn(async (opts: any) => {
      opts.onProgress?.(14, 14)
    })

    try {
      const client = new ShellSftpClient(
        async (command) => {
          seenCommands.push(command)
          if (command.includes('command -v rz')) {
            return wrapSentinel(command, 'rz (lrzsz) 0.12.20\n  -b, --binary\n  -e, --escape\n  -y, --overwrite\n  -q, --quiet')
          }
          if (command.includes('mv -f')) {
            return wrapSentinel(command, '')
          }
          throw new Error(`Unexpected command: ${command}`)
        },
        undefined,
        {
          canUseZmodem: () => true,
          runDownload: vi.fn(),
          runUpload
        }
      )

      await new Promise<void>((resolve, reject) => {
        client.fastPut(localPath, '/remote/dir/up.bin', undefined, (err) => (err ? reject(err) : resolve()))
      })

      expect(runUpload).toHaveBeenCalledTimes(1)
      expect(runUpload.mock.calls[0][0].command).toBe("cd -- '/remote/dir' && rz -q -b -e -y")
      expect(runUpload.mock.calls[0][0].remoteName).toMatch(/^up\.bin\.mt-upload-[a-f0-9]+\.tmp$/)
      expect(seenCommands.some((cmd) => cmd.includes('base64 -d'))).toBe(false)
      expect(seenCommands.some((cmd) => cmd.includes('mv -f'))).toBe(true)
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true })
    }
  })

  it('routes BastionSftpClient between concurrent native SFTP and shell sz based on host state', async () => {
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

    const zmodemDownload = vi.fn(async (opts: any) => {
      await fs.promises.writeFile(opts.localPath, 'shell-sz-bytes')
    })

    try {
      const bastion = new BastionSftpClient(
        async (command) => {
          if (command.includes('wc -c')) return wrapSentinel(command, '14')
          if (command.includes('command -v sz')) return wrapSentinel(command, 'sz -b -e')
          throw new Error(`Unexpected shell fallback: ${command}`)
        },
        async () => nativeSftp,
        () => useNative,
        () => {},
        undefined,
        {
          canUseZmodem: () => true,
          runDownload: zmodemDownload,
          runUpload: vi.fn()
        }
      )

      // 1) On bastion host: pins native SFTP concurrent engine
      await SftpManager.downloadFile(bastion, '/bastion/file.bin', nativeOut, () => {}, {
        signal: new AbortController().signal
      })
      expect(await fs.promises.readFile(nativeOut, 'utf8')).toBe('native-fast-bytes')
      expect(zmodemDownload).not.toHaveBeenCalled()

      // 2) After entering target shell: switches to ShellSftpClient -> ZMODEM sz
      useNative = false
      await SftpManager.downloadFile(bastion, '/target/file.bin', shellOut, () => {}, {
        signal: new AbortController().signal
      })
      expect(zmodemDownload).toHaveBeenCalledTimes(1)
      expect(await fs.promises.readFile(shellOut, 'utf8')).toBe('shell-sz-bytes')
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true })
    }
  })

  it('completes programmatic ZMODEM receive over a real zmodem.js loopback', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sftp-zmodem-loop-'))
    const tempOut = path.join(dir, 'rx.bin.tmp')
    const payload = Buffer.alloc(64 * 1024, 0x5a)

    try {
      const ZModem = await import('zmodem.js')
      let senderSentry: any
      let receiverHandler: ZModemSessionHandler

      receiverHandler = new ZModemSessionHandler({
        onTerminalData: () => {},
        sendToSession: (data) => senderSentry.consume(Buffer.from(data)),
        getWindow: () => null
      })

      const senderDone = new Promise<void>((resolve, reject) => {
        senderSentry = new ZModem.Sentry({
          to_terminal: () => {},
          sender: (octets: number[]) => receiverHandler.consume(Buffer.from(octets)),
          on_detect: async (detection: any) => {
            try {
              const zsession = detection.confirm()
              const xfer = await zsession.send_offer({ name: 'rx.bin', size: payload.length })
              for (let off = 0; off < payload.length; off += 8192) {
                xfer.send(payload.subarray(off, off + 8192))
              }
              await xfer.end()
              await zsession.close()
              resolve()
            } catch (err) {
              reject(err)
            }
          },
          on_retract: () => {}
        })
      })

      const progressEvents: number[] = []
      await receiverHandler.runProgrammaticTransfer(
        {
          mode: 'receive',
          localPath: tempOut,
          remoteSize: payload.length,
          onProgress: (received) => progressEvents.push(received),
          signal: new AbortController().signal
        },
        () => {
          // Simulate remote `sz` sending initial ZRQINIT frame
          senderSentry.consume(Buffer.from('rz\r'))
          receiverHandler.consume(Buffer.from('**\x18B00000000000000\r\n\x11'))
        }
      )

      await senderDone
      expect((await fs.promises.readFile(tempOut)).equals(payload)).toBe(true)
      expect(progressEvents[progressEvents.length - 1]).toBe(payload.length)
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true })
    }
  })

  it('completes programmatic ZMODEM send over a real zmodem.js loopback', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sftp-zmodem-send-'))
    const localSrc = path.join(dir, 'tx.bin')
    const payload = Buffer.alloc(48 * 1024, 0x3c)
    await fs.promises.writeFile(localSrc, payload)

    try {
      const ZModem = await import('zmodem.js')
      let receiverSentry: any
      let senderHandler: ZModemSessionHandler
      let receivedOfferName = ''
      const receivedChunks: Buffer[] = []

      senderHandler = new ZModemSessionHandler({
        onTerminalData: () => {},
        sendToSession: (data) => receiverSentry.consume(Buffer.from(data)),
        getWindow: () => null
      })

      const receiverDone = new Promise<void>((resolve, reject) => {
        receiverSentry = new ZModem.Sentry({
          to_terminal: () => {},
          sender: (octets: number[]) => senderHandler.consume(Buffer.from(octets)),
          on_detect: async (detection: any) => {
            try {
              const zsession = detection.confirm()
              zsession.on('offer', (xfer: any) => {
                receivedOfferName = xfer.get_details().name
                void xfer.accept({
                  on_input: (chunk: Uint8Array) => receivedChunks.push(Buffer.from(chunk))
                })
              })
              zsession.on('session_end', () => resolve())
              zsession.start()
            } catch (err) {
              reject(err)
            }
          },
          on_retract: () => {}
        })
      })

      const progressEvents: number[] = []
      await senderHandler.runProgrammaticTransfer(
        {
          mode: 'send',
          localPath: localSrc,
          remoteName: 'tx.bin.tmp',
          onProgress: (sent) => progressEvents.push(sent),
          signal: new AbortController().signal
        },
        () => {
          // Simulate remote `rz` protocol loop: ZRQINIT into receiver triggers ZRINIT -> senderHandler
          receiverSentry.consume(Buffer.from('rz\r**\x18B00000000000000\r\n\x11'))
        }
      )

      await receiverDone
      expect(receivedOfferName).toBe('tx.bin.tmp')
      expect(Buffer.concat(receivedChunks).equals(payload)).toBe(true)
      expect(progressEvents[progressEvents.length - 1]).toBe(payload.length)
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true })
    }
  })
})
