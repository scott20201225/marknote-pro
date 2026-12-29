export interface ActiveTransferCheckItem {
  id: string
  status?: string
}

export function isActiveSftpTransfer(item: { status?: string }): boolean {
  return item.status === 'pending' || item.status === 'transferring'
}

/**
 * Matches only explicit user/session transfer cancellations rather than
 * unrelated network aborts such as `ECONNABORTED` or `"Connection aborted"`.
 */
export function isCancelledTransferError(input: unknown): boolean {
  if (input && typeof input === 'object' && (input as { code?: unknown }).code === 'SFTP_TRANSFER_CANCELLED') {
    return true
  }
  const rawMessage =
    input instanceof Error ? input.message : String((input as { message?: unknown } | null)?.message ?? input ?? '')
  const trimmed = rawMessage.trim()
  return /(?:^|:\s*)Transfer cancelled$/i.test(trimmed)
}

export async function confirmAndDismissTransfer(options: {
  sessionId: string
  item: ActiveTransferCheckItem
  confirm: () => Promise<void>
  cancelTransfers: (sessionId: string, transferIds: string[]) => Promise<boolean>
  dismissTransfer: (transferId: string) => void
  notifyCancelled: () => void
}): Promise<void> {
  const { sessionId, item, confirm, cancelTransfers, dismissTransfer, notifyCancelled } = options
  if (!sessionId) return

  if (isActiveSftpTransfer(item)) {
    try {
      await confirm()
    } catch {
      return
    }
    const cancelled = await cancelTransfers(sessionId, [item.id])
    if (cancelled) {
      notifyCancelled()
    }
  }

  dismissTransfer(item.id)
}

export async function confirmAndClearTransfers<T extends ActiveTransferCheckItem>(options: {
  sessionId: string
  getTransfers: () => T[]
  confirm: (activeCount: number) => Promise<void>
  cancelTransfers: (sessionId: string, transferIds: string[]) => Promise<boolean>
  clearTransfers: (sessionId: string) => void
  notifyCancelled: () => void
}): Promise<void> {
  const { sessionId, getTransfers, confirm, cancelTransfers, clearTransfers, notifyCancelled } = options
  if (!sessionId) return

  const active = getTransfers().filter(isActiveSftpTransfer)
  if (active.length > 0) {
    try {
      await confirm(active.length)
    } catch {
      return
    }
    const cancelled = await cancelTransfers(
      sessionId,
      active.map((item) => item.id)
    )
    if (cancelled) {
      notifyCancelled()
    }
  }

  clearTransfers(sessionId)
}

export type SftpTransferMode = 'sftp' | 'zmodem'
export type SftpDownloadMode = SftpTransferMode

export async function resolveTransferModeWithChoice(options: {
  sessionId: string
  getTransferOptions: (sessionId: string) => Promise<{ isNestedBastionShell?: boolean } | null | undefined>
  promptMode: () => Promise<SftpTransferMode | 'cancel'>
}): Promise<SftpTransferMode | 'cancel'> {
  const { sessionId, getTransferOptions, promptMode } = options
  if (!sessionId) return 'cancel'
  const info = await getTransferOptions(sessionId)
  if (!info?.isNestedBastionShell) {
    return 'sftp'
  }
  return promptMode()
}

export async function resolveDownloadModeWithChoice(options: {
  sessionId: string
  getDownloadOptions: (sessionId: string) => Promise<{ isNestedBastionShell?: boolean } | null | undefined>
  promptMode: () => Promise<SftpDownloadMode | 'cancel'>
}): Promise<SftpDownloadMode | 'cancel'> {
  return resolveTransferModeWithChoice({
    sessionId: options.sessionId,
    getTransferOptions: options.getDownloadOptions,
    promptMode: options.promptMode
  })
}
