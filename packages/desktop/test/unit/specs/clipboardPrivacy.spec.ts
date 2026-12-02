import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const mockClipboardState = vi.hoisted(() => ({
  text: '',
  imageEmpty: true,
  appReady: true,
  safeStorageAvailable: true
}))

vi.mock('electron', () => ({
  app: {
    isReady: () => mockClipboardState.appReady,
    on: vi.fn(),
    getPath: () => os.tmpdir()
  },
  clipboard: {
    availableFormats: () => {
      const f: string[] = []
      if (!mockClipboardState.imageEmpty) f.push('image/png')
      if (mockClipboardState.text) f.push('text/plain')
      return f
    },
    readText: () => mockClipboardState.text,
    readHTML: () => '',
    readRTF: () => '',
    readImage: () => ({
      isEmpty: () => mockClipboardState.imageEmpty,
      toPNG: () => Buffer.from('mock-png-bytes'),
      getSize: () => ({ width: 100, height: 80 }),
      resize: () => ({
        toPNG: () => Buffer.from('thumb-png')
      })
    }),
    writeText: vi.fn(),
    writeImage: vi.fn()
  },
  nativeImage: {
    createFromPath: vi.fn(() => ({ isEmpty: () => false })),
    createFromDataURL: vi.fn(() => ({
      isEmpty: () => false,
      toPNG: () => Buffer.from('mock-png-bytes'),
      resize: () => ({ toPNG: () => Buffer.from('thumb-png'), toDataURL: () => 'data:image/png;base64,thumb' })
    }))
  },
  safeStorage: {
    isEncryptionAvailable: () => mockClipboardState.safeStorageAvailable,
    encryptString: (str: string) => Buffer.from(`enc:${str}`, 'utf-8'),
    decryptString: (buf: Buffer) => {
      const s = buf.toString('utf-8')
      return s.startsWith('enc:') ? s.slice(4) : s
    }
  }
}))

vi.mock('../../../src/main/utils/internalIpc', () => ({
  onInternalChannel: vi.fn()
}))

import {
  ClipboardService,
  initMacTestWindowsClipboardMode,
  isMacTestingWindowsClipboard
} from '../../../src/main/clipboard'

function createMockPreferences(initial: Record<string, any> = {}) {
  const store: Record<string, any> = { ...initial }
  return {
    store,
    getItem<T = unknown>(key: string): T {
      return store[key] as T
    },
    setItems(patch: Record<string, unknown>): void {
      Object.assign(store, patch)
    }
  } as any
}

describe('ClipboardService Privacy & Encryption', () => {
  let tmpDir: string
  let service: ClipboardService | null = null

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipboard-privacy-test-'))
    mockClipboardState.text = ''
    mockClipboardState.imageEmpty = true
    mockClipboardState.appReady = true
    mockClipboardState.safeStorageAvailable = true
  })

  afterEach(() => {
    if (service) {
      service.stopMonitoring()
      service = null
    }
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('defaults to disabled with autoClear=true, autoExpire=true, and autoExpireMinutes=10', () => {
    service = new ClipboardService({ storageDir: tmpDir })
    expect(service.getConfig()).toEqual({
      enabled: false,
      autoClearEnabled: true,
      autoExpireEnabled: true,
      autoExpireMinutes: 10
    })
  })

  it('purges legacy history and screenshot files on startup when disabled', async () => {
    const imgDir = path.join(tmpDir, 'images')
    fs.mkdirSync(imgDir, { recursive: true })
    const screenshotPath = path.join(imgDir, 'old_capture.png')
    fs.writeFileSync(screenshotPath, 'fake-png-data')
    fs.writeFileSync(
      path.join(tmpDir, 'history.json'),
      JSON.stringify([{ id: '1', type: 'text', content: 'old-secret', timestamp: Date.now() }])
    )

    service = new ClipboardService({ storageDir: tmpDir })
    const prefs = createMockPreferences({
      clipboardHistoryEnabled: false,
      clipboardAutoClearEnabled: true,
      clipboardAutoExpireEnabled: true,
      clipboardAutoExpireMinutes: 10
    })

    await service.initializeWithPreferences(prefs)

    expect(service.history).toEqual([])
    expect(fs.existsSync(screenshotPath)).toBe(false)
    expect(fs.readdirSync(imgDir)).toEqual([])
  })

  it('encrypts clipboard text at rest with AES-256-GCM and decrypts on reload', async () => {
    const secretText = 'TopSecretPassword_123456!'
    service = new ClipboardService({ storageDir: tmpDir })
    const prefs = createMockPreferences({
      clipboardHistoryEnabled: true,
      clipboardAutoClearEnabled: false,
      clipboardAutoExpireEnabled: true,
      clipboardAutoExpireMinutes: 30
    })
    await service.initializeWithPreferences(prefs)

    mockClipboardState.text = secretText
    await service.checkClipboardNow()

    expect(service.history.length).toBe(1)
    expect(service.history[0]!.content).toBe(secretText)

    const diskRaw = fs.readFileSync(path.join(tmpDir, 'history.json'), 'utf-8')
    expect(diskRaw).not.toContain(secretText)
    const parsed = JSON.parse(diskRaw)
    expect(parsed.v).toBe(2)
    expect(parsed.encrypted).toBe(true)
    expect(parsed.alg).toBe('aes-256-gcm')

    service.stopMonitoring()
    const reloaded = new ClipboardService({ storageDir: tmpDir })
    await reloaded.initializeWithPreferences(prefs)
    expect(reloaded.history.length).toBe(1)
    expect(reloaded.history[0]!.content).toBe(secretText)
    reloaded.stopMonitoring()
  })

  it('clamps autoExpireMinutes to 1..60 and prunes expired records & their images', async () => {
    const now = Date.now()
    const imgDir = path.join(tmpDir, 'images')
    fs.mkdirSync(imgDir, { recursive: true })
    const expiredImg = path.join(imgDir, 'expired.png')
    fs.writeFileSync(expiredImg, 'old-img')

    fs.writeFileSync(
      path.join(tmpDir, 'history.json'),
      JSON.stringify([
        {
          id: 'recent-1',
          type: 'text',
          content: 'recent copy',
          previewText: 'recent copy',
          charCount: 11,
          timestamp: now - 2 * 60_000,
          hash: 'h1'
        },
        {
          id: 'expired-1',
          type: 'image',
          content: '',
          imagePath: expiredImg,
          timestamp: now - 15 * 60_000,
          hash: 'h2'
        }
      ])
    )

    service = new ClipboardService({ storageDir: tmpDir })
    const prefs = createMockPreferences({
      clipboardHistoryEnabled: true,
      clipboardAutoClearEnabled: false,
      clipboardAutoExpireEnabled: true,
      clipboardAutoExpireMinutes: 10
    })
    await service.initializeWithPreferences(prefs)

    expect(service.history.map((i) => i.id)).toEqual(['recent-1'])
    expect(fs.existsSync(expiredImg)).toBe(false)

    await service.updateConfig({ autoExpireMinutes: 999 })
    expect(service.getConfig().autoExpireMinutes).toBe(60)

    await service.updateConfig({ autoExpireMinutes: 0 })
    expect(service.getConfig().autoExpireMinutes).toBe(1)
  })

  it('ignores capture calls when disabled and clears history on quit or disable', async () => {
    service = new ClipboardService({ storageDir: tmpDir })
    const prefs = createMockPreferences({
      clipboardHistoryEnabled: false,
      clipboardAutoClearEnabled: true,
      clipboardAutoExpireEnabled: true,
      clipboardAutoExpireMinutes: 10
    })
    await service.initializeWithPreferences(prefs)

    mockClipboardState.text = 'should-not-capture'
    await service.checkClipboardNow()
    await service.addCapturedImage('data:image/png;base64,iVBORw0KGgo=', 100, 80)
    expect(service.history).toEqual([])

    await service.updateConfig({ enabled: true })
    expect(prefs.store.clipboardHistoryEnabled).toBe(true)

    mockClipboardState.text = 'captured-while-enabled'
    await service.checkClipboardNow()
    expect(service.history.length).toBe(1)

    service.handleBeforeQuit()
    expect(service.history).toEqual([])
  })

  it('routes macOS clipboard history to Electron modal only when Downloads/isTestWindows.json exists at startup', () => {
    const fakeDownloads = path.join(tmpDir, 'Downloads')
    fs.mkdirSync(fakeDownloads, { recursive: true })
    expect(initMacTestWindowsClipboardMode(fakeDownloads)).toBe(false)

    fs.writeFileSync(path.join(fakeDownloads, 'isTestWindows.json'), '{}')
    const expected = process.platform === 'darwin'
    expect(initMacTestWindowsClipboardMode(fakeDownloads)).toBe(expected)
    expect(isMacTestingWindowsClipboard()).toBe(expected)

    // Restore startup cache cleanly
    fs.rmSync(path.join(fakeDownloads, 'isTestWindows.json'))
    initMacTestWindowsClipboardMode(fakeDownloads)
  })
})
