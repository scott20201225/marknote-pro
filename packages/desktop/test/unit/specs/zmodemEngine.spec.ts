import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

const mockShowSaveDialog = vi.fn().mockResolvedValue({ canceled: true })
const mockShowOpenDialog = vi.fn().mockResolvedValue({ canceled: true, filePaths: [] })

vi.mock('electron', () => ({
  dialog: {
    showSaveDialog: (...args: any[]) => mockShowSaveDialog(...args),
    showOpenDialog: (...args: any[]) => mockShowOpenDialog(...args)
  },
  BrowserWindow: {
    getFocusedWindow: vi.fn(() => null),
    getAllWindows: vi.fn(() => [])
  },
  app: {
    getPath: vi.fn(() => '/tmp')
  }
}))

import { ZModemSessionHandler } from '../../../src/main/terminal/zmodemEngine'
import { SftpManager } from '../../../src/main/terminal/sftpEngine'

describe('ZModemSessionHandler', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mockShowSaveDialog.mockReset().mockResolvedValue({ canceled: true })
    mockShowOpenDialog.mockReset().mockResolvedValue({ canceled: true, filePaths: [] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('returns false on abort() when idle and does not swallow normal text', () => {
    const terminalChunks: string[] = []
    const sentFrames: Buffer[] = []
    const onDrainComplete = vi.fn()

    const handler = new ZModemSessionHandler({
      onTerminalData: (d) => terminalChunks.push(d),
      sendToSession: (d) => sentFrames.push(Buffer.isBuffer(d) ? d : Buffer.from(d)),
      getWindow: () => null,
      onAbortDrainComplete: onDrainComplete
    })

    expect(handler.abort()).toBe(false)
    expect(sentFrames.length).toBe(0)
    expect(onDrainComplete).not.toHaveBeenCalled()

    handler.consume(Buffer.from('hello world\r\n', 'utf-8'))
    expect(terminalChunks.join('')).toBe('hello world\r\n')
  })

  it('decodes multi-byte UTF-8 CJK characters split across chunks without replacement chars', () => {
    const terminalChunks: string[] = []
    const handler = new ZModemSessionHandler({
      onTerminalData: (d) => terminalChunks.push(d),
      sendToSession: () => {},
      getWindow: () => null
    })

    const full = Buffer.from('你好世界\r\n', 'utf-8')
    // Split mid-character across multiple chunks
    handler.consume(full.subarray(0, 2))
    handler.consume(full.subarray(2, 5))
    handler.consume(full.subarray(5))

    const output = terminalChunks.join('')
    expect(output).toBe('你好世界\r\n')
    expect(output).not.toContain('\uFFFD')
  })

  it('suppresses in-flight binary ZDATA and retry headers after abort(), resets terminal state, and restores input', () => {
    const terminalChunks: string[] = []
    const sentFrames: Buffer[] = []
    const onDrainComplete = vi.fn()

    const handler = new ZModemSessionHandler({
      onTerminalData: (d) => terminalChunks.push(d),
      sendToSession: (d) => sentFrames.push(Buffer.isBuffer(d) ? d : Buffer.from(d)),
      getWindow: () => null,
      onAbortDrainComplete: onDrainComplete
    })

    // Simulate active ZMODEM receive detection state before user presses Ctrl+C
    ;(handler as any).isActive = true
    ;(handler as any).activeSession = {
      _sender: () => {},
      abort: vi.fn()
    }

    expect(handler.isSessionActive()).toBe(true)

    const didAbort = handler.abort()
    expect(didAbort).toBe(true)
    // Post-abort drain keeps the session active until trailing ZMODEM noise settles.
    expect(handler.isSessionActive()).toBe(true)

    // Sent exact 8 CAN + 10 BS abort sequence once
    expect(sentFrames.length).toBe(1)
    expect(sentFrames[0]).toEqual(
      Buffer.from([
        0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18,
        0x08, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08
      ])
    )

    // Feed in-flight binary ZDATA noise (SO 0x0e, DCS \x1bP, NUL, invalid UTF-8) + ZRQINIT retry header
    handler.consume(Buffer.from([0x0e, 0x00, 0x1b, 0x50, 0xff, 0xfe, 0x18, 0x41]))
    handler.consume(Buffer.from('**\x18B00000000000000\r\x8a\x11', 'binary'))

    // None of the binary garbage should have hit the terminal or re-triggered ZMODEM lock
    expect(terminalChunks.join('')).toBe('')
    expect(handler.isSessionActive()).toBe(true)

    // Advance past quiet drain timer -> resets terminal state, prints notice, triggers prompt refresh
    vi.advanceTimersByTime(400)
    expect(handler.isSessionActive()).toBe(false)

    const output = terminalChunks.join('')
    expect(output).toContain('\x1b\\\x0f\x1b[0m')
    expect(output).toContain('[ZMODEM] 传输已中止')
    expect(onDrainComplete).toHaveBeenCalledTimes(1)

    // Subsequent normal terminal text flows cleanly
    handler.consume(Buffer.from('user@host:~$ ', 'utf-8'))
    expect(terminalChunks.join('')).toContain('user@host:~$ ')
  })

  it('stages sz downloads in a .tmp file, preserves existing target & cleans .tmp on abort', async () => {
    vi.useRealTimers()
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'zmodem-tmp-abort-'))
    const targetPath = path.join(tmpDir, 'report.bin')
    await fs.promises.writeFile(targetPath, 'original-intact-content', 'utf-8')

    try {
      mockShowSaveDialog.mockResolvedValue({ canceled: false, filePath: targetPath })

      const handler = new ZModemSessionHandler({
        onTerminalData: () => {},
        sendToSession: () => {},
        getWindow: () => null
      })

      ;(handler as any).isActive = true
      const fakeSession = {
        _aborted: false,
        _sender: () => {},
        abort() {
          this._aborted = true
        }
      }
      ;(handler as any).activeSession = fakeSession

      let acceptStartedResolve!: () => void
      const acceptStarted = new Promise<void>((resolve) => {
        acceptStartedResolve = resolve
      })

      const fakeXfer = {
        get_details: () => ({ name: 'report.bin', size: 100 }),
        skip: vi.fn(),
        accept: vi.fn((opts: { on_input: (chunk: Buffer) => void }) => {
          opts.on_input(Buffer.from('partial-corrupt-bytes'))
          acceptStartedResolve()
          // Never resolves unless aborted via abortWaiters
          return new Promise<void>(() => {})
        })
      }

      const receivePromise = (handler as any).receiveFile(fakeXfer, fakeSession, 0)
      await acceptStarted

      // Wait briefly so the .tmp WriteStream creates the temp file before abort
      await new Promise((r) => setTimeout(r, 40))

      handler.abort({ skipDrain: true, sendCancelSequence: false, silent: true })
      await receivePromise
      await new Promise((r) => setTimeout(r, 40))

      expect(await fs.promises.readFile(targetPath, 'utf-8')).toBe('original-intact-content')
      const files = await fs.promises.readdir(tmpDir)
      expect(files).toEqual(['report.bin'])
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('atomically renames .tmp to target path after clean sz completion', async () => {
    vi.useRealTimers()
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'zmodem-tmp-ok-'))
    const targetPath = path.join(tmpDir, 'report.bin')
    await fs.promises.writeFile(targetPath, 'old-version', 'utf-8')

    try {
      mockShowSaveDialog.mockResolvedValue({ canceled: false, filePath: targetPath })

      const handler = new ZModemSessionHandler({
        onTerminalData: () => {},
        sendToSession: () => {},
        getWindow: () => null
      })

      ;(handler as any).isActive = true
      const fakeSession = { _aborted: false }
      ;(handler as any).activeSession = fakeSession

      const fakeXfer = {
        get_details: () => ({ name: 'report.bin', size: 11 }),
        skip: vi.fn(),
        accept: vi.fn(async (opts: { on_input: (chunk: Buffer) => void }) => {
          opts.on_input(Buffer.from('new-version'))
        })
      }

      await (handler as any).receiveFile(fakeXfer, fakeSession, 0)

      expect(await fs.promises.readFile(targetPath, 'utf-8')).toBe('new-version')
      const files = await fs.promises.readdir(tmpDir)
      expect(files).toEqual(['report.bin'])
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('SftpManager.downloadFile atomic .tmp behavior', () => {
  it('preserves existing local file and deletes .tmp when fastGet fails midway', async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sftp-tmp-err-'))
    const localPath = path.join(tmpDir, 'archive.tar.gz')
    await fs.promises.writeFile(localPath, 'existing-good-data', 'utf-8')

    try {
      const fakeSftp = {
        fastGet: (_remote: string, dest: string, _opts: any, cb: (err?: Error) => void) => {
          fs.writeFileSync(dest, 'half-downloaded-garbage')
          cb(new Error('Connection reset by peer'))
        }
      }

      await expect(SftpManager.downloadFile(fakeSftp, '/remote/archive.tar.gz', localPath, () => {})).rejects.toThrow(
        'Connection reset by peer'
      )

      // Allow fire-and-forget unlink to finish
      await new Promise((r) => setTimeout(r, 30))

      expect(await fs.promises.readFile(localPath, 'utf-8')).toBe('existing-good-data')
      const files = await fs.promises.readdir(tmpDir)
      expect(files).toEqual(['archive.tar.gz'])
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('atomically replaces existing local file once fastGet succeeds', async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sftp-tmp-ok-'))
    const localPath = path.join(tmpDir, 'archive.tar.gz')
    await fs.promises.writeFile(localPath, 'existing-old-data', 'utf-8')

    try {
      const fakeSftp = {
        fastGet: (_remote: string, dest: string, _opts: any, cb: (err?: Error) => void) => {
          fs.writeFileSync(dest, 'fresh-complete-data')
          cb()
        }
      }

      await SftpManager.downloadFile(fakeSftp, '/remote/archive.tar.gz', localPath, () => {})

      expect(await fs.promises.readFile(localPath, 'utf-8')).toBe('fresh-complete-data')
      const files = await fs.promises.readdir(tmpDir)
      expect(files).toEqual(['archive.tar.gz'])
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true })
    }
  })
})
