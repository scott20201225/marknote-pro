export type RuntimeOsFamily = 'darwin' | 'win32' | 'linux' | 'harmonyos'

/**
 * Resolves the active operating system family across macOS, Windows, Linux, and HarmonyOS PC.
 */
export function resolveRuntimePlatform(rawPlatform?: string): RuntimeOsFamily {
  const g = globalThis as {
    window?: { electron?: { process?: { platform?: string } } }
    process?: { platform?: string }
  }
  const platform =
    rawPlatform ||
    g.window?.electron?.process?.platform ||
    g.process?.platform ||
    ''
  if (platform === 'darwin') return 'darwin'
  if (platform === 'win32') return 'win32'
  if (platform === 'ohos' || platform === 'openharmony' || platform === 'harmonyos') {
    return 'harmonyos'
  }
  return 'linux'
}

/**
 * Normalizes a peer or local MarkShare OS identifier, preserving HarmonyOS PC separately from Linux.
 */
export function normalizeMarkShareOsType(raw?: unknown): RuntimeOsFamily {
  if (raw === 'darwin' || raw === 'win32' || raw === 'linux' || raw === 'harmonyos') {
    return raw
  }
  if (raw === 'ohos' || raw === 'openharmony') {
    return 'harmonyos'
  }
  return 'linux'
}

/**
 * Picks the i18n key corresponding to the active operating system family.
 */
export function pickOsLocaleKey(
  keysByOs: Readonly<Record<RuntimeOsFamily, string>>,
  rawPlatform?: string
): string {
  return keysByOs[resolveRuntimePlatform(rawPlatform)]
}

export const SIDEBAR_MOVE_TO_TRASH_KEYS: Readonly<Record<RuntimeOsFamily, string>> = {
  darwin: 'contextMenu.sideBar.moveToTrash',
  win32: 'contextMenu.sideBar.moveToRecycleBin',
  linux: 'contextMenu.sideBar.moveToRecycleBin',
  harmonyos: 'contextMenu.sideBar.moveToRecycleBin'
}

export const SIDEBAR_TRASH_FILE_CONFIRM_KEYS: Readonly<Record<RuntimeOsFamily, string>> = {
  darwin: 'contextMenu.sideBar.moveToTrashFileConfirm',
  win32: 'contextMenu.sideBar.moveToRecycleBinFileConfirm',
  linux: 'contextMenu.sideBar.moveToRecycleBinFileConfirm',
  harmonyos: 'contextMenu.sideBar.moveToRecycleBinFileConfirm'
}

export const SIDEBAR_TRASH_DIR_CONFIRM_KEYS: Readonly<Record<RuntimeOsFamily, string>> = {
  darwin: 'contextMenu.sideBar.moveToTrashDirectoryConfirm',
  win32: 'contextMenu.sideBar.moveToRecycleBinDirectoryConfirm',
  linux: 'contextMenu.sideBar.moveToRecycleBinDirectoryConfirm',
  harmonyos: 'contextMenu.sideBar.moveToRecycleBinDirectoryConfirm'
}

export const SIDEBAR_TRASH_FALLBACK_TITLE_KEYS: Readonly<Record<RuntimeOsFamily, string>> = {
  darwin: 'contextMenu.sideBar.trashFallbackConfirmTitleMac',
  win32: 'contextMenu.sideBar.trashFallbackConfirmTitleOther',
  linux: 'contextMenu.sideBar.trashFallbackConfirmTitleOther',
  harmonyos: 'contextMenu.sideBar.trashFallbackConfirmTitleOther'
}

export const SIDEBAR_TRASH_FALLBACK_MESSAGE_KEYS: Readonly<Record<RuntimeOsFamily, string>> = {
  darwin: 'contextMenu.sideBar.trashFallbackConfirmMessageMac',
  win32: 'contextMenu.sideBar.trashFallbackConfirmMessageOther',
  linux: 'contextMenu.sideBar.trashFallbackConfirmMessageOther',
  harmonyos: 'contextMenu.sideBar.trashFallbackConfirmMessageOther'
}

export const SIDEBAR_SHOW_IN_FOLDER_KEYS: Readonly<Record<RuntimeOsFamily, string>> = {
  darwin: 'contextMenu.sideBar.showInFinder',
  win32: 'contextMenu.sideBar.showInExplorer',
  linux: 'contextMenu.sideBar.showInFileManager',
  harmonyos: 'contextMenu.sideBar.showInHarmonyFiles'
}

export const TABS_SHOW_IN_FOLDER_KEYS: Readonly<Record<RuntimeOsFamily, string>> = {
  darwin: 'contextMenu.tabs.showInFinder',
  win32: 'contextMenu.tabs.showInExplorer',
  linux: 'contextMenu.tabs.showInFileManager',
  harmonyos: 'contextMenu.tabs.showInHarmonyFiles'
}

export const IMAGE_SHOW_IN_FOLDER_KEYS: Readonly<Record<RuntimeOsFamily, string>> = {
  darwin: 'preferences.image.folderSetting.showInFinder',
  win32: 'preferences.image.folderSetting.showInExplorer',
  linux: 'preferences.image.folderSetting.showInFileManager',
  harmonyos: 'preferences.image.folderSetting.showInHarmonyFiles'
}

export const MARKSHARE_USAGE_TIP_KEYS: Readonly<Record<RuntimeOsFamily, string>> = {
  darwin: 'markShare.usageTipDescMac',
  win32: 'markShare.usageTipDescWin',
  linux: 'markShare.usageTipDescLinux',
  harmonyos: 'markShare.usageTipDescHarmony'
}

export const MARKSHARE_OPEN_FOLDER_KEYS: Readonly<Record<RuntimeOsFamily, string>> = {
  darwin: 'markShare.openFolderMac',
  win32: 'markShare.openFolderWin',
  linux: 'markShare.openFolderLinux',
  harmonyos: 'markShare.openFolderHarmony'
}

export const PREFERENCES_TITLE_KEYS: Readonly<Record<RuntimeOsFamily, string>> = {
  darwin: 'preferences.title',
  win32: 'preferences.settingsTitle',
  linux: 'preferences.settingsTitle',
  harmonyos: 'preferences.settingsTitle'
}

export const PREFERENCES_SEARCH_PLACEHOLDER_KEYS: Readonly<Record<RuntimeOsFamily, string>> = {
  darwin: 'preferences.search.placeholder',
  win32: 'preferences.search.settingsPlaceholder',
  linux: 'preferences.search.settingsPlaceholder',
  harmonyos: 'preferences.search.settingsPlaceholder'
}

export const MENU_FILE_PREFS_KEYS: Readonly<Record<RuntimeOsFamily, string>> = {
  darwin: 'menu.file.preferences',
  win32: 'menu.file.settings',
  linux: 'menu.file.settings',
  harmonyos: 'menu.file.settings'
}

export const COMMAND_FILE_PREFS_KEYS: Readonly<Record<RuntimeOsFamily, string>> = {
  darwin: 'commands.file.preferences',
  win32: 'commands.file.settings',
  linux: 'commands.file.settings',
  harmonyos: 'commands.file.settings'
}
