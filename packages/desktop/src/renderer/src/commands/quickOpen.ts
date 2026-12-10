import bus from '../bus'
import { delay } from '@/util'
import FileSearcher from '@/node/fileSearcher'
import type { EditorState } from '@/store/editor'
import getCommandDescriptionById from './descriptions'
import { t } from '../i18n'

const SPECIAL_CHARS = /[\[\]\\^$.\|\?\*\+\(\)\/]{1}/g // eslint-disable-line no-useless-escape

interface QuickOpenSubcommand {
  id: string
  description?: string
  title?: string
}

interface WorkspaceTreeFileLike {
  pathname: string
  name?: string
}

interface WorkspaceTreeFolderLike {
  pathname: string
  name?: string
  folders?: WorkspaceTreeFolderLike[]
  files?: WorkspaceTreeFileLike[]
}

interface FolderState {
  projectTree: WorkspaceTreeFolderLike | null
}
type RootState = { editor: EditorState; project: FolderState; [key: string]: unknown }

type CancelFn = (() => void) | null

const MAX_QUICK_OPEN_RESULTS = 50

const getBasename = (pathname: string): string => {
  const parts = pathname.split(/[/\\]/)
  return parts[parts.length - 1] || pathname
}

const buildSearchRegex = (query: string): RegExp =>
  new RegExp(
    query.replace(SPECIAL_CHARS, (p) => {
      if (p === '*') return '.*'
      return p === '\\' ? '\\\\' : `\\${p}`
    }),
    'i'
  )

// The quick open command
class QuickOpenCommand {
  id: string
  description: string
  placeholder: string
  shortcut: string | null
  subcommands: QuickOpenSubcommand[]
  subcommandSelectedIndex: number
  private _editorState: EditorState
  private _folderState: FolderState
  private _directorySearcher: FileSearcher
  private _cancelFn: CancelFn

  constructor(rootState: RootState) {
    this.id = 'file.quick-open'
    this.description = getCommandDescriptionById('file.quick-open')
    this.placeholder = t('commandPalette.placeholders.searchFileToOpen')
    this.shortcut = null

    this.subcommands = []
    this.subcommandSelectedIndex = -1

    // Reference to folder and editor and project state.
    this._editorState = rootState.editor
    this._folderState = rootState.project

    this._directorySearcher = new FileSearcher()
    this._cancelFn = null
  }

  _collectWorkspaceFiles = (
    node: WorkspaceTreeFolderLike | null | undefined,
    out: WorkspaceTreeFileLike[] = []
  ): WorkspaceTreeFileLike[] => {
    if (!node) return out
    if (Array.isArray(node.files)) {
      for (const file of node.files) {
        if (file?.pathname) {
          out.push(file)
        }
      }
    }
    if (Array.isArray(node.folders)) {
      for (const folder of node.folders) {
        this._collectWorkspaceFiles(folder, out)
      }
    }
    return out
  }

  search = async(query: string): Promise<QuickOpenSubcommand[]> => {
    // Show opened files (plus workspace files) when no query given.
    if (!query) {
      return this.subcommands
    }

    const { _cancelFn } = this
    if (_cancelFn) {
      _cancelFn()
      this._cancelFn = null
    }

    const tree = this._folderState.projectTree
    const hasPopulatedTree =
      !!tree && (Array.isArray(tree.files) || Array.isArray(tree.folders))
    if (hasPopulatedTree || !tree) {
      return this._doSearch(query)
    }

    const timeout = delay(250)
    this._cancelFn = () => {
      timeout.cancel()
      this._cancelFn = null
    }

    await timeout
    return this._doSearch(query)
  }

  run = async(): Promise<void> => {
    const { _editorState, _folderState } = this
    this.placeholder = t('commandPalette.placeholders.searchFileToOpen')
    if (!_folderState.projectTree && _editorState.tabs.length === 0) {
      this.subcommands = []
      return
    }

    const seen = new Set<string>()
    const initialItems: QuickOpenSubcommand[] = []

    for (const tab of _editorState.tabs) {
      const pathname = tab.pathname
      if (!pathname || seen.has(pathname)) continue
      seen.add(pathname)
      const item: QuickOpenSubcommand = { id: pathname }
      Object.assign(item, this._getPath(pathname))
      initialItems.push(item)
    }

    const tree = _folderState.projectTree
    if (tree && (Array.isArray(tree.files) || Array.isArray(tree.folders))) {
      const workspaceFiles = this._collectWorkspaceFiles(tree)
      for (const file of workspaceFiles) {
        if (initialItems.length >= MAX_QUICK_OPEN_RESULTS) break
        if (!file.pathname || seen.has(file.pathname)) continue
        seen.add(file.pathname)
        const item: QuickOpenSubcommand = { id: file.pathname }
        Object.assign(item, this._getPath(file.pathname))
        initialItems.push(item)
      }
    }

    this.subcommands = initialItems
  }

  execute = async(): Promise<void> => {
    // Emit immediately; palette listener handles replacing active view cleanly.
    bus.emit('show-command-palette', this)
  }

  executeSubcommand = async(id: string): Promise<void> => {
    const { windowId } = window.marknotepro!.env!
    window.electron.ipcRenderer.send('mt::open-file-by-window-id', windowId, id)
  }

  unload = (): void => {
    this.subcommands = []
  }

  // --- private ------------------------------------------

  _doSearch = (query: string): QuickOpenSubcommand[] | Promise<QuickOpenSubcommand[]> => {
    this._cancelFn = null
    const { _editorState, _folderState } = this
    const isRootDirOpened = !!_folderState.projectTree
    const tabsAvailable = _editorState.tabs.length > 0

    // Only show opened files if no directory is opened.
    if (!isRootDirOpened && !tabsAvailable) {
      return []
    }

    const re = buildSearchRegex(query)
    const normalizedQuery = query.toLowerCase()
    const searchResult: string[] = []
    const seen = new Set<string>()
    const rootPath: string | null = isRootDirOpened ? _folderState.projectTree!.pathname : null

    // Add files that are not in the current root directory but opened.
    if (tabsAvailable) {
      for (const tab of _editorState.tabs) {
        const { pathname } = tab
        if (
          pathname &&
          !seen.has(pathname) &&
          re.test(getBasename(pathname)) &&
          (!rootPath || !window.fileUtils.isChildOfDirectory(rootPath, pathname))
        ) {
          seen.add(pathname)
          searchResult.push(pathname)
        }
      }
    }

    if (!isRootDirOpened) {
      return searchResult.map((pathname) => {
        return {
          id: pathname,
          description: pathname,
          title: pathname
        }
      })
    }

    const tree = _folderState.projectTree!
    if (Array.isArray(tree.files) || Array.isArray(tree.folders)) {
      const workspaceFiles = this._collectWorkspaceFiles(tree)
      const rankedMatches: Array<{ pathname: string; rank: number }> = []
      for (const file of workspaceFiles) {
        if (!file.pathname || seen.has(file.pathname)) continue
        const filename = file.name || getBasename(file.pathname)
        if (!re.test(filename)) continue

        const lowerName = filename.toLowerCase()
        const rank = lowerName.startsWith(normalizedQuery) ? 0 : 1
        seen.add(file.pathname)
        rankedMatches.push({ pathname: file.pathname, rank })
      }
      rankedMatches.sort((a, b) => a.rank - b.rank || a.pathname.localeCompare(b.pathname))
      for (const match of rankedMatches) {
        if (searchResult.length >= MAX_QUICK_OPEN_RESULTS) break
        searchResult.push(match.pathname)
      }

      return searchResult.map((pathname) => {
        const item: QuickOpenSubcommand = { id: pathname }
        Object.assign(item, this._getPath(pathname))
        return item
      })
    }

    // Fallback: Search root directory on disk if workspace tree isn't populated.
    return new Promise<QuickOpenSubcommand[]>((resolve, reject) => {
      let canceled = false
      const promises: Promise<void> & { cancel?: () => void } = this._directorySearcher
        .search([rootPath!], '', {
          didMatch: (result: unknown) => {
            if (canceled) return
            const matchedPath = result as string
            if (!seen.has(matchedPath)) {
              seen.add(matchedPath)
              searchResult.push(matchedPath)
            }
          },
          didSearchPaths: (numPathsFound: unknown) => {
            // Cancel when more than 50 files were found. User should specify the search query.
            if (!canceled && (numPathsFound as number) > MAX_QUICK_OPEN_RESULTS) {
              canceled = true
              if (promises.cancel) {
                promises.cancel()
              }
            }
          },
          inclusions: this._getInclusions(query)
        })
        .then(() => {
          this._cancelFn = null
          resolve(
            searchResult.map((pathname) => {
              const item: QuickOpenSubcommand = { id: pathname }
              Object.assign(item, this._getPath(pathname))
              return item
            })
          )
        })
        .catch((error: unknown) => {
          this._cancelFn = null
          reject(error)
        })

      this._cancelFn = () => {
        this._cancelFn = null
        canceled = true
        if (promises.cancel) {
          promises.cancel()
        }
      }
    })
  }

  _getInclusions = (query: string): string[] => {
    return [`*${query}*`]
  }

  _getPath = (pathname: string): { title?: string; description: string } => {
    const rootPath: string = this._folderState.projectTree!.pathname
    if (!window.fileUtils.isChildOfDirectory(rootPath, pathname)) {
      return { title: pathname, description: pathname }
    }

    const p = window.path.relative(rootPath, pathname)
    const item: { title?: string; description: string } = { description: p }
    if (p.length > 50) {
      item.title = p
    }
    return item
  }
}

export default QuickOpenCommand
