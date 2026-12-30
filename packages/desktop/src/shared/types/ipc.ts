/**
 * IPC channel contract — single source of truth for renderer↔main messaging.
 *
 * Four channel categories:
 *   - IpcInvokeChannels      : renderer → main, returns Promise<T>
 *   - IpcSendChannels        : renderer → main, fire-and-forget
 *   - IpcSyncChannels        : renderer → main, synchronous
 *   - IpcMainEventChannels   : main → renderer, push events (renderer .on)
 *
 * Channel names are typed strictly; argument and return shapes are
 * intentionally permissive (`unknown[]` / `unknown`) during the migration.
 * Concrete types tighten as each handler/caller converts in commits 5–8.
 *
 * To register a new channel:
 *   1. Add an entry to the appropriate interface here.
 *   2. Wire the handler in src/main (ipcMain.handle / ipcMain.on / webContents.send).
 *   3. Wire the caller via the typed preload bridge in src/preload/index.ts.
 */

import type { IKeyboardLayoutInfo, IKeyboardMapping } from 'native-keymap'
import type {
  ClipboardItemRecord,
  ClipboardPrivacyConfig,
  PinWindowPayload,
  ScreenCaptureDisplayInfo
} from './clipboard'
import type {
  LanShareConflictPreview,
  LanShareConflictPreviewRequest,
  LanShareDownloadBatchRequest,
  LanShareDownloadBatchResult,
  ResumeLanShareOptions
} from './lanShare'
import type {
  MarkShareAcceptRequest,
  MarkShareConfigState,
  MarkShareConflictPreview,
  MarkShareConflictPreviewRequest,
  MarkShareDevice,
  MarkShareHistoryRecord,
  MarkShareOffer,
  MarkShareSendRequest
} from './markShare'
import type {
  MarkdownDocument,
  TabOptions,
  BootstrapEditorConfig,
  PageOptions,
  ExportType,
  SaveOptions,
  SerializedStat,
  LineEnding,
  FileChangeDetail,
  UnsavedFile,
  UnsavedDrawioFile,
  UnsavedKdbxFile,
  UnsavedMindMapFile,
  InspectPasteResult,
  ExecutePasteResult,
  PasteConflictResolution
} from './files'
import type { MindMapStructure } from './files'
import type {
  KdbxEntryDetail,
  KdbxEntryInput,
  KdbxEntryRevision,
  KdbxImportToVaultRequest,
  KdbxShareViaMarkShareRequest,
  KdbxUnlockedVaultInfo,
  KdbxVaultSnapshot
} from './kdbx'
import type {
  ITerminalConnectionConfig,
  ITerminalSessionInfo,
  ITerminalHostKeyPrompt,
  HostKeyAction,
  IHardwareStats,
  HardwareStatsStatus,
  HardwareProbeMode,
  ISftpItem,
  ISftpTransferProgress
} from './terminal'
import type { BufferedState as BufferedStateType } from './bufferedState'
import type { MenuTemplate, MenuPopupPosition } from './menu'

export interface GitHubDesktopThemePayload {
  theme: string
  isDark: boolean
  frostedGlass?: boolean
  embeddedDrawer?: boolean
  colors: Record<string, string>
}

export interface GitHubDesktopActionTranslations {
  note: string
  setWorkspace: string
}

export interface GitHubDesktopDialogTranslations {
  selectRepositoryFirst: string
  ok: string
  setWorkspaceTitle: string
  setWorkspaceDetail: string
  useRepositoryRoot: string
  selectSubdirectory: string
  cancel: string
  selectRepositorySubdirectory: string
}

export interface GitHubDesktopLocalePayload {
  language: string
  actions?: GitHubDesktopActionTranslations
  internalText?: Record<string, string>
}

export interface GitHubDesktopShowOptions {
  bounds: { x: number; y: number; width: number; height: number }
  borderRadius?: number
  zoomFactor?: number
  themePayload?: GitHubDesktopThemePayload
  localePayload?: GitHubDesktopLocalePayload
}

export interface DrawioBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface DrawioConfiguration {
  language: string
  dark: boolean
  theme: string
  colors: Record<string, string>
  frostedGlass?: boolean
}

export interface MindMapConfiguration {
  language: string
  dark: boolean
  theme: string
  mindMapTheme?: string
  backgroundColor?: string
  themeConfig?: Record<string, unknown>
  colors?: Record<string, string>
  frostedGlass?: boolean
}

export interface PdfConfiguration {
  language: string
  dark: boolean
  theme: string
  colors: Record<string, string>
  frostedGlass?: boolean
}

export interface DrawioExportPayload {
  format: string
  filename?: string
  data?: string
  xml?: string
}

// =================================================================
// Invoke channels (renderer → main, returns Promise<T>)
// =================================================================

export interface IpcInvokeChannels {
  'mt::clipboard-get-history': { args: []; ret: ClipboardItemRecord[] }
  'mt::clipboard-get-state': {
    args: []
    ret: { history: ClipboardItemRecord[]; config: ClipboardPrivacyConfig }
  }
  'mt::clipboard-set-config': {
    args: [patch: Partial<ClipboardPrivacyConfig>]
    ret: ClipboardPrivacyConfig
  }
  'mt::clipboard-delete-item': { args: [id: string]; ret: boolean }
  'mt::clipboard-clear-history': { args: []; ret: boolean }
  'mt::clipboard-copy-item': { args: [item: ClipboardItemRecord]; ret: boolean }
  'mt::clipboard-paste-item': { args: [item: ClipboardItemRecord]; ret: void }
  'mt::clipboard-pin-item': { args: [item: ClipboardItemRecord]; ret: void }
  'mt::capture-get-data': { args: []; ret: ScreenCaptureDisplayInfo | null }
  'mt::capture-copy': { args: [dataUrl: string]; ret: boolean }
  'mt::capture-save': { args: [dataUrl: string]; ret: string | null }
  'mt::capture-pin': {
    args: [dataUrl: string, bounds?: { x: number; y: number; width: number; height: number }]
    ret: void
  }
  'mt::pin-window-get-payload': { args: [pinId?: string]; ret: PinWindowPayload | null }
  'mt::pin-window-get-bounds': {
    args: [pinId?: string]
    ret: { x: number; y: number; width: number; height: number } | null
  }
  'mt::pin-window-copy': { args: [dataUrl: string]; ret: boolean }
  'mt::pin-window-save': { args: [dataUrl: string]; ret: string | null }
  'mt::pin-markdown-update': { args: [payload: any]; ret: any }
  'mt::ask-for-image-path': { args: []; ret: string[] }
  'mt::boot-info-async': { args: []; ret: BootInfo }
  'mt::clipboard::guess-file-path': { args: []; ret: string | null }
  'mt::clipboard::read-text': { args: []; ret: string }
  'mt::cmd::exists': { args: [name: string]; ret: boolean }
  'mt::drawio::close': { args: []; ret: void }
  'mt::drawio::configure': { args: [configuration: DrawioConfiguration]; ret: void }
  'mt::drawio::export': { args: [payload: DrawioExportPayload]; ret: void }
  'mt::drawio::open': {
    args: [pathname: string, configuration?: DrawioConfiguration]
    ret: void
  }
  'mt::drawio::presentation': { args: [payload: DrawioExportPayload]; ret: void }
  'mt::drawio::print': { args: [payload: DrawioExportPayload]; ret: void }
  'mt::drawio::preview': { args: [payload: DrawioExportPayload]; ret: void }
  'mt::drawio::save': { args: [xml: string]; ret: void }
  'mt::drawio::save-request': { args: [filePath: string]; ret: void }
  'mt::drawio::close-file': { args: [filePath: string]; ret: void }
  'mt::drawio::show': { args: [bounds: DrawioBounds]; ret: void }
  'mt::drawio::capture-snapshot': { args: []; ret: string | null }
  'mt::mindmap::open': {
    args: [pathname: string, configuration?: MindMapConfiguration, structure?: MindMapStructure]
    ret: void
  }
  'mt::mindmap::configure': { args: [configuration: MindMapConfiguration]; ret: void }
  'mt::mindmap::save': { args: [data: unknown]; ret: void }
  'mt::mindmap::save-request': { args: [filePath: string]; ret: void }
  'mt::mindmap::close-file': { args: [filePath: string]; ret: void }
  'mt::mindmap::show': { args: [bounds: DrawioBounds]; ret: void }
  'mt::mindmap::capture-snapshot': { args: []; ret: string | null }
  'mt::pdf::open': {
    args: [pathname: string, configuration?: PdfConfiguration]
    ret: void
  }
  'mt::pdf::configure': { args: [configuration: PdfConfiguration]; ret: void }
  'mt::pdf::save': { args: [data: unknown]; ret: void }
  'mt::pdf::save-request': { args: [filePath: string]; ret: void }
  'mt::pdf::close-file': { args: [filePath: string]; ret: void }
  'mt::pdf::show': { args: [bounds: DrawioBounds]; ret: void }
  'mt::pdf::capture-snapshot': { args: []; ret: string | null }
  'mt::mindmap::ready': {
    args: []
    ret: {
      filePath: string
      data?: unknown
      isDark: boolean
      language: string
      theme?: string
      mindMapTheme?: string
      backgroundColor?: string
      themeConfig?: Record<string, unknown>
      colors?: Record<string, string>
    } | null
  }
  'mt::kdbx::open': { args: [pathname: string]; ret: void }
  'mt::kdbx::create': { args: [pathname: string, password: string]; ret: void }
  'mt::kdbx::unlock': { args: [pathname: string, password: string]; ret: KdbxVaultSnapshot }
  'mt::kdbx::lock': { args: [pathname: string]; ret: void }
  'mt::kdbx::reset-password': { args: [pathname: string, currentPassword: string, newPassword: string]; ret: void }
  'mt::kdbx::snapshot': { args: [pathname: string]; ret: KdbxVaultSnapshot }
  'mt::kdbx::entry': { args: [pathname: string, entryId: string]; ret: KdbxEntryDetail | null }
  'mt::kdbx::save': { args: [pathname: string]; ret: void }
  'mt::kdbx::create-group': { args: [pathname: string, parentId: string, name: string]; ret: KdbxVaultSnapshot }
  'mt::kdbx::rename-group': { args: [pathname: string, groupId: string, name: string]; ret: KdbxVaultSnapshot }
  'mt::kdbx::move-group': { args: [pathname: string, groupId: string, targetGroupId: string]; ret: KdbxVaultSnapshot }
  'mt::kdbx::delete-group': { args: [pathname: string, groupId: string]; ret: KdbxVaultSnapshot }
  'mt::kdbx::empty-recycle-bin': { args: [pathname: string]; ret: KdbxVaultSnapshot }
  'mt::kdbx::create-entry': { args: [pathname: string, input: KdbxEntryInput]; ret: KdbxEntryDetail }
  'mt::kdbx::commit-entry': {
    args: [pathname: string, entryId: string, input: KdbxEntryInput]
    ret: KdbxEntryDetail
  }
  'mt::kdbx::update-entry': { args: [pathname: string, entryId: string, input: KdbxEntryInput]; ret: KdbxEntryDetail }
  'mt::kdbx::delete-entry': { args: [pathname: string, entryId: string]; ret: KdbxVaultSnapshot }
  'mt::kdbx::move-entries': { args: [pathname: string, entryIds: string[], targetGroupId: string]; ret: KdbxVaultSnapshot }
  'mt::kdbx::restore-entry': { args: [pathname: string, entryId: string]; ret: KdbxVaultSnapshot }
  'mt::kdbx::restore-entries': { args: [pathname: string, entryIds: string[]]; ret: KdbxVaultSnapshot }
  'mt::kdbx::history-entry': { args: [pathname: string, entryId: string, historyIndex: number]; ret: KdbxEntryRevision }
  'mt::kdbx::restore-history': { args: [pathname: string, entryId: string, historyIndex: number]; ret: KdbxEntryDetail }
  'mt::kdbx::delete-history': { args: [pathname: string, entryId: string, historyIndex: number]; ret: KdbxEntryDetail }
  'mt::kdbx::read-attachment': { args: [pathname: string, entryId: string, name: string]; ret: ArrayBuffer }
  'mt::kdbx::preview-attachment': { args: [pathname: string, entryId: string, name: string]; ret: string }
  'mt::kdbx::export-entries': { args: [pathname: string, entryIds: string[], extractionCode: string]; ret: boolean }
  'mt::kdbx::select-import-file': { args: [workspaceRoot?: string]; ret: string | null }
  'mt::kdbx::delete-import-file': { args: [importFilePath: string]; ret: boolean }
  'mt::kdbx::import-entries': { args: [pathname: string, groupId: string, importFilePath: string, extractionCode: string]; ret: KdbxVaultSnapshot }
  'mt::kdbx::share-entries-via-markshare': { args: [req: KdbxShareViaMarkShareRequest]; ret: MarkShareOffer[] }
  'mt::kdbx::list-unlocked-vaults': { args: []; ret: KdbxUnlockedVaultInfo[] }
  'mt::kdbx::select-target-vault-file': { args: []; ret: string | null }
  'mt::kdbx::import-entries-to-vault': {
    args: [req: KdbxImportToVaultRequest]
    ret: { targetVaultPath: string; importedCount: number; snapshot: KdbxVaultSnapshot }
  }
  'mt::fonts::list': { args: []; ret: string[] }
  'mt::github-desktop::capture-snapshot': { args: []; ret: string | null }
  'mt::github-desktop::show': {
    args: [options: GitHubDesktopShowOptions]
    ret: void
  }
  'mt::github-desktop::get-selected-repository-path': { args: []; ret: string | null }
  'mt::github-desktop::select-workspace-directory': {
    args: [defaultPath: string]
    ret: string | null
  }
  'mt::github-desktop::choose-workspace-from-current-repository': { args: []; ret: string | null }
  'mt::github-desktop::keytar-delete-password': {
    args: [service: string, account: string]
    ret: boolean
  }
  'mt::github-desktop::keytar-get-password': {
    args: [service: string, account: string]
    ret: string | null
  }
  'mt::github-desktop::keytar-set-password': {
    args: [service: string, account: string, password: string]
    ret: boolean
  }
  'mt::fs-trash-item': { args: [pathname: string]; ret: boolean | void }
  'mt::fs::copy': { args: [src: string, dest: string]; ret: void }
  'mt::fs::inspect-paste': { args: [src: string, dest: string]; ret: InspectPasteResult }
  'mt::fs::paste': {
    args: [
      type: 'cut' | 'copy',
      src: string,
      dest: string,
      resolution?: PasteConflictResolution
    ]
    ret: ExecutePasteResult
  }
  'mt::fs::empty-dir': { args: [path: string]; ret: void }
  'mt::fs::ensure-dir': { args: [path: string]; ret: void }
  'mt::fs::is-directory': { args: [path: string]; ret: boolean }
  'mt::fs::is-executable': { args: [path: string]; ret: boolean }
  'mt::fs::is-file': { args: [path: string]; ret: boolean }
  'mt::fs::md5-data': { args: [data: string | Uint8Array]; ret: string }
  'mt::fs::md5-file': { args: [path: string]; ret: string }
  'mt::fs::move': { args: [src: string, dest: string]; ret: void }
  'mt::fs::output-file': { args: [path: string, data: string | Uint8Array]; ret: void }
  'mt::fs::path-exists': { args: [path: string]; ret: boolean }
  'mt::fs::read-file': { args: [path: string, encoding?: string]; ret: string | Uint8Array }
  'mt::fs::readdir': { args: [path: string]; ret: string[] }
  'mt::fs::stat': { args: [path: string]; ret: SerializedStat }
  'mt::fs::unlink': { args: [path: string]; ret: void }
  'mt::fs::write-file': { args: [path: string, data: string | Uint8Array]; ret: void }
  'mt::i18n::is-supported': { args: [lang: string]; ret: boolean }
  'mt::i18n::load': { args: [language: string]; ret: Record<string, unknown> }
  'mt::i18n::supported': { args: []; ret: string[] }
  'mt::keybinding-get-keyboard-info': { args: []; ret: KeyboardInfo }
  'mt::keybinding-get-pref-keybindings': {
    args: []
    ret: { defaultKeybindings: Map<string, string>; userKeybindings: Map<string, string> }
  }
  'mt::keybinding-save-user-keybindings': { args: [bindings: unknown]; ret: boolean }
  'mt::paths::is-image': { args: [path: string]; ret: boolean }
  'mt::rg::start': { args: [req: unknown]; ret: { searchId: string } }
  'mt::shell::open-external': { args: [url: string]; ret: void }
  'mt::shell::open-path': { args: [fullPath: string]; ret: string }
  'mt::spellchecker-get-available-dictionaries': { args: []; ret: string[] }
  'mt::spellchecker-get-custom-dictionary-words': { args: []; ret: string[] }
  'mt::spellchecker-remove-word': { args: [word: string]; ret: boolean }
  'mt::spellchecker-set-enabled': { args: [enabled: boolean]; ret: void }
  'mt::spellchecker-switch-language': { args: [language: string]; ret: void }
  'mt::uploader::upload': { args: [req: unknown]; ret: unknown }
  'mt::win::is-fullscreen': { args: []; ret: boolean }
  'mt::win::is-maximized': { args: []; ret: boolean }
  'mt::terminal:connect': { args: [config: ITerminalConnectionConfig, cols?: number, rows?: number, existingSessionId?: string]; ret: ITerminalSessionInfo }
  'mt::terminal:disconnect': { args: [sessionId: string]; ret: boolean }
  'mt::terminal:stats-refresh': { args: [sessionId: string, mode?: HardwareProbeMode]; ret: boolean }
  'mt::terminal:stats-set-active': { args: [sessionId: string, active: boolean, mode?: HardwareProbeMode]; ret: boolean }
  'mt::terminal:sftp-list': { args: [sessionId: string, dirPath: string]; ret: { items: ISftpItem[]; currentPath: string } }
  'mt::terminal:sftp-transfer-options': { args: [sessionId: string]; ret: { isNestedBastionShell: boolean } }
  'mt::terminal:sftp-upload': {
    args: [sessionId: string, localPath: string, remotePath: string, options?: { mode?: 'sftp' | 'zmodem'; remoteDir?: string; localPaths?: string[] }]
    ret: { mode?: 'sftp' | 'zmodem' } | void
  }
  'mt::terminal:sftp-download': { args: [sessionId: string, remotePath: string, localPath?: string, mode?: 'sftp' | 'zmodem']; ret: { canceled: boolean; localPath?: string; mode?: 'sftp' | 'zmodem' } }
  'mt::terminal:sftp-cancel': { args: [sessionId: string, transferIds?: string[]]; ret: boolean }
  'mt::terminal:sftp-read': { args: [sessionId: string, remotePath: string]; ret: string }
  'mt::terminal:sftp-write': { args: [sessionId: string, remotePath: string, content: string]; ret: void }
  'mt::terminal:sftp-mkdir': { args: [sessionId: string, remotePath: string]; ret: void }
  'mt::terminal:sftp-delete': { args: [sessionId: string, remotePath: string, isDirectory: boolean]; ret: void }
  'mt::terminal:sftp-rename': { args: [sessionId: string, oldPath: string, newPath: string]; ret: void }
  'mt::terminal:show-context-menu': { args: [payload: { hasSelection: boolean; hasClipboard?: boolean }]; ret: string | null }
  'mt::terminal:list-serial-ports': { args: []; ret: Array<{ path: string; manufacturer?: string }> }
  'mt::terminal:get-stored-servers': { args: []; ret: ITerminalConnectionConfig[] }
  'mt::terminal:save-stored-server': { args: [config: ITerminalConnectionConfig]; ret: ITerminalConnectionConfig }
  'mt::terminal:delete-stored-server': { args: [id: string]; ret: boolean }
  'mt::terminal:test-latency': { args: [host: string, port?: number]; ret: number }
  'mt::mark-share:get-state': {
    args: []
    ret: {
      config: MarkShareConfigState
      devices: MarkShareDevice[]
      activeOffers: MarkShareOffer[]
      history: MarkShareHistoryRecord[]
    }
  }
  'mt::mark-share:set-enabled': { args: [enabled: boolean]; ret: MarkShareConfigState }
  'mt::mark-share:set-auto-start': { args: [autoStart: boolean]; ret: MarkShareConfigState }
  'mt::mark-share:set-password-protected': { args: [protectedEnabled: boolean]; ret: MarkShareConfigState }
  'mt::mark-share:set-default-save-dir': { args: [dirPath: string]; ret: MarkShareConfigState }
  'mt::mark-share:set-device-alias': { args: [alias: string]; ret: MarkShareConfigState }
  'mt::mark-share:set-peer-alias': { args: [peerKey: string, alias: string]; ret: MarkShareDevice[] }
  'mt::mark-share:refresh-devices': { args: []; ret: MarkShareDevice[] }
  'mt::mark-share:send': { args: [req: MarkShareSendRequest]; ret: MarkShareOffer }
  'mt::mark-share:send-batch': {
    args: [req: { targetPeerKeys: string[]; paths: string[] }]
    ret: { offers: MarkShareOffer[]; failed: Array<{ peerKey: string; error: string }>; sharePassword?: string }
  }
  'mt::mark-share:cancel': { args: [offerId: string]; ret: boolean }
  'mt::mark-share:stop': { args: [offerId: string]; ret: boolean }
  'mt::lan-share:preview-conflicts': {
    args: [req: LanShareConflictPreviewRequest]
    ret: LanShareConflictPreview
  }
  'mt::lan-share:download-batch': {
    args: [req: LanShareDownloadBatchRequest]
    ret: LanShareDownloadBatchResult
  }
  'mt::lan-share:update-duration': {
    args: [id: string, durationMinutes: number]
    ret: unknown
  }
  'mt::lan-share:resume': {
    args: [id: string, options?: ResumeLanShareOptions]
    ret: unknown
  }
  'mt::mark-share:accept': { args: [req: MarkShareAcceptRequest]; ret: MarkShareOffer }
  'mt::mark-share:preview-conflicts': {
    args: [req: MarkShareConflictPreviewRequest]
    ret: MarkShareConflictPreview
  }
  'mt::mark-share:reject': { args: [offerId: string]; ret: boolean }
  'mt::mark-share:clear-history': { args: []; ret: MarkShareHistoryRecord[] }
  'mt::mark-share:resolve-kdbx-import': {
    args: [req: { offerId?: string; candidates?: string[] }]
    ret: { exists: boolean; mode?: 'file' | 'stream'; filePath?: string; streamOfferId?: string }
  }
  'mt::mark-share:check-kdbx-records': {
    args: [records: Array<{ id: string; candidates: string[] }>]
    ret: Record<string, boolean>
  }
  'mt::mark-share:open-path': {
    args: [targetPath: string | { paths?: string[] }]
    ret: boolean | { ok: boolean; openedPath?: string; fallbackParent?: boolean; error?: string }
  }
  'mt::mark-share:select-directory': { args: [defaultPath?: string]; ret: string | null }
  // Main derives the BrowserWindow via BrowserWindow.fromWebContents(e.sender);
  // no need to pass windowId. Payload is the editor+project+layout snapshot.
  'update-buffer-state': { args: [payload: unknown]; ret: void }
}

// =================================================================
// Send channels (renderer → main, fire-and-forget)
// =================================================================

export interface IpcSendChannels {
  'app-create-editor-window': [config?: unknown]
  'app-create-settings-window': []
  'app-open-directory-by-id': [
    windowId: number,
    dirPath: string,
    openInSameWindow?: boolean,
    forceReload?: boolean
  ]
  'app-open-file-by-id': [windowId: number, filePath: string, options?: unknown]
  'app-open-files-by-id': [windowId: number, filePaths: string[], options?: unknown]
  'app-open-markdown-by-id': [windowId: number, markdown: string, options?: unknown]
  'broadcast-preferences-changed': [partial: unknown]
  'menu-add-recently-used': [filePath: string]
  'menu-clear-recently-used': []
  'mt::NEED_UPDATE': [payload?: unknown]
  'mt::reload-workspace': [pathname: string]
  'mt::add-recently-used-document': [filePath: string]
  'mt::app-try-quit': []
  'mt::ask-for-image-auto-path': [payload: unknown]
  'mt::ask-for-open-project-in-sidebar': [payload?: { defaultPath?: string }]
  'mt::ask-for-user-preference': []
  'mt::check-for-update': []
  'mt::clipboard::write-text': [text: string]
  'mt::close-window': []
  'mt::close-window-confirm': [
    unsavedFiles: UnsavedFile[],
    unsavedDrawioFiles?: UnsavedDrawioFile[],
    unsavedMindMapFiles?: UnsavedMindMapFile[],
    unsavedKdbxFiles?: UnsavedKdbxFile[]
  ]
  'mt::cmd-close-window': []
  'mt::cmd-import-file': []
  'mt::cmd-new-editor-window': []
  'mt::cmd-open-file': []
  'mt::cmd-open-folder': []
  'mt::cmd-toggle-autosave': []
  'mt::editor-selection-changed': [windowId: number, state: unknown]
  'mt::format-link-click': [payload: { data: unknown; dirname: string }]
  'mt::get-current-language': []
  'mt::handle-renderer-error': [error: unknown]
  'mt::github-desktop::hide': []
  'mt::github-desktop::set-bounds': [
    bounds: { x: number; y: number; width: number; height: number },
    options?: { borderRadius?: number; bringToFront?: boolean }
  ]
  'mt::github-desktop::switch-to-note': []
  'mt::github-desktop::toggle-panel-mode': []
  'mt::github-desktop::workspace-selected': [workspacePath: string]
  'mt::github-desktop::workspace-selected-silent': [workspacePath: string]
  'mt::github-desktop::workspace-path-renamed': [payload: { src: string; dest: string }]
  'mt::github-desktop::theme-update': [payload: GitHubDesktopThemePayload]
  'mt::github-desktop::locale-update': [payload: GitHubDesktopLocalePayload]
  'mt::keybinding-debug-dump-keyboard-info': []
  'mt::make-screenshot': []
  'mt::menu::popup': [template: MenuTemplate, position?: MenuPopupPosition]
  'mt::menu::popup-application': [position?: MenuPopupPosition]
  'mt::open-file': [filePath: string, options?: unknown]
  'mt::open-file-by-window-id': [windowId: number, filePath: string, options?: unknown]
  'mt::open-keybindings-config': []
  'mt::open-setting-window': []
  'mt::rename': [
    payload: { id: string; pathname: string; newPathname: string; currentFile?: unknown }
  ]
  'mt::request-keybindings': []
  'mt::set-editor-format-menus-enabled': [windowId: number, enabled: boolean]
  'mt::response-export': [
    payload: {
      type: ExportType
      title: string
      content: string
      markdown?: string
      filename: string
      pathname: string
      pageOptions: PageOptions
    }
  ]
  'mt::response-file-move-to': [payload: { id: string; pathname: string }]
  'mt::response-file-save': [
    id: string,
    filename: string,
    pathname: string,
    markdown: string,
    options: SaveOptions,
    defaultPath: string
  ]
  'mt::response-file-save-as': [
    id: string,
    filename: string,
    pathname: string,
    markdown: string,
    options: SaveOptions,
    defaultPath: string
  ]
  'mt::response-print': []
  'mt::rg::cancel': [searchId: string]
  'mt::save-and-close-tabs': [tabs: unknown[]]
  'mt::save-tabs': [tabs: unknown[]]
  'mt::sidebar-path-renamed': [payload: { src: string; dest: string }]
  'mt::select-default-directory-to-open': []
  'mt::set-user-preference': [partial: unknown]
  'mt::shell::open-external': [url: string]
  'mt::shell::show-item': [fullPath: string]
  'mt::update-format-menu': [windowId: number, state: Record<string, boolean>]
  'mt::update-line-ending-menu': [windowId: number, lineEnding: LineEnding]
  'mt::view-layout-changed': [windowId: number, layout: unknown]
  'mt::win::close': []
  'mt::win::maximize': []
  'mt::win::minimize': []
  'mt::win::set-fullscreen': [flag: boolean]
  'mt::win::toggle-fullscreen': []
  'mt::win::toggle-maximize': []
  'mt::win::unmaximize': []
  'mt::window-add-file-path': [windowId: number, filePath: string]
  'mt::window-initialized': []
  'mt::window-tab-closed': [pathname: string]
  'mt::window-toggle-always-on-top': []
  'mt::window-zoom-delta': [direction: 'in' | 'out']
  'mt::drawio::hide': []
  'mt::drawio::state': [payload: { modified: boolean }]
  'mt::drawio-menu-mode': [enabled: boolean]
  'mt::mindmap-menu-mode': [enabled: boolean]
  'mt::kdbx-menu-mode': [enabled: boolean]
  'mt::terminal-menu-mode': [enabled: boolean]
  'mt::terminal-focus-mode': [focused: boolean]
  'mt::pdf-menu-mode': [enabled: boolean]
  'mt::pdf::hide': []
  'mt::pdf::set-bounds': [bounds: DrawioBounds]
  'mt::mindmap::hide': []
  'mt::mindmap::set-bounds': [bounds: DrawioBounds]
  'mt::mindmap::state': [payload: { modified?: boolean; data?: unknown }]
  'mt::drawio::set-bounds': [bounds: DrawioBounds]
  'mt::trigger-screen-capture': []
  'mt::trigger-fast-note': []
  'mt::trigger-clipboard-history': []
  'mt::clipboard-hide-modal': []
  'mt::capture-close': []
  'mt::capture-first-frame-ready': [captureId?: number]
  'mt::capture-reveal-ready': [captureId?: number]
  'mt::capture-text-mode': [active: boolean]
  'mt::pin-text-mode': [active: boolean, pinId?: string]
  'mt::pin-edit-toolbar-open': [payload: { pinId: string; bounds?: { x: number; y: number; width: number; height: number } }]
  'mt::pin-edit-toolbar-close': [pinId: string]
  'mt::pin-edit-action': [payload: any]
  'mt::pin-edit-state-sync': [payload: any]
  'mt::pin-toolbar-drag': [payload: { pinId: string; dx: number; dy: number }]
  'mt::pin-toolbar-focus': [pinId?: string]
  'mt::pin-window-focus': [pinId?: string]
  'mt::pin-window-close': [pinId?: string]
  'mt::pin-window-drag': [payload: { dx: number; dy: number; pinId?: string }]
  'mt::pin-window-resize': [
    payload: {
      bounds: { x: number; y: number; width: number; height: number }
      pinId?: string
    }
  ]
  'mt::pin-window-set-always-on-top': [flag: boolean, pinId?: string]
  'mt::pin-window-fit-size': [
    payload: { pinId?: string; naturalWidth: number; naturalHeight: number; zoom?: number; isLogicalSize?: boolean }
  ]
  'mt::drawio-autosave-changed': [enabled: boolean]
  'mt::window::drop': [payload: unknown]
  'screen-capture': [payload: unknown]
  'set-image-folder-path': [path: string]
  'set-user-preference': [partial: unknown]
  'watcher-unwatch-all-by-id': [windowId: number]
  'watcher-unwatch-directory': [windowId: number, path: string]
  'watcher-unwatch-file': [windowId: number, path: string]
  'watcher-watch-directory': [windowId: number, path: string]
  'watcher-watch-file': [windowId: number, path: string]
  'window-add-file-path': [windowId: number, filePath: string]
  'window-change-file-path': [windowId: number, oldPath: string, newPath: string]
  'window-close-by-id': [windowId: number]
  'window-file-saved': [windowId: number, tabId: string]
  'window-reload-by-id': [windowId: number]
  'window-toggle-always-on-top': [windowId: number]
  'mt::terminal:write': [payload: { sessionId: string; data: string }]
  'mt::terminal:resize': [payload: { sessionId: string; cols: number; rows: number }]
  'mt::terminal:2fa-answer': [payload: { promptId: string; code: string }]
  'mt::terminal:host-key-answer': [payload: { promptId: string; action: HostKeyAction }]
  'mt::mark-share:child-drag-enter': []
  'mt::mark-share:show-notice': [
    payload: { type: 'success' | 'warning' | 'error' | 'info'; message: string }
  ]
  'mt::notice:show': [
    payload: {
      type?: 'success' | 'warning' | 'error' | 'info' | 'primary'
      title?: string
      message: string
      duration?: number
    }
  ]
  'mt::notice:clear': []
  'mt::notice:sync-theme': [payload: { isDark: boolean }]
  'mt::notice:tooltip': [
    payload: {
      visible: boolean
      text?: string
      x?: number
      y?: number
      isDark?: boolean
      frostedOpaque?: boolean
      duration?: number
    }
  ]
  'mt::mark-share:sync-hud-meta': [
    payload: {
      isDark?: boolean
      labels?: {
        waitingConfirmSec?: string
        sasCode?: string
        sharePasswordLabel?: string
        copyPassword?: string
        copiedPassword?: string
        cancelSend?: string
        stopTransfer?: string
      }
    }
  ]
}

// =================================================================
// Sync channels (synchronous renderer → main)
// =================================================================

export interface IpcSyncChannels {
  'mt::boot-info': { args: []; ret: BootInfo }
  'mt::paths::is-same-sync': { args: [a: string, b: string]; ret: boolean }
}

// =================================================================
// Push events (main → renderer, listened on ipcRenderer.on)
// =================================================================

export interface IpcMainEventChannels {
  'mt::clipboard-modal-show': [
    payload:
      | ClipboardItemRecord[]
      | { history: ClipboardItemRecord[]; config?: ClipboardPrivacyConfig; isDark?: boolean; lang?: string }
  ]
  'mt::clipboard-history-updated': [history: ClipboardItemRecord[]]
  'mt::clipboard-config-updated': [config: ClipboardPrivacyConfig]
  'mt::capture-data-ready': [info: ScreenCaptureDisplayInfo]
  'mt::capture-request-reveal': [captureId?: number]
  'mt::capture-reset': []
  'mt::pin-window-data': [payload: PinWindowPayload]
  'mt::pin-edit-action': [payload: any]
  'mt::pin-edit-state-sync': [payload: any]
  'language-changed': [language: string]
  'mt::CHECKING_FOR_UPDATE': []
  'mt::UPDATE_AVAILABLE': [info?: unknown]
  'mt::UPDATE_DOWNLOADED': [info?: unknown]
  'mt::UPDATE_ERROR': [error: unknown]
  'mt::UPDATE_NOT_AVAILABLE': [info?: unknown]
  'mt::about-dialog': []
  'mt::ask-for-close': []
  'mt::bootstrap-editor': [config: BootstrapEditorConfig]
  'mt::cm-copy-as-excel': []
  'mt::drawio::init': [
    payload: { filePath: string; frameUrl: string; xml: string; title: string; autoSave: boolean }
  ]
  'mt::drawio::configure': [payload: { frameUrl: string; xml: string }]
  'mt::drawio::opened': [payload: { filePath: string; title: string }]
  'mt::drawio::closed': [payload?: { filePath?: string }]
  'mt::drawio::autosave-changed': [enabled: boolean]
  'mt::drawio::request-exit': []
  'mt::drawio::invoke-action': [actionName: string]
  'mt::drawio::request-save': []
  'mt::drawio::state': [
    payload: {
      filePath: string
      modified: boolean
      isSaved: boolean
      isSaving: boolean
      saveError?: string
      lastSavedHash?: string
    }
  ]
  'mt::mindmap::opened': [payload: { filePath: string; title: string }]
  'mt::mindmap::closed': [payload?: { filePath?: string }]
  'mt::mindmap::state': [
    payload: {
      filePath: string
      modified: boolean
      isSaved: boolean
      isSaving: boolean
      saveError?: string
      lastSavedHash?: string
    }
  ]
  'mt::kdbx::opened': [payload: { filePath: string; title: string }]
  'mt::kdbx::vault-updated': [payload: { filePath: string; snapshot: KdbxVaultSnapshot }]
  'mt::kdbx::state': [
    payload: {
      filePath: string
      locked?: boolean
      modified: boolean
      isSaved: boolean
      isSaving: boolean
      saveError?: string
    }
  ]
  'mt::kdbx-lock': []
  'mt::mindmap::init': [
    payload: {
      filePath?: string
      data?: unknown
      language?: string
      isDark?: boolean
      theme?: string
      mindMapTheme?: string
      backgroundColor?: string
      themeConfig?: Record<string, unknown>
      colors?: Record<string, string>
    }
  ]
  'mt::mindmap::set-theme': [
    payload: {
      isDark: boolean
      theme?: string
      mindMapTheme?: string
      backgroundColor?: string
      themeConfig?: Record<string, unknown>
      colors?: Record<string, string>
    }
  ]
  'mt::mindmap::request-save': []
  'mt::pdf::opened': [payload: { filePath: string; title: string }]
  'mt::pdf::closed': [payload: { filePath: string }]
  'mt::pdf::state': [
    payload: {
      filePath: string
      modified: boolean
      isSaved: boolean
      isSaving: boolean
      page?: number
      scale?: number | string
      rotation?: number
      sidebarView?: number
      saveError?: string
    }
  ]
  'mt::cm-copy-as-html': []
  'mt::cm-copy-as-rich': []
  'mt::cm-insert-paragraph': [direction: 'before' | 'after']
  'mt::cm-paste-as-plain-text': []
  'mt::cm-table-batch-edit': []
  'mt::current-language': [language: string]
  'mt::editor-ask-file-save': []
  'mt::editor-ask-file-save-as': []
  'mt::editor-close-tab': [tabId?: string]
  'mt::editor-edit-action': [action: string]
  'mt::editor-format-action': [payload: { type: string }]
  'mt::editor-move-file': []
  'mt::editor-paragraph-action': [payload: { type: string }]
  'mt::editor-rename-file': []
  'mt::execute-command-by-id': [commandId: string]
  'mt::export-success': [payload: { type: string; filePath: string }]
  'mt::fast-note-created': [
    payload: {
      filePath: string
      targetDir: string
      workspaceRoot: string
      birthTime: number
      mtimeMs: number
    }
  ]
  'mt::file-saved': [tabId: string]
  'mt::force-close-tabs-by-id': [tabIds: string[]]
  'mt::github-desktop::switch-to-note': []
  'mt::github-desktop::toggle-panel-mode': []
  'mt::github-desktop::workspace-selected': [workspacePath: string]
  'mt::github-desktop::workspace-selected-silent': [workspacePath: string]
  'mt::invalidate-image-cache': []
  'mt::keybindings-response': [bindings: unknown]
  'mt::load-state': [state: BufferedStateType]
  'mt::menu::click': [menuId: string]
  'mt::menu::closed': []
  'mt::new-untitled-tab': [selected?: boolean, markdown?: string]
  'mt::open-directory': [directoryPath: string]
  'mt::open-new-tab': [
    markdownDocument: MarkdownDocument | null,
    options?: TabOptions,
    selected?: boolean
  ]
  'mt::pandoc-not-exists': [opts: Record<string, unknown>]
  'mt::print-service-clearup': []
  'mt::rg::cancelled': [payload: unknown]
  'mt::rg::done': [payload: unknown]
  'mt::rg::error': [payload: unknown]
  'mt::rg::match': [payload: unknown]
  'mt::rg::progress': [payload: unknown]
  'mt::screenshot-captured': [filePath: string]
  'mt::set-line-ending': [lineEnding: LineEnding]
  'mt::set-pathname': [payload: { id: string; pathname: string; filename: string }]
  'mt::set-view-layout': [layout: unknown]
  'mt::show-command-palette': []
  'mt::show-export-dialog': [type: ExportType]
  'mt::show-notification': [payload: unknown]
  'mt::spelling-replace-misspelling': [payload: unknown]
  'mt::spelling-show-switch-language': []
  'mt::switch-tab-by-file_path': [filePath: string]
  'mt::switch-tab-by-index': [index: number]
  'mt::tab-save-failure': [tabId: string, message: string]
  'mt::tab-saved': [tabId: string]
  'mt::tabs-cycle-left': []
  'mt::tabs-cycle-right': []
  'mt::toggle-view-layout-entry': [entry: string]
  'mt::toggle-view-mode-entry': [entry: string]
  'mt::update-file': [payload: { type: 'add' | 'change' | 'unlink'; change: FileChangeDetail }]
  'mt::update-object-tree': [payload: unknown]
  'mt::user-preference': [partial: unknown]
  'mt::github-desktop::selected-repository-path': [repositoryPath: string | null]
  'mt::window-active-status': [active: boolean]
  'mt::window-enter-full-screen': []
  'mt::window-leave-full-screen': []
  'mt::window-maximize': []
  'mt::window-unmaximize': []
  'mt::window-zoom': [zoomLevel: number]
  'settings::change-tab': [tab: string]
  'mt::terminal:data': [payload: { sessionId: string; data: string }]
  'mt::terminal:status': [info: ITerminalSessionInfo]
  'mt::terminal:stats': [payload: { sessionId: string; stats: IHardwareStats }]
  'mt::terminal:stats-status': [payload: { sessionId: string; status: HardwareStatsStatus }]
  'mt::terminal:2fa-prompt': [payload: { sessionId: string; promptId: string; prompt: string; instruction?: string }]
  'mt::terminal:host-key-prompt': [payload: ITerminalHostKeyPrompt]
  'mt::terminal:sftp-progress': [payload: { sessionId: string; progress: ISftpTransferProgress }]
  'mt::lan-share:download-progress': [payload: { index: number; total: number; name: string }]
  'mt::mark-share:config-updated': [config: MarkShareConfigState]
  'mt::mark-share:devices-updated': [devices: MarkShareDevice[]]
  'mt::mark-share:sessions-updated': [sessions: MarkShareOffer[]]
  'mt::mark-share:history-updated': [history: MarkShareHistoryRecord[]]
  'mt::mark-share:incoming-offer': [offer: MarkShareOffer]
  'mt::mark-share:session-ended': [offer: MarkShareOffer]
  'mt::mark-share:child-drag-enter': []
  'mt::mark-share:force-hide-radar': []
}

// =================================================================
// Auxiliary types
// =================================================================

/**
 * Snapshot of the active OS keyboard layout, returned by
 * `mt::keybinding-get-keyboard-info`. Mirrors the runtime shape produced
 * by `native-keymap` (see `src/main/keyboard/index.ts#getKeyboardInfo`).
 */
export interface KeyboardInfo {
  layout: IKeyboardLayoutInfo
  keymap: IKeyboardMapping
}

export interface BootInfo {
  platform: NodeJS.Platform
  arch: string
  versions: Record<string, string>
  env: Record<string, string>
  paths: {
    resources: string
    userData: string
    cwd: string
    ripgrepBinary: string
  }
  isUpdatable: boolean
  MARKDOWN_INCLUSIONS: string[]
}

// =================================================================
// Helper types for the preload bridge generic wrappers
// =================================================================

export type InvokeArgs<K extends keyof IpcInvokeChannels> = IpcInvokeChannels[K]['args']
export type InvokeRet<K extends keyof IpcInvokeChannels> = IpcInvokeChannels[K]['ret']

export type SyncArgs<K extends keyof IpcSyncChannels> = IpcSyncChannels[K]['args']
export type SyncRet<K extends keyof IpcSyncChannels> = IpcSyncChannels[K]['ret']

export type SendArgs<K extends keyof IpcSendChannels> = IpcSendChannels[K]

export type EventArgs<K extends keyof IpcMainEventChannels> = IpcMainEventChannels[K]
