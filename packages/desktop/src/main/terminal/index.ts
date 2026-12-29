import { app, ipcMain, BrowserWindow, dialog, Menu, MenuItem, clipboard } from 'electron'
import * as path from 'path'
import * as fs from 'fs'
import { SshEngineSession, triggerLocalNetworkPrompt } from './sshEngine'
import { TelnetEngineSession } from './telnetEngine'
import { SerialEngineSession } from './serialEngine'
import { RawSocketEngineSession } from './rawSocketEngine'
import { SftpManager } from './sftpEngine'
import { TerminalServerStore } from './serverStore'
import { TerminalHostKeyStore } from './hostKeyStore'
import { t } from '../i18n'
import type {
  ITerminalConnectionConfig,
  ITerminalSessionInfo,
  IHardwareStats,
  HardwareStatsStatus,
  HardwareProbeMode,
  ISftpTransferProgress,
  HostKeyAction,
  ITerminalHostKeyPrompt
} from '../../shared/types/terminal'

type AnySession = SshEngineSession | TelnetEngineSession | SerialEngineSession | RawSocketEngineSession

// vue-i18n returns the key itself when a translation is missing, so `t(key) || fallback`
// never reaches the fallback. Compare against the key instead.
const menuLabel = (key: string, fallback: string): string => {
  const value = t(key)
  return value === key ? fallback : value
}

export class TerminalManager {
  private static instance: TerminalManager | null = null
  private sessions = new Map<string, AnySession>()
  private serverStore = new TerminalServerStore()
  private hostKeyStore = new TerminalHostKeyStore()
  private sftpTransferControllers = new Map<string, { sessionId: string; controller: AbortController }>()

  private cancelSftpTransfers(sessionId: string, transferIds?: string[]): boolean {
    const ids = Array.isArray(transferIds) && transferIds.length > 0
      ? transferIds
      : Array.from(this.sftpTransferControllers.entries())
          .filter(([, entry]) => entry.sessionId === sessionId)
          .map(([id]) => id)
    let cancelled = false
    for (const id of ids) {
      const entry = this.sftpTransferControllers.get(id)
      if (!entry || entry.sessionId !== sessionId) continue
      entry.controller.abort()
      cancelled = true
    }
    return cancelled
  }
  private pending2faResolvers = new Map<
    string,
    { resolve: (val: string) => void; sessionId: string; senderId: number }
  >()
  private pendingHostKeyResolvers = new Map<
    string,
    { resolve: (action: HostKeyAction) => void; sessionId: string; senderId: number; timer: NodeJS.Timeout }
  >()
  private watchedSenderIds = new Set<number>()

  private clearPendingHostKeyForSession(sessionId: string): void {
    for (const [promptId, entry] of this.pendingHostKeyResolvers.entries()) {
      if (entry.sessionId === sessionId) {
        clearTimeout(entry.timer)
        this.pendingHostKeyResolvers.delete(promptId)
        try {
          entry.resolve('reject')
        } catch {
          // ignore
        }
      }
    }
  }

  private clearPendingHostKeyForSender(senderId: number): void {
    for (const [promptId, entry] of this.pendingHostKeyResolvers.entries()) {
      if (entry.senderId === senderId) {
        clearTimeout(entry.timer)
        this.pendingHostKeyResolvers.delete(promptId)
        try {
          entry.resolve('reject')
        } catch {
          // ignore
        }
      }
    }
  }

  private clearPending2faForSession(sessionId: string): void {
    for (const [promptId, entry] of this.pending2faResolvers.entries()) {
      if (entry.sessionId === sessionId) {
        this.pending2faResolvers.delete(promptId)
        try {
          entry.resolve('')
        } catch {
          // ignore
        }
      }
    }
  }

  private clearPending2faForSender(senderId: number): void {
    for (const [promptId, entry] of this.pending2faResolvers.entries()) {
      if (entry.senderId === senderId) {
        this.pending2faResolvers.delete(promptId)
        try {
          entry.resolve('')
        } catch {
          // ignore
        }
      }
    }
  }

  private getSshSessionOrThrow(sessionId: string): SshEngineSession {
    const s = this.sessions.get(sessionId)
    if (!s) throw new Error(t('terminal.sessionNotFound'))
    if (!(s instanceof SshEngineSession)) {
      throw new Error('SFTP is only supported for SSH sessions')
    }
    return s
  }

  public static getInstance(): TerminalManager {
    if (!TerminalManager.instance) {
      TerminalManager.instance = new TerminalManager()
    }
    return TerminalManager.instance
  }

  public registerHandlers(): void {
    triggerLocalNetworkPrompt()

    // 1. Connect
    ipcMain.handle(
      'mt::terminal:connect',
      async (_event, config: ITerminalConnectionConfig, cols?: number, rows?: number, existingSessionId?: string) => {
        const sessionId = existingSessionId || `term_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`
        const sender = _event.sender

        console.log(`[Terminal/Manager] mt::terminal:connect requested:`, {
          sessionId,
          type: config.type,
          host: config.host,
          port: config.port,
          existingSessionId
        })

        // Cleanup old engine session if reconnecting an existing session
        this.clearPending2faForSession(sessionId)
        this.clearPendingHostKeyForSession(sessionId)
        const oldSession = this.sessions.get(sessionId)
        if (oldSession) {
          try {
            oldSession.cleanup()
          } catch {
            // ignore
          }
          this.sessions.delete(sessionId)
        }

        if (sender && !sender.isDestroyed() && !this.watchedSenderIds.has(sender.id)) {
          const senderId = sender.id
          this.watchedSenderIds.add(senderId)
          sender.once('destroyed', () => {
            this.watchedSenderIds.delete(senderId)
            this.clearPending2faForSender(senderId)
            this.clearPendingHostKeyForSender(senderId)
          })
        }

        const callbacks = {
          onData: (data: string) => {
            if (sender && !sender.isDestroyed()) {
              sender.send('mt::terminal:data', { sessionId, data })
            }
          },
          onStatus: (info: ITerminalSessionInfo) => {
            if (sender && !sender.isDestroyed()) {
              sender.send('mt::terminal:status', info)
            }
          },
          onStats: (stats: IHardwareStats) => {
            if (sender && !sender.isDestroyed()) {
              sender.send('mt::terminal:stats', { sessionId, stats })
            }
          },
          onStatsStatus: (status: HardwareStatsStatus) => {
            if (sender && !sender.isDestroyed()) {
              sender.send('mt::terminal:stats-status', { sessionId, status })
            }
          },
          on2faPrompt: async (prompt: string, instruction?: string) => {
            return new Promise<string>((resolve) => {
              if (!sender || sender.isDestroyed()) {
                resolve('')
                return
              }
              const promptId = `2fa_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
              this.pending2faResolvers.set(promptId, { resolve, sessionId, senderId: sender.id })
              sender.send('mt::terminal:2fa-prompt', {
                sessionId,
                promptId,
                prompt,
                instruction
              })
            })
          },
          onHostKeyPrompt: async (payload: Omit<ITerminalHostKeyPrompt, 'promptId'>) => {
            return new Promise<HostKeyAction>((resolve) => {
              if (!sender || sender.isDestroyed()) {
                resolve('reject')
                return
              }
              const promptId = `hostkey_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
              const timer = setTimeout(() => {
                const existing = this.pendingHostKeyResolvers.get(promptId)
                if (!existing) return
                this.pendingHostKeyResolvers.delete(promptId)
                existing.resolve('reject')
              }, 60000)
              this.pendingHostKeyResolvers.set(promptId, {
                resolve,
                sessionId,
                senderId: sender.id,
                timer
              })
              sender.send('mt::terminal:host-key-prompt', {
                ...payload,
                promptId
              })
            })
          },
          onTransferProgress: (progress: ISftpTransferProgress) => {
            if (sender && !sender.isDestroyed()) {
              sender.send('mt::terminal:sftp-progress', { sessionId, progress })
            }
          }
        }

        let session: AnySession
        if (config.type === 'ssh') {
          session = new SshEngineSession(sessionId, config, callbacks, this.hostKeyStore)
        } else if (config.type === 'telnet') {
          session = new TelnetEngineSession(sessionId, config, callbacks)
        } else if (config.type === 'serial') {
          session = new SerialEngineSession(sessionId, config, callbacks)
        } else if (config.type === 'rawSocket') {
          session = new RawSocketEngineSession(sessionId, config, callbacks)
        } else {
          throw new Error(`不支持的连接类型: ${(config as any).type}`)
        }

        this.sessions.set(sessionId, session)

        // Asynchronously initiate connection so the session info & tab are created immediately
        Promise.resolve().then(() => {
          if (config.type === 'ssh') {
            return (session as SshEngineSession).connect(cols, rows)
          } else if (config.type === 'telnet') {
            return (session as TelnetEngineSession).connect(cols, rows)
          } else {
            return session.connect()
          }
        }).catch((err) => {
          this.clearPending2faForSession(sessionId)
          this.clearPendingHostKeyForSession(sessionId)
          callbacks.onData(`\r\n\x1b[31;1m${t('terminal.connectionFailed', { error: err?.message || err })}\x1b[0m\r\n`)
          callbacks.onStatus({ ...session.getSessionInfo(), status: 'error', error: err?.message || String(err) })
        })

        return session.getSessionInfo()
      }
    )

    // 2. Write & Resize
    ipcMain.on('mt::terminal:write', (_event, { sessionId, data }: { sessionId: string; data: string }) => {
      const s = this.sessions.get(sessionId)
      if (s) s.write(data)
    })

    ipcMain.on('mt::terminal:resize', (_event, { sessionId, cols, rows }: { sessionId: string; cols: number; rows: number }) => {
      const s = this.sessions.get(sessionId)
      if (s) s.resize(cols, rows)
    })

    // 3. Disconnect
    ipcMain.handle('mt::terminal:disconnect', async (_event, sessionId: string) => {
      this.cancelSftpTransfers(sessionId)
      this.clearPending2faForSession(sessionId)
      this.clearPendingHostKeyForSession(sessionId)
      const s = this.sessions.get(sessionId)
      if (s) {
        s.cleanup()
        this.sessions.delete(sessionId)
      }
      return true
    })

    ipcMain.handle('mt::terminal:stats-refresh', async (_event, sessionId: string, mode?: HardwareProbeMode) => {
      const s = this.sessions.get(sessionId)
      if (s instanceof SshEngineSession) {
        s.restartProbe(mode)
        return true
      }
      return false
    })

    ipcMain.handle(
      'mt::terminal:stats-set-active',
      async (_event, sessionId: string, active: boolean, mode?: HardwareProbeMode) => {
        const s = this.sessions.get(sessionId)
        if (s instanceof SshEngineSession) {
          s.setProbeActive(active, mode)
          return true
        }
        return false
      }
    )

    // 4. 2FA Answer & Host Key Answer
    ipcMain.on('mt::terminal:2fa-answer', (_event, { promptId, code }: { promptId: string; code: string }) => {
      const entry = this.pending2faResolvers.get(promptId)
      if (entry) {
        this.pending2faResolvers.delete(promptId)
        entry.resolve(code)
      }
    })

    ipcMain.on(
      'mt::terminal:host-key-answer',
      (_event, { promptId, action }: { promptId: string; action: HostKeyAction }) => {
        const entry = this.pendingHostKeyResolvers.get(promptId)
        if (!entry) return
        clearTimeout(entry.timer)
        this.pendingHostKeyResolvers.delete(promptId)
        const safeAction: HostKeyAction =
          action === 'trust' || action === 'once' || action === 'reject' ? action : 'reject'
        entry.resolve(safeAction)
      }
    )

    // 5. SFTP Operations
    ipcMain.handle('mt::terminal:sftp-list', async (_event, sessionId: string, dirPath: string) => {
      const s = this.getSshSessionOrThrow(sessionId)
      const sftp = await s.getSftpClient()
      const items = await SftpManager.listDir(sftp, dirPath)
      return {
        items,
        currentPath: (items as any).currentPath || dirPath || '/'
      }
    })

    ipcMain.handle('mt::terminal:sftp-transfer-options', async (_event, sessionId: string) => {
      const s = this.getSshSessionOrThrow(sessionId)
      return { isNestedBastionShell: await s.resolveNestedBastionShellActive() }
    })

    ipcMain.handle(
      'mt::terminal:sftp-upload',
      async (
        _event,
        sessionId: string,
        localPath: string,
        remotePath: string,
        options?: { mode?: 'sftp' | 'zmodem'; remoteDir?: string; localPaths?: string[] }
      ) => {
        const s = this.getSshSessionOrThrow(sessionId)
        if (options?.mode === 'zmodem') {
          const targetDir = options.remoteDir || path.posix.dirname(remotePath || '.')
          await s.triggerZmodemUpload(targetDir, options.localPaths)
          return { mode: 'zmodem' }
        }
        const sftp = await s.getSftpClient()
        const sender = _event.sender
        const transferId = `up_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
        const controller = new AbortController()
        this.sftpTransferControllers.set(transferId, { sessionId, controller })
        try {
          return await SftpManager.uploadFile(sftp, localPath, remotePath, (progress) => {
            if (sender && !sender.isDestroyed()) {
              sender.send('mt::terminal:sftp-progress', { sessionId, progress })
            }
          }, { transferId, signal: controller.signal })
        } finally {
          this.sftpTransferControllers.delete(transferId)
        }
      }
    )

    ipcMain.handle('mt::terminal:sftp-download', async (_event, sessionId: string, remotePath: string, targetLocalPath?: string, mode?: 'sftp' | 'zmodem') => {
      const s = this.getSshSessionOrThrow(sessionId)

      if (mode === 'zmodem') {
        await s.triggerZmodemDownload(remotePath)
        return { canceled: false, mode: 'zmodem' }
      }

      let localPath = targetLocalPath
      if (!localPath) {
        const defaultFileName = path.posix.basename(remotePath)
        let defaultPath: string | undefined
        let downloadDir: string | undefined
        try {
          downloadDir = app.getPath('downloads')
        } catch {
          const home = process.env.HOME || process.env.USERPROFILE
          if (home) {
            downloadDir = path.join(home, 'Downloads')
          }
        }
        if (downloadDir && fs.existsSync(downloadDir)) {
          defaultPath = path.join(downloadDir, defaultFileName)
        }

        const win = BrowserWindow.fromWebContents(_event.sender) || BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0]
        if (win && !win.isDestroyed()) {
          try {
            win.focus()
          } catch {
            // ignore
          }
        }

        const dialogOpts = {
          title: t('terminal.sftp.downloadDialogTitle', { name: defaultFileName }),
          defaultPath,
          buttonLabel: t('terminal.sftp.save')
        }

        const { canceled, filePath } = win && !win.isDestroyed()
          ? await dialog.showSaveDialog(win, dialogOpts)
          : await dialog.showSaveDialog(dialogOpts)

        if (canceled || !filePath) {
          return { canceled: true }
        }
        localPath = filePath
      }

      const sftp = await s.getSftpClient()
      const sender = _event.sender
      const transferId = `down_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
      const controller = new AbortController()
      this.sftpTransferControllers.set(transferId, { sessionId, controller })
      try {
        await SftpManager.downloadFile(sftp, remotePath, localPath, (progress) => {
          if (sender && !sender.isDestroyed()) {
            sender.send('mt::terminal:sftp-progress', { sessionId, progress })
          }
        }, { transferId, signal: controller.signal })
      } finally {
        this.sftpTransferControllers.delete(transferId)
      }
      return { canceled: false, localPath }
    })

    ipcMain.handle('mt::terminal:sftp-mkdir', async (_event, sessionId: string, remotePath: string) => {
      const s = this.getSshSessionOrThrow(sessionId)
      const sftp = await s.getSftpClient()
      return SftpManager.mkdir(sftp, remotePath)
    })

    ipcMain.handle('mt::terminal:sftp-delete', async (_event, sessionId: string, remotePath: string, isDirectory: boolean) => {
      const s = this.getSshSessionOrThrow(sessionId)
      const sftp = await s.getSftpClient()
      return SftpManager.deleteItem(sftp, remotePath, isDirectory)
    })

    ipcMain.handle('mt::terminal:sftp-rename', async (_event, sessionId: string, oldPath: string, newPath: string) => {
      const s = this.getSshSessionOrThrow(sessionId)
      const sftp = await s.getSftpClient()
      return SftpManager.rename(sftp, oldPath, newPath)
    })

    ipcMain.handle('mt::terminal:sftp-read', async (_event, sessionId: string, remotePath: string) => {
      const s = this.getSshSessionOrThrow(sessionId)
      const sftp = await s.getSftpClient()
      return SftpManager.readFile(sftp, remotePath)
    })

    ipcMain.handle('mt::terminal:sftp-cancel', async (_event, sessionId: string, transferIds?: string[]) => {
      return this.cancelSftpTransfers(sessionId, transferIds)
    })

    ipcMain.handle('mt::terminal:sftp-write', async (_event, sessionId: string, remotePath: string, content: string) => {
      const s = this.getSshSessionOrThrow(sessionId)
      const sftp = await s.getSftpClient()
      return SftpManager.writeFile(sftp, remotePath, content)
    })

    // 6. Serial Port Enumeration
    ipcMain.handle('mt::terminal:list-serial-ports', async () => {
      return SerialEngineSession.listPorts()
    })

    // 7. Server Store & Ping
    ipcMain.handle('mt::terminal:get-stored-servers', async () => {
      return this.serverStore.getAll()
    })

    ipcMain.handle('mt::terminal:save-stored-server', async (_event, config: ITerminalConnectionConfig) => {
      return this.serverStore.save(config)
    })

    ipcMain.handle('mt::terminal:delete-stored-server', async (_event, id: string) => {
      this.serverStore.delete(id)
      return true
    })

    ipcMain.handle('mt::terminal:test-latency', async (_event, host: string, port = 22) => {
      return TerminalServerStore.testLatency(host, port)
    })

    // 8. Terminal Native Context Menu
    ipcMain.handle(
      'mt::terminal:show-context-menu',
      async (event, { hasSelection }: { hasSelection: boolean; hasClipboard?: boolean }) => {
        const win = BrowserWindow.fromWebContents(event.sender)
        if (!win || win.isDestroyed()) return null

        // Read the clipboard in the main process: the renderer bridge is async
        // and the old code treated its Promise as a string, so paste was always disabled.
        const hasClipboard = clipboard.readText().length > 0

        const isMac = process.platform === 'darwin'
        const copyShortcut = isMac ? '⌘C' : 'Ctrl+Shift+C'
        const pasteShortcut = isMac ? '⌘V' : 'Ctrl+Shift+V'
        const selectAllShortcut = isMac ? '⌘A' : 'Ctrl+Shift+A'
        const clearShortcut = isMac ? '⌘K' : 'Ctrl+L'

        return new Promise<string | null>((resolve) => {
          let resolved = false
          const safeResolve = (action: string | null) => {
            if (!resolved) {
              resolved = true
              resolve(action)
            }
          }

          const menu = new Menu()

          menu.append(
            new MenuItem({
              label: `${menuLabel('contextMenu.copy', 'Copy')}\t(${copyShortcut})`,
              enabled: Boolean(hasSelection),
              click: () => safeResolve('copy')
            })
          )

          menu.append(
            new MenuItem({
              label: `${menuLabel('contextMenu.paste', 'Paste')}\t(${pasteShortcut})`,
              enabled: Boolean(hasClipboard),
              click: () => safeResolve('paste')
            })
          )

          menu.append(new MenuItem({ type: 'separator' }))

          menu.append(
            new MenuItem({
              label: `${menuLabel('contextMenu.selectAll', 'Select All')}\t(${selectAllShortcut})`,
              click: () => safeResolve('selectAll')
            })
          )

          menu.append(
            new MenuItem({
              label: `${menuLabel('terminal.clearScreen', 'Clear Screen')}\t(${clearShortcut})`,
              click: () => safeResolve('clear')
            })
          )

          menu.append(new MenuItem({ type: 'separator' }))

          menu.append(
            new MenuItem({
              label: `${menuLabel('terminal.search', 'Find in Terminal')}\t(${isMac ? '⌘F' : 'Ctrl+F'})`,
              click: () => safeResolve('find')
            })
          )

          menu.once('menu-will-close', () => {
            setTimeout(() => safeResolve(null), 100)
          })

          menu.popup({ window: win })
        })
      }
    )
  }
}

export function registerTerminalHandlers(): void {
  TerminalManager.getInstance().registerHandlers()
}
