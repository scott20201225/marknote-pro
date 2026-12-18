import { ElMessageBox } from 'element-plus'
import bus from '@/bus'
import { t } from '@/i18n'
import type { KdbxUnlockedVaultInfo } from '@shared/types/kdbx'

/**
 * Verify at least one `.kdbx` vault is open and unlocked in the current window;
 * otherwise prompt the user to create or open & unlock one first.
 */
export async function ensureUnlockedKdbxVaultForImport(): Promise<boolean> {
  let unlockedVaults: KdbxUnlockedVaultInfo[] = []
  try {
    unlockedVaults = (await window.electron.ipcRenderer.invoke(
      'mt::kdbx::list-unlocked-vaults'
    )) as KdbxUnlockedVaultInfo[]
  } catch {
    unlockedVaults = []
  }

  if (Array.isArray(unlockedVaults) && unlockedVaults.length > 0) {
    return true
  }

  await ElMessageBox.alert(
    t('kdbx.kdbxeClickRequireVaultDesc'),
    t('kdbx.kdbxeClickRequireVaultTitle'),
    {
      confirmButtonText: t('common.ok'),
      type: 'info'
    }
  ).catch(() => {})
  return false
}

/**
 * Show a consistent warning dialog when a `.kdbxe` package has already been deleted.
 */
export async function alertKdbxeFileDeleted(): Promise<void> {
  await ElMessageBox.alert(
    t('kdbx.kdbxeFileDeletedDesc'),
    t('kdbx.kdbxeFileDeletedTitle'),
    {
      confirmButtonText: t('common.ok'),
      type: 'warning'
    }
  ).catch(() => {})
}

/**
 * Handle clicking a `.kdbxe` encrypted key package in workspace tree / note list.
 * Checks file existence first, then ensures at least one unlocked `.kdbx` vault exists
 * before opening the import wizard.
 */
export async function handleKdbxeFileClick(pathname: string): Promise<void> {
  let resolvedPath = pathname
  try {
    const resolved = await window.electron.ipcRenderer.invoke(
      'mt::mark-share:resolve-kdbx-import',
      { candidates: [pathname] }
    )
    if (!resolved?.exists) {
      await alertKdbxeFileDeleted()
      return
    }
    if (resolved.filePath) resolvedPath = resolved.filePath
  } catch {
    // Fall back to existing path check downstream if IPC is unavailable
  }

  if (!(await ensureUnlockedKdbxVaultForImport())) return
  bus.emit('KDBX::open-share-import', { importFilePath: resolvedPath })
}
