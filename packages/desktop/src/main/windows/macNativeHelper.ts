import path from 'path'
import fs from 'fs'
import { spawn, ChildProcess } from 'child_process'
import readline from 'readline'
import { app, BrowserWindow, globalShortcut, ipcMain, nativeTheme } from 'electron'
import log from 'electron-log'
import { isOsx } from '../config'
import { getClipboardService } from '../clipboard'
import type { ClipboardItemRecord } from '@shared/types/clipboard'

export interface MacPinPayload {
  pinId: string
  imagePath?: string
  base64?: string
  x?: number
  y?: number
  width?: number
  height?: number
  markdownMeta?: any
  theme?: string
  lang?: string
}

export type MacPinEventHandler = (event: {
  event: string
  pinId?: string
  imagePath?: string
  path?: string
  [key: string]: any
}) => void

export class MacNativeHelper {
  private static _instance: MacNativeHelper | null = null
  private _proc: ChildProcess | null = null
  private _isReady = false
  private _pendingPins: MacPinPayload[] = []
  private _activePins = new Map<string, MacPinPayload>()
  private _eventListeners = new Set<MacPinEventHandler>()
  private _isCapturingNative = false
  private _registeredEscapeShortcut = false
  private _pendingClipboardToggle = false

  private constructor() {
    if (isOsx) {
      this.ensureRunning()
      this.initThemeAndLanguageListener()
    }
  }

  public static getInstance(): MacNativeHelper {
    if (!MacNativeHelper._instance) {
      MacNativeHelper._instance = new MacNativeHelper()
    }
    return MacNativeHelper._instance
  }

  private initThemeAndLanguageListener(): void {
    try {
      ipcMain.on('broadcast-preferences-changed', (prefs: Record<string, unknown>) => {
        if (prefs && (prefs.theme || prefs.language || 'frostedGlass' in prefs || 'followSystemTheme' in prefs)) {
          const { theme, lang, frostedGlass } = this.getCurrentThemeAndLanguage()
          this.updateThemeAndLanguage(theme, lang, frostedGlass)
        }
      })
      nativeTheme.on('updated', () => {
        const { theme, lang, frostedGlass } = this.getCurrentThemeAndLanguage()
        this.updateThemeAndLanguage(theme, lang, frostedGlass)
      })
    } catch (e) {
      log.warn('[MacNativeHelper] Error setting up theme/lang listener:', e)
    }
  }

  public getCurrentThemeAndLanguage(): { theme: string; lang: string; frostedGlass: boolean } {
    try {
      const prefFile = path.join(app.getPath('userData'), 'preferences.json')
      if (fs.existsSync(prefFile)) {
        const data = JSON.parse(fs.readFileSync(prefFile, 'utf-8'))
        const resolvedTheme = data.followSystemTheme
          ? nativeTheme.shouldUseDarkColors
            ? data.darkModeTheme || 'dark'
            : data.lightModeTheme || 'light'
          : data.theme || (nativeTheme.shouldUseDarkColors ? 'dark' : 'light')
        const frostedGlass =
          typeof data.frostedGlass === 'boolean'
            ? data.frostedGlass
            : typeof data.editorFrostedGlass === 'boolean'
              ? data.editorFrostedGlass
              : false
        return {
          theme: resolvedTheme,
          lang: data.language || 'zh-CN',
          frostedGlass
        }
      }
    } catch (e) {
      log.warn('[MacNativeHelper] Error reading preferences.json:', e)
    }
    return {
      theme: nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
      lang: 'zh-CN',
      frostedGlass: false
    }
  }

  public updateThemeAndLanguage(theme?: string, lang?: string, frostedGlass?: boolean): boolean {
    if (!isOsx || !this._proc || !this._proc.stdin) return false
    try {
      const current = this.getCurrentThemeAndLanguage()
      const cmd = JSON.stringify({
        action: 'theme',
        theme: theme || current.theme,
        lang: lang || current.lang,
        frostedGlass: typeof frostedGlass === 'boolean' ? frostedGlass : current.frostedGlass
      })
      this._proc.stdin.write(cmd + '\n')
      return true
    } catch (err) {
      log.warn('[MacNativeHelper] Failed to send theme update:', err)
      return false
    }
  }

  public addEventListener(listener: MacPinEventHandler): () => void {
    this._eventListeners.add(listener)
    return () => this._eventListeners.delete(listener)
  }

  private getHelperBinaryPath(): string | null {
    const binNames = ['MarkNoteProPinHelper', 'mac-pin-helper']
    const baseDirs = [
      path.join(process.resourcesPath || '', 'static', 'bin'),
      path.join(app.getAppPath ? app.getAppPath() : '', 'static', 'bin'),
      path.join(app.getAppPath ? app.getAppPath() : '', '..', 'static', 'bin'),
      path.join(__dirname, '../../static/bin'),
      path.join(__dirname, '../../../static/bin'),
      path.join(__dirname, '../../../../static/bin'),
      path.join(process.cwd(), 'packages', 'desktop', 'static', 'bin'),
      path.join(process.cwd(), 'static', 'bin')
    ]
    for (const name of binNames) {
      for (const dir of baseDirs) {
        const full = path.join(dir, name)
        if (fs.existsSync(full)) {
          try {
            fs.chmodSync(full, 0o755)
          } catch {}
          return full
        }
      }
    }
    return null
  }

  public ensureRunning(): boolean {
    if (!isOsx) return false
    if (this._proc && !this._proc.killed && this._proc.exitCode === null) {
      return true
    }

    const binPath = this.getHelperBinaryPath()
    if (!binPath) {
      log.warn('[MacNativeHelper] Native helper binary mac-pin-helper not found in any candidate path!')
      return false
    }

    try {
      log.info(`[MacNativeHelper] Launching native helper: ${binPath}`)
      this._proc = spawn(binPath, [], {
        stdio: ['pipe', 'pipe', 'inherit'],
        detached: false
      })

      log.info(`[MacNativeHelper] Native helper spawned successfully (PID: ${this._proc.pid})`)

      const rl = readline.createInterface({
        input: this._proc.stdout!
      })

      rl.on('line', (line) => {
        try {
          const msg = JSON.parse(line.trim())
          this.handleHelperMessage(msg)
        } catch (e) {
          log.warn(`[MacNativeHelper] Error parsing message from helper: ${line}`, e)
        }
      })

      this._proc.on('error', (err) => {
        log.error('[MacNativeHelper] Sub-process error:', err)
      })

      this._proc.on('exit', (code, signal) => {
        log.info(`[MacNativeHelper] Process exited: code=${code}, signal=${signal}`)
        this._isReady = false
        this._proc = null
        this.clearCaptureEscapeShortcut()
      })

      app.on('will-quit', () => {
        this.clearCaptureEscapeShortcut()
        this.kill()
      })

      return true
    } catch (err) {
      log.error('[MacNativeHelper] Failed to spawn native helper:', err)
      return false
    }
  }

  private handleHelperMessage(msg: any): void {
    if (msg.event === 'ready') {
      log.info(`[MacNativeHelper] Native helper is ready! (PID: ${this._proc?.pid})`)
      this._isReady = true
      // Flush pending pins
      while (this._pendingPins.length > 0) {
        const pin = this._pendingPins.shift()!
        this.sendPin(pin)
      }
      if (this._pendingClipboardToggle) {
        this._pendingClipboardToggle = false
        void this.toggleClipboard()
      } else {
        this.syncClipboardState()
      }
      return
    }

    if (msg.event === 'clipboard-set-config') {
      const clipboardService = getClipboardService()
      void clipboardService.updateConfig({
        enabled: typeof msg.enabled === 'boolean' ? msg.enabled : undefined,
        autoClearEnabled: typeof msg.autoClearEnabled === 'boolean' ? msg.autoClearEnabled : undefined,
        autoExpireEnabled: typeof msg.autoExpireEnabled === 'boolean' ? msg.autoExpireEnabled : undefined,
        autoExpireMinutes: typeof msg.autoExpireMinutes === 'number' ? msg.autoExpireMinutes : undefined
      })
    } else if (msg.event === 'clipboard-delete-item' && typeof msg.id === 'string') {
      void getClipboardService().deleteItem(msg.id)
    } else if (msg.event === 'clipboard-clear-history') {
      void getClipboardService().clearHistory()
    } else if (msg.event === 'clipboard_copied' && msg.item?.hash) {
      getClipboardService().markHashSeen(String(msg.item.hash))
    }

    if (msg.event === 'capture-started') {
      this._isCapturingNative = true
      this.ensureCaptureEscapeShortcut()
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) {
          win.webContents.send('mt::mark-share:force-hide-radar')
        }
      }
    } else if (
      msg.event === 'capture-cancelled' ||
      msg.event === 'captured-and-copied' ||
      msg.event === 'captured-and-saved'
    ) {
      this.clearCaptureEscapeShortcut()
    }

    if (msg.event === 'closed' && msg.pinId) {
      this._activePins.delete(msg.pinId)
    }

    for (const listener of this._eventListeners) {
      try {
        listener(msg)
      } catch (err) {
        log.warn('[MacNativeHelper] Error in event listener:', err)
      }
    }
  }

  private ensureCaptureEscapeShortcut(): void {
    if (!isOsx || this._registeredEscapeShortcut) return
    try {
      if (!globalShortcut.isRegistered('Escape')) {
        const ok = globalShortcut.register('Escape', () => {
          if (this._isCapturingNative) {
            log.info('[MacNativeHelper] Escape global failsafe triggered -> cancelling native capture')
            this.cancelCapture()
          }
        })
        if (ok) {
          this._registeredEscapeShortcut = true
        }
      }
    } catch (err) {
      log.warn('[MacNativeHelper] Failed to register Escape capture failsafe:', err)
    }
  }

  private clearCaptureEscapeShortcut(): void {
    this._isCapturingNative = false
    if (!this._registeredEscapeShortcut) return
    this._registeredEscapeShortcut = false
    try {
      globalShortcut.unregister('Escape')
    } catch {}
  }

  public cancelCapture(): boolean {
    this.clearCaptureEscapeShortcut()
    if (!isOsx || !this._proc || !this._proc.stdin) return false
    try {
      this._proc.stdin.write(JSON.stringify({ action: 'cancel-capture' }) + '\n')
      return true
    } catch (err) {
      log.warn('[MacNativeHelper] Error sending cancel-capture action:', err)
      return false
    }
  }

  public startCapture(imagePath?: string): boolean {
    if (!isOsx) return false
    this.ensureRunning()
    if (!this._proc || !this._proc.stdin) return false
    try {
      this._isCapturingNative = true
      this.ensureCaptureEscapeShortcut()
      const { theme, lang } = this.getCurrentThemeAndLanguage()
      log.info(`[MacNativeHelper] Sending capture action to native helper (theme=${theme}, lang=${lang})`)
      const cmd = JSON.stringify({ action: 'capture', imagePath, theme, lang })
      this._proc.stdin.write(cmd + '\n')
      return true
    } catch (err) {
      this.clearCaptureEscapeShortcut()
      log.error('[MacNativeHelper] Error sending capture action:', err)
      return false
    }
  }

  private buildNativeClipboardPayload(action: 'clipboard' | 'clipboard-sync'): Record<string, unknown> {
    const { theme, lang } = this.getCurrentThemeAndLanguage()
    const clipboardService = getClipboardService()
    const config = clipboardService.getConfig()
    const history = config.enabled
      ? clipboardService.history.map((item: ClipboardItemRecord) => {
          // Omit large base64 thumbnail when imagePath exists on disk so stdin JSON stays fast
          if (item.imagePath && fs.existsSync(item.imagePath)) {
            const { imageDataUrl: _omit, ...rest } = item
            return rest
          }
          return item
        })
      : []

    return {
      action,
      theme,
      lang,
      clipboardConfig: config,
      history
    }
  }

  public syncClipboardState(): boolean {
    if (!isOsx || !this._isReady || !this._proc || !this._proc.stdin) return false
    try {
      const cmd = JSON.stringify(this.buildNativeClipboardPayload('clipboard-sync'))
      this._proc.stdin.write(cmd + '\n')
      return true
    } catch (err) {
      log.warn('[MacNativeHelper] Failed to sync clipboard state:', err)
      return false
    }
  }

  public async toggleClipboard(): Promise<boolean> {
    if (!isOsx) return false
    this.ensureRunning()
    if (!this._isReady) {
      this._pendingClipboardToggle = true
      return true
    }
    if (!this._proc || !this._proc.stdin) return false
    try {
      const clipboardService = getClipboardService()
      if (clipboardService.getConfig().enabled) {
        await clipboardService.checkClipboardNow()
      }
      const payload = this.buildNativeClipboardPayload('clipboard')
      log.info(
        `[MacNativeHelper] Sending clipboard action to native helper (theme=${payload.theme}, lang=${payload.lang}, enabled=${(payload.clipboardConfig as any)?.enabled})`
      )
      this._proc.stdin.write(JSON.stringify(payload) + '\n')
      return true
    } catch (err) {
      log.error('[MacNativeHelper] Error sending clipboard action:', err)
      return false
    }
  }

  public pin(payload: MacPinPayload): boolean {
    if (!isOsx) return false
    this.ensureRunning()
    const { theme, lang } = this.getCurrentThemeAndLanguage()
    const enrichedPayload: MacPinPayload = {
      theme,
      lang,
      ...payload
    }
    this._activePins.set(enrichedPayload.pinId, enrichedPayload)

    if (!this._isReady) {
      this._pendingPins.push(enrichedPayload)
      return true
    }

    return this.sendPin(enrichedPayload)
  }

  private sendPin(payload: MacPinPayload): boolean {
    if (!this._proc || !this._proc.stdin) return false
    try {
      const { theme, lang } = this.getCurrentThemeAndLanguage()
      const cmd = JSON.stringify({
        action: 'pin',
        theme: payload.theme || theme,
        lang: payload.lang || lang,
        ...payload
      })
      this._proc.stdin.write(cmd + '\n')
      return true
    } catch (err) {
      log.error('[MacNativeHelper] Error writing to native helper:', err)
      return false
    }
  }

  public closePin(pinId: string): void {
    if (!isOsx || !this._proc || !this._proc.stdin) return
    try {
      this._activePins.delete(pinId)
      const cmd = JSON.stringify({ action: 'close', pinId })
      this._proc.stdin.write(cmd + '\n')
    } catch {}
  }

  public closeAll(): void {
    if (!isOsx || !this._proc || !this._proc.stdin) return
    try {
      this._activePins.clear()
      const cmd = JSON.stringify({ action: 'close-all' })
      this._proc.stdin.write(cmd + '\n')
    } catch {}
  }

  public kill(): void {
    if (this._proc) {
      try {
        this._proc.kill()
      } catch {}
      this._proc = null
    }
  }
}

export const getMacNativeHelper = (): MacNativeHelper => MacNativeHelper.getInstance()
