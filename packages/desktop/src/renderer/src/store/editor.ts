import equal from 'deep-equal'
import bus from '../bus'
import { getUniqueId, deepClone } from '../util'
import listToTree, { type ListItem, type TreeNode } from '../util/listToTree'
import {
  createDocumentState,
  getOptionsFromState,
  getBlankFileState,
  defaultFileState
} from './help'
import notice from '../services/notification'
import {
  FileEncodingCommand,
  LineEndingCommand,
  QuickOpenCommand,
  TrailingNewlineCommand
} from '../commands'
import { defineStore } from 'pinia'
import { usePreferencesStore } from './preferences'
import { useProjectStore } from './project'
import { useLayoutStore } from './layout'
import { useTerminalStore } from './terminal'
import { useCommandCenterStore } from './commandCenter'
import { useMainStore } from '.'
import { t } from '../i18n'
import { debouncedSendBufferedState, sendBufferedState } from './bufferedState'
import { addHeadingNumbersToToc } from '../util/titleNumbering'
import type {
  BootstrapEditorConfig,
  IFileState,
  IDrawioState,
  IGeoGebraState,
  IMindMapState,
  IKdbxState,
  IPdfState,
  GeoGebraMode,
  UnsavedDrawioFile,
  UnsavedGeoGebraFile,
  UnsavedKdbxFile,
  UnsavedMindMapFile,
  FileNotification,
  LineEnding,
  MarkdownDocument,
  PageOptions,
  TabOptions
} from '@shared/types/files'

// ----------------------------------------------------------------------------
// Local helper types
// ----------------------------------------------------------------------------

interface TocItem extends ListItem {
  slug?: string
  githubSlug?: string
  content?: string
  lvl: number | null
}

const getDisplayToc = (toc: TocItem[], file: IFileState | null): TocItem[] =>
  addHeadingNumbersToToc(toc, file?.showHeadingNumbers === true, {
    includeTopLevel: file?.headingNumberingIncludesTopLevel === true
  })

type TocTreeNode = TreeNode<TocItem>

interface RestoreWarning {
  tabId?: string | null
  pathname?: string
  msg: string
  showConfirm?: boolean
  style?: string
  exclusiveType?: string
}

interface PushTabNotificationPayload {
  tabId: string
  msg: string
  showConfirm?: boolean
  style?: string
  exclusiveType?: string
  action?: FileNotification['action']
}

interface FileChangePayload {
  pathname: string
  data: {
    isMixedLineEndings?: boolean
    lineEnding?: LineEnding | string
    adjustLineEndingOnSave?: boolean
    trimTrailingNewline?: number
    encoding?: IFileState['encoding']
    markdown: string
    filename: string
  }
}

interface FormatLinkClickPayload {
  // muya's getLinkInfo yields `href: null` when the rendered link carries no
  // usable href (e.g. an unsupported protocol stripped by sanitizeHyperlink).
  data: { href: string | null; [key: string]: unknown }
  dirname: string
}

interface ExportPayload {
  type: string
  content?: string
  markdown?: string
  pageOptions?: PageOptions
}

interface AutoSavePayload {
  id: string
  filename: string
  pathname: string
  markdown: string
  options: ReturnType<typeof getOptionsFromState>
}

interface ContentChangePayload {
  id: string
  markdown: string
  wordCount?: IFileState['wordCount']
  cursor?: unknown
  muyaIndexCursor?: unknown
  history?: IFileState['history']
  toc?: TocItem[]
  blocks?: unknown
}

const hasTrailingEmptyParagraph = (blocks: unknown): boolean => {
  if (!Array.isArray(blocks) || blocks.length === 0) return false
  const last = blocks[blocks.length - 1] as { name?: unknown; text?: unknown } | undefined
  return last?.name === 'paragraph' && last?.text === ''
}

interface AffiliationEntry {
  type: string
  functionType?: string
  listType?: string
  listItemType?: string
  isLooseListItem?: boolean
  admonitionType?: string
  [key: string]: unknown
}

interface SelectionChange {
  start: {
    key: string
    offset: number
    block?: { text?: string; functionType?: string }
    type?: string
  }
  end: { key: string; offset: number; block?: { functionType?: string }; type?: string }
  affiliation?: AffiliationEntry[]
  hasFrontMatter?: boolean
}

interface SelectionFormat {
  type: string
  [key: string]: unknown
}

interface ProjectStoreLike {
  projectTree: { pathname?: string } | null
}

// ----------------------------------------------------------------------------
// State shape
// ----------------------------------------------------------------------------

export interface EditorState {
  currentFile: IFileState | null
  tabs: IFileState[]
  tabIdToIndex: Record<string, number>
  drawioStates: Record<string, IDrawioState>
  geogebraStates: Record<string, IGeoGebraState>
  mindMapStates: Record<string, IMindMapState>
  kdbxStates: Record<string, IKdbxState>
  kdbxCountdowns: Record<string, string>
  pdfStates: Record<string, IPdfState>
  listToc: TocItem[]
  toc: TocTreeNode[]
}

const autoSaveTimers = new Map<string, ReturnType<typeof setTimeout>>()
let kdbxAutoLockTimer: ReturnType<typeof setInterval> | null = null

export const formatKdbxCountdown = (remainingSeconds: number): string => {
  const m = Math.floor(Math.max(0, remainingSeconds) / 60)
  const s = Math.floor(Math.max(0, remainingSeconds) % 60)
  return `(${m}:${String(s).padStart(2, '0')})`
}

const replacePathPrefix = (pathname: string, src: string, dest: string): string => {
  if (window.fileUtils.isSamePathSync(pathname, src)) return dest
  if (!window.fileUtils.isChildOfDirectory(src, pathname)) return pathname
  const relativePath = window.path.relative(src, pathname)
  return window.path.join(dest, relativePath)
}

export const useEditorStore = defineStore('editor', {
  state: (): EditorState => ({
    currentFile: null,
    tabs: [],
    tabIdToIndex: {},
    drawioStates: {},
    geogebraStates: {},
    mindMapStates: {},
    kdbxStates: {},
    kdbxCountdowns: {},
    pdfStates: {},
    listToc: [], // Used for equal check and for searching for the correct github-slug to jump to
    toc: []
  }),

  actions: {
    updateTabIdToIndex(): void {
      this.tabIdToIndex = this.tabs.reduce<Record<string, number>>((map, tab, index) => {
        map[tab.id] = index
        return map
      }, {})
    },

    CREATE_BUFFERED_STATE(): ReturnType<typeof createBufferedEditorState> {
      return createBufferedEditorState(this.$state)
    },

    RESTORE_BUFFERED_STATE(state: unknown): void {
      const rawState = state as { editor?: unknown; project?: unknown; layout?: unknown } | null
      const editorInput = rawState?.editor ?? state
      const bufferedEditorState = createBufferedEditorState(editorInput)
      if (!bufferedEditorState) {
        console.error('RESTORE_BUFFERED_STATE: Invalid editor buffer state.')
        return
      }

      const oldIdToNewId: Record<string, string> = {}
      const tabs: IFileState[] = bufferedEditorState.tabs.map((tab) => {
        const fileState = createDocumentState(tab as unknown as Record<string, unknown>)
        oldIdToNewId[tab.id] = fileState.id
        return fileState
      })

      const currentFileId = bufferedEditorState.currentFileId
        ? oldIdToNewId[bufferedEditorState.currentFileId]
        : undefined
      const currentFile: IFileState | null = tabs.find((tab) => tab.id === currentFileId) ?? null

      const projectStore = useProjectStore()
      const layoutStore = useLayoutStore()

      projectStore.RESTORE_BUFFERED_STATE(rawState?.project)
      layoutStore.RESTORE_BUFFERED_STATE(rawState?.layout)
      this.$patch((s) => {
        s.tabs = tabs
        s.currentFile = currentFile
        s.tabIdToIndex = {}
        s.drawioStates = Object.fromEntries(
          tabs
            .filter((tab) => tab.isDrawing)
            .map((tab) => [
              tab.id,
              {
                id: tab.id,
                pathname: tab.pathname,
                filename: tab.filename,
                modified: false,
                isSaved: tab.isSaved,
                isSaving: false
              } satisfies IDrawioState
            ])
        )
        s.geogebraStates = Object.fromEntries(
          tabs
            .filter((tab) => tab.isGeoGebra)
            .map((tab) => [
              tab.id,
              {
                id: tab.id,
                pathname: tab.pathname,
                filename: tab.filename,
                modified: false,
                isSaved: tab.isSaved,
                isSaving: false,
                mode: tab.geoGebraMode ?? 'graphing'
              } satisfies IGeoGebraState
            ])
        )
        s.mindMapStates = Object.fromEntries(
          tabs
            .filter((tab) => tab.isMindMap)
            .map((tab) => [
              tab.id,
              {
                id: tab.id,
                pathname: tab.pathname,
                filename: tab.filename,
                modified: false,
                isSaved: tab.isSaved,
                isSaving: false
              } satisfies IMindMapState
            ])
        )
        s.kdbxStates = Object.fromEntries(
          tabs
            .filter((tab) => tab.isKdbx)
            .map((tab) => [
              tab.id,
              {
                id: tab.id,
                pathname: tab.pathname,
                filename: tab.filename,
                locked: true,
                modified: false,
                isSaved: tab.isSaved,
                isSaving: false
              } satisfies IKdbxState
            ])
        )
        s.pdfStates = Object.fromEntries(
          tabs
            .filter((tab) => tab.isPdf)
            .map((tab) => [
              tab.id,
              {
                id: tab.id,
                pathname: tab.pathname,
                filename: tab.filename,
                modified: false,
                isSaved: tab.isSaved,
                isSaving: false
              } satisfies IPdfState
            ])
        )
        s.listToc = []
        s.toc = []
      })

      this.updateTabIdToIndex()
      window.DIRNAME = currentFile?.pathname ? window.path.dirname(currentFile.pathname) : ''
      this.UPDATE_LINE_ENDING_MENU()

      for (const warning of bufferedEditorState.restoreWarnings) {
        const restoredTabId = warning.tabId ? oldIdToNewId[warning.tabId] : null
        const tab = restoredTabId
          ? this.tabs.find((t) => t.id === restoredTabId)
          : this.tabs.find((t) =>
              window.fileUtils.isSamePathSync(t.pathname, warning.pathname ?? '')
            )

        if (!tab) continue

        this.pushTabNotification({
          tabId: tab.id,
          msg: warning.msg,
          showConfirm: warning.showConfirm,
          style: warning.style,
          exclusiveType: warning.exclusiveType
        })
      }
    },

    /**
     * Copies the specified heading's github-slug to the clipboard.
     * @param key The heading-id to copy.
     */
    copyGithubSlug(key: string): void {
      const item = this.listToc.find((i) => i.slug === key)

      if (item) {
        window.electron.clipboard.writeText(`#${item.githubSlug}`)
        notice.notify({
          title: t('store.editor.anchorLinkCopied'),
          type: 'primary',
          time: 2000,
          showConfirm: false
        })
      } else {
        console.warn(t('store.editor.tocItemNotFound', { key }))
      }
    },

    /**
     * Update scroll position for the currentFile
     */
    updateScrollPosition(id: string, scrollTop: number): void {
      if (!(id in this.tabIdToIndex)) {
        console.warn('updateScrollPosition: Cannot find tab index for id:', id)
        return
      }

      const tab = this.tabs[this.tabIdToIndex[id]]
      if (tab) {
        tab.scrollTop = scrollTop
      }
      debouncedSendBufferedState()
    },

    /**
     * Push a tab specific notification on stack that never disappears.
     */
    pushTabNotification(data: PushTabNotificationPayload): void {
      const defaultAction: FileNotification['action'] = () => {}
      const { tabId, msg } = data
      const action = data.action || defaultAction
      const showConfirm = data.showConfirm || false
      const style = data.style || 'info'
      // Whether only one notification should exist.
      const exclusiveType = data.exclusiveType || ''

      const tab = this.tabs.find((t) => t.id === tabId)
      if (!tab) {
        console.error(t('store.editor.tabNotFound'))
        return
      }

      const { notifications } = tab

      // Remove the old notification if only one should exist.
      if (exclusiveType) {
        const index = notifications.findIndex((n) => n.exclusiveType === exclusiveType)
        if (index >= 0) {
          // Reorder current notification
          notifications.splice(index, 1)
        }
      }

      // Push new notification on stack.
      notifications.push({
        msg,
        showConfirm,
        style,
        exclusiveType,
        action
      })
    },

    loadChange(change: FileChangePayload): void {
      const { tabs, currentFile } = this
      const { data, pathname } = change
      const {
        isMixedLineEndings,
        lineEnding,
        adjustLineEndingOnSave,
        trimTrailingNewline,
        encoding,
        markdown,
        filename
      } = data
      // Create a new document and update few entires later.
      const newFileState = createDocumentState({
        markdown,
        filename,
        pathname,
        encoding,
        lineEnding,
        adjustLineEndingOnSave,
        trimTrailingNewline
      })

      const tab = tabs.find((t) => window.fileUtils.isSamePathSync(t.pathname, pathname))
      if (!tab) {
        // The tab may be closed in the meanwhile.
        console.error('loadChange: Cannot find tab in tab list.')
        notice.notify({
          title: t('store.editor.errorLoadingTabTitle'),
          message: t('store.editor.errorLoadingTabMessage'),
          type: 'error',
          time: 20000,
          showConfirm: false
        })
        return
      }

      // Backup few entries that we need to restore later.
      const oldId = tab.id
      const oldNotifications = tab.notifications
      // Preserve scroll across external reload so the editor stays put.
      const oldScrollTop = tab.scrollTop
      const oldShowHeadingNumbers = tab.showHeadingNumbers
      const oldHeadingNumberingIncludesTopLevel = tab.headingNumberingIncludesTopLevel
      let oldHistory: IFileState['history'] | null = null
      const histIndex = tab.history?.index ?? -1
      if (tab.history && histIndex >= 0 && tab.history.stack.length >= 1) {
        const entry = tab.history.stack[histIndex]
        if (entry) {
          // Allow to restore the old document.
          oldHistory = {
            stack: [entry],
            index: 0
          }
        }

        // Free reference from array
        tab.history.index--
        tab.history.stack.pop()
      }

      // Update file content and restore some entries.
      Object.assign(tab, newFileState)
      tab.id = oldId
      tab.notifications = oldNotifications
      tab.scrollTop = oldScrollTop
      tab.showHeadingNumbers = oldShowHeadingNumbers
      tab.headingNumberingIncludesTopLevel = oldHeadingNumberingIncludesTopLevel
      if (oldHistory) {
        tab.history = oldHistory
      }

      if (isMixedLineEndings && typeof lineEnding === 'string') {
        this.pushTabNotification({
          tabId: tab.id,
          msg: t('store.editor.mixedLineEndingsNormalized', {
            name: filename,
            lineEnding: lineEnding.toUpperCase()
          }),
          showConfirm: false,
          style: 'info',
          exclusiveType: ''
        })
      }

      // Reload the editor if the tab is currently opened.
      if (currentFile && pathname === currentFile.pathname) {
        // save current state first
        this.currentFile = tab
        if (!tab.isCodeFile) {
          const { id, cursor, history, scrollTop, muyaIndexCursor } = tab // Should not use blocks history as this is loaded from disk
          bus.emit('file-changed', {
            id,
            markdown,
            muyaIndexCursor,
            cursor,
            renderCursor: true,
            history,
            scrollTop,
            // External disk reload: the engine handler records the new content as a
            // single invertible undo boundary (replaceContent) instead of clearing
            // history (setContent), so the first undo restores the pre-reload doc.
            isReload: true
          })
        }
      }
      debouncedSendBufferedState()
    },

    FORMAT_LINK_CLICK({ data, dirname }: FormatLinkClickPayload): void {
      // Check if the link starts with a #, that is a local anchor link.
      if (data.href && data.href[0] === '#') {
        const anchorSlug = data.href.substring(1)
        if (!anchorSlug) return

        // Find the block with the anchor slug from the TOC
        for (const item of this.listToc) {
          if (item.githubSlug === anchorSlug) {
            // Scroll to the corresponding element that matches this github-slug
            bus.emit('scroll-to-header', item.slug)
            return
          }
        }

        // Fall back to a non-heading target: a custom `<a id="...">` (or any
        // element with a matching id) rendered in the document.
        const anchorElement = document.getElementById(anchorSlug)
        if (anchorElement) {
          bus.emit('scroll-to-anchor-element', anchorElement)
        }

        return
      }

      window.electron.ipcRenderer.send('mt::format-link-click', { data, dirname })
    },

    LISTEN_SCREEN_SHOT(): void {
      window.electron.ipcRenderer.on('mt::screenshot-captured', (_, filePath) => {
        bus.emit('screenshot-captured', filePath)
      })
    },

    // image path auto complement
    ASK_FOR_IMAGE_AUTO_PATH(src: string): Promise<string[]> {
      if (!this.currentFile) return Promise.resolve([])
      const { pathname } = this.currentFile
      if (pathname) {
        let rs: (value: string[]) => void = () => {}
        const promise = new Promise<string[]>((resolve) => {
          rs = resolve
        })
        const id = getUniqueId()
        // Dynamic IPC channel — not part of the static IpcMainEventChannels contract.
        ;(
          window.electron.ipcRenderer.once as (
            channel: string,
            listener: (event: unknown, files: string[]) => void
          ) => void
        )(`mt::response-of-image-path-${id}`, (_: unknown, files: string[]) => {
          rs(files)
        })
        window.electron.ipcRenderer.send('mt::ask-for-image-auto-path', {
          pathname,
          src,
          id,
          currentFile: deepClone(this.currentFile)
        })
        return promise
      } else {
        return Promise.resolve([])
      }
    },

    SEARCH(value: IFileState['searchMatches']): void {
      if (!this.currentFile) return
      this.currentFile.searchMatches = deepClone(value) // deep clone to trigger state changes
    },

    SHOW_IMAGE_DELETION_URL(deletionUrl: string): void {
      notice
        .notify({
          title: t('store.editor.imageDeletionUrlTitle'),
          message: t('store.editor.imageDeletionUrlMessage', { url: deletionUrl }),
          showConfirm: true,
          time: 20000
        })
        .then(() => {
          window.electron.clipboard.writeText(deletionUrl)
        })
    },

    // We need to update line endings menu when changing tabs.
    UPDATE_LINE_ENDING_MENU(): void {
      if (!this.currentFile) return
      const { lineEnding } = this.currentFile
      if (lineEnding) {
        const { windowId } = window.marknotepro?.env ?? { windowId: -1 }
        window.electron.ipcRenderer.send(
          'mt::update-line-ending-menu',
          windowId,
          lineEnding as LineEnding
        )
      }
    },

    // Flush any edit still queued in the engine's rAF batch into the active
    // tab's `currentFile` before its markdown is read to persist — otherwise an
    // edit made in the same frame as the read is silently dropped from the
    // written file (#3803), the way tab switching already guards (#2938). Safe
    // no-op when nothing is pending.
    flushActiveEditor(): void {
      bus.emit('flush-active-editor')
    },

    FILE_SAVE(): void {
      if (!this.currentFile) return
      if (this.currentFile.isDrawing) {
        if (this.currentFile.pathname) {
          void window.electron.ipcRenderer.invoke(
            'mt::drawio::save-request',
            this.currentFile.pathname
          )
        }
        return
      }
      if (this.currentFile.isGeoGebra) {
        if (this.currentFile.pathname) {
          void window.electron.ipcRenderer.invoke(
            'mt::geogebra::save-request',
            this.currentFile.pathname
          )
        }
        return
      }
      if (this.currentFile.isMindMap) {
        if (this.currentFile.pathname) {
          void window.electron.ipcRenderer.invoke(
            'mt::mindmap::save-request',
            this.currentFile.pathname
          )
        }
        return
      }
      if (this.currentFile.isKdbx) {
        if (this.currentFile.pathname) {
          void window.electron.ipcRenderer.invoke('mt::kdbx::save', this.currentFile.pathname)
        }
        return
      }
      if (this.currentFile.isPdf) {
        if (this.currentFile.pathname) {
          void window.electron.ipcRenderer.invoke(
            'mt::pdf::save-request',
            this.currentFile.pathname
          )
        }
        return
      }
      if (this.currentFile.isTerminal) {
        return
      }
      if (!this.currentFile.isCodeFile) {
        this.flushActiveEditor()
      }
      const projectStore = useProjectStore()
      const { id, filename, pathname, markdown } = this.currentFile
      const options = getOptionsFromState(this.currentFile)
      const defaultPath = getRootFolderFromState(projectStore)
      if (id) {
        window.electron.ipcRenderer.send(
          'mt::response-file-save',
          id,
          filename,
          pathname,
          markdown,
          deepClone(options),
          defaultPath
        )
      }
    },

    // need pass some data to main process when `save` menu item clicked
    LISTEN_FOR_SAVE(): void {
      window.electron.ipcRenderer.on('mt::editor-ask-file-save', () => {
        this.FILE_SAVE()
      })
      bus.on('mt::editor-ask-file-save', () => {
        this.FILE_SAVE()
      })
    },

    FILE_SAVE_AS(): void {
      if (!this.currentFile) return
      this.flushActiveEditor()
      const projectStore = useProjectStore()
      const { id, filename, pathname, markdown } = this.currentFile
      const options = getOptionsFromState(this.currentFile)
      const defaultPath = getRootFolderFromState(projectStore)

      if (id) {
        window.electron.ipcRenderer.send(
          'mt::response-file-save-as',
          id,
          filename,
          pathname,
          markdown,
          deepClone(options),
          defaultPath
        )
      }
    },

    // need pass some data to main process when `save as` menu item clicked
    LISTEN_FOR_SAVE_AS(): void {
      window.electron.ipcRenderer.on('mt::editor-ask-file-save-as', () => {
        this.FILE_SAVE_AS()
      })
      bus.on('mt::editor-ask-file-save-as', () => {
        this.FILE_SAVE_AS()
      })
    },

    LISTEN_FOR_SET_PATHNAME(): void {
      window.electron.ipcRenderer.on('mt::set-pathname', (_, fileInfo) => {
        const { tabs } = this
        const { pathname, id } = fileInfo
        const tab = tabs.find((f) => f.id === id)
        if (!tab) {
          console.error('[ERROR] Cannot change file path from unknown tab.')
          return
        }

        // If a tab with the same file path already exists we need to close the tab.
        // The existing tab is overwritten by this tab.
        const existingTab = tabs.find(
          (t) => t.id !== id && window.fileUtils.isSamePathSync(t.pathname, pathname)
        )
        if (existingTab) {
          this.CLOSE_TAB(existingTab)
        }

        // SET_PATHNAME
        const { filename } = fileInfo
        if (id === this.currentFile?.id && pathname) {
          window.DIRNAME = window.path.dirname(pathname)
        }
        if (tab) {
          Object.assign(tab, { filename, pathname, isSaved: true })
          debouncedSendBufferedState()
        }
      })

      window.electron.ipcRenderer.on('mt::tab-saved', (_, tabId) => {
        const tab = this.tabs.find((f) => f.id === tabId)
        if (tab) {
          if (tab.isCodeFile && tab.codeMirrorState) {
            tab.codeMirrorState.isSaved = true
          }
          const lastEditIndex = tab.history.lastEditIndex
          if (
            typeof lastEditIndex === 'number' &&
            lastEditIndex >= 0 &&
            lastEditIndex < tab.history.stack.length
          ) {
            const entry = tab.history.stack[lastEditIndex]
            if (entry && typeof entry.id === 'number') {
              tab.lastSavedHistoryId = entry.id
            }
          }
          tab.isSaved = true
          debouncedSendBufferedState()
        }
      })

      window.electron.ipcRenderer.on('mt::tab-save-failure', (_, tabId, msg) => {
        const tab = this.tabs.find((t) => t.id === tabId)
        if (!tab) {
          notice.notify({
            title: t('dialog.saveFailure'),
            message: msg,
            type: 'error',
            time: 20000,
            showConfirm: false
          })
          return
        }

        tab.isSaved = false
        this.pushTabNotification({
          tabId,
          msg: t('store.editor.errorWhileSaving', { msg }),
          style: 'crit'
        })
        debouncedSendBufferedState()
      })
    },

    LISTEN_FOR_CLOSE(): void {
      const projectStore = useProjectStore()
      const preferencesStore = usePreferencesStore()
      window.electron.ipcRenderer.on('mt::ask-for-close', () => {
        sendBufferedState()
          .catch((err) => {
            console.error('Failed to update buffered state before closing', err)
          })
          .then(() => {
            const unsavedFiles = this.tabs
              .filter((file) => !file.isDrawing && !file.isGeoGebra && !file.isMindMap && !file.isKdbx && !file.isTerminal && !file.isPdf && !file.isSaved)
              .map((file) => {
                const { id, filename, pathname, markdown } = file
                const options = getOptionsFromState(file)
                return {
                  id,
                  filename,
                  pathname,
                  markdown,
                  options,
                  defaultPath: getRootFolderFromState(projectStore)
                }
              })

            const unsavedDrawioFiles: UnsavedDrawioFile[] = this.tabs
              .filter((file) => {
                if (!file.isDrawing) return false
                const state = this.drawioStates[file.id]
                return state ? state.modified || !state.isSaved : !file.isSaved
              })
              .map((file) => ({
                id: file.id,
                filename: file.filename,
                pathname: file.pathname
              }))

            const unsavedMindMapFiles: UnsavedMindMapFile[] = this.tabs
              .filter((file) => {
                if (!file.isMindMap) return false
                const state = this.mindMapStates[file.id]
                return state ? state.modified || !state.isSaved : !file.isSaved
              })
              .map((file) => ({
                id: file.id,
                filename: file.filename,
                pathname: file.pathname
              }))

            const unsavedKdbxFiles: UnsavedKdbxFile[] = this.tabs
              .filter((file) => {
                if (!file.isKdbx) return false
                const state = this.kdbxStates[file.id]
                return state ? state.modified || !state.isSaved : !file.isSaved
              })
              .map((file) => ({
                id: file.id,
                filename: file.filename,
                pathname: file.pathname
              }))

            const unsavedPdfFiles = this.tabs
              .filter((file) => {
                if (!file.isPdf) return false
                const state = this.pdfStates[file.id]
                return state ? state.modified || !state.isSaved : !file.isSaved
              })
              .map((file) => ({
                id: file.id,
                filename: file.filename,
                pathname: file.pathname
              }))

            if (
              (unsavedFiles.length || unsavedDrawioFiles.length || unsavedMindMapFiles.length || unsavedKdbxFiles.length || unsavedPdfFiles.length) &&
              (preferencesStore.startUpAction !== 'restoreAll' || unsavedKdbxFiles.length > 0)
            ) {
              // Ignore unsaved files when user has chosen to restore all on startup, as they will be restored anyway.
              window.electron.ipcRenderer.send(
                'mt::close-window-confirm',
                deepClone(unsavedFiles),
                deepClone(unsavedDrawioFiles),
                deepClone(unsavedMindMapFiles),
                deepClone(unsavedKdbxFiles)
              )
            } else {
              window.electron.ipcRenderer.send('mt::close-window')
            }
          })
      })
    },

    LISTEN_FOR_DRAWIO_STATE(): void {
      window.electron.ipcRenderer.on('mt::drawio::state', (_, payload) => {
        if (!payload || typeof payload.filePath !== 'string') return
        const tab = this.tabs.find(
          (file) =>
            file.isDrawing && window.fileUtils.isSamePathSync(file.pathname, payload.filePath)
        )
        if (!tab) return

        const state: IDrawioState = {
          id: tab.id,
          pathname: tab.pathname,
          filename: tab.filename,
          modified: payload.modified === true,
          isSaved: payload.isSaved === true,
          isSaving: payload.isSaving === true,
          ...(payload.saveError ? { saveError: payload.saveError } : {}),
          ...(payload.lastSavedHash ? { lastSavedHash: payload.lastSavedHash } : {})
        }
        this.drawioStates[tab.id] = state
        tab.isSaved = state.isSaved && !state.modified

        if (payload.saveError) {
          notice.notify({
            title: t('dialog.saveFailure'),
            message: payload.saveError,
            type: 'error',
            time: 20000,
            showConfirm: false
          })
        }

        if (state.isSaved) {
          const timer = autoSaveTimers.get(tab.id)
          if (timer) clearTimeout(timer)
          autoSaveTimers.delete(tab.id)
        } else if (state.modified && !state.isSaving) {
          this.HANDLE_DRAWIO_AUTO_SAVE({ id: tab.id, pathname: tab.pathname })
        }
        debouncedSendBufferedState()
      })
    },

    LISTEN_FOR_GEOGEBRA_STATE(): void {
      window.electron.ipcRenderer.on('mt::geogebra::state', (_, payload) => {
        if (!payload || typeof payload.filePath !== 'string') return
        const tab = this.tabs.find(
          (file) =>
            file.isGeoGebra && window.fileUtils.isSamePathSync(file.pathname, payload.filePath)
        )
        if (!tab) return
        const state: IGeoGebraState = {
          id: tab.id,
          pathname: tab.pathname,
          filename: tab.filename,
          modified: payload.modified === true,
          isSaved: payload.isSaved === true,
          isSaving: payload.isSaving === true,
          mode: payload.mode ?? tab.geoGebraMode ?? 'graphing',
          ...(payload.saveError ? { saveError: payload.saveError } : {}),
          ...(payload.lastSavedHash ? { lastSavedHash: payload.lastSavedHash } : {})
        }
        this.geogebraStates[tab.id] = state
        tab.isSaved = state.isSaved && !state.modified
        if (payload.saveError) {
          notice.notify({
            title: t('dialog.saveFailure'),
            message: payload.saveError,
            type: 'error',
            time: 20000,
            showConfirm: false
          })
        }
        if (state.isSaved) {
          const timer = autoSaveTimers.get(tab.id)
          if (timer) clearTimeout(timer)
          autoSaveTimers.delete(tab.id)
        } else if (state.modified && !state.isSaving) {
          this.HANDLE_GEOGEBRA_AUTO_SAVE({ id: tab.id, pathname: tab.pathname })
        }
        debouncedSendBufferedState()
      })
    },

    LISTEN_FOR_MINDMAP_STATE(): void {
      window.electron.ipcRenderer.on('mt::mindmap::state', (_, payload) => {
        if (!payload || typeof payload.filePath !== 'string') return
        const tab = this.tabs.find(
          (file) =>
            file.isMindMap && window.fileUtils.isSamePathSync(file.pathname, payload.filePath)
        )
        if (!tab) return

        const state: IMindMapState = {
          id: tab.id,
          pathname: tab.pathname,
          filename: tab.filename,
          modified: payload.modified === true,
          isSaved: payload.isSaved === true,
          isSaving: payload.isSaving === true,
          ...(payload.saveError ? { saveError: payload.saveError } : {}),
          ...(payload.lastSavedHash ? { lastSavedHash: payload.lastSavedHash } : {})
        }
        this.mindMapStates[tab.id] = state
        tab.isSaved = state.isSaved && !state.modified

        if (payload.saveError) {
          notice.notify({
            title: t('dialog.saveFailure'),
            message: payload.saveError,
            type: 'error',
            time: 20000,
            showConfirm: false
          })
        }

        if (state.isSaved) {
          const timer = autoSaveTimers.get(tab.id)
          if (timer) clearTimeout(timer)
          autoSaveTimers.delete(tab.id)
        } else if (state.modified && !state.isSaving) {
          this.HANDLE_MINDMAP_AUTO_SAVE({ id: tab.id, pathname: tab.pathname })
        }
        debouncedSendBufferedState()
      })
    },

    LISTEN_FOR_KDBX_STATE(): void {
      this.START_KDBX_AUTO_LOCK_TIMER()
      window.electron.ipcRenderer.on('mt::kdbx::state', (_, payload) => {
        if (!payload || typeof payload.filePath !== 'string') return
        const tab = this.tabs.find(
          (file) => file.isKdbx && window.fileUtils.isSamePathSync(file.pathname, payload.filePath)
        )
        if (!tab) return
        const previous = this.kdbxStates[tab.id]
        const isLocked = payload.locked === true
        let unlockedAt = previous?.unlockedAt
        let autoLockMinutes = previous?.autoLockMinutes
        if (isLocked) {
          unlockedAt = undefined
          autoLockMinutes = undefined
          delete this.kdbxCountdowns[tab.id]
        } else if (!unlockedAt) {
          unlockedAt = Date.now()
          autoLockMinutes = usePreferencesStore().kdbxAutoLockMinutes ?? 5
        }
        const state: IKdbxState = {
          id: tab.id,
          pathname: tab.pathname,
          filename: tab.filename,
          locked: isLocked,
          unlockedAt,
          autoLockMinutes,
          modified: payload.modified === true,
          isSaved: payload.isSaved === true,
          isSaving: payload.isSaving === true,
          ...(payload.saveError ? { saveError: payload.saveError } : {})
        }
        this.kdbxStates[tab.id] = state
        tab.isSaved = state.isSaved && !state.modified
        if (!isLocked) {
          this.CHECK_KDBX_AUTO_LOCK()
        }
        if (payload.saveError) {
          notice.notify({ title: t('dialog.saveFailure'), message: payload.saveError, type: 'error', time: 20000, showConfirm: false })
        }
        if (state.isSaved) {
          const timer = autoSaveTimers.get(tab.id)
          if (timer) clearTimeout(timer)
          autoSaveTimers.delete(tab.id)
        } else if (state.modified && !state.isSaving) {
          this.HANDLE_KDBX_AUTO_SAVE({ id: tab.id, pathname: tab.pathname })
        }
        debouncedSendBufferedState()
      })
    },

    START_KDBX_AUTO_LOCK_TIMER(): void {
      if (kdbxAutoLockTimer !== null) return
      kdbxAutoLockTimer = window.setInterval(() => {
        this.CHECK_KDBX_AUTO_LOCK()
      }, 1000)
    },

    STOP_KDBX_AUTO_LOCK_TIMER(): void {
      if (kdbxAutoLockTimer !== null) {
        clearInterval(kdbxAutoLockTimer)
        kdbxAutoLockTimer = null
      }
    },

    CHECK_KDBX_AUTO_LOCK(): void {
      const preferencesStore = usePreferencesStore()
      const now = Date.now()

      for (const tab of this.tabs) {
        if (!tab.isKdbx) continue
        const state = this.kdbxStates[tab.id]
        if (!state || state.locked || !state.unlockedAt) {
          if (this.kdbxCountdowns[tab.id]) {
            delete this.kdbxCountdowns[tab.id]
          }
          continue
        }

        const lockMinutes = state.autoLockMinutes ?? preferencesStore.kdbxAutoLockMinutes ?? 5
        const timeoutSec = lockMinutes * 60
        const elapsedSec = (now - state.unlockedAt) / 1000
        const remainingSec = Math.ceil(timeoutSec - elapsedSec)

        if (remainingSec <= 0) {
          delete this.kdbxCountdowns[tab.id]
          state.unlockedAt = undefined
          state.autoLockMinutes = undefined
          state.locked = true
          if (tab.pathname) {
            void window.electron.ipcRenderer.invoke('mt::kdbx::lock', tab.pathname)
          }
        } else {
          this.kdbxCountdowns[tab.id] = formatKdbxCountdown(remainingSec)
        }
      }
    },

    SET_KDBX_UNLOCKED(filePath: string): void {
      const tab = this.tabs.find(
        (file) => file.isKdbx && window.fileUtils.isSamePathSync(file.pathname, filePath)
      )
      if (!tab) return
      const state = this.kdbxStates[tab.id]
      if (state) {
        state.locked = false
        if (!state.unlockedAt) {
          state.unlockedAt = Date.now()
          state.autoLockMinutes = usePreferencesStore().kdbxAutoLockMinutes ?? 5
        }
      }
      this.CHECK_KDBX_AUTO_LOCK()
    },

    SET_KDBX_LOCKED(filePath: string): void {
      const tab = this.tabs.find(
        (file) => file.isKdbx && window.fileUtils.isSamePathSync(file.pathname, filePath)
      )
      if (!tab) return
      const state = this.kdbxStates[tab.id]
      if (state) {
        state.locked = true
        state.unlockedAt = undefined
        state.autoLockMinutes = undefined
      }
      delete this.kdbxCountdowns[tab.id]
    },

    LISTEN_FOR_PDF_STATE(): void {
      window.electron.ipcRenderer.on('mt::pdf::state', (_, payload) => {
        if (!payload || typeof payload.filePath !== 'string') return
        const tab = this.tabs.find(
          (file) =>
            file.isPdf && window.fileUtils.isSamePathSync(file.pathname, payload.filePath)
        )
        if (!tab) return

        const state: IPdfState = {
          id: tab.id,
          pathname: tab.pathname,
          filename: tab.filename,
          modified: payload.modified === true,
          isSaved: payload.isSaved === true,
          isSaving: payload.isSaving === true,
          page: payload.page,
          scale: payload.scale,
          rotation: payload.rotation,
          sidebarView: payload.sidebarView,
          ...(payload.saveError ? { saveError: payload.saveError } : {})
        }
        this.pdfStates[tab.id] = state
        tab.isSaved = state.isSaved && !state.modified
        if (this.currentFile?.id === tab.id) {
          this.currentFile.isSaved = tab.isSaved
        }

        if (payload.saveError) {
          notice.notify({
            title: t('dialog.saveFailure'),
            message: payload.saveError,
            type: 'error',
            time: 20000,
            showConfirm: false
          })
        }

        if (state.isSaved) {
          const timer = autoSaveTimers.get(tab.id)
          if (timer) clearTimeout(timer)
          autoSaveTimers.delete(tab.id)
        } else if (state.modified && !state.isSaving) {
          this.HANDLE_PDF_AUTO_SAVE({ id: tab.id, pathname: tab.pathname })
        }
        debouncedSendBufferedState()
      })
    },

    LISTEN_FOR_SAVE_CLOSE(): void {
      window.electron.ipcRenderer.on('mt::force-close-tabs-by-id', (_, tabIdList) => {
        if (Array.isArray(tabIdList) && tabIdList.length) {
          this.CLOSE_TABS(tabIdList)
        }
      })
    },

    ASK_FOR_SAVE_ALL(closeTabs: boolean): void {
      const { tabs } = this
      const projectStore = useProjectStore()
      const unsavedFiles = tabs
        .filter(
          (file) =>
            !file.isDrawing &&
            !file.isGeoGebra &&
            !file.isMindMap &&
            !file.isKdbx &&
            !file.isTerminal &&
            !file.isPdf &&
            !(file.isSaved && /[^\n]/.test(file.markdown))
        )
        .map((file) => {
          const { id, filename, pathname, markdown } = file
          const options = getOptionsFromState(file)
          return {
            id,
            filename,
            pathname,
            markdown,
            options,
            defaultPath: getRootFolderFromState(projectStore)
          }
        })

      const unsavedDrawioFiles = tabs.filter((file) => {
        if (!file.isDrawing) return false
        const state = this.drawioStates[file.id]
        return state ? state.modified || !state.isSaved : !file.isSaved
      })

      const unsavedMindMapFiles = tabs.filter((file) => {
        if (!file.isMindMap) return false
        const state = this.mindMapStates[file.id]
        return state ? state.modified || !state.isSaved : !file.isSaved
      })

      const unsavedKdbxFiles = tabs.filter((file) => {
        if (!file.isKdbx) return false
        const state = this.kdbxStates[file.id]
        return state ? state.modified || !state.isSaved : !file.isSaved
      })

      const unsavedPdfFiles = tabs.filter((file) => {
        if (!file.isPdf) return false
        const state = this.pdfStates[file.id]
        return state ? state.modified || !state.isSaved : !file.isSaved
      })

      if (closeTabs) {
        const savedTabIds = tabs
          .filter(
            (file) =>
              file.isSaved &&
              !unsavedDrawioFiles.some((item) => item.id === file.id) &&
              !unsavedMindMapFiles.some((item) => item.id === file.id) &&
              !unsavedKdbxFiles.some((item) => item.id === file.id) &&
              !unsavedPdfFiles.some((item) => item.id === file.id)
          )
          .map((file) => file.id)
        this.CLOSE_TABS(savedTabIds)
        if (unsavedFiles.length) {
          window.electron.ipcRenderer.send('mt::save-and-close-tabs', deepClone(unsavedFiles))
        }
        if (unsavedDrawioFiles.length) {
          void Promise.all(
            unsavedDrawioFiles.map((file) =>
              window.electron.ipcRenderer.invoke('mt::drawio::save-request', file.pathname)
            )
          ).then(() => this.CLOSE_TABS(unsavedDrawioFiles.map((file) => file.id)))
        }
        if (unsavedMindMapFiles.length) {
          void Promise.all(
            unsavedMindMapFiles.map((file) =>
              window.electron.ipcRenderer.invoke('mt::mindmap::save-request', file.pathname)
            )
          ).then(() => this.CLOSE_TABS(unsavedMindMapFiles.map((file) => file.id)))
        }
        if (unsavedKdbxFiles.length) {
          void Promise.all(
            unsavedKdbxFiles.map((file) =>
              window.electron.ipcRenderer.invoke('mt::kdbx::save', file.pathname)
            )
          ).then(() => this.CLOSE_TABS(unsavedKdbxFiles.map((file) => file.id)))
        }
        if (unsavedPdfFiles.length) {
          void Promise.all(
            unsavedPdfFiles.map((file) =>
              window.electron.ipcRenderer.invoke('mt::pdf::save-request', file.pathname)
            )
          ).then(() => this.CLOSE_TABS(unsavedPdfFiles.map((file) => file.id)))
        }
      } else {
        if (unsavedFiles.length) {
          window.electron.ipcRenderer.send('mt::save-tabs', deepClone(unsavedFiles))
        }
        void Promise.all(
          unsavedDrawioFiles.map((file) =>
            window.electron.ipcRenderer.invoke('mt::drawio::save-request', file.pathname)
          )
        )
        void Promise.all(
          unsavedMindMapFiles.map((file) =>
            window.electron.ipcRenderer.invoke('mt::mindmap::save-request', file.pathname)
          )
        )
        void Promise.all(
          unsavedKdbxFiles.map((file) =>
            window.electron.ipcRenderer.invoke('mt::kdbx::save', file.pathname)
          )
        )
        void Promise.all(
          unsavedPdfFiles.map((file) =>
            window.electron.ipcRenderer.invoke('mt::pdf::save-request', file.pathname)
          )
        )
      }
    },

    MOVE_FILE_TO(): void {
      if (!this.currentFile) return
      this.flushActiveEditor()
      const projectStore = useProjectStore()
      const { id, filename, pathname, markdown } = this.currentFile
      const options = getOptionsFromState(this.currentFile)
      const defaultPath = getRootFolderFromState(projectStore)
      if (!id) return
      if (!pathname) {
        // if current file is a newly created file, just save it!
        window.electron.ipcRenderer.send(
          'mt::response-file-save',
          id,
          filename,
          pathname,
          markdown,
          deepClone(options),
          defaultPath
        )
      } else {
        // if not, move to a new(maybe) folder
        window.electron.ipcRenderer.send('mt::response-file-move-to', { id, pathname })
      }
    },

    LISTEN_FOR_MOVE_TO(): void {
      window.electron.ipcRenderer.on('mt::editor-move-file', () => {
        this.MOVE_FILE_TO()
      })
      bus.on('mt::editor-move-file', () => {
        this.MOVE_FILE_TO()
      })
    },

    LISTEN_FOR_RENAME(): void {
      window.electron.ipcRenderer.on('mt::editor-rename-file', () => {
        this.RESPONSE_FOR_RENAME()
      })
      bus.on('mt::editor-rename-file', () => {
        this.RESPONSE_FOR_RENAME()
      })
    },

    RESPONSE_FOR_RENAME(): void {
      if (!this.currentFile) return
      this.flushActiveEditor()
      const projectStore = useProjectStore()
      const { id, filename, pathname, markdown } = this.currentFile
      const options = getOptionsFromState(this.currentFile)
      const defaultPath = getRootFolderFromState(projectStore)
      if (!id) return
      if (!pathname) {
        // if current file is a newly created file, just save it!
        window.electron.ipcRenderer.send(
          'mt::response-file-save',
          id,
          filename,
          pathname,
          markdown,
          deepClone(options),
          defaultPath
        )
      } else {
        bus.emit('rename')
      }
    },

    // ask for main process to rename this file to a new name `newFilename`
    RENAME(newFilename: string): void {
      if (!this.currentFile) return
      const { id, pathname, filename } = this.currentFile
      if (typeof filename === 'string' && filename !== newFilename) {
        const newPathname = window.path.join(window.path.dirname(pathname), newFilename)
        window.electron.ipcRenderer.send('mt::rename', {
          id,
          pathname,
          newPathname,
          currentFile: deepClone(this.currentFile)
        })
      }
    },

    /**
     * Update the pathname/filename of any tab whose pathname matches `src`.
     * Invoked from the sidebar rename flow (project.ts:RENAME_IN_SIDEBAR).
     */
    RENAME_IF_NEEDED({ src, dest }: { src: string; dest: string }): void {
      this.tabs.forEach((tab) => {
        const nextPath = replacePathPrefix(tab.pathname, src, dest)
        if (!window.fileUtils.isSamePathSync(nextPath, tab.pathname)) {
          tab.pathname = nextPath
          tab.filename = window.path.basename(nextPath)
          if (tab.isKdbx && this.kdbxStates[tab.id]) {
            this.kdbxStates[tab.id].pathname = nextPath
            this.kdbxStates[tab.id].filename = tab.filename
          }
          if (tab.isPdf && this.pdfStates[tab.id]) {
            this.pdfStates[tab.id].pathname = nextPath
            this.pdfStates[tab.id].filename = tab.filename
          }
          tab.notifications = tab.notifications.filter(
            (item) => item.exclusiveType !== 'file_changed'
          )
        }
      })
      if (this.currentFile != null) {
        const nextCurrentPath = replacePathPrefix(this.currentFile.pathname, src, dest)
        if (!window.fileUtils.isSamePathSync(nextCurrentPath, this.currentFile.pathname)) {
          this.currentFile.pathname = nextCurrentPath
          this.currentFile.filename = window.path.basename(nextCurrentPath)
        }
        window.DIRNAME = this.currentFile.pathname
          ? window.path.dirname(this.currentFile.pathname)
          : ''
      }
      debouncedSendBufferedState()
    },

    UPDATE_CURRENT_FILE(currentFile: IFileState): void {
      const oldCurrentFile = this.currentFile
      let didUpdateCurrentFile = false
      if (oldCurrentFile == null || oldCurrentFile.id !== currentFile.id) {
        const { id, markdown, cursor, history, pathname, scrollTop, blocks, muyaIndexCursor } =
          currentFile
        // Must run while `currentFile` still points at the outgoing tab, so its
        // flushed edit is attributed to that tab and not lost on switch (#2938).
        if (
          oldCurrentFile &&
          !oldCurrentFile.isDrawing &&
          !oldCurrentFile.isGeoGebra &&
          !oldCurrentFile.isMindMap &&
          !oldCurrentFile.isKdbx &&
          !oldCurrentFile.isTerminal &&
          !oldCurrentFile.isCodeFile &&
          !oldCurrentFile.isPdf
        ) {
          this.flushActiveEditor()
        }
        window.DIRNAME = pathname ? window.path.dirname(pathname) : ''
        this.currentFile = currentFile
        didUpdateCurrentFile = true

        if (!this.tabs.some((file) => file.id === currentFile.id)) {
          this.tabs.push(currentFile)
          this.updateTabIdToIndex()
        }

        if (
          !currentFile.isDrawing &&
          !currentFile.isGeoGebra &&
          !currentFile.isMindMap &&
          !currentFile.isKdbx &&
          !currentFile.isTerminal &&
          !currentFile.isCodeFile &&
          !currentFile.isPdf
        ) {
          bus.emit('file-changed', {
            id,
            markdown,
            cursor,
            muyaIndexCursor,
            renderCursor: true,
            history,
            scrollTop,
            blocks
          })
        } else if (currentFile.isTerminal && currentFile.terminalSessionId) {
          const terminalStore = useTerminalStore()
          terminalStore.activeSessionId = currentFile.terminalSessionId
        }
      }

      this.UPDATE_LINE_ENDING_MENU()
      if (didUpdateCurrentFile) {
        debouncedSendBufferedState()
      }
    },

    /**
     * Open a Draw.io document through the same tab model as Markdown files.
     * The blank markdown field is deliberate: Draw.io owns the XML in its
     * BrowserView and Muya must never render that XML as a document.
     */
    OPEN_DRAWIO_TAB({ filePath, title }: { filePath: string; title?: string }): void {
      const existingTab = this.tabs.find((tab) =>
        window.fileUtils.isSamePathSync(tab.pathname, filePath)
      )
      if (existingTab) {
        existingTab.isDrawing = true
        if (!this.drawioStates[existingTab.id]) {
          this.drawioStates[existingTab.id] = {
            id: existingTab.id,
            pathname: existingTab.pathname,
            filename: existingTab.filename,
            modified: false,
            isSaved: existingTab.isSaved,
            isSaving: false
          }
        }
        this.UPDATE_CURRENT_FILE(existingTab)
        return
      }

      const drawingTab = createDocumentState({
        pathname: filePath,
        filename: title || window.path.basename(filePath),
        markdown: '',
        isSaved: true,
        isDrawing: true
      })
      this.drawioStates[drawingTab.id] = {
        id: drawingTab.id,
        pathname: filePath,
        filename: title || window.path.basename(filePath),
        modified: false,
        isSaved: true,
        isSaving: false
      }
      this.UPDATE_CURRENT_FILE(drawingTab)
    },

    OPEN_GEOGEBRA_TAB({
      filePath,
      title,
      mode = 'graphing'
    }: {
      filePath: string
      title?: string
      mode?: GeoGebraMode
    }): void {
      const existingTab = this.tabs.find((tab) =>
        window.fileUtils.isSamePathSync(tab.pathname, filePath)
      )
      if (existingTab) {
        existingTab.isGeoGebra = true
        // The mode emitted after opening is the main process' mode detected
        // from the actual .ggb archive. It must replace any stale buffered
        // value so a restart cannot keep presenting a 3D file as 2D.
        existingTab.geoGebraMode = mode
        if (!this.geogebraStates[existingTab.id]) {
          this.geogebraStates[existingTab.id] = {
            id: existingTab.id,
            pathname: existingTab.pathname,
            filename: existingTab.filename,
            modified: false,
            isSaved: existingTab.isSaved,
            isSaving: false,
            mode
          }
        } else {
          this.geogebraStates[existingTab.id].mode = mode
        }
        this.UPDATE_CURRENT_FILE(existingTab)
        return
      }

      const tab = createDocumentState({
        pathname: filePath,
        filename: title || window.path.basename(filePath),
        markdown: '',
        isSaved: true,
        isGeoGebra: true,
        geoGebraMode: mode
      })
      this.geogebraStates[tab.id] = {
        id: tab.id,
        pathname: filePath,
        filename: title || window.path.basename(filePath),
        modified: false,
        isSaved: true,
        isSaving: false,
        mode
      }
      this.UPDATE_CURRENT_FILE(tab)
    },

    OPEN_MINDMAP_TAB({ filePath, title }: { filePath: string; title?: string }): void {
      const existingTab = this.tabs.find((tab) =>
        window.fileUtils.isSamePathSync(tab.pathname, filePath)
      )
      if (existingTab) {
        existingTab.isMindMap = true
        if (!this.mindMapStates[existingTab.id]) {
          this.mindMapStates[existingTab.id] = {
            id: existingTab.id,
            pathname: existingTab.pathname,
            filename: existingTab.filename,
            modified: false,
            isSaved: existingTab.isSaved,
            isSaving: false
          }
        }
        this.UPDATE_CURRENT_FILE(existingTab)
        return
      }

      const mindMapTab = createDocumentState({
        pathname: filePath,
        filename: title || window.path.basename(filePath),
        markdown: '',
        isSaved: true,
        isMindMap: true
      })
      this.mindMapStates[mindMapTab.id] = {
        id: mindMapTab.id,
        pathname: filePath,
        filename: title || window.path.basename(filePath),
        modified: false,
        isSaved: true,
        isSaving: false
      }
      this.UPDATE_CURRENT_FILE(mindMapTab)
    },

    OPEN_KDBX_TAB({ filePath, title }: { filePath: string; title?: string }): void {
      const existingTab = this.tabs.find((tab) =>
        window.fileUtils.isSamePathSync(tab.pathname, filePath)
      )
      if (existingTab) {
        existingTab.isKdbx = true
        if (!this.kdbxStates[existingTab.id]) {
          this.kdbxStates[existingTab.id] = {
            id: existingTab.id,
            pathname: existingTab.pathname,
            filename: existingTab.filename,
            locked: true,
            modified: false,
            isSaved: existingTab.isSaved,
            isSaving: false
          }
        }
        this.UPDATE_CURRENT_FILE(existingTab)
        return
      }

      const tab = createDocumentState({
        pathname: filePath,
        filename: title || window.path.basename(filePath),
        markdown: '',
        isSaved: true,
        isKdbx: true
      })
      this.kdbxStates[tab.id] = {
        id: tab.id,
        pathname: filePath,
        filename: tab.filename,
        locked: true,
        modified: false,
        isSaved: true,
        isSaving: false
      }
      this.UPDATE_CURRENT_FILE(tab)
    },

    OPEN_PDF_TAB({ filePath, title }: { filePath: string; title?: string }): void {
      const existingTab = this.tabs.find((tab) =>
        window.fileUtils.isSamePathSync(tab.pathname, filePath)
      )
      if (existingTab) {
        existingTab.isPdf = true
        if (!this.pdfStates[existingTab.id]) {
          this.pdfStates[existingTab.id] = {
            id: existingTab.id,
            pathname: existingTab.pathname,
            filename: existingTab.filename,
            modified: false,
            isSaved: existingTab.isSaved,
            isSaving: false
          }
        }
        this.UPDATE_CURRENT_FILE(existingTab)
        return
      }

      const pdfTab = createDocumentState({
        pathname: filePath,
        filename: title || window.path.basename(filePath),
        markdown: '',
        isSaved: true,
        isPdf: true
      })
      this.pdfStates[pdfTab.id] = {
        id: pdfTab.id,
        pathname: filePath,
        filename: title || window.path.basename(filePath),
        modified: false,
        isSaved: true,
        isSaving: false
      }
      this.UPDATE_CURRENT_FILE(pdfTab)
    },

    OPEN_TERMINAL_TAB({
      sessionId,
      title,
      config,
      kdbxEntryId
    }: {
      sessionId: string
      title?: string
      config?: any
      kdbxEntryId?: string
    }): void {
      const existingTab = this.tabs.find(
        (tab) => tab.isTerminal && tab.terminalSessionId === sessionId
      )
      if (existingTab) {
        if (title && existingTab.filename !== title) {
          existingTab.filename = title
        }
        if (config) {
          existingTab.terminalConfig = config
        }
        if (kdbxEntryId) {
          existingTab.terminalKdbxEntryId = kdbxEntryId
        }
        this.UPDATE_CURRENT_FILE(existingTab)
        return
      }

      const terminalTab = createDocumentState({
        pathname: `terminal://${sessionId}`,
        filename: title || '终端',
        markdown: '',
        isSaved: true,
        isTerminal: true,
        terminalSessionId: sessionId,
        terminalConfig: config,
        terminalKdbxEntryId: kdbxEntryId
      })
      this.UPDATE_CURRENT_FILE(terminalTab)
    },

    // This events are only used during window creation.
    LISTEN_FOR_BOOTSTRAP_WINDOW(): void {
      const preferencesStore = usePreferencesStore()
      const layoutStore = useLayoutStore()
      const projectStore = useProjectStore()
      const mainStore = useMainStore()
      const applyBootstrapConfig = (config: BootstrapEditorConfig): void => {
        const {
          addBlankTab,
          requireWorkspaceSelection,
          markdownList,
          lineEnding,
          sourceCodeModeEnabled
        } = config

        window.electron.ipcRenderer.send('mt::window-initialized')
        mainStore.SET_INITIALIZED()
        preferencesStore.SET_USER_PREFERENCE({ endOfLine: lineEnding })
        layoutStore.SET_LAYOUT({
          rightColumn: 'files'
        })
        layoutStore.DISPATCH_LAYOUT_MENU_ITEMS()
        preferencesStore.SET_MODE({
          type: 'sourceCode',
          checked: !!sourceCodeModeEnabled
        })

        if (requireWorkspaceSelection) {
          return
        }

        if (addBlankTab) {
          this.NEW_UNTITLED_TAB({ selected: true })
        } else if (markdownList.length) {
          let isFirst = true
          for (const md of markdownList) {
            this.NEW_UNTITLED_TAB({
              markdown: md,
              selected: isFirst
            })
            isFirst = false
          }
        }
      }

      // Register runtime commands directly on commandCenterStore so registration
      // never depends on listener initialization order or language changes.
      const commandCenterStore = useCommandCenterStore()
      commandCenterStore.REGISTER_COMMAND(new FileEncodingCommand(this))
      commandCenterStore.REGISTER_COMMAND(
        new QuickOpenCommand({
          editor: this,
          preferences: preferencesStore,
          project: projectStore
        })
      )
      commandCenterStore.REGISTER_COMMAND(new LineEndingCommand(this))
      commandCenterStore.REGISTER_COMMAND(new TrailingNewlineCommand(this))

      setTimeout(() => {
        window.electron.ipcRenderer.send('mt::request-keybindings')
        commandCenterStore.SORT_COMMANDS()
      }, 200)

      window.electron.ipcRenderer.on('mt::bootstrap-editor', (_, config) => {
        applyBootstrapConfig(config as BootstrapEditorConfig)
      })

      if (window.marknotepro?.env?.standalone) {
        setTimeout(() => {
          applyBootstrapConfig({
            addBlankTab: true,
            markdownList: [],
            lineEnding: 'lf',
            sourceCodeModeEnabled: false
          })
        }, 0)
      }
    },

    // Open a new tab, optionally with content.
    LISTEN_FOR_NEW_TAB(): void {
      window.electron.ipcRenderer.on(
        'mt::open-new-tab',
        (_, markdownDocument, options = {}, selected = true) => {
          if (markdownDocument) {
            // Create tab with content.
            this.NEW_TAB_WITH_CONTENT({ markdownDocument, options, selected })
          } else {
            // Fallback: create a blank tab and always select it
            this.NEW_UNTITLED_TAB({})
          }
        }
      )

      window.electron.ipcRenderer.on(
        'mt::new-untitled-tab',
        (_, selected = true, markdown = '') => {
          // Create a blank tab
          this.NEW_UNTITLED_TAB({ markdown, selected })
        }
      )
      bus.on('mt::new-untitled-tab', (payload) => {
        const { selected = true, markdown = '' } =
          (payload as { selected?: boolean; markdown?: string } | undefined) ?? {}
        this.NEW_UNTITLED_TAB({ markdown, selected })
      })
    },

    CLOSE_TAB(file: IFileState | null = null): void {
      const target = file ?? this.currentFile
      if (target === null) return

      if (target.isDrawing && !target.isSaved) {
        void window.electron.ipcRenderer
          .invoke('mt::drawio::save-request', target.pathname)
          .catch((error) => console.error('Failed to save Draw.io tab before closing', error))
          .finally(() => this.FORCE_CLOSE_TAB(target))
        return
      }

      if (target.isGeoGebra && !target.isSaved) {
        void window.electron.ipcRenderer
          .invoke('mt::geogebra::save-request', target.pathname)
          .catch((error) => console.error('Failed to save GeoGebra tab before closing', error))
          .finally(() => this.FORCE_CLOSE_TAB(target))
        return
      }

      if (target.isMindMap && !target.isSaved) {
        void window.electron.ipcRenderer
          .invoke('mt::mindmap::save-request', target.pathname)
          .catch((error) => console.error('Failed to save MindMap tab before closing', error))
          .finally(() => this.FORCE_CLOSE_TAB(target))
        return
      }
      if (target.isKdbx && !target.isSaved) {
        void window.electron.ipcRenderer
          .invoke('mt::kdbx::save', target.pathname)
          .catch((error) => console.error('Failed to save KDBX tab before closing', error))
          .finally(() => this.FORCE_CLOSE_TAB(target))
        return
      }
      if (target.isPdf && !target.isSaved) {
        void window.electron.ipcRenderer
          .invoke('mt::pdf::save-request', target.pathname)
          .catch((error) => console.error('Failed to save PDF tab before closing', error))
          .finally(() => this.FORCE_CLOSE_TAB(target))
        return
      }

      if (target.isSaved) {
        this.FORCE_CLOSE_TAB(target)
      } else {
        this.CLOSE_UNSAVED_TAB(target)
      }
    },

    LISTEN_FOR_CLOSE_TAB(): void {
      window.electron.ipcRenderer.on('mt::editor-close-tab', () => {
        this.CLOSE_TAB()
      })
      bus.on('mt::editor-close-tab', () => {
        this.CLOSE_TAB()
      })
    },

    LISTEN_FOR_TAB_CYCLE(): void {
      window.electron.ipcRenderer.on('mt::tabs-cycle-left', () => {
        this.CYCLE_TABS(false)
      })
      window.electron.ipcRenderer.on('mt::tabs-cycle-right', () => {
        this.CYCLE_TABS(true)
      })
      bus.on('mt::tabs-cycle-left', () => {
        this.CYCLE_TABS(false)
      })
      bus.on('mt::tabs-cycle-right', () => {
        this.CYCLE_TABS(true)
      })
    },

    LISTEN_FOR_SWITCH_TABS(): void {
      window.electron.ipcRenderer.on('mt::switch-tab-by-index', (_, index) => {
        this.SWITCH_TAB_BY_INDEX(index)
      })
      window.electron.ipcRenderer.on('mt::switch-tab-by-file_path', (_, filePath) => {
        this.SWITCH_TAB_BY_FILEPATH(filePath)
      })
    },

    FORCE_CLOSE_TAB(file: IFileState): void {
      const { tabs, currentFile } = this
      const index = tabs.findIndex((t) => t.id === file.id)
      if (index > -1) {
        tabs.splice(index, 1)
        this.updateTabIdToIndex()
      }

      if (file.id && autoSaveTimers.has(file.id)) {
        const timer = autoSaveTimers.get(file.id)
        if (timer) clearTimeout(timer)
        autoSaveTimers.delete(file.id)
      }

      if (file.isDrawing) {
        delete this.drawioStates[file.id]
        if (file.pathname) {
          void window.electron.ipcRenderer.invoke('mt::drawio::close-file', file.pathname)
        }
      }

      if (file.isGeoGebra) {
        delete this.geogebraStates[file.id]
        if (file.pathname) {
          void window.electron.ipcRenderer.invoke('mt::geogebra::close-file', file.pathname)
        }
      }

      if (file.isMindMap) {
        delete this.mindMapStates[file.id]
        if (file.pathname) {
          void window.electron.ipcRenderer.invoke('mt::mindmap::close-file', file.pathname)
        }
      }

      if (file.isKdbx) {
        delete this.kdbxStates[file.id]
        delete this.kdbxCountdowns[file.id]
        if (file.pathname) void window.electron.ipcRenderer.invoke('mt::kdbx::lock', file.pathname)
      }

      if (file.isPdf) {
        delete this.pdfStates[file.id]
        if (file.pathname) {
          void window.electron.ipcRenderer.invoke('mt::pdf::close-file', file.pathname)
        }
      }

      if (file.isTerminal) {
        if (file.terminalSessionId) {
          const terminalStore = useTerminalStore()
          void terminalStore.disconnect(file.terminalSessionId)
        }
      }

      this.updateTabIdToIndex() // Update before sending it out to prevent stale mappings.

      if (currentFile && file.id === currentFile.id) {
        const fileState: IFileState | null =
          this.tabs[index] ?? this.tabs[index - 1] ?? this.tabs[0] ?? null
        this.currentFile = fileState
        if (
          fileState &&
          !fileState.isDrawing &&
          !fileState.isGeoGebra &&
          !fileState.isMindMap &&
          !fileState.isKdbx &&
          !fileState.isTerminal &&
          !fileState.isCodeFile &&
          !fileState.isPdf &&
          typeof fileState.markdown === 'string'
        ) {
          const { id, markdown, cursor, history, pathname, scrollTop, blocks, muyaIndexCursor } =
            fileState
          window.DIRNAME = pathname ? window.path.dirname(pathname) : ''
          bus.emit('file-changed', {
            id,
            markdown,
            cursor,
            muyaIndexCursor,
            renderCursor: true,
            history,
            scrollTop,
            blocks
          })
        } else if (fileState?.isTerminal && fileState.terminalSessionId) {
          const terminalStore = useTerminalStore()
          terminalStore.activeSessionId = fileState.terminalSessionId
          window.DIRNAME = ''
        } else {
          window.DIRNAME = ''
        }
      }

      if (this.tabs.length === 0) {
        this.listToc = []
        this.toc = []
      }

      const { pathname } = file
      if (pathname) {
        window.electron.ipcRenderer.send('mt::window-tab-closed', pathname)
      }
      debouncedSendBufferedState()
    },

    CLOSE_UNSAVED_TAB(file: IFileState): void {
      if (file.isDrawing) {
        void window.electron.ipcRenderer
          .invoke('mt::drawio::save-request', file.pathname)
          .catch((error) => console.error('Failed to save Draw.io tab before closing', error))
          .finally(() => this.FORCE_CLOSE_TAB(file))
        return
      }
      if (file.isGeoGebra) {
        void window.electron.ipcRenderer
          .invoke('mt::geogebra::save-request', file.pathname)
          .catch((error) => console.error('Failed to save GeoGebra tab before closing', error))
          .finally(() => this.FORCE_CLOSE_TAB(file))
        return
      }
      if (file.isMindMap) {
        void window.electron.ipcRenderer
          .invoke('mt::mindmap::save-request', file.pathname)
          .catch((error) => console.error('Failed to save MindMap tab before closing', error))
          .finally(() => this.FORCE_CLOSE_TAB(file))
        return
      }
      if (file.isKdbx) {
        void window.electron.ipcRenderer
          .invoke('mt::kdbx::save', file.pathname)
          .catch((error) => console.error('Failed to save KDBX tab before closing', error))
          .finally(() => this.FORCE_CLOSE_TAB(file))
        return
      }
      if (file.isPdf) {
        void window.electron.ipcRenderer
          .invoke('mt::pdf::save-request', file.pathname)
          .catch((error) => console.error('Failed to save PDF tab before closing', error))
          .finally(() => this.FORCE_CLOSE_TAB(file))
        return
      }
      const { id, pathname, filename, markdown } = file
      const options = getOptionsFromState(file)
      window.electron.ipcRenderer.send('mt::save-and-close-tabs', [
        { id, pathname, filename, markdown, options: deepClone(options) }
      ])
    },

    CLOSE_OTHER_TABS(file: IFileState): void {
      this.tabs
        .filter((f) => f.id !== file.id)
        .forEach((tab) => {
          this.CLOSE_TAB(tab)
        })
    },

    CLOSE_SAVED_TABS(): void {
      this.tabs
        .filter((f) => f.isSaved)
        .forEach((tab) => {
          this.CLOSE_TAB(tab)
        })
    },

    CLOSE_ALL_TABS(): void {
      this.tabs.slice().forEach((tab) => {
        this.CLOSE_TAB(tab)
      })
    },

    CLOSE_TABS(tabIdList: string[]): void {
      if (!tabIdList || tabIdList.length === 0) return

      let tabIndex = 0
      tabIdList.forEach((id) => {
        const index = this.tabs.findIndex((f) => f.id === id)
        if (index === -1) return

        const closed = this.tabs[index]
        const { pathname } = closed ?? { pathname: '' }

        if (closed?.isDrawing) {
          delete this.drawioStates[closed.id]
          if (pathname) {
            void window.electron.ipcRenderer.invoke('mt::drawio::close-file', pathname)
          }
        }

        if (closed?.isGeoGebra) {
          delete this.geogebraStates[closed.id]
          if (pathname) {
            void window.electron.ipcRenderer.invoke('mt::geogebra::close-file', pathname)
          }
        }

        if (closed?.isMindMap) {
          delete this.mindMapStates[closed.id]
          if (pathname) {
            void window.electron.ipcRenderer.invoke('mt::mindmap::close-file', pathname)
          }
        }
        if (closed?.isKdbx) {
          delete this.kdbxStates[closed.id]
          delete this.kdbxCountdowns[closed.id]
          if (pathname) void window.electron.ipcRenderer.invoke('mt::kdbx::lock', pathname)
        }

        if (closed?.isPdf) {
          delete this.pdfStates[closed.id]
          if (pathname) {
            void window.electron.ipcRenderer.invoke('mt::pdf::close-file', pathname)
          }
        }

        if (closed?.isTerminal) {
          if (closed.terminalSessionId) {
            const terminalStore = useTerminalStore()
            void terminalStore.disconnect(closed.terminalSessionId)
          }
        }

        if (pathname) {
          window.electron.ipcRenderer.send('mt::window-tab-closed', pathname)
        }

        this.tabs.splice(index, 1)
        if (this.currentFile?.id === id) {
          this.currentFile = null
          window.DIRNAME = ''
          if (tabIdList.length === 1) {
            tabIndex = index
          }
        }
      })

      this.updateTabIdToIndex() // Update before sending it out to prevent stale mappings.

      if (this.currentFile == null && this.tabs.length > 0) {
        this.currentFile = this.tabs[tabIndex] ?? this.tabs[tabIndex - 1] ?? this.tabs[0] ?? null
        if (
          this.currentFile &&
          !this.currentFile.isDrawing &&
          !this.currentFile.isGeoGebra &&
          !this.currentFile.isMindMap &&
          !this.currentFile.isKdbx &&
          !this.currentFile.isTerminal &&
          !this.currentFile.isCodeFile &&
          !this.currentFile.isPdf &&
          typeof this.currentFile.markdown === 'string'
        ) {
          const { id, markdown, cursor, history, pathname, scrollTop, blocks, muyaIndexCursor } =
            this.currentFile
          window.DIRNAME = pathname ? window.path.dirname(pathname) : ''
          bus.emit('file-changed', {
            id,
            markdown,
            cursor,
            muyaIndexCursor,
            renderCursor: true,
            history,
            scrollTop,
            blocks
          })
        } else if (this.currentFile?.isTerminal && this.currentFile.terminalSessionId) {
          const terminalStore = useTerminalStore()
          terminalStore.activeSessionId = this.currentFile.terminalSessionId
          window.DIRNAME = ''
        }
      }

      if (this.tabs.length === 0) {
        this.listToc = []
        this.toc = []
      }
      debouncedSendBufferedState()
    },

    CLOSE_TABS_BY_PATH(pathname: string, options: { includeDescendants?: boolean } = {}): void {
      if (!pathname) return

      const { includeDescendants = false } = options
      const targetPath = window.path.normalize(pathname)
      const tabIdList = this.tabs
        .filter((tab) => {
          if (!tab.pathname) return false
          const tabPath = window.path.normalize(tab.pathname)
          if (window.fileUtils.isSamePathSync(tabPath, targetPath)) return true
          return includeDescendants && isPathDescendantOf(tabPath, targetPath)
        })
        .map((tab) => tab.id)

      this.CLOSE_TABS(tabIdList)
    },

    EXCHANGE_TABS_BY_ID(tabIDs: { fromId: string; toId: string | null }): void {
      const { fromId, toId } = tabIDs
      const { tabs } = this
      const moveItem = <T>(arr: T[], from: number, to: number): boolean => {
        if (from === to) return true
        const len = arr.length
        const item = arr.splice(from, 1)
        if (item.length === 0) return false

        arr.splice(to, 0, item[0]!)
        return arr.length === len
      }

      const fromIndex = tabs.findIndex((t) => t.id === fromId)
      if (fromIndex === -1) return

      if (!toId) {
        moveItem(tabs, fromIndex, tabs.length - 1)
      } else {
        const toIndex = tabs.findIndex((t) => t.id === toId)
        if (toIndex === -1) return
        const realToIndex = fromIndex < toIndex ? toIndex - 1 : toIndex
        moveItem(tabs, fromIndex, realToIndex)
      }
      this.updateTabIdToIndex()
      debouncedSendBufferedState()
    },

    RENAME_FILE(file: IFileState): void {
      this.UPDATE_CURRENT_FILE(file)
      bus.emit('rename')
    },

    // Direction is a boolean where false is left and true right.
    CYCLE_TABS(direction: boolean): void {
      const { tabs, currentFile } = this
      if (tabs.length <= 1) {
        return
      }

      const currentIndex = tabs.findIndex((t) => t.id === currentFile?.id)
      if (currentIndex === -1) {
        console.error('CYCLE_TABS: Cannot find current tab index.')
        return
      }

      let nextTabIndex = 0
      if (!direction) {
        // Switch tab to the left.
        nextTabIndex = currentIndex === 0 ? tabs.length - 1 : currentIndex - 1
      } else {
        // Switch tab to the right.
        nextTabIndex = (currentIndex + 1) % tabs.length
      }

      const nextTab = tabs[nextTabIndex]
      if (!nextTab || !nextTab.id) {
        console.error(`CYCLE_TABS: Cannot find next tab (index="${nextTabIndex}").`)
        return
      }

      this.UPDATE_CURRENT_FILE(nextTab)
    },

    SWITCH_TAB_BY_FILEPATH(filePath: string): void {
      const { tabs } = this

      if (!filePath) {
        console.warn('Invalid file path:', filePath)
        return
      }

      const nextTabIndex = tabs.findIndex((t) => t.pathname === filePath)
      if (nextTabIndex === -1) {
        console.error('Cannot find tab with pathname:', filePath)
        return
      }
      const next = tabs[nextTabIndex]
      if (next) this.UPDATE_CURRENT_FILE(next)
    },

    SWITCH_TAB_BY_INDEX(nextTabIndex: number): void {
      const { tabs, currentFile } = this
      if (nextTabIndex < 0 || nextTabIndex >= tabs.length) {
        console.warn('Invalid tab index:', nextTabIndex)
        return
      }

      const currentIndex = tabs.findIndex((t) => t.id === currentFile?.id)
      if (currentIndex === -1) {
        console.error('Cannot find current tab index.')
        return
      }

      const nextTab = tabs[nextTabIndex]
      if (!nextTab || !nextTab.id) {
        console.error(`Cannot find tab by index="${nextTabIndex}".`)
        return
      }
      this.UPDATE_CURRENT_FILE(nextTab)
    },

    /**
     * Create a new untitled tab, optionally seeded with markdown content.
     */
    NEW_UNTITLED_TAB({
      markdown: markdownString,
      selected
    }: {
      markdown?: string
      selected?: boolean
    }): void {
      if (selected == null) {
        selected = true
      }

      this.SHOW_TAB_VIEW(false)

      const preferencesStore = usePreferencesStore()
      const { defaultEncoding, endOfLine } = preferencesStore
      const fileState = getBlankFileState(
        this.tabs,
        defaultEncoding,
        endOfLine,
        markdownString ?? null
      )

      if (selected) {
        const { id, markdown } = fileState
        this.UPDATE_CURRENT_FILE(fileState)
        bus.emit('file-loaded', { id, markdown })
      } else {
        this.tabs.push(fileState)
        this.updateTabIdToIndex()
        debouncedSendBufferedState()
      }
    },

    /**
     * Create a new tab from the given markdown document.
     */
    NEW_TAB_WITH_CONTENT({
      markdownDocument,
      options = {},
      selected
    }: {
      markdownDocument: MarkdownDocument | null | undefined
      options?: TabOptions
      selected?: boolean
    }): void {
      if (!markdownDocument) {
        console.warn('Cannot create a file tab without a markdown document!')
        this.NEW_UNTITLED_TAB({})
        return
      }

      if (typeof selected === 'undefined') {
        selected = true
      }

      const { currentFile, tabs } = this
      const { pathname } = markdownDocument
      const existingTab = tabs.find((t) =>
        window.fileUtils.isSamePathSync(t.pathname, pathname ?? '')
      )
      if (existingTab) {
        this.UPDATE_CURRENT_FILE(existingTab)
        return
      }

      let keepTabBarState = false
      if (currentFile) {
        const { isSaved, pathname: cfPath } = currentFile
        if (isSaved && !cfPath) {
          keepTabBarState = true
          this.FORCE_CLOSE_TAB(currentFile)
        }
      }

      if (!keepTabBarState) {
        this.SHOW_TAB_VIEW(false)
      }

      const { markdown, isMixedLineEndings } = markdownDocument
      const docState = createDocumentState(
        Object.assign(
          {},
          markdownDocument as unknown as Record<string, unknown>,
          options as Record<string, unknown>
        )
      )
      const { id, cursor } = docState

      if (selected) {
        this.UPDATE_CURRENT_FILE(docState)
        if (!docState.isCodeFile) {
          bus.emit('file-loaded', { id, markdown, cursor })
        }
      } else {
        this.tabs.push(docState)
        this.updateTabIdToIndex()
        debouncedSendBufferedState()
      }

      if (isMixedLineEndings) {
        const { filename, lineEnding } = markdownDocument
        if (typeof lineEnding === 'string') {
          this.pushTabNotification({
            tabId: id,
            msg: t('store.editor.mixedLineEndingsNormalized', {
              name: filename,
              lineEnding: lineEnding.toUpperCase()
            })
          })
        }
      }
    },

    SHOW_TAB_VIEW(always: boolean): void {
      void always
    },

    SET_SAVE_STATUS_WHEN_REMOVE({ pathname }: { pathname: string }): void {
      let didUpdateSaveStatus = false
      this.tabs.forEach((f) => {
        if (f.pathname === pathname) {
          f.isSaved = false
          didUpdateSaveStatus = true
        }
      })
      if (didUpdateSaveStatus) {
        debouncedSendBufferedState()
      }
    },

    /**
     * Replaces the table of contents with a fresh snapshot from the engine.
     *
     * Used on file load and tab switch, where the engine fires no `json-change`
     * event (so `LISTEN_FOR_CONTENT_CHANGE` never runs and the TOC would
     * otherwise stay empty until the first edit). Assigns unconditionally: this
     * is a re-seed on load/switch, so there is no `equal` guard to short-circuit
     * — the incoming snapshot always wins, even if it happens to deep-equal the
     * current TOC.
     * @param toc Flat list of headings returned by `muya.getTOC()`.
     */
    UPDATE_TOC(toc: TocItem[]): void {
      const displayToc = getDisplayToc(toc ?? [], this.currentFile)
      this.listToc = displayToc
      this.toc = listToTree<TocItem>(displayToc)
    },

    TOGGLE_HEADING_NUMBERING(): void {
      const file = this.currentFile
      if (!file || file.isDrawing || file.isGeoGebra || file.isMindMap || file.isPdf) return
      file.showHeadingNumbers = !file.showHeadingNumbers
      bus.emit('heading-numbering-display-changed')
      debouncedSendBufferedState()
    },

    TOGGLE_HEADING_NUMBERING_TOP_LEVEL(): void {
      const file = this.currentFile
      if (!file || file.isDrawing || file.isGeoGebra || file.isMindMap || file.isPdf || !file.showHeadingNumbers) return
      file.headingNumberingIncludesTopLevel = !file.headingNumberingIncludesTopLevel
      bus.emit('heading-numbering-display-changed')
      debouncedSendBufferedState()
    },

    // Content change from realtime preview editor and source code editor
    // There is a chance that this event is fired AFTER the tab is switched.
    LISTEN_FOR_CONTENT_CHANGE({
      id,
      markdown,
      wordCount,
      cursor,
      muyaIndexCursor,
      history,
      toc,
      blocks
    }: ContentChangePayload): void {
      const preferencesStore = usePreferencesStore()
      const { autoSave } = preferencesStore
      if (!id) {
        throw new Error('Listen for document change but id was not set!')
      } else if (this.tabs.length === 0) {
        return
      } else if (!(id in this.tabIdToIndex)) {
        // This only happens when the sourceCode tries to write a stale id via prepareTabSwitch() but the tab
        // has already been closed. In this case we can safely ignore the update.
        return
      }

      const tab = this.tabs[this.tabIdToIndex[id]!]
      if (!tab) return

      const { filename, pathname, markdown: oldMarkdown, trimTrailingNewline } = tab

      // A trailing blank paragraph is real editor content. Preserve it so
      // pressing Enter at the end (or deleting that empty line) participates
      // in dirty tracking and survives tab switches. Once such content is in
      // the tab, keep preserving it on later edits instead of applying the old
      // single-final-newline rule and silently deleting the empty paragraph.
      const oldTrailingNewlinesArePreserved =
        adjustTrailingNewlines(oldMarkdown, trimTrailingNewline) !== oldMarkdown
      const hasEditableTrailingBlankParagraph = hasTrailingEmptyParagraph(blocks)

      if (!oldTrailingNewlinesArePreserved && !hasEditableTrailingBlankParagraph) {
        markdown = adjustTrailingNewlines(markdown, trimTrailingNewline)
      }
      tab.markdown = markdown

      if (wordCount) tab.wordCount = wordCount
      if (cursor) tab.cursor = cursor
      if (muyaIndexCursor) tab.muyaIndexCursor = muyaIndexCursor
      if (history) tab.history = history
      if (blocks) tab.blocks = blocks

      // Only update TOC if it's the current file
      const displayToc = toc ? getDisplayToc(toc, this.currentFile) : undefined
      if (id === this.currentFile?.id && displayToc && !equal(displayToc, this.listToc)) {
        this.listToc = displayToc
        this.toc = listToTree<TocItem>(displayToc)
      }

      const lastEditIndex = tab.history.lastEditIndex
      const editEntry =
        typeof lastEditIndex === 'number' && lastEditIndex >= 0
          ? tab.history.stack[lastEditIndex]
          : undefined
      const historyMarksDirty =
        (typeof lastEditIndex === 'number' &&
          lastEditIndex >= 0 &&
          editEntry !== undefined &&
          editEntry.id !== tab.lastSavedHistoryId) ||
        (lastEditIndex === -1 &&
          tab.lastSavedHistoryId !== -1 &&
          tab.lastSavedHistoryId !== tab.history.lastInitIndex) // Edge Case: Undo to original content (lastEditIndex === -1) after saving means we cant use the lastEditIndex. Compare it against the lastInitIndex instead.
      const isDirty = history === undefined ? markdown !== oldMarkdown : historyMarksDirty
      if (isDirty) {
        tab.isSaved = false
        if (pathname && autoSave) {
          const options = getOptionsFromState(tab)
          this.HANDLE_AUTO_SAVE({
            id,
            filename,
            pathname,
            markdown,
            options
          })
        }
      } else if (history !== undefined && tab.lastSavedHistoryId !== -1) {
        // Check here is to prevent it from overriding a restored .isSaved state
        tab.isSaved = true // An undo can trigger this
      }
      debouncedSendBufferedState()
    },

    HANDLE_DRAWIO_AUTO_SAVE({ id, pathname }: { id: string; pathname: string }): void {
      const preferencesStore = usePreferencesStore()
      if (!preferencesStore.autoSave || !id || !pathname) return

      if (autoSaveTimers.has(id)) {
        const timer = autoSaveTimers.get(id)
        if (timer) clearTimeout(timer)
        autoSaveTimers.delete(id)
      }

      const timer = setTimeout(() => {
        autoSaveTimers.delete(id)
        const tab = this.tabs.find((item) => item.id === id)
        const state = this.drawioStates[id]
        if (tab?.isDrawing && state?.modified && !state.isSaving) {
          void window.electron.ipcRenderer
            .invoke('mt::drawio::save-request', pathname)
            .catch((error) => console.error('Draw.io 自动保存失败', error))
        }
      }, preferencesStore.autoSaveDelay)
      autoSaveTimers.set(id, timer)
    },

    HANDLE_GEOGEBRA_AUTO_SAVE({ id, pathname }: { id: string; pathname: string }): void {
      const preferencesStore = usePreferencesStore()
      if (!preferencesStore.autoSave || !id || !pathname) return
      if (autoSaveTimers.has(id)) {
        const timer = autoSaveTimers.get(id)
        if (timer) clearTimeout(timer)
        autoSaveTimers.delete(id)
      }
      const timer = setTimeout(() => {
        autoSaveTimers.delete(id)
        const tab = this.tabs.find((item) => item.id === id)
        const state = this.geogebraStates[id]
        if (tab?.isGeoGebra && state?.modified && !state.isSaving) {
          void window.electron.ipcRenderer
            .invoke('mt::geogebra::save-request', pathname)
            .catch((error) => console.error('GeoGebra 自动保存失败', error))
        }
      }, preferencesStore.autoSaveDelay)
      autoSaveTimers.set(id, timer)
    },

    HANDLE_MINDMAP_AUTO_SAVE({ id, pathname }: { id: string; pathname: string }): void {
      const preferencesStore = usePreferencesStore()
      if (!preferencesStore.autoSave || !id || !pathname) return
      if (autoSaveTimers.has(id)) {
        const timer = autoSaveTimers.get(id)
        if (timer) clearTimeout(timer)
        autoSaveTimers.delete(id)
      }
      const timer = setTimeout(() => {
        autoSaveTimers.delete(id)
        const tab = this.tabs.find((item) => item.id === id)
        const state = this.mindMapStates[id]
        if (tab?.isMindMap && state?.modified && !state.isSaving) {
          void window.electron.ipcRenderer
            .invoke('mt::mindmap::save-request', pathname)
            .catch((error) => console.error('思维导图自动保存失败', error))
        }
      }, preferencesStore.autoSaveDelay)
      autoSaveTimers.set(id, timer)
    },

    HANDLE_KDBX_AUTO_SAVE({ id, pathname }: { id: string; pathname: string }): void {
      const preferencesStore = usePreferencesStore()
      if (!preferencesStore.autoSave || !id || !pathname) return
      if (autoSaveTimers.has(id)) {
        const timer = autoSaveTimers.get(id)
        if (timer) clearTimeout(timer)
        autoSaveTimers.delete(id)
      }
      const timer = setTimeout(() => {
        autoSaveTimers.delete(id)
        const tab = this.tabs.find((item) => item.id === id)
        const state = this.kdbxStates[id]
        if (tab?.isKdbx && state?.modified && !state.isSaving) {
          void window.electron.ipcRenderer
            .invoke('mt::kdbx::save', pathname)
            .catch((error) => console.error('KDBX 自动保存失败', error))
        }
      }, preferencesStore.autoSaveDelay)
      autoSaveTimers.set(id, timer)
    },

    HANDLE_PDF_AUTO_SAVE({ id, pathname }: { id: string; pathname: string }): void {
      const preferencesStore = usePreferencesStore()
      if (!preferencesStore.autoSave || !id || !pathname) return
      if (autoSaveTimers.has(id)) {
        const timer = autoSaveTimers.get(id)
        if (timer) clearTimeout(timer)
        autoSaveTimers.delete(id)
      }
      const timer = setTimeout(() => {
        autoSaveTimers.delete(id)
        const tab = this.tabs.find((item) => item.id === id)
        const state = this.pdfStates[id]
        if (tab?.isPdf && state?.modified && !state.isSaving) {
          void window.electron.ipcRenderer
            .invoke('mt::pdf::save-request', pathname)
            .catch((error) => console.error('PDF 自动保存失败', error))
        }
      }, preferencesStore.autoSaveDelay)
      autoSaveTimers.set(id, timer)
    },

    HANDLE_AUTO_SAVE({ id, filename, pathname, markdown, options }: AutoSavePayload): void {
      if (!id || !pathname) {
        throw new Error('HANDLE_AUTO_SAVE: Invalid tab.')
      }

      const preferencesStore = usePreferencesStore()
      const projectStore = useProjectStore()
      const { autoSaveDelay } = preferencesStore

      if (autoSaveTimers.has(id)) {
        const timer = autoSaveTimers.get(id)
        clearTimeout(timer)
        autoSaveTimers.delete(id)
      }

      const timer = setTimeout(() => {
        autoSaveTimers.delete(id)

        const tab = this.tabs.find((t) => t.id === id)
        if (tab && !tab.isSaved) {
          const defaultPath = getRootFolderFromState(projectStore)
          window.electron.ipcRenderer.send(
            'mt::response-file-save',
            id,
            tab.filename || filename,
            tab.pathname || pathname,
            tab.markdown !== undefined ? tab.markdown : markdown,
            deepClone(options),
            defaultPath
          )
        }
      }, autoSaveDelay)
      autoSaveTimers.set(id, timer)
    },

    SELECTION_CHANGE(changes: SelectionChange): void {
      const { start, end } = changes
      if (this.currentFile && start.key === end.key && start.block?.text) {
        const value = start.block.text.substring(start.offset, end.offset)
        this.currentFile.searchMatches = {
          matches: [],
          index: -1,
          value
        }
      }

      const { windowId } = window.marknotepro?.env ?? { windowId: -1 }
      window.electron.ipcRenderer.send(
        'mt::editor-selection-changed',
        windowId,
        createApplicationMenuState(changes)
      )
    },

    // Persist the caret for a tab without the heavy content-change pipeline. A
    // pure caret move (click / arrow key) fires `selection-change` but NOT
    // `json-change`, so `tab.cursor` — the position replayed when the tab is
    // re-activated — would otherwise only ever track the last EDIT, losing a
    // click-moved caret across an in-session tab switch. Lightweight by design:
    // it only stores the serialized caret, skipping markdown/blocks/TOC re-derivation
    // and the save/dirty bookkeeping LISTEN_FOR_CONTENT_CHANGE performs.
    PERSIST_CURSOR(id: string, cursor: unknown): void {
      if (!id || !cursor) return
      const index = this.tabIdToIndex[id]
      if (index == null) return
      const tab = this.tabs[index]
      if (tab) tab.cursor = cursor
    },

    SELECTION_FORMATS(formats: SelectionFormat[]): void {
      const { windowId } = window.marknotepro?.env ?? { windowId: -1 }
      window.electron.ipcRenderer.send(
        'mt::update-format-menu',
        windowId,
        createSelectionFormatState(formats)
      )
    },

    EXPORT({ type, content, markdown, pageOptions }: ExportPayload): void {
      if (this.currentFile === null) return

      let title = ''
      const { listToc } = this
      if (listToc && listToc.length > 0) {
        let headerRef: TocItem | undefined = listToc[0]
        const len = Math.min(listToc.length, 6)
        for (let i = 1; i < len; ++i) {
          if (headerRef?.lvl === 1) break
          const header = listToc[i]
          if (header && headerRef && (headerRef.lvl ?? 0) > (header.lvl ?? 0)) {
            headerRef = header
          }
        }
        title = headerRef?.content ?? ''
      }

      const { filename, pathname } = this.currentFile
      window.electron.ipcRenderer.send('mt::response-export', {
        type: type as ExportPayload['type'] as never,
        title,
        content: content ?? '',
        markdown: markdown ?? this.currentFile.markdown,
        filename,
        pathname,
        pageOptions: pageOptions ?? {}
      })
    },

    LISTEN_FOR_EXPORT_SUCCESS(): void {
      window.electron.ipcRenderer.on('mt::export-success', (_, payload) => {
        const filePath = payload?.filePath ?? ''
        notice
          .notify({
            title: t('store.editor.exportSuccessTitle'),
            message: t('store.editor.exportSuccessMessage', {
              name: window.path.basename(filePath)
            }),
            showConfirm: true
          })
          .then(() => {
            window.electron.shell.showItemInFolder(filePath)
          })
      })
    },

    PRINT_RESPONSE(): void {
      window.electron.ipcRenderer.send('mt::response-print')
    },

    LISTEN_FOR_PRINT_SERVICE_CLEARUP(): void {
      window.electron.ipcRenderer.on('mt::print-service-clearup', () => {
        bus.emit('print-service-clearup')
      })
    },

    SET_LINE_ENDING(lineEnding: LineEnding | string): void {
      if (!this.currentFile) return
      const { lineEnding: oldLineEnding } = this.currentFile
      if (lineEnding !== oldLineEnding) {
        this.currentFile.lineEnding = lineEnding
        this.currentFile.adjustLineEndingOnSave = lineEnding !== 'lf'
        this.currentFile.isSaved = true
        this.UPDATE_LINE_ENDING_MENU()
        debouncedSendBufferedState()
      }
    },

    LISTEN_FOR_SET_LINE_ENDING(): void {
      window.electron.ipcRenderer.on('mt::set-line-ending', (_, lineEnding) => {
        this.SET_LINE_ENDING(lineEnding)
      })
      bus.on('mt::set-line-ending', (lineEnding) => {
        this.SET_LINE_ENDING(lineEnding as LineEnding)
      })
    },

    LISTEN_FOR_SET_ENCODING(): void {
      bus.on('mt::set-file-encoding', (encodingName) => {
        if (!this.currentFile) return
        const { encoding } = this.currentFile.encoding
        if (encoding !== encodingName) {
          this.currentFile.encoding.encoding = encodingName as string
          this.currentFile.encoding.isBom = false
          this.currentFile.isSaved = true
          debouncedSendBufferedState()
        }
      })
    },

    LISTEN_FOR_SET_FINAL_NEWLINE(): void {
      bus.on('mt::set-final-newline', (value) => {
        if (!this.currentFile) return
        const { trimTrailingNewline } = this.currentFile
        if (trimTrailingNewline !== value) {
          this.currentFile.trimTrailingNewline = value as number
          this.currentFile.isSaved = true
          debouncedSendBufferedState()
        }
      })
    },

    LISTEN_FOR_FILE_CHANGE(): void {
      const preferencesStore = usePreferencesStore()
      window.electron.ipcRenderer.on('mt::update-file', (_, payload) => {
        const { type, change } = payload
        const { tabs } = this
        const { pathname } = change
        const tab = tabs.find((t) => window.fileUtils.isSamePathSync(t.pathname, pathname))
        if (tab) {
          const { id, isSaved, filename } = tab
          switch (type) {
            case 'unlink': {
              tab.isSaved = false
              this.pushTabNotification({
                tabId: id,
                msg: t('store.editor.fileRemovedOnDisk', { name: filename }),
                style: 'warn',
                showConfirm: false,
                exclusiveType: 'file_changed'
              })
              debouncedSendBufferedState()
              break
            }
            case 'add':
            case 'change': {
              // Only the file's metadata changed on disk (e.g. a git checkout
              // that left the content byte-identical) — there is nothing to
              // reload and no reason to warn the user (#1861).
              const newMarkdown = (change as unknown as FileChangePayload).data?.markdown
              if (typeof newMarkdown === 'string' && newMarkdown === tab.markdown) {
                break
              }

              const { autoSave } = preferencesStore
              if (autoSave) {
                if (autoSaveTimers.has(id)) {
                  const timer = autoSaveTimers.get(id)
                  if (timer) clearTimeout(timer)
                  autoSaveTimers.delete(id)
                }

                if (isSaved) {
                  this.loadChange(change as unknown as FileChangePayload)
                  return
                }
              }

              tab.isSaved = false
              this.pushTabNotification({
                tabId: id,
                msg: t('store.editor.fileChangedOnDisk', { name: filename }),
                showConfirm: true,
                exclusiveType: 'file_changed',
                action: (status) => {
                  if (status) {
                    this.loadChange(change as unknown as FileChangePayload)
                  }
                }
              })
              debouncedSendBufferedState()
              break
            }
            default:
              console.error(`LISTEN_FOR_FILE_CHANGE: Invalid type "${type}"`)
          }
        } else if (type !== 'unlink') {
          console.error(`LISTEN_FOR_FILE_CHANGE: Cannot find tab for path "${pathname}".`)
        }
      })
    },

    ASK_FOR_IMAGE_PATH(): Promise<string[]> {
      return window.electron.ipcRenderer.invoke('mt::ask-for-image-path')
    },

    EDIT_ZOOM(zoomFactor: number): void {
      const preferencesStore = usePreferencesStore()
      zoomFactor = Number.parseFloat(zoomFactor.toFixed(3))
      const { zoom } = preferencesStore
      if (zoom !== zoomFactor) {
        preferencesStore.SET_SINGLE_PREFERENCE({ type: 'zoom', value: zoomFactor })
      }
    },

    LISTEN_WINDOW_ZOOM(): void {
      window.electron.ipcRenderer.on('mt::window-zoom', (_, zoomFactor) => {
        this.EDIT_ZOOM(zoomFactor)
      })
      bus.on('mt::window-zoom', (zoomFactor) => {
        this.EDIT_ZOOM(zoomFactor as number)
      })
    },

    LISTEN_FOR_RELOAD_IMAGES(): void {
      window.electron.ipcRenderer.on('mt::invalidate-image-cache', () => {
        bus.emit('invalidate-image-cache')
      })
    },

    LISTEN_FOR_CONTEXT_MENU(): void {
      // General context menu
      window.electron.ipcRenderer.on('mt::cm-copy-as-rich', () => {
        bus.emit('copyAsRich', 'copyAsRich')
      })
      window.electron.ipcRenderer.on('mt::cm-copy-as-html', () => {
        bus.emit('copyAsHtml', 'copyAsHtml')
      })
      window.electron.ipcRenderer.on('mt::cm-copy-as-excel', () => {
        bus.emit('copyAsExcel', 'copyAsExcel')
      })
      window.electron.ipcRenderer.on('mt::cm-table-batch-edit', () => {
        bus.emit('tableBatchEdit')
      })
      window.electron.ipcRenderer.on('mt::cm-paste-as-plain-text', () => {
        bus.emit('pasteAsPlainText', 'pasteAsPlainText')
      })
      window.electron.ipcRenderer.on('mt::cm-insert-paragraph', (_, location) => {
        bus.emit('insertParagraph', location)
      })

      // Spelling
      window.electron.ipcRenderer.on('mt::spelling-replace-misspelling', (_, info) => {
        bus.emit('replace-misspelling', info)
      })
      window.electron.ipcRenderer.on('mt::spelling-show-switch-language', () => {
        bus.emit('open-command-spellchecker-switch-language')
      })
    },

    LISTEN_FOR_STATE_REPLACE(): void {
      window.electron.ipcRenderer.on('mt::load-state', (_, state) => {
        this.RESTORE_BUFFERED_STATE(state)
      })
    }
  }
})

// ----------------------------------------------------------------------------

/**
 * Return the opened root folder or an empty string.
 *
 * @param {object} projectStore The project store instance.
 */
const getRootFolderFromState = (projectStore: ProjectStoreLike): string => {
  const openedFolder = projectStore.projectTree
  if (openedFolder) {
    return openedFolder.pathname ?? ''
  }
  return ''
}

const isPathDescendantOf = (pathname: string, parentPath: string): boolean => {
  const relative = window.path.relative(parentPath, pathname)
  if (!relative || relative === '.') return false
  if (window.path.isAbsolute(relative)) return false
  return !relative.startsWith(`..${window.path.sep}`) && relative !== '..'
}

/**
 * Trim the final newlines according `trimTrailingNewlineOption`.
 *
 * @param markdown The text to trim.
 * @param trimTrailingNewlineOption The option how we should trim the final newlines.
 */
const adjustTrailingNewlines = (markdown: string, trimTrailingNewlineOption: number): string => {
  if (!markdown) {
    return ''
  }

  switch (trimTrailingNewlineOption) {
    // Trim trailing newlines.
    case 0: {
      return trimTrailingNewlines(markdown)
    }
    // Ensure single trailing newline.
    case 1: {
      // Muya will always add a final new line to the markdown text. Check first whether
      // only one newline exist to prevent copying the string.
      const lastIndex = markdown.length - 1
      if (markdown[lastIndex] === '\n') {
        if (markdown.length === 1) {
          // Just return nothing because adding a final new line makes no sense.
          return ''
        } else if (markdown[lastIndex - 1] !== '\n') {
          return markdown
        }
      }

      // Otherwise trim trailing newlines and add one.
      markdown = trimTrailingNewlines(markdown)
      if (markdown.length === 0) {
        // Just return nothing because adding a final new line makes no sense.
        return ''
      }
      return markdown + '\n'
    }
    // Disabled, use text as it is.
    default:
      return markdown
  }
}

/**
 * Trim trailing newlines from `text`.
 *
 * @param {string} text The text to trim.
 */
const trimTrailingNewlines = (text: string): string => {
  return text.replace(/[\r?\n]+$/, '')
}

interface ApplicationMenuState {
  isDisabled: boolean
  isMultiline: boolean
  isLooseListItem: boolean
  isTaskList: boolean
  isCodeFences: boolean
  isCodeContent: boolean
  isTable: boolean
  hasFrontMatter: boolean
  admonitionType?: string
  affiliation: Record<string, boolean>
}

/**
 * Creates a object that contains the application menu state.
 *
 * @param {*} selection The selection.
 * @returns A object that represents the application menu state.
 */
const createApplicationMenuState = ({
  start,
  end,
  affiliation,
  hasFrontMatter
}: SelectionChange): ApplicationMenuState => {
  const state: ApplicationMenuState = {
    isDisabled: false,
    // Whether multiple lines are selected.
    isMultiline: start.key !== end.key,
    // List information - a list must be selected.
    isLooseListItem: false,
    isTaskList: false,
    // Whether the selection is code block like (math, html or code block).
    isCodeFences: false,
    // Whether a code block line is selected.
    isCodeContent: false,
    // Whether the selection contains a table.
    isTable: false,
    hasFrontMatter: !!hasFrontMatter,
    admonitionType: undefined,
    // Contains keys about the selection type(s) (string, boolean) like "ul: true".
    affiliation: {}
  }
  const { isMultiline } = state
  const aff: AffiliationEntry[] = affiliation ?? []
  const startBlock: { text?: string; functionType?: string } = start.block ?? {}
  const endBlock: { functionType?: string } = end.block ?? {}

  // Get code block information from selection.
  if (
    (startBlock.functionType === 'cellContent' && endBlock.functionType === 'cellContent') ||
    (start.type === 'span' && startBlock.functionType === 'codeContent') ||
    (end.type === 'span' && endBlock.functionType === 'codeContent')
  ) {
    // A code block like block is selected (code, math, ...).
    state.isCodeFences = true

    // A code block line is selected.
    if (startBlock.functionType === 'codeContent' || endBlock.functionType === 'codeContent') {
      state.isCodeContent = true
    }
  }

  // Check every list level in the affiliation chain — nested lists show all
  // levels (e.g. a ul wrapping an ol checks both). Scanning the full chain (not
  // just the depth-3 loop below) keeps a deeply nested inner list checked. The
  // loose/task flags come from the INNERMOST list (the one the cursor is in);
  // the chain is outermost-first, so that is the last ul/ol entry.
  const listEntries = aff.filter((b) => b.type === 'ul' || b.type === 'ol')
  for (const entry of listEntries) {
    // Task and bullet lists are both `type: 'ul'`; distinguish by listType so a
    // chain with several kinds (e.g. ol > task > ul) checks each list menu item.
    const kind = entry.type === 'ol' ? 'ol' : entry.listType === 'task' ? 'task' : 'ul'
    state.affiliation[kind] = true
  }
  const innerList = listEntries[listEntries.length - 1]
  if (innerList) {
    // The engine's affiliation entry carries the loose flag on the list block
    // itself (derived from `meta.loose`), not via a `children` chain.
    state.isLooseListItem = !!innerList.isLooseListItem
    state.isTaskList = innerList.listType === 'task'
  }

  for (let i = aff.length - 1; i >= 0; i--) {
    const entry = aff[i]
    if (entry.type === 'blockquote' && entry.admonitionType) {
      state.admonitionType = entry.admonitionType
      break
    }
  }

  // Search with block depth 3 (e.g. "ul -> li -> p" where p is the actually paragraph inside the list (item)).
  for (const b of aff.slice(0, 3)) {
    if (b.type === 'pre' && b.functionType) {
      if (/frontmatter|html|multiplemath|code$/.test(b.functionType)) {
        state.isCodeFences = true
        state.affiliation[b.functionType] = true
      }
      break
    } else if (b.type === 'figure' && b.functionType) {
      if (b.functionType === 'table') {
        state.isTable = true
        state.affiliation[b.type] = true
      } else if (b.functionType === 'diagram') {
        // Diagrams are atomic, non-formattable blocks: disable the whole
        // paragraph + format menus like a code fence, but they are not tables.
        state.isCodeFences = true
        state.affiliation[b.functionType] = true
      }
      break
    } else if (isMultiline && /^h{1,6}$/.test(b.type)) {
      // Multiple block elements are selected.
      state.affiliation = {}
      break
    } else if (b.type !== 'ul' && b.type !== 'ol') {
      // Lists are handled above (innermost only); the depth-limited scan must
      // not re-add an outer list type and check two list kinds at once.
      if (!state.affiliation[b.type]) {
        state.affiliation[b.type] = true
      }
    }
  }

  if (Object.getOwnPropertyNames(state.affiliation).length >= 2 && state.affiliation.p) {
    delete state.affiliation.p
  }
  if ((state.affiliation.ul || state.affiliation.ol) && state.affiliation.li) {
    delete state.affiliation.li
  }
  return state
}

/**
 * Creates a object that contains the formats selection state.
 */
export const createSelectionFormatState = (formats: SelectionFormat[]): Record<string, boolean> => {
  const state: Record<string, boolean> = {}
  for (const item of formats) {
    // Underline/superscript/subscript/highlight are carried as `html_tag`
    // tokens whose `tag` (u/sup/sub/mark) is the real format key the menu
    // map keys off — the bare `type` would only ever yield `html_tag`.
    const key = item.type === 'html_tag' ? (item.tag as string) : item.type
    if (key) state[key] = true
  }
  return state
}

/*
 * Convert a Pinia Proxy Object to a serializable value by applying JSON stringify and parse.
 */
function toSerializableValue<T>(value: T | null | undefined, fallback: T): T
function toSerializableValue<T>(value: T | null | undefined, fallback: null): T | null
function toSerializableValue<T>(value: T | null | undefined, fallback: T | null = null): T | null {
  if (value == null) return fallback

  try {
    return deepClone(value) as T
  } catch (err) {
    console.warn('Unable to serialize editor buffer value:', err)
    return fallback
  }
}

interface BufferedTabState {
  id: string
  pathname: string
  filename: string
  markdown: string
  isSaved: boolean
  encoding: IFileState['encoding']
  lineEnding: IFileState['lineEnding']
  trimTrailingNewline: number
  adjustLineEndingOnSave: boolean
  cursor: unknown
  wordCount: IFileState['wordCount']
  muyaIndexCursor: unknown
  scrollTop: number
  showHeadingNumbers: boolean
  headingNumberingIncludesTopLevel: boolean
  isDrawing: boolean
  isGeoGebra: boolean
  isMindMap: boolean
  isKdbx: boolean
  isPdf: boolean
  geoGebraMode?: GeoGebraMode
}

const createBufferedTabState = (tab: Partial<IFileState> & { id: string }): BufferedTabState => {
  return {
    id: tab.id,
    pathname: tab.pathname ?? defaultFileState.pathname,
    filename: tab.filename ?? defaultFileState.filename,
    markdown: typeof tab.markdown === 'string' ? tab.markdown : defaultFileState.markdown,
    isSaved: tab.isSaved ?? defaultFileState.isSaved,
    encoding: toSerializableValue(tab.encoding, defaultFileState.encoding),
    lineEnding: tab.lineEnding ?? defaultFileState.lineEnding,
    trimTrailingNewline:
      typeof tab.trimTrailingNewline === 'number'
        ? tab.trimTrailingNewline
        : defaultFileState.trimTrailingNewline,
    adjustLineEndingOnSave: tab.adjustLineEndingOnSave ?? defaultFileState.adjustLineEndingOnSave,
    cursor: toSerializableValue(tab.cursor, defaultFileState.cursor),
    wordCount: toSerializableValue(tab.wordCount, defaultFileState.wordCount),
    muyaIndexCursor: toSerializableValue(tab.muyaIndexCursor, defaultFileState.muyaIndexCursor),
    scrollTop: tab.scrollTop ?? defaultFileState.scrollTop,
    showHeadingNumbers: tab.showHeadingNumbers === true,
    headingNumberingIncludesTopLevel: tab.headingNumberingIncludesTopLevel === true,
    isDrawing: tab.isDrawing === true,
    isGeoGebra: tab.isGeoGebra === true,
    isMindMap: tab.isMindMap === true,
    isKdbx: tab.isKdbx === true,
    isPdf: tab.isPdf === true,
    geoGebraMode: tab.geoGebraMode
  }
}

interface BufferedRestoreWarning {
  tabId: string | null
  pathname: string
  msg: string
  showConfirm: boolean
  style: string
  exclusiveType: string
}

const createBufferedRestoreWarning = (
  warning: RestoreWarning | null | undefined
): BufferedRestoreWarning | null => {
  if (!warning) return null

  const { tabId, pathname, msg, showConfirm, style, exclusiveType } = warning
  if (!tabId && !pathname) return null
  if (!msg) return null

  return {
    tabId: tabId || null,
    pathname: pathname || '',
    msg,
    showConfirm: !!showConfirm,
    style: style || 'info',
    exclusiveType: exclusiveType || ''
  }
}

interface BufferedEditorState {
  currentFileId: string | null
  tabs: BufferedTabState[]
  restoreWarnings: BufferedRestoreWarning[]
}

const createBufferedEditorState = (state: unknown): BufferedEditorState | null => {
  const s = state as
    | {
        tabs?: unknown
        currentFileId?: string
        currentFile?: { id?: string } | null
        restoreWarnings?: unknown
      }
    | null
    | undefined
  if (!s || !Array.isArray(s.tabs)) {
    return null
  }

  return {
    currentFileId: s.currentFileId || s.currentFile?.id || null,
    tabs: (s.tabs as Array<Partial<IFileState> & { id: string }>).filter((t) => !t.isTerminal).map(createBufferedTabState),
    restoreWarnings: Array.isArray(s.restoreWarnings)
      ? (s.restoreWarnings as RestoreWarning[])
          .map(createBufferedRestoreWarning)
          .filter((w): w is BufferedRestoreWarning => w !== null)
      : []
  }
}
