import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('electron', () => ({
  dialog: {
    showSaveDialog: vi.fn().mockResolvedValue({ canceled: true }),
    showOpenDialog: vi.fn().mockResolvedValue({ canceled: true, filePaths: [] })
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

describe('ZModemSessionHandler', () => {
  beforeEach(() => {
    vi.useFakeTimers()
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
    expect(handler.isSessionActive()).toBe(false)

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
    expect(handler.isSessionActive()).toBe(false)

    // Advance past quiet drain timer -> resets terminal state, prints notice, triggers prompt refresh
    vi.advanceTimersByTime(400)

    const output = terminalChunks.join('')
    expect(output).toContain('\x1b\\\x0f\x1b[0m')
    expect(output).toContain('[ZMODEM] 传输已中止')
    expect(onDrainComplete).toHaveBeenCalledTimes(1)

    // Subsequent normal terminal text flows cleanly
    handler.consume(Buffer.from('user@host:~$ ', 'utf-8'))
    expect(terminalChunks.join('')).toContain('user@host:~$ ')
  })
})
