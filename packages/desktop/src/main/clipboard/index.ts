import path from 'path'
import os from 'os'
import fs from 'fs'
import fsPromises from 'fs/promises'
import crypto from 'crypto'
import { exec } from 'child_process'
import { promisify } from 'util'
import { app, clipboard, nativeImage, safeStorage } from 'electron'
import log from 'electron-log'
import { isOsx } from '../config'
import { onInternalChannel } from '../utils/internalIpc'
import { TypedEmitter } from '@shared/types/typedEmitter'
import type {
  ClipboardItemRecord,
  ClipboardContentType,
  ClipboardPrivacyConfig
} from '@shared/types/clipboard'
import type Preference from '../preferences'

const execAsync = promisify(exec)

export interface ClipboardServiceEvents {
  'history-updated': [history: ClipboardItemRecord[]]
  'config-updated': [config: ClipboardPrivacyConfig]
}

interface EncryptedHistoryEnvelope {
  v: 2
  encrypted: true
  alg: 'aes-256-gcm'
  iv: string
  tag: string
  data: string
}

const MAX_HISTORY_ITEMS = 500
const POLL_INTERVAL_MS = 800
const EXPIRY_CHECK_INTERVAL_MS = 15000
const MIN_EXPIRE_MINUTES = 1
const MAX_EXPIRE_MINUTES = 60
const DEFAULT_EXPIRE_MINUTES = 10

function clampExpireMinutes(value: unknown): number {
  const num = Number(value)
  if (!Number.isFinite(num)) return DEFAULT_EXPIRE_MINUTES
  return Math.max(MIN_EXPIRE_MINUTES, Math.min(MAX_EXPIRE_MINUTES, Math.round(num)))
}

let cachedTestWindowsOnMac: boolean | null = null

export function initMacTestWindowsClipboardMode(downloadsDirOverride?: string): boolean {
  if (!isOsx) {
    return false
  }
  try {
    const downloadsDir =
      downloadsDirOverride ||
      (app?.getPath ? app.getPath('downloads') : path.join(os.homedir(), 'Downloads'))
    const flagPath = path.join(downloadsDir, 'isTestWindows.json')
    cachedTestWindowsOnMac = fs.existsSync(flagPath)
    if (cachedTestWindowsOnMac) {
      log.info(
        `[Clipboard] Startup flag detected (${flagPath}): routing macOS clipboard history to Electron modal for testing.`
      )
    }
  } catch {
    cachedTestWindowsOnMac = false
  }
  return cachedTestWindowsOnMac
}

export function isMacTestingWindowsClipboard(): boolean {
  if (!isOsx) return false
  if (cachedTestWindowsOnMac === null) {
    return initMacTestWindowsClipboardMode()
  }
  return cachedTestWindowsOnMac
}

export class ClipboardService extends TypedEmitter<ClipboardServiceEvents> {
  private _storageDir: string
  private _imagesDir: string
  private _historyFilePath: string
  private _keyFilePath: string
  private _encKey: Buffer | null = null
  private _history: ClipboardItemRecord[] = []
  private _lastHash: string = ''
  private _lastImageFingerprint: string = ''
  private _lastTextSummary: string = ''
  private _pollTimer: NodeJS.Timeout | null = null
  private _expiryTimer: NodeJS.Timeout | null = null

  private _enabled: boolean = false
  private _autoClearEnabled: boolean = true
  private _autoExpireEnabled: boolean = true
  private _autoExpireMinutes: number = DEFAULT_EXPIRE_MINUTES

  private _preferencesRef: Preference | null = null
  private _initialized: boolean = false
  private _syncingPreferences: boolean = false
  private _quitListenerRegistered: boolean = false

  constructor(options?: { storageDir?: string }) {
    super()
    this._storageDir = options?.storageDir || path.join(os.homedir(), '.mark-suite', 'clipboard')
    this._imagesDir = path.join(this._storageDir, 'images')
    this._historyFilePath = path.join(this._storageDir, 'history.json')
    this._keyFilePath = path.join(this._storageDir, '.key')
    this._ensureDirs()
  }

  public get storageDir(): string {
    return this._storageDir
  }

  public get imagesDir(): string {
    return this._imagesDir
  }

  public get history(): ClipboardItemRecord[] {
    if (!this._enabled) return []
    return [...this._history]
  }

  public getConfig(): ClipboardPrivacyConfig {
    return {
      enabled: this._enabled,
      autoClearEnabled: this._autoClearEnabled,
      autoExpireEnabled: this._autoExpireEnabled,
      autoExpireMinutes: this._autoExpireMinutes
    }
  }

  public async initializeWithPreferences(preferences: Preference): Promise<void> {
    if (isOsx) {
      initMacTestWindowsClipboardMode()
    }
    this._preferencesRef = preferences
    this._enabled = preferences.getItem<boolean>('clipboardHistoryEnabled') === true
    const rawAutoClear = preferences.getItem<boolean>('clipboardAutoClearEnabled')
    this._autoClearEnabled = rawAutoClear === undefined ? true : Boolean(rawAutoClear)
    const rawAutoExpire = preferences.getItem<boolean>('clipboardAutoExpireEnabled')
    this._autoExpireEnabled = rawAutoExpire === undefined ? true : Boolean(rawAutoExpire)
    this._autoExpireMinutes = clampExpireMinutes(preferences.getItem<number>('clipboardAutoExpireMinutes'))

    if (!this._initialized) {
      this._initialized = true
      onInternalChannel('broadcast-preferences-changed', (change: Record<string, unknown>) => {
        if (this._syncingPreferences || !change) return
        const patch: Partial<ClipboardPrivacyConfig> = {}
        if ('clipboardHistoryEnabled' in change) patch.enabled = Boolean(change.clipboardHistoryEnabled)
        if ('clipboardAutoClearEnabled' in change) patch.autoClearEnabled = Boolean(change.clipboardAutoClearEnabled)
        if ('clipboardAutoExpireEnabled' in change) patch.autoExpireEnabled = Boolean(change.clipboardAutoExpireEnabled)
        if ('clipboardAutoExpireMinutes' in change) {
          patch.autoExpireMinutes = clampExpireMinutes(change.clipboardAutoExpireMinutes)
        }
        if (Object.keys(patch).length > 0) {
          void this._applyConfig(patch, false)
        }
      })
    }

    if (!this._quitListenerRegistered && app && typeof app.on === 'function') {
      this._quitListenerRegistered = true
      app.on('before-quit', () => {
        this.handleBeforeQuit()
      })
    }

    if (!this._enabled) {
      // Security requirement: on startup, if clipboard history is disabled, purge all records and screenshots
      this.stopMonitoring()
      await this.clearHistory()
    } else {
      await this._loadHistoryFromDisk()
      await this.pruneExpiredItems()
      await this._cleanOrphanImages()
      this.startMonitoring()
    }

    this.emit('config-updated', this.getConfig())
  }

  public handleBeforeQuit(): void {
    this.stopMonitoring()
    if (!this._enabled || this._autoClearEnabled) {
      this.clearHistorySync()
    }
  }

  public async updateConfig(patch: Partial<ClipboardPrivacyConfig>): Promise<ClipboardPrivacyConfig> {
    await this._applyConfig(patch, true)
    return this.getConfig()
  }

  private async _applyConfig(
    patch: Partial<ClipboardPrivacyConfig>,
    persistToPreferences: boolean
  ): Promise<void> {
    const prevEnabled = this._enabled
    if (typeof patch.enabled === 'boolean') {
      this._enabled = patch.enabled
    }
    if (typeof patch.autoClearEnabled === 'boolean') {
      this._autoClearEnabled = patch.autoClearEnabled
    }
    if (typeof patch.autoExpireEnabled === 'boolean') {
      this._autoExpireEnabled = patch.autoExpireEnabled
    }
    if (patch.autoExpireMinutes !== undefined) {
      this._autoExpireMinutes = clampExpireMinutes(patch.autoExpireMinutes)
    }

    if (persistToPreferences && this._preferencesRef) {
      this._syncingPreferences = true
      try {
        this._preferencesRef.setItems({
          clipboardHistoryEnabled: this._enabled,
          clipboardAutoClearEnabled: this._autoClearEnabled,
          clipboardAutoExpireEnabled: this._autoExpireEnabled,
          clipboardAutoExpireMinutes: this._autoExpireMinutes
        })
      } finally {
        this._syncingPreferences = false
      }
    }

    if (!this._enabled) {
      this.stopMonitoring()
      await this.clearHistory()
    } else {
      if (!prevEnabled) {
        // Ignore whatever was already sitting on the OS clipboard prior to user opt-in,
        // or capture fresh going forward without stale hashes
        this._lastHash = ''
        this._lastImageFingerprint = ''
        this._lastTextSummary = ''
        await this._loadHistoryFromDisk()
      }
      await this.pruneExpiredItems()
      this.startMonitoring()
    }

    this.emit('config-updated', this.getConfig())
  }

  private _ensureDirs(): void {
    try {
      if (!fs.existsSync(this._storageDir)) {
        fs.mkdirSync(this._storageDir, { recursive: true, mode: 0o700 })
      }
      if (!fs.existsSync(this._imagesDir)) {
        fs.mkdirSync(this._imagesDir, { recursive: true, mode: 0o700 })
      }
    } catch (err) {
      log.error('[ClipboardService] Failed to create shared directories:', err)
    }
  }

  private _canUseSafeStorage(): boolean {
    try {
      return Boolean(app?.isReady?.() && safeStorage?.isEncryptionAvailable?.())
    } catch {
      return false
    }
  }

  private _getEncryptionKey(): Buffer {
    if (this._encKey) return this._encKey

    try {
      if (fs.existsSync(this._keyFilePath)) {
        const rawKey = fs.readFileSync(this._keyFilePath, 'utf-8').trim()
        if (rawKey.startsWith('safe:')) {
          if (this._canUseSafeStorage()) {
            const encryptedBuf = Buffer.from(rawKey.slice(5), 'base64')
            const hexKey = safeStorage.decryptString(encryptedBuf)
            const keyBuf = Buffer.from(hexKey, 'hex')
            if (keyBuf.length === 32) {
              this._encKey = keyBuf
              return keyBuf
            }
          }
        } else if (rawKey.startsWith('raw:')) {
          const keyBuf = Buffer.from(rawKey.slice(4), 'hex')
          if (keyBuf.length === 32) {
            // Upgrade raw key to OS safeStorage wrapper once Electron keychain is available
            if (this._canUseSafeStorage()) {
              try {
                const wrapped = safeStorage.encryptString(keyBuf.toString('hex')).toString('base64')
                fs.writeFileSync(this._keyFilePath, `safe:${wrapped}`, { encoding: 'utf-8', mode: 0o600 })
              } catch {}
            }
            this._encKey = keyBuf
            return keyBuf
          }
        }
      }
    } catch (err) {
      log.warn('[ClipboardService] Failed to read existing clipboard encryption key, regenerating:', err)
    }

    const freshKey = crypto.randomBytes(32)
    try {
      this._ensureDirs()
      if (this._canUseSafeStorage()) {
        const wrapped = safeStorage.encryptString(freshKey.toString('hex')).toString('base64')
        fs.writeFileSync(this._keyFilePath, `safe:${wrapped}`, { encoding: 'utf-8', mode: 0o600 })
      } else {
        fs.writeFileSync(this._keyFilePath, `raw:${freshKey.toString('hex')}`, {
          encoding: 'utf-8',
          mode: 0o600
        })
      }
    } catch (err) {
      log.warn('[ClipboardService] Failed to persist encryption key:', err)
    }
    this._encKey = freshKey
    return freshKey
  }

  private _encryptHistoryPayload(records: ClipboardItemRecord[]): string {
    const key = this._getEncryptionKey()
    const iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
    const plaintext = JSON.stringify(records)
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    const envelope: EncryptedHistoryEnvelope = {
      v: 2,
      encrypted: true,
      alg: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: ciphertext.toString('base64')
    }
    return JSON.stringify(envelope)
  }

  private _decryptHistoryPayload(raw: string): { records: ClipboardItemRecord[]; wasLegacyPlaintext: boolean } {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      return { records: parsed, wasLegacyPlaintext: true }
    }
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.encrypted === true &&
      parsed.alg === 'aes-256-gcm' &&
      typeof parsed.iv === 'string' &&
      typeof parsed.tag === 'string' &&
      typeof parsed.data === 'string'
    ) {
      const key = this._getEncryptionKey()
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(parsed.iv, 'base64'))
      decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'))
      const decrypted = Buffer.concat([
        decipher.update(Buffer.from(parsed.data, 'base64')),
        decipher.final()
      ]).toString('utf8')
      const arr = JSON.parse(decrypted)
      return { records: Array.isArray(arr) ? arr : [], wasLegacyPlaintext: false }
    }
    return { records: [], wasLegacyPlaintext: false }
  }

  private async _loadHistoryFromDisk(): Promise<void> {
    let shouldMigrateEncrypted = false
    try {
      if (fs.existsSync(this._historyFilePath)) {
        const raw = fs.readFileSync(this._historyFilePath, 'utf-8').trim()
        if (raw) {
          const { records, wasLegacyPlaintext } = this._decryptHistoryPayload(raw)
          shouldMigrateEncrypted = wasLegacyPlaintext
          this._history = records.filter((item: ClipboardItemRecord) => {
            if (item.type !== 'image' && item.content) {
              const text = item.content.trim()
              if (text.startsWith('file://')) return false
              const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
              if (lines.length > 0 && lines.length <= 20) {
                const allFiles = lines.every((line) => {
                  if ((line.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(line)) && line.length < 500) {
                    try {
                      return fs.existsSync(line)
                    } catch {
                      return false
                    }
                  }
                  return false
                })
                if (allFiles) return false
              }
            }
            return true
          })
          if (this._history.length > 0) {
            this._lastHash = this._history[0].hash
          }
        } else {
          this._history = []
        }
      } else {
        this._history = []
      }
    } catch (err) {
      log.error('[ClipboardService] Failed to load/decrypt history from disk:', err)
      this._history = []
    }

    if (shouldMigrateEncrypted && this._history.length > 0) {
      await this._saveHistoryToDisk()
    }
  }

  private async _cleanOrphanImages(): Promise<void> {
    try {
      if (!fs.existsSync(this._imagesDir)) return
      const validFileNames = new Set(
        this._history
          .map((item) => item.imagePath)
          .filter(Boolean)
          .map((p) => path.basename(p!))
      )
      const files = await fsPromises.readdir(this._imagesDir)
      for (const file of files) {
        if (!validFileNames.has(file)) {
          try {
            await fsPromises.unlink(path.join(this._imagesDir, file))
          } catch {}
        }
      }
    } catch (err) {
      log.warn('[ClipboardService] Failed to clean orphan images:', err)
    }
  }

  private async _saveHistoryToDisk(): Promise<void> {
    try {
      this._ensureDirs()
      if (!this._enabled || this._history.length === 0) {
        if (fs.existsSync(this._historyFilePath)) {
          await fsPromises.unlink(this._historyFilePath).catch(() => {})
        }
        return
      }
      const data = this._encryptHistoryPayload(this._history)
      const tmpPath = `${this._historyFilePath}.tmp.${process.pid}.${Date.now()}`
      await fsPromises.writeFile(tmpPath, data, { encoding: 'utf-8', mode: 0o600 })
      await fsPromises.rename(tmpPath, this._historyFilePath)
    } catch (err) {
      log.error('[ClipboardService] Failed to write encrypted history.json:', err)
    }
  }

  public startMonitoring(): void {
    if (!this._enabled) return
    if (!this._pollTimer) {
      this._pollTimer = setInterval(() => {
        this._checkClipboard().catch((err) => {
          log.error('[ClipboardService] Error during clipboard check:', err)
        })
      }, POLL_INTERVAL_MS)
    }
    if (!this._expiryTimer) {
      this._expiryTimer = setInterval(() => {
        this.pruneExpiredItems().catch((err) => {
          log.error('[ClipboardService] Error pruning expired clipboard items:', err)
        })
      }, EXPIRY_CHECK_INTERVAL_MS)
    }
  }

  public stopMonitoring(): void {
    if (this._pollTimer) {
      clearInterval(this._pollTimer)
      this._pollTimer = null
    }
    if (this._expiryTimer) {
      clearInterval(this._expiryTimer)
      this._expiryTimer = null
    }
  }

  public async pruneExpiredItems(nowMs = Date.now()): Promise<boolean> {
    if (!this._enabled || !this._autoExpireEnabled || this._history.length === 0) {
      return false
    }
    const maxAgeMs = this._autoExpireMinutes * 60 * 1000
    const kept: ClipboardItemRecord[] = []
    const expired: ClipboardItemRecord[] = []

    for (const item of this._history) {
      if (typeof item.timestamp === 'number' && nowMs - item.timestamp > maxAgeMs) {
        expired.push(item)
      } else {
        kept.push(item)
      }
    }

    if (expired.length === 0) {
      return false
    }

    this._history = kept
    for (const exp of expired) {
      if (exp.imagePath && fs.existsSync(exp.imagePath)) {
        await fsPromises.unlink(exp.imagePath).catch(() => {})
      }
    }
    await this._saveHistoryToDisk()
    this.emit('history-updated', this.history)
    return true
  }

  private _isClipboardFiles(): boolean {
    try {
      const formats = clipboard.availableFormats()
      const fileFormats = [
        'public.file-url',
        'NSFilenamesPboardType',
        'FileName',
        'FileNameW',
        'FileContents',
        'text/uri-list'
      ]
      for (const fmt of fileFormats) {
        if (formats.includes(fmt)) {
          return true
        }
      }

      const text = clipboard.readText()
      if (text.startsWith('file://')) {
        return true
      }
    } catch (err) {
      log.warn('[ClipboardService] Error detecting file formats:', err)
    }
    return false
  }

  public async checkClipboardNow(): Promise<void> {
    if (!this._enabled) return
    await this.pruneExpiredItems()
    await this._checkClipboard()
  }

  private async _checkClipboard(): Promise<void> {
    if (!this._enabled) return

    const formats = clipboard.availableFormats()

    // Priority 1: Check image if not empty
    const hasImageFormat = formats.some(
      (fmt) =>
        fmt.startsWith('image/') ||
        fmt === 'public.tiff' ||
        fmt === 'public.png' ||
        fmt === 'public.jpeg' ||
        fmt === 'CF_DIB' ||
        fmt === 'CF_BITMAP' ||
        fmt === 'image'
    )

    if (hasImageFormat) {
      const img = clipboard.readImage()
      if (!img.isEmpty()) {
        const size = img.getSize()
        if (size.width > 0 && size.height > 0) {
          // Zero-CPU Fast Fingerprint:
          // Sample a tiny 8x8 corner and center patch without running full-resolution PNG encoding!
          const sampleW = Math.min(8, size.width)
          const sampleH = Math.min(8, size.height)
          const sample1 = img.crop({ x: 0, y: 0, width: sampleW, height: sampleH }).getBitmap()
          const sample2 = img
            .crop({
              x: Math.floor((size.width - sampleW) / 2),
              y: Math.floor((size.height - sampleH) / 2),
              width: sampleW,
              height: sampleH
            })
            .getBitmap()

          const fingerprint = `${size.width}x${size.height}_${crypto
            .createHash('md5')
            .update(sample1)
            .update(sample2)
            .digest('hex')}`

          if (fingerprint === this._lastImageFingerprint) {
            return
          }
          this._lastImageFingerprint = fingerprint

          // Only when a genuine new image is confirmed, encode PNG once for persistent storage
          const buffer = img.toPNG()
          const hash = crypto.createHash('md5').update(buffer).digest('hex')
          if (hash === this._lastHash) {
            return
          }

          this._lastHash = hash
          const fileName = `img_${Date.now()}_${hash.slice(0, 8)}.png`
          const filePath = path.join(this._imagesDir, fileName)

          try {
            await fsPromises.writeFile(filePath, buffer, { mode: 0o600 })
          } catch (err) {
            log.error('[ClipboardService] Failed to save clipboard image file:', err)
          }

          const thumbnail = img.resize({ width: Math.min(300, size.width) }).toDataURL()

          const item: ClipboardItemRecord = {
            id: `item_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            type: 'image',
            content: `[Image: ${size.width}x${size.height}]`,
            previewText: `截图 (${size.width} × ${size.height})`,
            imagePath: filePath,
            imageDataUrl: thumbnail,
            width: size.width,
            height: size.height,
            timestamp: Date.now(),
            hash
          }

          await this._addItem(item)
          return
        }
      }
    }

    // Priority 2: Filter out pure file-based copy records (Finder / Explorer file copies)
    if (this._isClipboardFiles()) {
      return
    }

    const text = clipboard.readText()

    // Priority 3: Check text / code / html
    if (text && text.trim().length > 0) {
      // Fast summary check: length + head + tail sample avoids unnecessary full text hashing
      const summary = `${text.length}_${text.slice(0, 40)}_${text.slice(-40)}`
      if (summary === this._lastTextSummary) {
        return
      }

      const hash = crypto.createHash('md5').update(text).digest('hex')
      if (hash === this._lastHash) {
        this._lastTextSummary = summary
        return
      }

      this._lastHash = hash
      this._lastTextSummary = summary
      this._lastImageFingerprint = ''

      const html = clipboard.readHTML()
      const rtf = clipboard.readRTF()
      const trimmed = text.trim()
      let type: ClipboardContentType = 'text'

      // Heuristic for code detection
      if (
        (trimmed.includes('{') && trimmed.includes('}')) ||
        trimmed.includes('function') ||
        trimmed.includes('const ') ||
        trimmed.includes('let ') ||
        (trimmed.includes('import ') && trimmed.includes('from ')) ||
        trimmed.includes('<div') ||
        trimmed.includes('</') ||
        (trimmed.includes('class ') && trimmed.includes(':'))
      ) {
        type = 'code'
      } else if (html && html.includes('<') && html.includes('>')) {
        type = 'html'
      }

      const preview = trimmed.slice(0, 160).replace(/\r?\n/g, ' ')

      const item: ClipboardItemRecord = {
        id: `item_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        type,
        content: text,
        htmlContent: html && html.trim() ? html : undefined,
        rtfContent: rtf && rtf.trim() ? rtf : undefined,
        previewText: preview,
        charCount: text.length,
        timestamp: Date.now(),
        hash
      }

      await this._addItem(item)
    }
  }

  private async _addItem(item: ClipboardItemRecord): Promise<void> {
    if (!this._enabled) return

    // Deduplicate existing identical hash from previous positions
    this._history = this._history.filter((h) => h.hash !== item.hash)
    this._history.unshift(item)

    if (this._history.length > MAX_HISTORY_ITEMS) {
      const evicted = this._history.slice(MAX_HISTORY_ITEMS)
      this._history = this._history.slice(0, MAX_HISTORY_ITEMS)
      // Clean up physical disk files for evicted items
      for (const ev of evicted) {
        if (ev.imagePath && !ev.pinned && fs.existsSync(ev.imagePath)) {
          fsPromises.unlink(ev.imagePath).catch(() => {})
        }
      }
    }

    await this._saveHistoryToDisk()
    this.emit('history-updated', this.history)
  }

  public async addCapturedImage(
    dataUrl: string,
    width: number,
    height: number
  ): Promise<ClipboardItemRecord | null> {
    if (!this._enabled) return null

    const img = nativeImage.createFromDataURL(dataUrl)
    const buffer = img.toPNG()
    const hash = crypto.createHash('md5').update(buffer).digest('hex')
    this._lastHash = hash

    const fileName = `capture_${Date.now()}_${hash.slice(0, 8)}.png`
    const filePath = path.join(this._imagesDir, fileName)
    await fsPromises.writeFile(filePath, buffer, { mode: 0o600 })

    const thumbnail = img.resize({ width: Math.min(300, width) }).toDataURL()

    const item: ClipboardItemRecord = {
      id: `item_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      type: 'image',
      content: `[Screenshot: ${width}x${height}]`,
      previewText: `截图 (${width} × ${height})`,
      imagePath: filePath,
      imageDataUrl: thumbnail,
      width,
      height,
      timestamp: Date.now(),
      hash
    }

    await this._addItem(item)
    return item
  }

  public markHashSeen(hash?: string): void {
    if (hash) {
      this._lastHash = hash
    }
  }

  public async deleteItem(id: string): Promise<boolean> {
    const target = this._history.find((item) => item.id === id)
    if (target && target.imagePath) {
      try {
        if (fs.existsSync(target.imagePath)) {
          await fsPromises.unlink(target.imagePath)
        }
      } catch (err) {
        log.warn('[ClipboardService] Failed to remove image asset on delete:', err)
      }
    }
    this._history = this._history.filter((item) => item.id !== id)
    await this._saveHistoryToDisk()
    this.emit('history-updated', this.history)
    return true
  }

  public async clearHistory(): Promise<boolean> {
    try {
      for (const item of this._history) {
        if (item.imagePath && fs.existsSync(item.imagePath)) {
          try {
            await fsPromises.unlink(item.imagePath)
          } catch {}
        }
      }
      if (fs.existsSync(this._imagesDir)) {
        const files = await fsPromises.readdir(this._imagesDir)
        for (const file of files) {
          try {
            await fsPromises.unlink(path.join(this._imagesDir, file))
          } catch {}
        }
      }
      if (fs.existsSync(this._historyFilePath)) {
        await fsPromises.unlink(this._historyFilePath).catch(() => {})
      }
    } catch (err) {
      log.error('[ClipboardService] Failed to clean up images directory on clearHistory:', err)
    }

    this._history = []
    this._lastHash = ''
    this._lastImageFingerprint = ''
    this._lastTextSummary = ''
    this.emit('history-updated', this.history)
    return true
  }

  public clearHistorySync(): void {
    try {
      for (const item of this._history) {
        if (item.imagePath && fs.existsSync(item.imagePath)) {
          try {
            fs.unlinkSync(item.imagePath)
          } catch {}
        }
      }
      if (fs.existsSync(this._imagesDir)) {
        const files = fs.readdirSync(this._imagesDir)
        for (const file of files) {
          try {
            fs.unlinkSync(path.join(this._imagesDir, file))
          } catch {}
        }
      }
      if (fs.existsSync(this._historyFilePath)) {
        fs.unlinkSync(this._historyFilePath)
      }
    } catch (err) {
      log.error('[ClipboardService] Failed to synchronously clear history:', err)
    }

    this._history = []
    this._lastHash = ''
    this._lastImageFingerprint = ''
    this._lastTextSummary = ''
  }

  public copyToClipboard(item: ClipboardItemRecord): void {
    if (item.type === 'image' && item.imagePath && fs.existsSync(item.imagePath)) {
      const img = nativeImage.createFromPath(item.imagePath)
      clipboard.writeImage(img)
    } else if (item.imageDataUrl) {
      const img = nativeImage.createFromDataURL(item.imageDataUrl)
      clipboard.writeImage(img)
    } else {
      if (item.htmlContent || item.rtfContent) {
        clipboard.write({
          text: item.content,
          html: item.htmlContent,
          rtf: item.rtfContent
        })
      } else {
        clipboard.writeText(item.content)
      }
    }
    this._lastHash = item.hash
  }

  public pasteItem(item: ClipboardItemRecord): void {
    this.copyToClipboard(item)
  }

  public async simulatePaste(): Promise<void> {
    // Wait for the window manager to return focus to the previous application
    await new Promise((resolve) => setTimeout(resolve, 120))
    try {
      if (process.platform === 'darwin') {
        await execAsync(`osascript -e 'tell application "System Events" to keystroke "v" using command down'`)
      } else if (process.platform === 'win32') {
        await execAsync(
          `powershell -NoProfile -Command "$wshell = New-Object -ComObject wscript.shell; $wshell.SendKeys('^v')"`
        )
      } else if (process.platform === 'linux') {
        await execAsync(`xdotool key ctrl+v`)
      }
      log.info('[ClipboardService] Successfully simulated paste keystroke')
    } catch (err) {
      log.warn('[ClipboardService] Failed to simulate paste keystroke:', err)
    }
  }
}

let instance: ClipboardService | null = null

export const getClipboardService = (): ClipboardService => {
  if (!instance) {
    instance = new ClipboardService()
  }
  return instance
}
