import path from 'path'
import fs from 'fs'
import fsPromises from 'fs/promises'
import log from 'electron-log'
import chokidar, { type FSWatcher } from 'chokidar'
import { exists } from 'common/filesystem'
import { hasMarkdownExtension, hasCodeOrTextExtension, checkPathExcludePattern } from 'common/filesystem/paths'
import { getUniqueId } from '../utils'
import { loadMarkdownFile } from '../filesystem/markdown'
import { isLinux, isOsx } from '../config'
import { unwatchDirectoriesUnder } from '../utils/imagePathAutoComplement'
import type { BrowserWindow } from 'electron'
import type { LineEnding } from '@shared/types/files'
import type Preference from '../preferences'

// TODO(refactor): Please see GH#1035.

export const WATCHER_STABILITY_THRESHOLD = 1000
export const WATCHER_STABILITY_POLL_INTERVAL = 150

const EVENT_NAME = {
  dir: 'mt::update-object-tree' as const,
  file: 'mt::update-file' as const
}

const isDrawioFile = (pathname: string): boolean =>
  path.extname(pathname).toLowerCase() === '.drawio'


const isMindMapFile = (pathname: string): boolean => path.extname(pathname).toLowerCase() === '.smm'
const isKdbxFile = (pathname: string): boolean => path.extname(pathname).toLowerCase() === '.kdbx'
const isKdbxeFile = (pathname: string): boolean => path.extname(pathname).toLowerCase() === '.kdbxe'
const isPdfFile = (pathname: string): boolean => path.extname(pathname).toLowerCase() === '.pdf'

type WatchType = 'dir' | 'file'

interface IgnoreEntry {
  windowId: number
  pathname: string
  duration: number
  start: Date
}

interface WatcherEntry {
  win: BrowserWindow
  watcher: FSWatcher
  pathname: string
  type: WatchType
  close: () => void
}

const add = async (
  win: BrowserWindow,
  pathname: string,
  type: WatchType,
  endOfLine: LineEnding,
  autoGuessEncoding: boolean,
  trimTrailingNewline: number,
  autoNormalizeLineEndings: boolean,
  loadContent: boolean = true
): Promise<void> => {
  const stats = await fsPromises.stat(pathname)
  const birthTime =
    Number.isFinite(stats.birthtimeMs) && stats.birthtimeMs > 0 ? stats.birthtimeMs : stats.mtimeMs
  const mtimeMs = stats.mtimeMs
  const size = stats.size
  const isMarkdown = hasMarkdownExtension(pathname)
  const isCodeOrText = hasCodeOrTextExtension(pathname)
  const isDrawing = isDrawioFile(pathname)
  const isMindMap = isMindMapFile(pathname)
  const isKdbx = isKdbxFile(pathname)
  const isKdbxe = isKdbxeFile(pathname)
  const isPdf = isPdfFile(pathname)
  const isDocument = isMarkdown || isCodeOrText
  const file: {
    pathname: string
    name: string
    isFile: boolean
    isDirectory: boolean
    birthTime: number
    mtimeMs: number
    size: number
    isMarkdown: boolean
    isCodeOrText: boolean
    isDrawing: boolean
    isMindMap: boolean
    isKdbx: boolean
    isKdbxe: boolean
    isPdf: boolean
    data?: Awaited<ReturnType<typeof loadMarkdownFile>>
  } = {
    pathname,
    name: path.basename(pathname),
    isFile: true,
    isDirectory: false,
    birthTime,
    mtimeMs,
    size,
    isMarkdown: isDocument,
    isCodeOrText,
    isDrawing,
    isMindMap,
    isKdbx,
    isKdbxe,
    isPdf
  }
  if (loadContent && isDocument) {
    // HACK: But this should be removed completely in #1034/#1035.
    try {
      const data = await loadMarkdownFile(
        pathname,
        endOfLine,
        autoGuessEncoding,
        trimTrailingNewline,
        autoNormalizeLineEndings
      )
      file.data = data
    } catch (err) {
      // Only notify user about opened files.
      if (type === 'file') {
        win.webContents.send('mt::show-notification', {
          title: 'Watcher I/O error',
          type: 'error',
          message: err instanceof Error ? err.message : String(err)
        })
        return
      }
    }
  }
  if (isDocument || isDrawing || isMindMap || isKdbx || isKdbxe || isPdf) {
    win.webContents.send(EVENT_NAME[type], { type: 'add', change: file })
  }
}

const unlink = (win: BrowserWindow, pathname: string, type: WatchType): void => {
  const file = { pathname }
  win.webContents.send(EVENT_NAME[type], {
    type: 'unlink',
    change: file
  })
}

const change = async (
  win: BrowserWindow,
  pathname: string,
  type: WatchType,
  endOfLine: LineEnding,
  autoGuessEncoding: boolean,
  trimTrailingNewline: number,
  autoNormalizeLineEndings: boolean
): Promise<void> => {
  if (type === 'dir') {
    // Only send mtimeMs so the sidebar can re-sort; skip loading file content.
    try {
      const stats = await fsPromises.stat(pathname)
      win.webContents.send('mt::update-object-tree', {
        type: 'change',
        change: { pathname, mtimeMs: stats.mtimeMs, size: stats.size }
      })
    } catch {
      // File may have been deleted between the event and the stat; ignore.
    }
    return
  }

  const isMarkdown = hasMarkdownExtension(pathname)
  const isCodeOrText = hasCodeOrTextExtension(pathname)
  const isDrawing = isDrawioFile(pathname)
  const isMindMap = isMindMapFile(pathname)
  const isKdbx = isKdbxFile(pathname)
  const isKdbxe = isKdbxeFile(pathname)
  const isPdf = isPdfFile(pathname)
  const isDocument = isMarkdown || isCodeOrText
  if (loadContent && isDocument) {
    try {
      const [data, stats] = await Promise.all([
        loadMarkdownFile(
          pathname,
          endOfLine,
          autoGuessEncoding,
          trimTrailingNewline,
          autoNormalizeLineEndings
        ),
        fsPromises.stat(pathname)
      ])
      const file = { pathname, data, mtimeMs: stats.mtimeMs }
      win.webContents.send('mt::update-file', {
        type: 'change',
        change: file
      })
    } catch (err) {
      if (type === 'file') {
        win.webContents.send('mt::show-notification', {
          title: 'Watcher I/O error',
          type: 'error',
          message: err instanceof Error ? err.message : String(err)
        })
      }
    }
  } else if (isDrawing || isMindMap || isKdbx || isKdbxe || isPdf) {
    try {
      const stats = await fsPromises.stat(pathname)
      win.webContents.send('mt::update-object-tree', {
        type: 'change',
        change: { pathname, mtimeMs: stats.mtimeMs, size: stats.size }
      })
    } catch {
      // File may have been deleted between the event and the stat; ignore.
    }
  }
}

const addDir = async (win: BrowserWindow, pathname: string, type: WatchType): Promise<void> => {
  if (type === 'file') return

  let birthTime = Date.now()
  let mtimeMs = birthTime
  try {
    const stats = await fsPromises.stat(pathname)
    mtimeMs = stats.mtimeMs
    birthTime =
      Number.isFinite(stats.birthtimeMs) && stats.birthtimeMs > 0 ? stats.birthtimeMs : stats.mtimeMs
  } catch {
    // Directory may have been removed or inaccessible; fallback cleanly.
  }

  const directory = {
    pathname,
    name: path.basename(pathname),
    birthTime,
    mtimeMs,
    isCollapsed: true,
    isDirectory: true,
    isFile: false,
    isMarkdown: false,
    folders: [],
    files: []
  }

  win.webContents.send('mt::update-object-tree', {
    type: 'addDir',
    change: directory
  })
}

const unlinkDir = (win: BrowserWindow, pathname: string, type: WatchType): void => {
  if (type === 'file') return

  const directory = { pathname }
  win.webContents.send('mt::update-object-tree', {
    type: 'unlinkDir',
    change: directory
  })
}

const activeWatcherInstances = new Set<Watcher>()

const isSameOrChildPath = (candidate: string, parentOrTarget: string): boolean => {
  const normCandidate = path.normalize(candidate)
  const normParent = path.normalize(parentOrTarget)
  const cmpA = process.platform === 'win32' ? normCandidate.toLowerCase() : normCandidate
  const cmpB = process.platform === 'win32' ? normParent.toLowerCase() : normParent
  if (cmpA === cmpB) return true
  const rel = path.relative(cmpB, cmpA)
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
}

export const withSuspendedWatchersForPath = async <T>(
  targetPath: string,
  task: () => Promise<T>
): Promise<T> => {
  unwatchDirectoriesUnder(targetPath)
  const resumeCallbacks: Array<() => void> = []
  for (const manager of Array.from(activeWatcherInstances)) {
    try {
      const resume = await manager.suspendWatchersCovering(targetPath)
      resumeCallbacks.push(resume)
    } catch {}
  }

  try {
    return await task()
  } finally {
    for (const resume of resumeCallbacks) {
      try {
        resume()
      } catch {}
    }
  }
}

class Watcher {
  private _preferences: Preference
  private _ignoreChangeEvents: IgnoreEntry[]
  watchers: Record<string, WatcherEntry>

  constructor(preferences: Preference) {
    this._preferences = preferences
    this._ignoreChangeEvents = []
    this.watchers = {}
    activeWatcherInstances.add(this)
  }

  private _isSupportedWorkspaceFile(pathname: string): boolean {
    return (
      hasMarkdownExtension(pathname) ||
      hasCodeOrTextExtension(pathname) ||
      isDrawioFile(pathname) ||
      isMindMapFile(pathname) ||
      isKdbxFile(pathname) ||
      isKdbxeFile(pathname) ||
      isPdfFile(pathname)
    )
  }

  private _isIgnoredWorkspacePath(pathname: string, isDir: boolean): boolean {
    if (/(?:^|[/\\])(?:node_modules|(?:.+\.asar))/.test(pathname)) {
      return true
    }
    if (
      checkPathExcludePattern(
        pathname,
        this._preferences.getItem<readonly string[]>('treePathExcludePatterns')
      )
    ) {
      return true
    }
    if (isDir) return false
    return !this._isSupportedWorkspaceFile(pathname)
  }

  private async _scanAddedDirectoryTree(
    win: BrowserWindow,
    dirPath: string,
    isDisposed: () => boolean
  ): Promise<void> {
    if (isDisposed() || win.isDestroyed()) return
    let entries: fs.Dirent[]
    try {
      entries = await fsPromises.readdir(dirPath, { withFileTypes: true })
    } catch {
      return
    }

    const { _preferences } = this
    const eol = _preferences.getPreferredEol() as LineEnding
    const {
      autoGuessEncoding = true,
      trimTrailingNewline = 2,
      autoNormalizeLineEndings = false
    } = _preferences.getAll()

    for (const entry of entries) {
      if (isDisposed() || win.isDestroyed()) return
      const fullPath = path.join(dirPath, entry.name)
      const isDir = entry.isDirectory()
      if (this._isIgnoredWorkspacePath(fullPath, isDir)) continue
      if (isDir) {
        await addDir(win, fullPath, 'dir')
        await this._scanAddedDirectoryTree(win, fullPath, isDisposed)
      } else if (entry.isFile()) {
        await add(
          win,
          fullPath,
          'dir',
          eol,
          autoGuessEncoding,
          trimTrailingNewline,
          autoNormalizeLineEndings,
          false
        ).catch(() => {})
      }
    }
  }

  watch(
    win: BrowserWindow,
    watchPath: string,
    type: WatchType = 'dir',
    options?: { ignoreInitial?: boolean }
  ): () => void {
    const usePolling = isOsx ? true : this._preferences.getItem<boolean>('watcherUsePolling')

    const id = getUniqueId()

    const watcher = chokidar.watch(watchPath, {
      ignored: (pathname: string, fileInfo?: { isDirectory: () => boolean }) => {
        if (!fileInfo) {
          return /(?:^|[/\\])(?:node_modules|(?:.+\.asar))/.test(pathname)
        }

        return this._isIgnoredWorkspacePath(pathname, fileInfo.isDirectory())
      },
      ignoreInitial: options?.ignoreInitial ?? (type === 'file'),
      persistent: true,
      ignorePermissionErrors: true,

      depth: type === 'file' ? (isOsx ? 1 : 0) : undefined,

      // Defer events until writes settle only for the file watcher, which
      // reloads file CONTENT on change and would otherwise read a partial file
      // (GH#1043). The directory watcher just lists nodes and re-sorts by mtime,
      // so deferring its `add` events only made new files appear in the sidebar
      // ~1s late (GH#3955).
      ...(type === 'file'
        ? {
            awaitWriteFinish: {
              stabilityThreshold: WATCHER_STABILITY_THRESHOLD,
              pollInterval: WATCHER_STABILITY_POLL_INTERVAL
            }
          }
        : {}),

      usePolling
      // chokidar's `ignored` callback signature varies between versions; this options
      // bag works at runtime but defies the bundled type.
    } as unknown as Parameters<typeof chokidar.watch>[1])

    let disposed = false
    let initialReady = false
    let enospcReached = false
    let renameTimer: NodeJS.Timeout | null = null
    const pendingDirScans = new Map<string, NodeJS.Timeout>()

    if (type === 'dir' && !options?.ignoreInitial && !win.isDestroyed()) {
      win.webContents.send('mt::workspace-scan-state', { rootPath: watchPath, scanning: true })
    }

    watcher
      .on('ready', () => {
        initialReady = true
        if (type === 'dir' && !win.isDestroyed()) {
          win.webContents.send('mt::workspace-scan-state', { rootPath: watchPath, scanning: false })
        }
      })
      .on('add', async (pathname: string) => {
        if (!(await this._shouldIgnoreEvent(win.id, pathname, type, usePolling))) {
          const { _preferences } = this
          const eol = _preferences.getPreferredEol() as LineEnding
          const {
            autoGuessEncoding = true,
            trimTrailingNewline = 2,
            autoNormalizeLineEndings = false
          } = _preferences.getAll()
          const loadContent = type === 'file' || initialReady
          add(
            win,
            pathname,
            type,
            eol,
            autoGuessEncoding,
            trimTrailingNewline,
            autoNormalizeLineEndings,
            loadContent
          )
        }
      })
      .on('change', async (pathname: string) => {
        if (!(await this._shouldIgnoreEvent(win.id, pathname, type, usePolling))) {
          const { _preferences } = this
          const eol = _preferences.getPreferredEol() as LineEnding
          const {
            autoGuessEncoding = true,
            trimTrailingNewline = 2,
            autoNormalizeLineEndings = false
          } = _preferences.getAll()
          change(
            win,
            pathname,
            type,
            eol,
            autoGuessEncoding,
            trimTrailingNewline,
            autoNormalizeLineEndings
          )
        }
      })
      .on('unlink', (pathname: string) => unlink(win, pathname, type))
      .on('addDir', (pathname: string) => {
        void addDir(win, pathname, type)
        // External folder copies and Trash restorations often arrive atomically before
        // chokidar attaches child watchers; scan nested items after a brief settle.
        if (type === 'dir' && initialReady && pathname !== watchPath) {
          const prevTimer = pendingDirScans.get(pathname)
          if (prevTimer) clearTimeout(prevTimer)
          const timer = setTimeout(() => {
            pendingDirScans.delete(pathname)
            void this._scanAddedDirectoryTree(win, pathname, () => disposed)
          }, 80)
          pendingDirScans.set(pathname, timer)
        }
      })
      .on('unlinkDir', (pathname: string) => unlinkDir(win, pathname, type))
      .on('raw', (event: string, subpath: string, details: unknown) => {
        if (globalThis.MARKNOTEPRO_DEBUG_VERBOSE >= 3) {
          console.log('watcher: ', event, subpath, details)
        }

        // Fix atomic rename on Linux (chokidar#591).
        if (isLinux && type === 'file' && event === 'rename') {
          if (renameTimer) {
            clearTimeout(renameTimer)
          }
          renameTimer = setTimeout(async () => {
            renameTimer = null
            if (disposed) {
              return
            }

            const fileExists = await exists(watchPath)
            if (fileExists) {
              watcher.unwatch(watchPath)
              watcher.add(watchPath)
            }
          }, 150)
        }
      })
      .on('error', (error: unknown) => {
        const code = (error as NodeJS.ErrnoException)?.code
        if (code === 'ENOSPC') {
          if (!enospcReached) {
            enospcReached = true
            log.warn('inotify limit reached: Too many file descriptors are opened.')

            win.webContents.send('mt::show-notification', {
              title: 'inotify limit reached',
              type: 'warning',
              message:
                'Cannot watch all files and file changes because too many file descriptors are opened.'
            })
          }
        } else {
          log.error('Error while watching files:', error)
        }
      })

    const closeFn = (): void => {
      disposed = true
      if (this.watchers[id]) {
        delete this.watchers[id]
      }
      if (renameTimer) {
        clearTimeout(renameTimer)
        renameTimer = null
      }
      for (const timer of pendingDirScans.values()) {
        clearTimeout(timer)
      }
      pendingDirScans.clear()
      void watcher.close()
    }

    this.watchers[id] = {
      win,
      watcher,
      pathname: watchPath,
      type,
      close: closeFn
    }

    return closeFn
  }

  unwatch(win: BrowserWindow, watchPath: string, type: WatchType = 'dir'): void {
    for (const id of Object.keys(this.watchers)) {
      const w = this.watchers[id]
      if (w.win === win && w.pathname === watchPath && w.type === type) {
        w.close()
        break
      }
    }
  }

  async unwatchAsync(win: BrowserWindow, watchPath: string, type: WatchType = 'dir'): Promise<void> {
    const closing: Array<Promise<unknown>> = []
    for (const id of Object.keys(this.watchers)) {
      const w = this.watchers[id]
      if (w.win === win && w.pathname === watchPath && w.type === type) {
        delete this.watchers[id]
        closing.push(Promise.resolve(w.watcher.close()).catch(() => {}))
      }
    }
    if (closing.length > 0) {
      await Promise.all(closing)
    }
  }

  async suspendWatchersCovering(targetPath: string): Promise<() => void> {
    const suspendedDirs: Array<{ win: BrowserWindow; pathname: string }> = []
    const closing: Array<Promise<unknown>> = []

    for (const id of Object.keys(this.watchers)) {
      const w = this.watchers[id]
      if (w.type === 'file' && isSameOrChildPath(w.pathname, targetPath)) {
        delete this.watchers[id]
        closing.push(Promise.resolve(w.watcher.close()).catch(() => {}))
      } else if (w.type === 'dir' && isSameOrChildPath(targetPath, w.pathname)) {
        delete this.watchers[id]
        suspendedDirs.push({ win: w.win, pathname: w.pathname })
        closing.push(Promise.resolve(w.watcher.close()).catch(() => {}))
      }
    }

    if (closing.length > 0) {
      await Promise.all(closing)
    }

    return () => {
      for (const { win, pathname } of suspendedDirs) {
        if (win.isDestroyed()) continue
        try {
          if (!fs.existsSync(pathname)) continue
        } catch {
          continue
        }
        const alreadyWatched = Object.values(this.watchers).some(
          (w) => w.win === win && w.type === 'dir' && isSameOrChildPath(w.pathname, pathname) && isSameOrChildPath(pathname, w.pathname)
        )
        if (!alreadyWatched) {
          this.watch(win, pathname, 'dir', { ignoreInitial: true })
        }
      }
    }
  }

  unwatchByWindowId(windowId: number): void {
    const watchers: FSWatcher[] = []
    const watchIds: string[] = []
    for (const id of Object.keys(this.watchers)) {
      const w = this.watchers[id]
      if (w.win.id === windowId) {
        watchers.push(w.watcher)
        watchIds.push(id)
      }
    }
    if (watchers.length) {
      watchIds.forEach((id) => delete this.watchers[id])
      watchers.forEach((watcher) => watcher.close())
    }
  }

  close(): void {
    Object.keys(this.watchers).forEach((id) => this.watchers[id].close())
    this.watchers = {}
    this._ignoreChangeEvents = []
    activeWatcherInstances.delete(this)
  }

  /**
   * Ignore the next changed event within a certain time for the current file
   * and window. Only valid for files and "add"/"change" events.
   */
  ignoreChangedEvent(
    windowId: number,
    pathname: string,
    duration: number = WATCHER_STABILITY_THRESHOLD + WATCHER_STABILITY_POLL_INTERVAL * 2
  ): void {
    this._ignoreChangeEvents.push({ windowId, pathname, duration, start: new Date() })
  }

  /**
   * Check whether we should ignore the current event because the file may be
   * changed from MarkNotePro itself.
   */
  async _shouldIgnoreEvent(
    winId: number,
    pathname: string,
    type: WatchType,
    usePolling: boolean
  ): Promise<boolean> {
    if (type === 'file') {
      const { _ignoreChangeEvents } = this
      const currentTime = new Date()
      for (let i = 0; i < _ignoreChangeEvents.length; ++i) {
        const { windowId, pathname: pathToIgnore, start, duration } = _ignoreChangeEvents[i]
        if (windowId === winId && pathToIgnore === pathname) {
          _ignoreChangeEvents.splice(i, 1)
          --i

          // Modification origin is the editor and we should ignore the event.
          if (currentTime.getTime() - start.getTime() < duration) {
            return true
          }

          // Try to catch cloud drives that emit the change event not
          // immediately or re-sync the change (GH#3044).
          if (!usePolling) {
            try {
              const fileInfo = await fsPromises.stat(pathname)
              if (fileInfo.mtime.getTime() - start.getTime() < duration) {
                if (globalThis.MARKNOTEPRO_DEBUG_VERBOSE >= 3) {
                  console.log(
                    `Ignoring file event after "stat": current="${currentTime.toISOString()}", start="${start.toISOString()}", file="${fileInfo.mtime.toISOString()}".`
                  )
                }
                return true
              }
            } catch (error) {
              console.error('Failed to "stat" file to determine modification time:', error)
            }
          }
        }
      }
    }
    return false
  }
}

export default Watcher
