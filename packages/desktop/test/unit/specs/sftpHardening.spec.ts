// @vitest-environment node
import { execFile } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { promisify } from 'util'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => os.tmpdir())
  },
  BrowserWindow: {
    getFocusedWindow: vi.fn(() => null),
    getAllWindows: vi.fn(() => [])
  }
}))

vi.mock('../../../src/main/i18n', () => ({
  t: (key: string) => key
}))

import { BastionSftpClient, ShellSftpClient } from '../../../src/main/terminal/shellSftpClient'
import { PassThrough, Writable } from 'stream'
import { SftpManager, buildTempDownloadPath, buildTempUploadPath } from '../../../src/main/terminal/sftpEngine'
import { TerminalServerStore } from '../../../src/main/terminal/serverStore'
import { SshEngineSession } from '../../../src/main/terminal/sshEngine'

const execFileAsync = promisify(execFile)

const wrapSentinel = (command: string, body: string, exitCode = 0): string => {
  const match = command.match(/__MTRC_([a-f0-9]+):%s/)
  const token = match ? match[1] : 'deadbeef'
  return `${body}\n__MTRC_${token}:${exitCode}\n`
}

async function runPosixSh(command: string): Promise<{ exitCode: number; stdout: string }> {
  try {
    const { stdout } = await execFileAsync('/bin/sh', ['-c', command])
    return { exitCode: 0, stdout }
  } catch (err: any) {
    return { exitCode: typeof err?.code === 'number' ? err.code : 1, stdout: String(err?.stdout || '') }
  }
}

describe('ShellSftpClient readdir & dd hardening', () => {
  it('propagates missing base64 error in readdir instead of returning []', async () => {
    const client = new ShellSftpClient(async (command) => {
      const { stdout } = await runPosixSh(
        command.replace('command -v base64 >/dev/null 2>&1', 'false')
      )
      return stdout
    })

    await expect(
      new Promise((resolve, reject) => {
        client.readdir('/tmp', (err, list) => (err ? reject(err) : resolve(list)))
      })
    ).rejects.toThrow('Remote base64 command not found')
  })

  it('probes dd iflag=fullblock once and reuses the cached result', async () => {
    const seenCommands: string[] = []
    const client = new ShellSftpClient(async (command) => {
      seenCommands.push(command)
      if (command.includes('dd if=/dev/null')) {
        return wrapSentinel(command, '', 0)
      }
      if (command.includes('wc -c')) {
        return wrapSentinel(command, '10', 0)
      }
      return wrapSentinel(command, Buffer.from('0123456789').toString('base64'), 0)
    })

    const stream = client.createReadStream('/remote/a.bin')
    const chunks: Buffer[] = []
    await new Promise<void>((resolve, reject) => {
      stream.on('data', (chunk: Buffer) => chunks.push(chunk))
      stream.on('end', () => resolve())
      stream.on('error', reject)
    })
    expect(Buffer.concat(chunks).toString('utf8')).toBe('0123456789')

    // Second read should reuse the cached dd probe result
    await (client as any).readChunk('/remote/b.bin', 0, 10)
    const probes = seenCommands.filter((cmd) => cmd.includes('dd if=/dev/null'))
    const reads = seenCommands.filter((cmd) => cmd.includes('dd if="$1"'))
    expect(probes).toHaveLength(1)
    expect(reads).toHaveLength(2)
    expect(reads.every((cmd) => cmd.includes('iflag=fullblock'))).toBe(true)
  })
})

describe('BastionSftpClient pinned route & shouldUseNativeBastionSftp', () => {
  it('pins realpath and readdir to the same backend even if route flips mid-listDir', async () => {
    let useNative = true
    const calls: string[] = []
    const nativeSftp = {
      realpath: (_raw: string, cb: any) => {
        calls.push('native:realpath')
        // Flip route right after realpath completes.
        useNative = false
        cb(null, '/bastion/dir')
      },
      readdir: (_dir: string, cb: any) => {
        calls.push('native:readdir')
        cb(null, [{ filename: 'ok.txt', longname: '-rw-r--r-- 1 u g 3 Jan 1 ok.txt', attrs: { size: 3, mtime: 1 } }])
      }
    }
    const runner = vi.fn(async () => {
      calls.push('shell:unexpected')
      throw new Error('shell should not be called')
    })

    const bastion = new BastionSftpClient(
      runner,
      async () => nativeSftp,
      () => useNative,
      () => {}
    )

    const items = await SftpManager.listDir(bastion, '.')
    expect(calls).toEqual(['native:realpath', 'native:readdir'])
    expect(runner).not.toHaveBeenCalled()
    expect(items).toHaveLength(1)
    expect((items as any).currentPath).toBe('/bastion/dir')
  })

  it('conservatively returns true from shouldUseNativeBastionSftp when host state is unknown', () => {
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

    expect((session as any).shouldUseNativeBastionSftp()).toBe(true)

    ;(session as any).probeMode = 'bastion'
    ;(session as any).lastHardwareStats = { onBastionHost: true }
    expect((session as any).shouldUseNativeBastionSftp()).toBe(true)

    ;(session as any).lastHardwareStats = { onBastionHost: false }
    expect((session as any).shouldUseNativeBastionSftp()).toBe(false)
  })
})

describe('SshEngineSession monitorProbeCount & active SFTP transfer pause', () => {
  it('keeps monitorProbePending true across overlapping probes until all finish', async () => {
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
    const resolvers: Array<(value: string) => void> = []
    ;(session as any).probeChannel = {
      runCommand: () =>
        new Promise<string>((resolve) => {
          resolvers.push(resolve)
        })
    }

    const p1 = (session as any).runBastionMonitorProbe('cmd1', 5000)
    const p2 = (session as any).runBastionMonitorProbe('cmd2', 5000)
    expect((session as any).monitorProbePending).toBe(true)

    resolvers[0]('ok1')
    await p1
    expect((session as any).monitorProbePending).toBe(true)

    resolvers[1]('ok2')
    await p2
    expect((session as any).monitorProbePending).toBe(false)
  })

  it('skips periodic monitor probe while an SFTP transfer is active', async () => {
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
    const runCommand = vi.fn().mockResolvedValue('ok')
    ;(session as any).probeChannel = { runCommand }
    ;(session as any).activeSftpTransfers = 1

    await expect((session as any).runBastionMonitorProbe('cmd', 5000)).rejects.toMatchObject({
      code: 'BUSY'
    })
    expect(runCommand).not.toHaveBeenCalled()
  })
})

describe('TerminalServerStore hardening', () => {
  it('writes atomically with 0o600 permissions in a temp directory', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'server-store-test-'))
    const filePath = path.join(dir, 'terminal_servers.json')
    try {
      const store = new TerminalServerStore(filePath)
      store.save({ id: 'srv_1', name: 'test', type: 'ssh', host: '127.0.0.1', port: 22 })
      expect(fs.existsSync(filePath)).toBe(true)
      const files = await fs.promises.readdir(dir)
      expect(files).toEqual(['terminal_servers.json'])
      if (process.platform !== 'win32') {
        const mode = (await fs.promises.stat(filePath)).mode & 0o777
        expect(mode).toBe(0o600)
      }
      expect(store.getAll()).toHaveLength(1)
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true })
    }
  })
})

describe('SftpManager hardening', () => {
  it('refuses uploading a directory in SftpManager.uploadFile', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sftp-up-dir-'))
    try {
      const fakeSftp = { fastPut: vi.fn() }
      await expect(SftpManager.uploadFile(fakeSftp, dir, '/remote/dir', () => {})).rejects.toThrow(
        'Only regular files can be uploaded'
      )
      expect(fakeSftp.fastPut).not.toHaveBeenCalled()
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true })
    }
  })

  it('shortens overly long temp download basenames to <= 255 bytes in same dir', () => {
    const longBase = 'a'.repeat(250) + '.tar.gz'
    const localPath = path.join('/tmp', longBase)
    const tempPath = buildTempDownloadPath(localPath)
    expect(path.dirname(tempPath)).toBe('/tmp')
    expect(Buffer.byteLength(path.basename(tempPath), 'utf8')).toBeLessThanOrEqual(255)
    expect(tempPath.endsWith('.tmp')).toBe(true)
  })

  it('shortens overly long remote temp upload basenames to <= 255 bytes in POSIX dir', () => {
    const longBase = 'b'.repeat(250) + '.zip'
    const remotePath = `/remote/dir/${longBase}`
    const tempPath = buildTempUploadPath(remotePath)
    expect(path.posix.dirname(tempPath)).toBe('/remote/dir')
    expect(Buffer.byteLength(path.posix.basename(tempPath), 'utf8')).toBeLessThanOrEqual(255)
    expect(tempPath.endsWith('.tmp')).toBe(true)
  })

  it('clamps streaming upload transferring percent to <= 99 and promotes temp file via rename', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sftp-up-ok-'))
    const localFile = path.join(dir, 'payload.txt')
    await fs.promises.writeFile(localFile, 'hello world')
    const writtenPaths: string[] = []
    const renamed: Array<[string, string]> = []
    const events: any[] = []

    try {
      const fakeSftp = {
        createReadStream: () => new PassThrough(),
        createWriteStream: (remoteTemp: string) => {
          writtenPaths.push(remoteTemp)
          return new Writable({
            write(_chunk, _enc, cb) {
              cb()
            }
          })
        },
        ext_openssh_rename: (oldPath: string, newPath: string, cb: (err?: any) => void) => {
          renamed.push([oldPath, newPath])
          cb()
        },
        rename: vi.fn(),
        unlink: vi.fn((_p: string, cb: () => void) => cb())
      }

      const controller = new AbortController()
      await SftpManager.uploadFile(fakeSftp, localFile, '/remote/payload.txt', (p) => events.push(p), {
        signal: controller.signal
      })

      expect(writtenPaths).toHaveLength(1)
      expect(writtenPaths[0]).not.toBe('/remote/payload.txt')
      expect(renamed).toEqual([[writtenPaths[0], '/remote/payload.txt']])
      const transferring = events.filter((e) => e.status === 'transferring')
      expect(transferring.length).toBeGreaterThan(0)
      expect(transferring.every((e) => e.percent <= 99)).toBe(true)
      expect(events[events.length - 1]).toMatchObject({ status: 'completed', percent: 100 })
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true })
    }
  })

  it('unlinks remote temp upload file on abort without touching destination path', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sftp-up-abort-'))
    const localFile = path.join(dir, 'payload.bin')
    await fs.promises.writeFile(localFile, Buffer.alloc(64 * 1024, 7))
    const unlinked: string[] = []
    let tempUploadPath = ''
    const controller = new AbortController()

    try {
      const fakeSftp = {
        createReadStream: () => new PassThrough(),
        createWriteStream: (remoteTemp: string) => {
          tempUploadPath = remoteTemp
          return new Writable({
            write(_chunk, _enc, cb) {
              controller.abort()
              cb()
            }
          })
        },
        rename: vi.fn(),
        unlink: vi.fn((remoteTarget: string, cb: () => void) => {
          unlinked.push(remoteTarget)
          cb()
        })
      }

      await expect(
        SftpManager.uploadFile(fakeSftp, localFile, '/remote/existing.bin', () => {}, {
          signal: controller.signal
        })
      ).rejects.toMatchObject({
        code: 'SFTP_TRANSFER_CANCELLED',
        message: 'Transfer cancelled'
      })

      expect(tempUploadPath).not.toBe('/remote/existing.bin')
      expect(unlinked).toEqual([tempUploadPath])
      expect(fakeSftp.rename).not.toHaveBeenCalled()
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true })
    }
  })
})
