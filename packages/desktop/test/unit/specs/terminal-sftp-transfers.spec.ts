import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

type Listener = (event: unknown, payload: any) => void
const listeners = new Map<string, Listener[]>()

beforeEach(() => {
  listeners.clear()
  setActivePinia(createPinia())
  ;(globalThis as any).localStorage = {
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined
  }
  ;(globalThis as any).window = {
    electron: {
      ipcRenderer: {
        on: vi.fn((channel: string, fn: Listener) => {
          const arr = listeners.get(channel) ?? []
          arr.push(fn)
          listeners.set(channel, arr)
        }),
        invoke: vi.fn().mockResolvedValue(undefined),
        send: vi.fn()
      }
    }
  }
})

function emitIpc(channel: string, payload: any): void {
  for (const fn of listeners.get(channel) ?? []) {
    fn({}, payload)
  }
}

describe('terminal store SFTP transfer tasks lifecycle', () => {
  it('supports dismissing individual failed tasks and ignores late progress events for dismissed tasks', async () => {
    const { useTerminalStore } = await import('@/store/terminal')
    const store = useTerminalStore()
    store.initIpcListeners()

    emitIpc('mt::terminal:sftp-progress', {
      sessionId: 's1',
      progress: {
        id: 't1',
        type: 'upload',
        localPath: '/a',
        remotePath: '/b',
        name: 'a.txt',
        totalBytes: 100,
        transferredBytes: 0,
        percent: 0,
        speedFormatted: '0 B/s',
        status: 'error',
        error: 'Permission denied'
      }
    })

    expect(store.sftpTransfers).toHaveLength(1)
    expect(store.isSftpTransfersVisible('s1')).toBe(true)

    store.dismissSftpTransfer('t1')
    expect(store.sftpTransfers).toHaveLength(0)

    // Late IPC event for the dismissed ID must not resurrect the task
    emitIpc('mt::terminal:sftp-progress', {
      sessionId: 's1',
      progress: {
        id: 't1',
        type: 'upload',
        localPath: '/a',
        remotePath: '/b',
        name: 'a.txt',
        totalBytes: 100,
        transferredBytes: 100,
        percent: 100,
        speedFormatted: '100 B/s',
        status: 'completed'
      }
    })
    expect(store.sftpTransfers).toHaveLength(0)
  })

  it('supports hiding/reopening the task list per session and auto-reveals on new transfers', async () => {
    const { useTerminalStore } = await import('@/store/terminal')
    const store = useTerminalStore()
    store.initIpcListeners()

    emitIpc('mt::terminal:sftp-progress', {
      sessionId: 's1',
      progress: {
        id: 't1',
        type: 'download',
        localPath: '/a',
        remotePath: '/b',
        name: 'file1.log',
        totalBytes: 200,
        transferredBytes: 100,
        percent: 50,
        speedFormatted: '50 B/s',
        status: 'transferring'
      }
    })

    expect(store.isSftpTransfersVisible('s1')).toBe(true)
    store.setSftpTransfersVisible('s1', false)
    expect(store.isSftpTransfersVisible('s1')).toBe(false)

    store.toggleSftpTransfersVisible('s1')
    expect(store.isSftpTransfersVisible('s1')).toBe(true)

    store.setSftpTransfersVisible('s1', false)
    emitIpc('mt::terminal:sftp-progress', {
      sessionId: 's1',
      progress: {
        id: 't2',
        type: 'upload',
        localPath: '/c',
        remotePath: '/d',
        name: 'file2.log',
        totalBytes: 100,
        transferredBytes: 10,
        percent: 10,
        speedFormatted: '10 B/s',
        status: 'transferring'
      }
    })
    expect(store.isSftpTransfersVisible('s1')).toBe(true)

    store.clearSftpTransfers('s1', 'all')
    expect(store.sftpTransfers).toHaveLength(0)
  })

  it('marks active transfers as error when session disconnects', async () => {
    const { useTerminalStore } = await import('@/store/terminal')
    const store = useTerminalStore()
    store.initIpcListeners()

    emitIpc('mt::terminal:sftp-progress', {
      sessionId: 's1',
      progress: {
        id: 't_active',
        type: 'upload',
        localPath: '/a',
        remotePath: '/b',
        name: 'hang.bin',
        totalBytes: 1000,
        transferredBytes: 200,
        percent: 20,
        speedFormatted: '20 B/s',
        status: 'transferring'
      }
    })

    emitIpc('mt::terminal:status', {
      id: 's1',
      title: 'SSH',
      type: 'ssh',
      status: 'disconnected',
      host: '1.2.3.4',
      port: 22,
      username: 'root',
      config: { type: 'ssh', host: '1.2.3.4', port: 22, username: 'root' },
      error: 'Socket closed'
    })

    expect(store.sftpTransfers[0].status).toBe('error')
    expect(store.sftpTransfers[0].error).toBe('Socket closed')
  })

  it('distinguishes explicit transfer cancellations from network abort errors', async () => {
    const { isCancelledTransferError } = await import('@/components/terminal/sftpTransferHelpers')

    expect(isCancelledTransferError(new Error('Transfer cancelled'))).toBe(true)
    expect(
      isCancelledTransferError(
        new Error("Error invoking remote method 'mt::terminal:sftp-upload': Error: Transfer cancelled")
      )
    ).toBe(true)
    expect(isCancelledTransferError({ code: 'SFTP_TRANSFER_CANCELLED', message: 'custom' })).toBe(true)

    expect(isCancelledTransferError(new Error('Connection aborted'))).toBe(false)
    expect(isCancelledTransferError(new Error('ECONNABORTED'))).toBe(false)
    expect(isCancelledTransferError(new Error('Request cancelled by server'))).toBe(false)
  })

  it('shows transferCancelled notice only when cancelTransfers actually aborts an active transfer', async () => {
    const { confirmAndDismissTransfer, confirmAndClearTransfers } = await import(
      '@/components/terminal/sftpTransferHelpers'
    )

    const notifyDismissFalse = vi.fn()
    const dismissSpy = vi.fn()
    await confirmAndDismissTransfer({
      sessionId: 's1',
      item: { id: 't1', status: 'transferring' },
      confirm: async () => {},
      cancelTransfers: async () => false,
      dismissTransfer: dismissSpy,
      notifyCancelled: notifyDismissFalse
    })
    expect(notifyDismissFalse).not.toHaveBeenCalled()
    expect(dismissSpy).toHaveBeenCalledWith('t1')

    const notifyDismissTrue = vi.fn()
    await confirmAndDismissTransfer({
      sessionId: 's1',
      item: { id: 't2', status: 'transferring' },
      confirm: async () => {},
      cancelTransfers: async () => true,
      dismissTransfer: dismissSpy,
      notifyCancelled: notifyDismissTrue
    })
    expect(notifyDismissTrue).toHaveBeenCalledTimes(1)

    const notifyClearFalse = vi.fn()
    const clearSpy = vi.fn()
    await confirmAndClearTransfers({
      sessionId: 's1',
      getTransfers: () => [{ id: 't3', status: 'pending' }],
      confirm: async () => {},
      cancelTransfers: async () => false,
      clearTransfers: clearSpy,
      notifyCancelled: notifyClearFalse
    })
    expect(notifyClearFalse).not.toHaveBeenCalled()
    expect(clearSpy).toHaveBeenCalledWith('s1')
  })

  it('skips download mode prompt outside nested bastion shells and respects user choice inside nested shells', async () => {
    const { resolveDownloadModeWithChoice } = await import('@/components/terminal/sftpTransferHelpers')

    const promptSpy = vi.fn(async () => 'zmodem' as const)
    const directMode = await resolveDownloadModeWithChoice({
      sessionId: 's1',
      getDownloadOptions: async () => ({ isNestedBastionShell: false }),
      promptMode: promptSpy
    })
    expect(directMode).toBe('sftp')
    expect(promptSpy).not.toHaveBeenCalled()

    const zmodemChosen = await resolveDownloadModeWithChoice({
      sessionId: 's1',
      getDownloadOptions: async () => ({ isNestedBastionShell: true }),
      promptMode: async () => 'zmodem'
    })
    expect(zmodemChosen).toBe('zmodem')

    const sftpChosen = await resolveDownloadModeWithChoice({
      sessionId: 's1',
      getDownloadOptions: async () => ({ isNestedBastionShell: true }),
      promptMode: async () => 'sftp'
    })
    expect(sftpChosen).toBe('sftp')

    const closedDialog = await resolveDownloadModeWithChoice({
      sessionId: 's1',
      getDownloadOptions: async () => ({ isNestedBastionShell: true }),
      promptMode: async () => 'cancel'
    })
    expect(closedDialog).toBe('cancel')
  })
})
