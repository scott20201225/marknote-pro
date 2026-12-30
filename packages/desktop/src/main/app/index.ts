import path from 'path'
import fs from 'fs'
import fsPromises from 'fs/promises'
import { exec } from 'child_process'
import dayjs from 'dayjs'
import log from 'electron-log'
import { app, BrowserWindow, clipboard, dialog, nativeTheme, shell, ipcMain } from 'electron'
import type { BrowserWindowConstructorOptions } from 'electron'
import { isChildOfDirectory } from 'common/filesystem/paths'
import { DEFAULT_LANGUAGE, isLanguageSupported } from 'common/i18n'
import { normalizeAppTheme } from 'common/theme'
import type { IUserPreferences } from '@shared/types/preferences'
import { isLinux, isOsx, isWindows } from '../config'
import { getCaptureWindowManager } from '../windows/captureWindow'
import parseArgs from '../cli/parser'
import { normalizeAndResolvePath } from '../filesystem'
import { createFastNoteFile } from '../filesystem/fastNote'
import { normalizeIpcPath } from '../ipc/fs'
import { normalizeMarkdownPath } from '../filesystem/markdown'
import { registerKeyboardListeners } from '../keyboard'
import { registerGlobalShortcuts } from '../keyboard/globalShortcuts'
import { getPinWindowManager } from '../windows/pinWindow'
import { isTopOverlayWindow } from '../windows/topNoticeOverlay'
import { selectTheme } from '../menu/actions/theme'
import { dockMenu } from '../menu/templates'
import registerSpellcheckerListeners from '../spellchecker'
import { watchers } from '../utils/imagePathAutoComplement'
import { onInternalChannel } from '../utils/internalIpc'
import { WindowLifecycle, WindowType } from '../windows/base'
import EditorWindow from '../windows/editor'
import SettingWindow from '../windows/setting'
import { isDrawioFile, openDrawioFile } from '../drawio'
import { isMindMapFile, openMindMapFile } from '../mindmap'
import { isKdbxFile, openKdbxFile } from '../kdbx'
import { isPdfFile } from '../pdf'
import { zoomIn, zoomOut } from '../windows/utils'
import { setLanguage, t } from '../i18n'
import {
  pickOsLocaleKey,
  SIDEBAR_TRASH_FALLBACK_MESSAGE_KEYS,
  SIDEBAR_TRASH_FALLBACK_TITLE_KEYS
} from '../../shared/platformTerms'
import { getClipboardService } from '../clipboard'
import { withSuspendedWatchersForPath } from '../filesystem/watcher'
import { getNativeThemeSource, isDarkApplicationTheme } from './nativeTheme'
import type Accessor from './accessor'
import type WindowManager from './windowManager'
import { recordRecentWorkspace } from '../workspaceMigration'

interface CliArgs {
  _: string[]
  [flag: string]: unknown
}

interface PathInfo {
  isDir: boolean
  path: string
}

interface BufferStoreInfo {
  id: string
  filePath: string | null
}

interface BufferedEditorState {
  tabs: Array<{ id?: string; [key: string]: unknown }>
  currentFileId?: string | null
  currentFile?: { id?: string } | null
  restoreWarnings?: unknown[]
  project?: unknown
  layout?: unknown
  [key: string]: unknown
}

const normalizeOpenPath = (pathname: string): PathInfo | null => {
  const markdownPath = normalizeMarkdownPath(pathname)
  if (markdownPath) return markdownPath as PathInfo
  if (isDrawioFile(pathname) && fs.existsSync(pathname)) {
    const resolved = normalizeAndResolvePath(pathname)
    return resolved ? { isDir: false, path: resolved } : null
  }
  if (isMindMapFile(pathname) && fs.existsSync(pathname)) {
    const resolved = normalizeAndResolvePath(pathname)
    return resolved ? { isDir: false, path: resolved } : null
  }
  if (isKdbxFile(pathname) && fs.existsSync(pathname)) {
    const resolved = normalizeAndResolvePath(pathname)
    return resolved ? { isDir: false, path: resolved } : null
  }
  if (isPdfFile(pathname) && fs.existsSync(pathname)) {
    const resolved = normalizeAndResolvePath(pathname)
    return resolved ? { isDir: false, path: resolved } : null
  }
  return null
}

class App {
  private _accessor: Accessor
  private _args: CliArgs
  private _openFilesCache: PathInfo[]
  private _openFilesTimer: ReturnType<typeof setTimeout> | null
  private _windowManager: WindowManager
  private _themeListenerRegistered: boolean

  /**
   * @param accessor The application accessor for application instances.
   * @param args Parsed application arguments.
   */
  constructor(accessor: Accessor, args: Partial<CliArgs>) {
    this._accessor = accessor
    this._args = (args as CliArgs) || ({ _: [] } as CliArgs)
    this._openFilesCache = []
    this._openFilesTimer = null
    this._windowManager = this._accessor.windowManager
    // this.launchScreenshotWin = null // The window which call the screenshot.
    // this.shortcutCapture = null

    // Initialize main process language
    this._initializeLanguage()
    this._listenForIpcMain()
    // Initialize theme listener
    this._themeListenerRegistered = false
  }

  /**
   * The entry point into the application.
   */
  init(): void {
    // Enable these features to use `backdrop-filter` css rules!
    if (isOsx) {
      app.commandLine.appendSwitch('enable-experimental-web-platform-features', 'true')
    }

    app.on('second-instance', (_event, argv, workingDirectory) => {
      const { _openFilesCache, _windowManager } = this
      const args = parseArgs(argv.slice(1)) as CliArgs

      const buf: PathInfo[] = []
      for (const pathname of args._) {
        // Ignore all unknown flags
        if (pathname.startsWith('--')) {
          continue
        }

        const info = normalizeOpenPath(path.resolve(workingDirectory, pathname))
        if (info) {
          buf.push(info as PathInfo)
        }
      }

      if (args['--new-window']) {
        this._openPathList(buf, true)
        return
      }

      _openFilesCache.push(...buf)
      if (_openFilesCache.length) {
        this._openFilesToOpen()
      } else {
        const activeWindow = _windowManager.getActiveWindow()
        if (activeWindow) {
          activeWindow.bringToFront()
        }
      }
    })

    app.on('open-file', this.openFile) // macOS only

    app.on('ready', this.ready)

    app.on('window-all-closed', () => {
      try {
        const capManager = getCaptureWindowManager()
        if (!capManager.isCapturing) {
          capManager.destroyPrewarmedWindow()
        }
      } catch {}
      // Guard 4: Never quit if any BrowserWindow is still alive in Electron
      try {
        const liveWins = BrowserWindow.getAllWindows().filter(
          (w) => !w.isDestroyed() && !isTopOverlayWindow(w)
        )
        if (liveWins.length > 0) {
          return
        }
      } catch {}

      // Close all the image path watcher
      for (const watcher of watchers.values()) {
        watcher.close()
      }
      this._windowManager.closeWatcher()
      if (!isOsx) {
        app.quit()
      }
    })

    app.on('before-quit', () => {
      try {
        getCaptureWindowManager().destroyPrewarmedWindow()
      } catch {}
    })

    app.on('activate', () => {
      // macOS only
      // On OS X it's common to re-create a window in the app when the
      // dock icon is clicked and there are no other windows open.
      if (this._windowManager.windowCount === 0) {
        this.ready()
      }
    })

    // Prevent to load webview and opening links or new windows via HTML/JS.
    app.on('web-contents-created', (_event, contents) => {
      contents.on('will-attach-webview', (event) => {
        event.preventDefault()
      })
      contents.on('will-navigate', (event) => {
        event.preventDefault()
      })
      contents.setWindowOpenHandler(() => {
        return { action: 'deny' }
      })
    })
  }

  /**
   * Initialize main process language from preferences
   */
  private async _initializeLanguage(): Promise<void> {
    try {
      let currentLanguage = this._accessor.preferences.getItem<string>('language')

      if (!currentLanguage || !isLanguageSupported(currentLanguage)) {
        currentLanguage = DEFAULT_LANGUAGE
        this._accessor.preferences.setItem('language', currentLanguage)
        log.info(`Language defaulted to: ${currentLanguage}`)
      }

      setLanguage(currentLanguage)
      log.info(`Main process language initialized to: ${currentLanguage}`)
    } catch (error) {
      log.error('Failed to initialize main process language:', error)
      setLanguage(DEFAULT_LANGUAGE)
    }
  }

  async getScreenshotFileName(): Promise<string> {
    const screenshotFolderPath = (await this._accessor.dataCenter.getItem(
      'screenshotFolderPath'
    )) as string
    const fileName = `${dayjs().format('YYYY-MM-DD-HH-mm-ss')}-screenshot.png`
    return path.join(screenshotFolderPath, fileName)
  }

  ready = (): void => {
    const { _args: args, _openFilesCache } = this
    const { preferences, editorBufferStore } = this._accessor

    const rawPreferences = preferences.getAll()
    const startUpAction = rawPreferences.startUpAction
    const defaultDirectoryToOpen = rawPreferences.defaultDirectoryToOpen
    const lastOpenedFolder = preferences.getItem<string>('lastOpenedFolder')
    if (defaultDirectoryToOpen) {
      void recordRecentWorkspace(defaultDirectoryToOpen)
    }
    if (lastOpenedFolder) {
      void recordRecentWorkspace(lastOpenedFolder)
    }
    const theme = normalizeAppTheme(rawPreferences.theme)
    const language = rawPreferences.language
    const followSystemTheme = preferences.getItem<boolean>('followSystemTheme')
    const lightModeTheme = normalizeAppTheme(preferences.getItem<string>('lightModeTheme'), 'light')
    const darkModeTheme = normalizeAppTheme(preferences.getItem<string>('darkModeTheme'), 'dark')

    if (language) {
      setLanguage(language)
    }

    // Initialize clipboard service with user preferences (defaults to disabled + clears legacy records/screenshots on startup)
    void getClipboardService().initializeWithPreferences(preferences)

    if (!isOsx) {
      setTimeout(() => {
        try {
          getCaptureWindowManager().prewarm()
        } catch {}
      }, 5000)
    }

    if (args._.length) {
      for (const pathname of args._) {
        // Ignore all unknown flags
        if (pathname.startsWith('--')) {
          continue
        }

        const info = normalizeOpenPath(pathname)
        if (info) {
          _openFilesCache.push(info as PathInfo)
        }
      }
    }

    const hasExplicitFolderInCache = _openFilesCache.some((item) => item.isDir)

    if (startUpAction === 'folder' && defaultDirectoryToOpen && !hasExplicitFolderInCache) {
      const info = normalizeOpenPath(defaultDirectoryToOpen)
      if (info && info.isDir) {
        _openFilesCache.unshift(info as PathInfo)
      }
    } else if (
      (startUpAction === 'openLastFolder' || startUpAction === 'restoreAll' || !startUpAction) &&
      lastOpenedFolder &&
      !hasExplicitFolderInCache
    ) {
      const info = normalizeOpenPath(lastOpenedFolder)
      if (info && info.isDir) {
        _openFilesCache.unshift(info as PathInfo)
      }
    }

    nativeTheme.themeSource = getNativeThemeSource({ followSystemTheme, theme })

    // Apply theme at startup if "Follow system theme" is enabled
    const isDarkTheme = isDarkApplicationTheme(theme)
    const systemIsDark = nativeTheme.shouldUseDarkColors

    if (followSystemTheme && isDarkTheme !== systemIsDark) {
      const newTheme = systemIsDark ? darkModeTheme : lightModeTheme
      log.info(
        `Following system theme at startup: ${newTheme} (system ${systemIsDark ? 'dark' : 'light'})`
      )
      selectTheme(newTheme)
    }

    onInternalChannel('broadcast-preferences-changed', (change: Partial<IUserPreferences>) => {
      const nextPreferences = {
        ...preferences.getAll(),
        ...change
      }
      nativeTheme.themeSource = getNativeThemeSource(nextPreferences)

      // When followSystemTheme is enabled, immediately switch to match system
      if (change.followSystemTheme === true) {
        const systemIsDark = nativeTheme.shouldUseDarkColors
        const lightModeTheme = normalizeAppTheme(
          preferences.getItem<string>('lightModeTheme'),
          'light'
        )
        const darkModeTheme = normalizeAppTheme(
          preferences.getItem<string>('darkModeTheme'),
          'dark'
        )
        const newTheme = systemIsDark ? darkModeTheme : lightModeTheme

        log.info(
          `followSystemTheme enabled, switching to: ${newTheme} (system ${systemIsDark ? 'dark' : 'light'})`
        )
        selectTheme(newTheme)
        preferences.setItem('theme', newTheme)
      }
      // When light/dark mode theme preferences change, apply immediately if following system
      if (
        preferences.getItem<boolean>('followSystemTheme') &&
        (change.lightModeTheme || change.darkModeTheme)
      ) {
        const systemIsDark = nativeTheme.shouldUseDarkColors

        // Get current values, but prefer the NEW values from the change event
        let lightModeTheme = normalizeAppTheme(
          preferences.getItem<string>('lightModeTheme'),
          'light'
        )
        let darkModeTheme = normalizeAppTheme(preferences.getItem<string>('darkModeTheme'), 'dark')

        // If these preferences were just changed, use the new values from the change object
        if (change.lightModeTheme !== undefined) {
          lightModeTheme = normalizeAppTheme(change.lightModeTheme, 'light')
        }
        if (change.darkModeTheme !== undefined) {
          darkModeTheme = normalizeAppTheme(change.darkModeTheme, 'dark')
        }

        const newTheme = systemIsDark ? darkModeTheme : lightModeTheme

        log.info(`Theme preference changed, applying: ${newTheme}`)
        selectTheme(newTheme)
        preferences.setItem('theme', newTheme)
      }
    })

    // Listen for system theme changes and auto-switch if enabled
    if (!this._themeListenerRegistered) {
      nativeTheme.on('updated', () => {
        const followSystemTheme = preferences.getItem<boolean>('followSystemTheme')
        const lightModeTheme = normalizeAppTheme(
          preferences.getItem<string>('lightModeTheme'),
          'light'
        )
        const darkModeTheme = normalizeAppTheme(
          preferences.getItem<string>('darkModeTheme'),
          'dark'
        )

        if (followSystemTheme) {
          const systemIsDark = nativeTheme.shouldUseDarkColors
          const newTheme = systemIsDark ? darkModeTheme : lightModeTheme
          const currentTheme = preferences.getItem<string>('theme')

          // Only switch if the theme actually needs to change
          if (newTheme !== currentTheme) {
            log.info(
              `System theme changed, switching to: ${newTheme} (system ${systemIsDark ? 'dark' : 'light'})`
            )
            selectTheme(newTheme)
            preferences.setItem('theme', newTheme)
          }
        }
      })
      this._themeListenerRegistered = true
    }

    if (isOsx) {
      app.dock?.setMenu(dockMenu)
    } else if (isWindows) {
      app.setJumpList([
        {
          type: 'recent'
        },
        {
          type: 'tasks',
          items: [
            {
              type: 'task',
              title: 'New Window',
              description: 'Opens a new window',
              program: process.execPath,
              args: '--new-window',
              iconPath: process.execPath,
              iconIndex: 0
            }
          ]
        }
      ])
    }

    const createWindow = (): void => {
      if (_openFilesCache.length) {
        this._openFilesToOpen()
      } else {
        const defaultRootDir = this._getDefaultRootDirectory()
        this._createEditorWindow(defaultRootDir)
      }
    }

    if (isLinux) {
      let windowCreated = false

      const createWindowOnce = (): void => {
        if (windowCreated) return
        windowCreated = true
        createWindow()
      }

      // Wait for theme to settle (Linux-specific issue?)
      nativeTheme.once('updated', createWindowOnce)
      // Fallback timeout in case 'updated' never fires (no theme change)
      setTimeout(createWindowOnce, 150)
    } else {
      // Create immediately on Windows/macOS
      createWindow()
    }

    try {
      registerGlobalShortcuts({
        onFastNote: () => {
          void this._triggerFastNote()
        }
      })
    } catch (err) {
      log.error('[App] Failed to register global shortcuts:', err)
    }

    // this.shortcutCapture = new ShortcutCapture()
    // if (process.env.NODE_ENV === 'development') {
    //   this.shortcutCapture.dirname = path.resolve(path.join(__dirname, '../../../node_modules/shortcut-capture'))
    // }
    // this.shortcutCapture.on('capture', async ({ dataURL }) => {
    //   const { screenshotFileName } = this
    //   const image = nativeImage.createFromDataURL(dataURL)
    //   const bufferImage = image.toPNG()

    //   if (this.launchScreenshotWin) {
    //     this.launchScreenshotWin.webContents.send('mt::screenshot-captured')
    //     this.launchScreenshotWin = null
    //   }

    //   try {
    //     // write screenshot image into screenshot folder.
    //     await fse.writeFile(screenshotFileName, bufferImage)
    //   } catch (err) {
    //     log.error(err)
    //   }
    // })
  }

  openFile = (event: Electron.Event, pathname: string): void => {
    event.preventDefault()
    const info = normalizeOpenPath(pathname)
    if (info) {
      this._openFilesCache.push(info as PathInfo)

      if (app.isReady()) {
        // It might come more files
        if (this._openFilesTimer) {
          clearTimeout(this._openFilesTimer)
        }
        this._openFilesTimer = setTimeout(() => {
          this._openFilesTimer = null
          this._openFilesToOpen()
        }, 100)
      }
    }
  }

  // --- private --------------------------------

  /**
   * Creates a new editor window.
   */
  private _createEditorWindow(
    rootDirectory: string | null = null,
    fileList: string[] = [],
    markdownList: string[] = [],
    options: Partial<BrowserWindowConstructorOptions> = {},
    bufferStoreInfo: { id: string; filePath: string | null } | null = null
  ): EditorWindow {
    const editor = new EditorWindow(this._accessor)
    if (rootDirectory) {
      this._accessor.preferences.setItems({ lastOpenedFolder: rootDirectory })
    }
    editor.createWindow(rootDirectory, fileList, markdownList, options, bufferStoreInfo)
    this._windowManager.add(editor)
    if (this._windowManager.windowCount === 1) {
      this._accessor.menu.setActiveWindow(editor.id!)
    }
    return editor
  }

  /**
   * Create a date-sequenced FastNote markdown file and open it in the editor window.
   */
  private async _triggerFastNote(targetEditor?: EditorWindow | null): Promise<void> {
    const existingEditor =
      targetEditor ??
      (this._windowManager.getActiveEditor() as EditorWindow | undefined) ??
      (this._windowManager.getWindowsByType(WindowType.EDITOR)[0]?.win as
        | EditorWindow
        | undefined)

    const defaultRoot = existingEditor ? null : this._getDefaultRootDirectory()
    const editor = existingEditor ?? this._createEditorWindow(defaultRoot)
    const workspaceRoot = existingEditor ? existingEditor.openedRootDirectory : defaultRoot

    try {
      const created = await createFastNoteFile({
        workspaceRoot,
        fallbackDocumentsDir: app.getPath('documents')
      })

      editor.bringToFront()
      editor.openTab(created.filePath, {}, true)

      const notifyCreated = (): void => {
        if (editor.browserWindow && !editor.browserWindow.isDestroyed()) {
          editor.browserWindow.webContents.send('mt::fast-note-created', {
            filePath: created.filePath,
            targetDir: created.targetDir,
            workspaceRoot: created.usedWorkspace && workspaceRoot ? workspaceRoot : '',
            birthTime: created.birthTime,
            mtimeMs: created.mtimeMs
          })
        }
      }
      if (editor.lifecycle === WindowLifecycle.READY) {
        notifyCreated()
      } else {
        editor.once('window-ready', notifyCreated)
      }
    } catch (err) {
      log.error('[FastNote] Failed to create fast note:', err)
      if (editor.browserWindow && !editor.browserWindow.isDestroyed()) {
        editor.browserWindow.webContents.send('mt::show-notification', {
          title: t('sideBar.icons.fastNote'),
          type: 'error',
          message: err instanceof Error ? err.message : String(err)
        })
      }
    }
  }

  /**
   * Create a new setting window.
   */
  private _createSettingWindow(category?: string | null): void {
    const setting = new SettingWindow(this._accessor)
    setting.createWindow(category ?? null)
    this._windowManager.add(setting)
    if (this._windowManager.windowCount === 1) {
      this._accessor.menu.setActiveWindow(setting.id!)
    }
  }

  private _openFilesToOpen(): void {
    this._openPathList(this._openFilesCache, false)
  }

  private _mergeBufferStoresForSingleWindow(
    bufferStoreList: BufferStoreInfo[]
  ): BufferStoreInfo | null {
    if (!bufferStoreList.length) return null
    if (bufferStoreList.length === 1) return bufferStoreList[0]

    const { editorBufferStore } = this._accessor
    const target = bufferStoreList[0]
    if (!target.filePath) return null

    const mergedState: BufferedEditorState = {
      tabs: [],
      currentFileId: null,
      restoreWarnings: []
    }
    const seenTabIds = new Set<string>()

    for (const bufferStoreInfo of bufferStoreList) {
      if (!bufferStoreInfo.filePath) continue

      try {
        const state = editorBufferStore.readBufferStoreFile(
          bufferStoreInfo.filePath
        ) as BufferedEditorState

        if (!mergedState.project && state.project) mergedState.project = state.project
        if (!mergedState.layout && state.layout) mergedState.layout = state.layout

        for (const tab of state.tabs) {
          const tabId = typeof tab.id === 'string' ? tab.id : ''
          if (tabId && seenTabIds.has(tabId)) continue
          if (tabId) seenTabIds.add(tabId)
          mergedState.tabs.push(tab)
        }

        if (!mergedState.currentFileId) {
          const currentFileId = state.currentFileId ?? state.currentFile?.id ?? null
          if (currentFileId && state.tabs.some((tab) => tab.id === currentFileId)) {
            mergedState.currentFileId = currentFileId
          }
        }

        if (Array.isArray(state.restoreWarnings)) {
          mergedState.restoreWarnings!.push(...state.restoreWarnings)
        }
      } catch (error) {
        log.error(`Failed to merge editor buffer store ${bufferStoreInfo.id}:`, error)
      }
    }

    if (mergedState.tabs.length === 0) {
      return null
    }

    if (!mergedState.currentFileId) {
      mergedState.currentFileId =
        typeof mergedState.tabs[0]?.id === 'string' ? mergedState.tabs[0].id : null
    }

    editorBufferStore.writeBufferStoreFile(target.filePath, mergedState)

    const bufferStores = editorBufferStore.getAll()
    for (const bufferStoreInfo of bufferStoreList.slice(1)) {
      if (!bufferStoreInfo.filePath) continue
      try {
        fs.unlinkSync(bufferStoreInfo.filePath)
        delete bufferStores[bufferStoreInfo.id]
      } catch (error) {
        log.warn(`Failed to delete merged editor buffer store ${bufferStoreInfo.id}:`, error)
      }
    }

    return target
  }

  /**
   * Return the default workspace root directory configured in preferences, if any.
   */
  private _getDefaultRootDirectory(): string | null {
    const { preferences } = this._accessor
    const rawPreferences = preferences.getAll()
    const { startUpAction, defaultDirectoryToOpen, lastOpenedFolder } = rawPreferences
    if (
      startUpAction === 'folder' &&
      defaultDirectoryToOpen &&
      fs.existsSync(defaultDirectoryToOpen)
    ) {
      return defaultDirectoryToOpen
    }
    if (
      (startUpAction === 'openLastFolder' || startUpAction === 'restoreAll' || !startUpAction) &&
      lastOpenedFolder &&
      fs.existsSync(lastOpenedFolder)
    ) {
      return lastOpenedFolder
    }
    return null
  }

  /**
   * Open the path list in the best window(s).
   *
   * @param pathsToOpen The path list to open.
   * @param openFilesInSameWindow Open all files in the same window with
   * the first directory and discard other directories.
   */
  private _openPathList(pathsToOpen: PathInfo[], openFilesInSameWindow: boolean = false): void {
    const { _windowManager } = this

    const fileSet = new Set<string>()
    const directorySet = new Set<string>()
    for (const { isDir, path } of pathsToOpen) {
      if (isDir) {
        directorySet.add(path)
      } else {
        fileSet.add(path)
      }
    }

    // Filter out directories that are already opened.
    for (const window of _windowManager.windows.values()) {
      if (window.type === WindowType.EDITOR) {
        const { openedRootDirectory } = window as EditorWindow
        if (openedRootDirectory && directorySet.has(openedRootDirectory)) {
          window.bringToFront()
          directorySet.delete(openedRootDirectory)
        }
      }
    }

    const directoriesToOpen: { rootDirectory: string | null; fileList: string[] }[] = Array.from(
      directorySet
    ).map((dir) => ({
      rootDirectory: dir,
      fileList: []
    }))
    const filesToOpen = Array.from(fileSet)

    // Discard all directories except first one and add files.
    if (openFilesInSameWindow) {
      if (directoriesToOpen.length) {
        directoriesToOpen[0].fileList.push(...filesToOpen)
        directoriesToOpen.length = 1
      } else {
        const defaultRootDir = this._getDefaultRootDirectory()
        directoriesToOpen.push({ rootDirectory: defaultRootDir, fileList: [...filesToOpen] })
      }
      filesToOpen.length = 0
    }

    // Find the best window(s) to open the files in.
    if (!openFilesInSameWindow) {
      const isFirstWindow = _windowManager.getActiveEditorId() === null

      // Prefer new directories
      for (let i = 0; i < directoriesToOpen.length; ++i) {
        const { fileList, rootDirectory } = directoriesToOpen[i]

        let breakOuterLoop = false
        for (let j = 0; j < filesToOpen.length; ++j) {
          const pathname = filesToOpen[j]
          if (isChildOfDirectory(rootDirectory ?? '', pathname)) {
            if (isFirstWindow) {
              fileList.push(...filesToOpen)
              filesToOpen.length = 0
              breakOuterLoop = true
              break
            }
            fileList.push(pathname)
            filesToOpen.splice(j, 1)
            --j
          }
        }

        if (breakOuterLoop) {
          break
        }
      }

      // Find for the remaining files the best window to open the files in.
      if (isFirstWindow && directoriesToOpen.length && filesToOpen.length) {
        const { fileList } = directoriesToOpen[0]
        fileList.push(...filesToOpen)
        filesToOpen.length = 0
      } else {
        const windowList = _windowManager.findBestWindowToOpenIn(filesToOpen)
        for (const item of windowList) {
          const { windowId, fileList } = item

          // File list is empty when all files are already opened.
          if (fileList.length === 0) {
            continue
          }

          if (windowId !== null) {
            const window = _windowManager.get(windowId) as EditorWindow | undefined
            if (window) {
              window.openTabsFromPaths(fileList)
              window.bringToFront()
              continue
            }
            // else: fallthrough
          }
          const defaultRootDir = this._getDefaultRootDirectory()
          this._createEditorWindow(defaultRootDir, fileList)
        }
      }

      // Directores are always opened in a new window if not already opened.
      for (const item of directoriesToOpen) {
        const { rootDirectory, fileList } = item
        this._createEditorWindow(rootDirectory, fileList)
      }
    } else {
      const activeEditor = _windowManager.getActiveEditorId()
      if (activeEditor !== null && filesToOpen.length) {
        const window = _windowManager.get(activeEditor) as EditorWindow | undefined
        if (window) {
          window.openTabsFromPaths(filesToOpen)
          window.bringToFront()
          filesToOpen.length = 0
        }
      }
      if (filesToOpen.length) {
        const defaultRootDir = this._getDefaultRootDirectory()
        this._createEditorWindow(defaultRootDir, filesToOpen)
      }
      for (const item of directoriesToOpen) {
        const { rootDirectory, fileList } = item
        this._createEditorWindow(rootDirectory, fileList)
      }
    }

    // Empty the file list
    pathsToOpen.length = 0
  }

  private _openSettingsWindow(category?: string | null): void {
    const settingWins = this._windowManager.getWindowsByType(WindowType.SETTINGS)
    if (settingWins.length >= 1) {
      // A setting window is already created
      const browserSettingWindow = settingWins[0].win.browserWindow!
      browserSettingWindow.webContents.send('settings::change-tab', category)
      if (isLinux) {
        browserSettingWindow.focus()
      } else {
        browserSettingWindow.moveTop()
      }
      return
    }
    this._createSettingWindow(category)
  }

  private _listenForIpcMain(): void {
    registerKeyboardListeners()
    registerSpellcheckerListeners()

    // Handle language setting requests
    ipcMain.on('mt::get-current-language', (event) => {
      const { language } = this._accessor.preferences.getAll()
      event.reply('mt::current-language', language || DEFAULT_LANGUAGE)
    })

    ipcMain.on('app-create-editor-window', () => {
      this._createEditorWindow()
    })

    onInternalChannel('screen-capture', async (win: BrowserWindow) => {
      if (isOsx) {
        // Use macOs `screencapture` command line when in macOs system.
        const screenshotFileName = await this.getScreenshotFileName()
        exec('screencapture -i -c', async (err) => {
          if (err) {
            log.error(err)
            return
          }
          // The renderer can no longer paste the clipboard bitmap via the
          // removed `document.execCommand('paste')`, so persist the capture to a
          // PNG and hand the path to the renderer to insert at the cursor.
          let savedPath = ''
          try {
            const image = clipboard.readImage()
            // `screencapture` leaves the clipboard untouched when the user
            // cancels (Esc); skip so we don't insert a stale/empty image.
            if (!image.isEmpty()) {
              const bufferImage = image.toPNG()
              await fsPromises.writeFile(screenshotFileName, bufferImage)
              savedPath = screenshotFileName
            }
          } catch (writeErr) {
            log.error(writeErr)
          }
          win.webContents.send('mt::screenshot-captured', savedPath)
        })
      } else {
        // TODO: Do nothing, maybe we'll add screenCapture later on Linux and Windows.
        // if (this.shortcutCapture) {
        //   this.launchScreenshotWin = win
        //   this.shortcutCapture.shortcutCapture()
        // }
      }
    })

    onInternalChannel('app-create-settings-window', (category?: string) => {
      this._openSettingsWindow(category)
    })

    onInternalChannel('app-open-file-by-id', (windowId: number, filePath: string) => {
      const editor = this._windowManager.get(windowId) as EditorWindow | undefined
      if (editor) {
        editor.openTab(filePath, {}, true)
      }
    })
    onInternalChannel('app-open-files-by-id', (windowId: number, fileList: string[]) => {
      const editor = this._windowManager.get(windowId) as EditorWindow | undefined
      if (editor) {
        editor.openTabsFromPaths(
          fileList
            .map((p) => normalizeMarkdownPath(p))
            .filter((i): i is PathInfo => i !== null && !i.isDir)
            .map((i) => i.path)
        )
      }
    })

    onInternalChannel('app-open-markdown-by-id', (windowId: number, data: string) => {
      const editor = this._windowManager.get(windowId) as EditorWindow | undefined
      if (editor) {
        editor.openUntitledTab(true, data)
      }
    })

    onInternalChannel(
      'app-open-directory-by-id',
      (windowId: number, pathname: string, openInSameWindow: boolean, forceReload = false) => {
        const { openFolderInNewWindow } = this._accessor.preferences.getAll()
        if (openInSameWindow || !openFolderInNewWindow) {
          const editor = this._windowManager.get(windowId) as EditorWindow | undefined
          if (editor) {
            editor.openFolder(pathname, Boolean(forceReload))
            return
          }
        }
        this._createEditorWindow(pathname)
      }
    )

    // --- renderer -------------------

    ipcMain.on('mt::app-try-quit', () => {
      app.quit()
    })

    ipcMain.on('mt::reload-workspace', (event, pathname: string) => {
      const win = BrowserWindow.fromWebContents(event.sender)
      if (!win || !pathname) return
      void recordRecentWorkspace(pathname)
      const editor = this._windowManager.get(win.id) as EditorWindow | undefined
      if (editor) {
        editor.openFolder(pathname, true)
      }
    })

    ipcMain.on('mt::open-file-by-window-id', (_e, windowId: number, filePath: string) => {
      const resolvedPath = normalizeAndResolvePath(filePath)
      const editor = this._windowManager.get(windowId) as EditorWindow | undefined
      if (editor) {
        editor.openTab(resolvedPath, {}, true)
      }
    })

    ipcMain.on('mt::select-default-directory-to-open', async (e) => {
      const { preferences } = this._accessor
      const { defaultDirectoryToOpen } = preferences.getAll()
      const win = BrowserWindow.fromWebContents(e.sender)
      if (!win) return

      const { filePaths } = await dialog.showOpenDialog(win, {
        defaultPath: defaultDirectoryToOpen,
        properties: ['openDirectory', 'createDirectory']
      })
      if (filePaths && filePaths[0]) {
        const selectedPath = normalizeAndResolvePath(filePaths[0])
        preferences.setItems({
          defaultDirectoryToOpen: selectedPath,
          startUpAction: 'folder'
        })
        void recordRecentWorkspace(selectedPath)

        const senderWin = this._windowManager.get(win.id)
        const editorWin = (
          senderWin?.type === WindowType.EDITOR
            ? senderWin
            : this._windowManager.getActiveEditor() ??
              this._windowManager.getWindowsByType(WindowType.EDITOR)[0]?.win
        ) as EditorWindow | undefined
        if (editorWin) {
          editorWin.openFolder(selectedPath, true)
        }
      }
    })

    ipcMain.on('mt::open-setting-window', () => {
      this._openSettingsWindow()
    })

    ipcMain.on('mt::window-zoom-delta', (event, direction: 'in' | 'out') => {
      const win = BrowserWindow.fromWebContents(event.sender)
      if (direction === 'in') {
        zoomIn(win)
      } else if (direction === 'out') {
        zoomOut(win)
      }
    })

    ipcMain.on('mt::make-screenshot', (e) => {
      const win = BrowserWindow.fromWebContents(e.sender)
      ipcMain.emit('screen-capture', win)
    })

    ipcMain.on('mt::trigger-fast-note', (e) => {
      const win = BrowserWindow.fromWebContents(e.sender)
      const editor = win ? (this._windowManager.get(win.id) as EditorWindow | undefined) : undefined
      void this._triggerFastNote(editor?.type === WindowType.EDITOR ? editor : undefined)
    })

    ipcMain.on('mt::request-keybindings', (e) => {
      const win = BrowserWindow.fromWebContents(e.sender)
      if (!win) return
      const { keybindings } = this._accessor
      // Convert map to object
      win.webContents.send('mt::keybindings-response', Object.fromEntries(keybindings.keys))
    })

    ipcMain.on('mt::open-keybindings-config', () => {
      const { keybindings } = this._accessor
      keybindings.openConfigInFileManager()
    })

    ipcMain.handle('mt::keybinding-get-pref-keybindings', () => {
      const { keybindings } = this._accessor
      const defaultKeybindings = keybindings.getDefaultKeybindings()
      const userKeybindings = keybindings.getUserKeybindings()
      return { defaultKeybindings, userKeybindings }
    })

    ipcMain.handle('mt::keybinding-save-user-keybindings', async (_event, userKeybindings) => {
      const { keybindings, menu } = this._accessor
      const editorWindows = this._windowManager
        .getWindowsByType(WindowType.EDITOR)
        .map(({ win }) => win.browserWindow)
        .filter((win): win is BrowserWindow => win != null)
      const saved = await keybindings.setUserKeybindings(userKeybindings, editorWindows)

      menu.updateKeybindings()
      const keybindingMap = Object.fromEntries(keybindings.keys)
      for (const win of editorWindows) {
        win.webContents.send('mt::keybindings-response', keybindingMap)
      }

      return saved
    })

    ipcMain.handle('mt::fs-trash-item', async (event, fullPath: string) => {
      const targetPath = normalizeIpcPath(fullPath)
      return withSuspendedWatchersForPath(targetPath, async () => {
        try {
          await shell.trashItem(targetPath)
          return true
        } catch (err) {
          log.warn('[fs-trash-item] shell.trashItem failed:', err)
          const itemName = path.basename(targetPath) || targetPath
          const options = {
            type: 'warning' as const,
            title: t(pickOsLocaleKey(SIDEBAR_TRASH_FALLBACK_TITLE_KEYS)),
            message: t(pickOsLocaleKey(SIDEBAR_TRASH_FALLBACK_MESSAGE_KEYS), { name: itemName }),
            buttons: [
              t('contextMenu.sideBar.permanentDeleteConfirmBtn'),
              t('contextMenu.sideBar.trashFallbackCancelBtn')
            ],
            defaultId: 1,
            cancelId: 1,
            noLink: true
          }
          const ownerWin = BrowserWindow.fromWebContents(event.sender)
          const { response } =
            ownerWin && !ownerWin.isDestroyed()
              ? await dialog.showMessageBox(ownerWin, options)
              : await dialog.showMessageBox(options)
          if (response !== 0) {
            return false
          }
          await fsPromises.rm(targetPath, { recursive: true, force: true })
          return true
        }
      })
    })
  }
}

export default App
