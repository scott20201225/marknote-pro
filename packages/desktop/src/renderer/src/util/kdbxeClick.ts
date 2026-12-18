import { ElMessageBox } from 'element-plus'
import bus from '@/bus'
import { t } from '@/i18n'
import type { KdbxUnlockedVaultInfo } from '@shared/types/kdbx'

/**
 * Handle clicking a `.kdbxe` encrypted key package in workspace tree / note list.
 * Opens the import wizard directly when at least one unlocked `.kdbx` vault exists;
 * otherwise instructs the user to create or open/unlock a vault before importing.
 */
export async function handleKdbxeFileClick(pathname: string): Promise<void> {
  let unlockedVaults: KdbxUnlockedVaultInfo[] = []
  try {
    unlockedVaults = (await window.electron.ipcRenderer.invoke(
      'mt::kdbx::list-unlocked-vaults'
    )) as KdbxUnlockedVaultInfo[]
  } catch {
    unlockedVaults = []
  }

  if (Array.isArray(unlockedVaults) && unlockedVaults.length > 0) {
    bus.emit('KDBX::open-share-import', { importFilePath: pathname })
    return
  }

  await ElMessageBox.alert(
    t('kdbx.kdbxeClickRequireVaultDesc'),
    t('kdbx.kdbxeClickRequireVaultTitle'),
    {
      confirmButtonText: t('common.ok'),
      type: 'info'
    }
  ).catch(() => {})
}
