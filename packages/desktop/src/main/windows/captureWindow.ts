import path from 'path'
import fs from 'fs'
import fsPromises from 'fs/promises'
import { exec } from 'child_process'
import util from 'util'
import {
  app,
  BrowserWindow,
  desktopCapturer,
  globalShortcut,
  screen,
  dialog,
  shell,
  systemPreferences
} from 'electron'
import log from 'electron-log'
import type { ScreenCaptureDisplayInfo } from '@shared/types/clipboard'
import { isOsx, isWindows } from '../config'

const execAsync = util.promisify(exec)

export class CaptureWindowManager {
  private _win: BrowserWindow | null = null
  private _currentPayload: ScreenCaptureDisplayInfo | null = null
  private _isCapturing = false
  private _isClosing = false
  private _isNativeMode = false
  private _wasEditorActive = false
  private _fallbackTimer: NodeJS.Timeout | null = null
  private _revealTimer: NodeJS.Timeout | null = null
  private _hasPromptedSystemPermission = false
  private _captureSeq = 0
  private _activeCaptureId = 0
  private _captureStartAt = 0
  private _isRendererReady = false

  private _bgraToRgbaInPlace(bgra: Buffer): Uint8Array {
    // NativeImage.toBitmap() returns a fresh Buffer in BGRA byte order.
    // On little-endian systems (Windows/Linux/macOS), swap B and R in-place via Uint32Array.
    if (bgra.byteOffset % 4 === 0 && bgra.byteLength % 4 === 0) {
      const u32 = new Uint32Array(bgra.buffer, bgra.byteOffset, bgra.byteLength >>> 2)
      for (let i = 0; i < u32.length; i++) {
        const p = u32[i]!
        u32[i] = (p & 0xff00ff00) | ((p & 0x00ff0000) >>> 16) | ((p & 0x000000ff) << 16)
      }
      return bgra
    }
    for (let i = 0; i < bgra.length; i += 4) {
      const b = bgra[i]!
      bgra[i] = bgra[i + 2]!
      bgra[i + 2] = b
    }
    return bgra
  }

  private _buildCaptureUrl(winId: number): string {
    const baseUrl =
      process.env.NODE_ENV === 'development'
        ? process.env['ELECTRON_RENDERER_URL']!
        : `file://${path.join(__dirname, '../renderer/index.html')}`

    const url = new URL(baseUrl)
    url.searchParams.set('wid', String(winId))
    url.searchParams.set('type', 'capture')
    try {
      url.searchParams.set('udp', app.getPath('userData'))
    } catch {}
    url.hash = '/capture'
    return url.toString()
  }

  private _createCaptureWindow(bounds: { x: number; y: number; width: number; height: number }): BrowserWindow {
    this._isRendererReady = false
    const win = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      type: isOsx ? 'panel' : undefined,
      useContentSize: false,
      frame: false,
      resizable: false,
      movable: false,
      thickFrame: false,
      minimizable: false,
      maximizable: false,
      closable: true,
      alwaysOnTop: false,
      skipTaskbar: true,
      enableLargerThanScreen: true,
      fullscreen: false,
      fullscreenable: false,
      transparent: false, // 实体不透明全屏窗口，杜绝任何透底与 DWM 混合导致的重影/双任务栏
      backgroundColor: '#000000',
      hasShadow: false,
      opacity: isWindows ? 0 : 1,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false
      }
    })

    if (isOsx) {
      win.setAlwaysOnTop(true, 'status', 1)
      win.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true
      })
    }

    win.webContents.once('did-finish-load', () => {
      this._isRendererReady = true
    })

    win.on('closed', () => {
      try {
        globalShortcut.unregister('Escape')
        globalShortcut.unregister('CommandOrControl+Escape')
      } catch {}
      if (this._win === win) {
        this._win = null
      }
      this._isRendererReady = false
      this._isCapturing = false
      this._isClosing = false
      this._currentPayload = null
    })

    void win.loadURL(this._buildCaptureUrl(win.id))
    return win
  }

  public prewarm(): void {
    if (isOsx) return
    if (this._win && !this._win.isDestroyed()) return
    try {
      const display = screen.getPrimaryDisplay()
      this._win = this._createCaptureWindow(display.bounds)
    } catch (err) {
      log.warn('[CaptureWindowManager] prewarm failed:', err)
    }
  }

  public destroyPrewarmedWindow(): void {
    if (this._fallbackTimer) {
      clearTimeout(this._fallbackTimer)
      this._fallbackTimer = null
    }
    if (this._revealTimer) {
      clearTimeout(this._revealTimer)
      this._revealTimer = null
    }
    this._currentPayload = null
    this._isCapturing = false
    this._isRendererReady = false
    if (this._win && !this._win.isDestroyed()) {
      try {
        this._win.destroy()
      } catch {}
      this._win = null
    }
  }

  public get currentPayload(): ScreenCaptureDisplayInfo | null {
    return this._currentPayload
  }

  public get isCapturing(): boolean {
    return this._isCapturing
  }

  public get isNativeMode(): boolean {
    return this._isNativeMode
  }

  public async startCapture(isNativeMode: boolean = false): Promise<void> {
    this._captureStartAt = Date.now()
    log.info(`[CaptureWindowManager] startCapture called! (isNativeMode=${isNativeMode})`)
    this._isClosing = false
    this._isCapturing = true
    this._isNativeMode = isNativeMode

    // Check whether MarkNotePro was the active window on this EXACT display when shortcut was triggered
    const activeWin = BrowserWindow.getFocusedWindow()
    const cursorPoint = screen.getCursorScreenPoint()
    const currentDisplay = screen.getDisplayNearestPoint(cursorPoint)
    const activeDisplay =
      activeWin && !activeWin.isDestroyed() ? screen.getDisplayMatching(activeWin.getBounds()) : null
    this._wasEditorActive = activeDisplay !== null && activeDisplay.id === currentDisplay.id

    if (this._fallbackTimer) {
      clearTimeout(this._fallbackTimer)
      this._fallbackTimer = null
    }
    if (this._revealTimer) {
      clearTimeout(this._revealTimer)
      this._revealTimer = null
    }

    if (this._win && !this._win.isDestroyed() && isOsx) {
      try {
        this._win.destroy()
      } catch {}
      this._win = null
    }

    try {
      const bounds = currentDisplay.bounds
      const scaleFactor = currentDisplay.scaleFactor || 1

      let dataUrl = ''
      let bitmap: { width: number; height: number; rgba: Uint8Array } | undefined
      let windowList: Array<{ x: number; y: number; w: number; h: number; owner?: string; title?: string }> = []

      if (isOsx) {
        const accessStatus = systemPreferences.getMediaAccessStatus('screen')
        log.info('[CaptureWindowManager] macOS screen mediaAccessStatus:', accessStatus)

        const tmpCapturePath = path.join('/tmp', `marknotepro_cap_${Date.now()}.png`)
        const staticDir = path.join(app.isPackaged ? process.resourcesPath : app.getAppPath(), 'static')
        const macScrollBin = path.join(staticDir, 'bin', 'mac-scroll')

        // Capture exact display bounds using -R to eliminate multi-screen mismatch and scaling distortion
        const capturePromise = execAsync(
          `/usr/sbin/screencapture -x -R ${bounds.x},${bounds.y},${bounds.width},${bounds.height} "${tmpCapturePath}"`
        )
          .then(async () => {
            if (fs.existsSync(tmpCapturePath)) {
              const buf = await fsPromises.readFile(tmpCapturePath)
              dataUrl = `data:image/png;base64,${buf.toString('base64')}`
              fsPromises.unlink(tmpCapturePath).catch(() => {})
            }
          })
          .catch((scErr) => log.warn('[CaptureWindowManager] screencapture CLI error:', scErr))

        const windowsPromise = fs.existsSync(macScrollBin)
          ? execAsync(`"${macScrollBin}" --list-windows`, { timeout: 1000 })
              .then(({ stdout }) => {
                if (stdout && stdout.trim().startsWith('[')) {
                  try {
                    windowList = JSON.parse(stdout.trim())
                  } catch (pErr) {
                    log.warn('[CaptureWindowManager] Failed to parse window list JSON:', pErr)
                  }
                }
              })
              .catch((wlErr) => log.warn('[CaptureWindowManager] list-windows error:', wlErr))
          : Promise.resolve()

        await Promise.all([capturePromise, windowsPromise])
      }

      if (!dataUrl && !bitmap) {
        try {
          const tSourcesStart = Date.now()
          const reqW = Math.max(1, Math.round(bounds.width * scaleFactor))
          const reqH = Math.max(1, Math.round(bounds.height * scaleFactor))
          const sources = await desktopCapturer.getSources({
            types: ['screen'],
            thumbnailSize: {
              width: reqW,
              height: reqH
            }
          })
          const tSourcesDone = Date.now()

          const dispIdStr = String(currentDisplay.id)
          let targetSource = sources.find(
            (s) =>
              s.display_id === dispIdStr ||
              s.id === `screen:${dispIdStr}` ||
              s.id.startsWith(`screen:${dispIdStr}:`)
          )
          if (!targetSource) {
            const allDisplays = screen.getAllDisplays()
            const dispIndex = allDisplays.findIndex((d) => d.id === currentDisplay.id)
            if (dispIndex >= 0 && sources[dispIndex]) {
              targetSource = sources[dispIndex]
            }
          }
          if (!targetSource && sources.length > 0) {
            targetSource = sources[0]
          }

          if (targetSource) {
            const imgSize = targetSource.thumbnail.getSize()
            const rawBgra = targetSource.thumbnail.toBitmap()
            if (imgSize.width > 0 && imgSize.height > 0 && rawBgra.length === imgSize.width * imgSize.height * 4) {
              bitmap = {
                width: imgSize.width,
                height: imgSize.height,
                rgba: this._bgraToRgbaInPlace(rawBgra)
              }
            } else {
              dataUrl = targetSource.thumbnail.toDataURL()
            }
          }
          log.info(
            `[CaptureWindowManager] desktopCapturer timing: getSources=${tSourcesDone - tSourcesStart}ms, bitmap=${Date.now() - tSourcesDone}ms`
          )
        } catch (dcErr) {
          log.warn('[CaptureWindowManager] desktopCapturer getSources error:', dcErr)
        }
      }

      if (!dataUrl && !bitmap) {
        this._isCapturing = false
        const accessStatus = isOsx ? systemPreferences.getMediaAccessStatus('screen') : 'unknown'
        log.error('[CaptureWindowManager] Both screencapture and desktopCapturer failed. accessStatus:', accessStatus)

        if (isOsx) {
          // On macOS, desktopCapturer.getSources() triggers macOS's native system permission prompt:
          // '"MarkNotePro" wants to record this computer\'s screen and audio. [Open System Settings] [Deny]'
          // On the first attempt, do NOT show a redundant blocking modal dialog that collides with the system prompt!
          if (!this._hasPromptedSystemPermission) {
            this._hasPromptedSystemPermission = true
            log.info('[CaptureWindowManager] First macOS permission attempt: letting system prompt handle user interaction.')
            return
          }
        }

        // Only prompt modal warning if permission was explicitly denied or not available
        if (accessStatus === 'denied' || !isOsx) {
          const res = await dialog.showMessageBox({
            type: 'warning',
            title: 'MarkNotePro 截图权限提示',
            message: '未获得系统屏幕录制权限，无法截取屏幕。',
            detail:
              'MarkNotePro 需要屏幕录制权限以捕获屏幕画面：\n\n' +
              '1. 请前往「系统设置 -> 隐私与安全 -> 屏幕与系统音频录制」；\n' +
              '2. 开启 MarkNotePro 的访问开关；\n' +
              '3. ⚠️ 重要：macOS 机制要求开启后必须完全退出并重新启动 MarkNotePro 才能生效。',
            buttons: ['打开系统设置', '稍后再说'],
            defaultId: 0,
            cancelId: 1
          })
          if (res.response === 0) {
            shell.openExternal(
              'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
            )
          }
        }
        this.close()
        return
      }

      const captureId = ++this._captureSeq
      this._activeCaptureId = captureId

      if (!this._win || this._win.isDestroyed()) {
        this._win = this._createCaptureWindow(bounds)
      } else {
        try {
          if (isWindows) {
            this._win.setOpacity(0)
          }
          if (this._win.isVisible()) {
            this._win.hide()
          }
          const curBounds = this._win.getBounds()
          if (
            curBounds.x !== bounds.x ||
            curBounds.y !== bounds.y ||
            curBounds.width !== bounds.width ||
            curBounds.height !== bounds.height
          ) {
            this._win.setBounds({
              x: bounds.x,
              y: bounds.y,
              width: bounds.width,
              height: bounds.height
            })
          }
        } catch {}
      }

      try {
        globalShortcut.register('Escape', () => {
          log.info('[CaptureWindowManager] Global Emergency Escape triggered')
          this.close()
        })
        globalShortcut.register('CommandOrControl+Escape', () => {
          log.info('[CaptureWindowManager] Global Emergency Cmd+Escape triggered')
          this.close()
        })
      } catch (gErr) {
        log.warn('[CaptureWindowManager] Failed to register global emergency shortcuts:', gErr)
      }

      const payload: ScreenCaptureDisplayInfo = {
        captureId,
        id: currentDisplay.id,
        bounds,
        workArea: currentDisplay.workArea,
        windows: windowList,
        scaleFactor,
        dataUrl,
        bitmap
      }
      this._currentPayload = payload

      const dispatchPayload = (): void => {
        if (!this._win || this._win.isDestroyed() || this._activeCaptureId !== captureId) return
        this._win.webContents.send('mt::capture-data-ready', payload)

        // Short safety fallback in case renderer signal fails (avoid 2.5s stalls on Windows/Linux).
        this._fallbackTimer = setTimeout(() => {
          this.showCaptureWindow(captureId)
        }, 350)
      }

      if (this._isRendererReady && !this._win.webContents.isLoadingMainFrame()) {
        dispatchPayload()
      } else {
        this._win.webContents.once('did-finish-load', () => {
          this._isRendererReady = true
          dispatchPayload()
        })
      }
    } catch (err) {
      try {
        globalShortcut.unregister('Escape')
        globalShortcut.unregister('CommandOrControl+Escape')
      } catch {}
      console.error('[CaptureWindowManager] Failed to capture screen:', err)
      log.error('[CaptureWindowManager] Failed to capture screen:', err)
      this.close()
    }
  }

  public showCaptureWindow(captureId?: number): void {
    const resolvedCaptureId = typeof captureId === 'number' ? captureId : this._activeCaptureId
    if (typeof captureId === 'number' && captureId !== this._activeCaptureId) {
      return
    }
    if (this._fallbackTimer) {
      clearTimeout(this._fallbackTimer)
      this._fallbackTimer = null
    }
    if (!this._win || this._win.isDestroyed() || !this._isCapturing) return

    // Apply bounds and window levels onto target display
    try {
      if (this._currentPayload?.bounds) {
        const curBounds = this._win.getBounds()
        const target = this._currentPayload.bounds
        if (
          curBounds.x !== target.x ||
          curBounds.y !== target.y ||
          curBounds.width !== target.width ||
          curBounds.height !== target.height
        ) {
          this._win.setBounds({
            x: target.x,
            y: target.y,
            width: target.width,
            height: target.height
          })
        }
      }

      if (isOsx) {
        if (this._win.isVisible()) return
        // macOS: Use 'status' (level 25) with relativeLevel 1 (level 26) to cover Menu Bar (24) and Dock (20),
        // while strictly staying BELOW IME candidate pop-up windows (level 101) so candidates are visible!
        this._win.setAlwaysOnTop(true, 'status', 1)
        this._win.setVisibleOnAllWorkspaces(true, {
          visibleOnFullScreen: true,
          skipTransformProcessType: true
        })
        // Crucial: showInactive() displays the overlay on the current Space (including full-screen spaces)
        // WITHOUT activating the app, preventing macOS WindowServer from switching to Desktop 1!
        this._win.showInactive()
        this._win.focus()
        this._win.webContents?.focus()
      } else if (isWindows) {
        if (!this._win.isVisible()) {
          // Keep opacity=0 while activating the HWND so Chromium compositor commits a live frame
          // immediately (~16-32ms) without stalling hidden rAF or flashing a black frame.
          this._win.setOpacity(0)
          this._win.setAlwaysOnTop(true, 'screen-saver')
          this._win.setVisibleOnAllWorkspaces(true)
          this._win.showInactive()
        }
        if (this._revealTimer) {
          clearTimeout(this._revealTimer)
          this._revealTimer = null
        }
        this._win.webContents.send('mt::capture-request-reveal', resolvedCaptureId)
        this._revealTimer = setTimeout(() => {
          this.revealCaptureWindow(resolvedCaptureId)
        }, 60)
      } else {
        // Linux:
        if (!this._win.isVisible()) {
          this._win.setAlwaysOnTop(true, 'screen-saver')
          this._win.setVisibleOnAllWorkspaces(true)
          this._win.show()
        }
        this._win.focus()
        this._win.webContents?.focus()
        log.info(`[CaptureWindowManager] shown(${resolvedCaptureId}) at +${Date.now() - this._captureStartAt}ms`)
      }
    } catch (e) {
      log.warn('[CaptureWindowManager] setAlwaysOnTop error:', e)
    }
  }

  public revealCaptureWindow(captureId?: number): void {
    if (typeof captureId === 'number' && captureId !== this._activeCaptureId) {
      return
    }
    if (this._revealTimer) {
      clearTimeout(this._revealTimer)
      this._revealTimer = null
    }
    if (!this._win || this._win.isDestroyed() || !this._isCapturing) return
    try {
      if (isWindows) {
        this._win.setOpacity(1)
      }
      this._win.focus()
      this._win.webContents?.focus()
      log.info(`[CaptureWindowManager] revealed(${this._activeCaptureId}) at +${Date.now() - this._captureStartAt}ms`)
    } catch (e) {
      log.warn('[CaptureWindowManager] revealCaptureWindow error:', e)
    }
  }

  public setTextEditingMode(active: boolean): void {
    if (!this._win || this._win.isDestroyed()) return

    if (active) {
      log.info('[CaptureWindowManager] Entering text editing mode: adjusting window level and focusing for IME')
      // 1. Temporarily unregister global Escape so typing/cancelling Pinyin candidates won't abort the screenshot
      try {
        globalShortcut.unregister('Escape')
        globalShortcut.unregister('CommandOrControl+Escape')
      } catch {}

      // 2. Adjust window level to 'floating' (3) so all IME candidate popups (101) stay reliably on top
      try {
        this._win.setAlwaysOnTop(true, 'floating')
      } catch (e) {
        log.warn('[CaptureWindowManager] setAlwaysOnTop floating error:', e)
      }

      this._win.focus()
      this._win.webContents?.focus()
    } else {
      log.info('[CaptureWindowManager] Exiting text editing mode: restoring window level and shortcuts')
      try {
        globalShortcut.register('Escape', () => {
          this.close()
        })
        globalShortcut.register('CommandOrControl+Escape', () => {
          this.close()
        })
      } catch {}

      try {
        this._win.setAlwaysOnTop(true, isOsx ? 'status' : 'screen-saver', isOsx ? 1 : 0)
        if (isOsx) {
          this._win.setVisibleOnAllWorkspaces(true, {
            visibleOnFullScreen: true,
            skipTransformProcessType: true
          })
        }
      } catch {}
    }
  }

  public close(): void {
    if (this._isClosing) return
    this._isClosing = true
    this._isCapturing = false

    try {
      if (this._fallbackTimer) {
        clearTimeout(this._fallbackTimer)
        this._fallbackTimer = null
      }
      if (this._revealTimer) {
        clearTimeout(this._revealTimer)
        this._revealTimer = null
      }

      try {
        globalShortcut.unregister('Escape')
        globalShortcut.unregister('CommandOrControl+Escape')
      } catch {}

      this._wasEditorActive = false

      if (this._win && !this._win.isDestroyed()) {
        if (isOsx) {
          try {
            this._win.setVisibleOnAllWorkspaces(false)
          } catch {}
          this._win.destroy()
          this._win = null
        } else {
          // Keep non-macOS capture window prewarmed and hidden for instant zero-lag re-entry
          if (isWindows) {
            try {
              this._win.setOpacity(0)
            } catch {}
          }
          try {
            this._win.setAlwaysOnTop(false)
          } catch {}
          try {
            this._win.setVisibleOnAllWorkspaces(false)
          } catch {}
          try {
            if (this._win.isVisible()) {
              this._win.hide()
            }
          } catch {}
          try {
            this._win.webContents.send('mt::capture-reset')
          } catch {}
        }
      }
    } catch (e) {
      log.error('[CaptureWindowManager] Error closing window:', e)
    } finally {
      // Completely release the large screenshot image data from memory
      this._currentPayload = null
      this._isClosing = false
      this._isCapturing = false
    }
  }

  public get win(): BrowserWindow | null {
    return this._win
  }
}

let captureManagerInstance: CaptureWindowManager | null = null

export const getCaptureWindowManager = (): CaptureWindowManager => {
  if (!captureManagerInstance) {
    captureManagerInstance = new CaptureWindowManager()
  }
  return captureManagerInstance
}
