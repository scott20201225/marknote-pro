import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import {
  hasSensitiveServerFields,
  stripSensitiveServerFields,
  type ITerminalConnectionConfig,
  type ITerminalSessionInfo,
  type IHardwareStats,
  type HardwareStatsStatus,
  type HardwareProbeMode,
  type ISftpTransferProgress,
  type ITerminalHostKeyPrompt,
  type HostKeyAction
} from '@shared/types/terminal'

export interface ITwoFactorPrompt {
  sessionId: string
  promptId: string
  prompt: string
  instruction?: string
}

export const useTerminalStore = defineStore('terminal', () => {
  const sessions = ref<ITerminalSessionInfo[]>([])
  const activeSessionId = ref<string>('')
  const savedServers = ref<ITerminalConnectionConfig[]>([])
  const sessionStats = ref<Record<string, IHardwareStats>>({})
  const sessionStatsStatus = ref<Record<string, HardwareStatsStatus>>({})
  const sessionDimensions = new Map<string, { cols: number; rows: number }>()
  const pending2fa = ref<ITwoFactorPrompt | null>(null)
  const is2faDialogOpen = ref(false)
  const pendingHostKey = ref<ITerminalHostKeyPrompt | null>(null)
  const hostKeyQueue = ref<ITerminalHostKeyPrompt[]>([])

  // Settings
  const fontFamily = ref(localStorage.getItem('mt::term:fontFamily') || 'Menlo, Monaco, Consolas, "Courier New", monospace')
  const fontSize = ref(Number(localStorage.getItem('mt::term:fontSize')) || 13)
  const cursorBlink = ref(localStorage.getItem('mt::term:cursorBlink') !== 'false')
  const scrollback = ref(Number(localStorage.getItem('mt::term:scrollback')) || 5000)
  const selectedThemeName = ref(localStorage.getItem('mt::term:theme') || 'auto')

  // SFTP Drawer state: session-isolated map (sessionId -> boolean)
  type ITrackedSftpTransfer = ISftpTransferProgress & { sessionId?: string }
  const sftpDrawerOpenMap = ref<Record<string, boolean>>({})
  const sftpEverOpenedMap = ref<Record<string, boolean>>({})
  const sftpTransferPanelVisibleMap = ref<Record<string, boolean>>({})
  const sftpTransfers = ref<ITrackedSftpTransfer[]>([])
  const dismissedSftpTransferIds = new Set<string>()

  function isSftpOpen(sessionId: string): boolean {
    if (!sessionId) return false
    return Boolean(sftpDrawerOpenMap.value[sessionId])
  }

  function hasEverOpenedSftp(sessionId: string): boolean {
    if (!sessionId) return false
    return Boolean(sftpEverOpenedMap.value[sessionId])
  }

  function toggleSftp(sessionId: string): void {
    if (!sessionId) return
    const next = !sftpDrawerOpenMap.value[sessionId]
    sftpDrawerOpenMap.value = {
      ...sftpDrawerOpenMap.value,
      [sessionId]: next
    }
    if (next) {
      sftpEverOpenedMap.value = {
        ...sftpEverOpenedMap.value,
        [sessionId]: true
      }
    }
  }

  function setSftpOpen(sessionId: string, open: boolean): void {
    if (!sessionId) return
    sftpDrawerOpenMap.value = {
      ...sftpDrawerOpenMap.value,
      [sessionId]: open
    }
    if (open) {
      sftpEverOpenedMap.value = {
        ...sftpEverOpenedMap.value,
        [sessionId]: true
      }
    }
  }

  function isSftpTransfersVisible(sessionId: string): boolean {
    if (!sessionId) return false
    return sftpTransferPanelVisibleMap.value[sessionId] !== false
  }

  function setSftpTransfersVisible(sessionId: string, visible: boolean): void {
    if (!sessionId) return
    sftpTransferPanelVisibleMap.value = {
      ...sftpTransferPanelVisibleMap.value,
      [sessionId]: visible
    }
  }

  function toggleSftpTransfersVisible(sessionId: string): void {
    if (!sessionId) return
    setSftpTransfersVisible(sessionId, !isSftpTransfersVisible(sessionId))
  }

  function dismissSftpTransfer(transferId: string): void {
    if (!transferId) return
    dismissedSftpTransferIds.add(transferId)
    if (dismissedSftpTransferIds.size > 500) {
      const first = dismissedSftpTransferIds.values().next().value
      if (first) dismissedSftpTransferIds.delete(first)
    }
    sftpTransfers.value = sftpTransfers.value.filter((t) => t.id !== transferId)
  }

  async function cancelSftpTransfers(sessionId: string, transferIds?: string[]): Promise<boolean> {
    if (!sessionId) return false
    try {
      return Boolean(
        await window.electron.ipcRenderer.invoke('mt::terminal:sftp-cancel', sessionId, transferIds)
      )
    } catch {
      return false
    }
  }

  function clearSftpTransfers(sessionId: string, mode: 'finished' | 'all' = 'all'): void {
    if (!sessionId) return
    const next: ITrackedSftpTransfer[] = []
    for (const item of sftpTransfers.value) {
      if (item.sessionId !== sessionId) {
        next.push(item)
        continue
      }
      const isFinished = item.status === 'completed' || item.status === 'error'
      if (mode === 'all' || isFinished) {
        dismissedSftpTransferIds.add(item.id)
      } else {
        next.push(item)
      }
    }
    sftpTransfers.value = next
  }

  // Data event listeners map: sessionId -> Set<(data: string) => void>
  const dataListeners = new Map<string, Set<(data: string) => void>>()
  const sessionDataBuffers = new Map<string, string[]>()

  let isInitialized = false

  function initIpcListeners(): void {
    if (isInitialized) return
    isInitialized = true

    // Listen for terminal data
    window.electron.ipcRenderer.on('mt::terminal:data', (_event, { sessionId, data }: { sessionId: string; data: string }) => {
      const listeners = dataListeners.get(sessionId)
      if (listeners && listeners.size > 0) {
        listeners.forEach((fn) => fn(data))
      } else {
        if (!sessionDataBuffers.has(sessionId)) {
          sessionDataBuffers.set(sessionId, [])
        }
        sessionDataBuffers.get(sessionId)!.push(data)
      }
    })

    // Listen for session status updates
    window.electron.ipcRenderer.on('mt::terminal:status', (_event, info: ITerminalSessionInfo) => {
      const index = sessions.value.findIndex((s) => s.id === info.id)
      if (index >= 0) {
        const prev = sessions.value[index]
        const nextConfig =
          prev.config && hasSensitiveServerFields(prev.config) && !hasSensitiveServerFields(info.config)
            ? prev.config
            : info.config
        sessions.value[index] = { ...prev, ...info, config: nextConfig }
      }
      if (info.status === 'disconnected' || info.status === 'error') {
        sftpTransfers.value = sftpTransfers.value.map((item) => {
          if (item.sessionId === info.id && (item.status === 'pending' || item.status === 'transferring')) {
            return {
              ...item,
              status: 'error',
              error: info.error || item.error || 'Connection closed'
            }
          }
          return item
        })
      }
    })

    // Listen for hardware stats
    window.electron.ipcRenderer.on('mt::terminal:stats', (_event, { sessionId, stats }: { sessionId: string; stats: IHardwareStats }) => {
      sessionStats.value[sessionId] = stats
    })

    window.electron.ipcRenderer.on(
      'mt::terminal:stats-status',
      (_event, { sessionId, status }: { sessionId: string; status: HardwareStatsStatus }) => {
        sessionStatsStatus.value[sessionId] = status
        // Only clear cached host stats when returning to the bastion menu; keep
        // them across transient collecting/waiting/error polls to avoid UI flicker.
        if (status === 'bastion') {
          delete sessionStats.value[sessionId]
        }
      }
    )

    // Listen for 2FA prompt
    window.electron.ipcRenderer.on('mt::terminal:2fa-prompt', (_event, promptPayload: ITwoFactorPrompt) => {
      pending2fa.value = promptPayload
      is2faDialogOpen.value = true
    })

    // Listen for SSH host key verification prompt
    window.electron.ipcRenderer.on('mt::terminal:host-key-prompt', (_event, promptPayload: ITerminalHostKeyPrompt) => {
      if (!pendingHostKey.value) {
        pendingHostKey.value = promptPayload
      } else {
        hostKeyQueue.value.push(promptPayload)
      }
    })

    // Listen for SFTP progress
    window.electron.ipcRenderer.on('mt::terminal:sftp-progress', (_event, { sessionId, progress }: { sessionId: string; progress: ISftpTransferProgress }) => {
      if (dismissedSftpTransferIds.has(progress.id)) return
      const tracked: ITrackedSftpTransfer = { ...progress, sessionId }
      const existingIdx = sftpTransfers.value.findIndex((t) => t.id === progress.id)
      if (existingIdx >= 0) {
        sftpTransfers.value[existingIdx] = tracked
      } else {
        sftpTransfers.value.push(tracked)
        setSftpTransfersVisible(sessionId, true)
      }
    })
  }

  function registerDataListener(sessionId: string, fn: (data: string) => void): () => void {
    if (!dataListeners.has(sessionId)) {
      dataListeners.set(sessionId, new Set())
    }
    dataListeners.get(sessionId)!.add(fn)

    // Replay any buffered chunks
    if (sessionDataBuffers.has(sessionId)) {
      const buffered = sessionDataBuffers.get(sessionId)!
      while (buffered.length > 0) {
        const chunk = buffered.shift()
        if (chunk) fn(chunk)
      }
    }

    return () => {
      dataListeners.get(sessionId)?.delete(fn)
    }
  }

  async function loadSavedServers(): Promise<void> {
    try {
      const list = await window.electron.ipcRenderer.invoke('mt::terminal:get-stored-servers')
      savedServers.value = Array.isArray(list) ? list.map((item) => stripSensitiveServerFields(item)) : []
    } catch (e) {
      console.error('Failed to load saved servers:', e)
    }
  }

  async function saveServer(config: ITerminalConnectionConfig): Promise<ITerminalConnectionConfig> {
    const cleanConfig = stripSensitiveServerFields(JSON.parse(JSON.stringify(config)))
    const saved = await window.electron.ipcRenderer.invoke('mt::terminal:save-stored-server', cleanConfig)
    await loadSavedServers()
    return saved ? stripSensitiveServerFields(saved) : cleanConfig
  }

  async function deleteServer(id: string): Promise<void> {
    await window.electron.ipcRenderer.invoke('mt::terminal:delete-stored-server', id)
    await loadSavedServers()
  }

  async function testLatency(host: string, port = 22): Promise<number> {
    return window.electron.ipcRenderer.invoke('mt::terminal:test-latency', host, port)
  }

  async function connect(config: ITerminalConnectionConfig, cols?: number, rows?: number, existingSessionId?: string): Promise<ITerminalSessionInfo> {
    initIpcListeners()
    const cleanConfig = JSON.parse(JSON.stringify(config))
    const cachedDims = existingSessionId ? sessionDimensions.get(existingSessionId) : undefined
    const targetCols = cols && cols > 0 ? cols : cachedDims?.cols ?? 80
    const targetRows = rows && rows > 0 ? rows : cachedDims?.rows ?? 24
    const sessionInfo = await window.electron.ipcRenderer.invoke('mt::terminal:connect', cleanConfig, targetCols, targetRows, existingSessionId)
    sessionDimensions.set(sessionInfo.id, { cols: targetCols, rows: targetRows })
    if (existingSessionId) {
      delete sessionStats.value[existingSessionId]
      delete sessionStatsStatus.value[existingSessionId]
      clearSftpTransfers(existingSessionId, 'all')
      const idx = sessions.value.findIndex((s) => s.id === existingSessionId)
      if (idx >= 0) {
        sessions.value[idx] = {
          ...sessions.value[idx],
          ...sessionInfo,
          config: cleanConfig,
          status: 'connecting',
          error: undefined
        }
      } else {
        sessions.value.push({ ...sessionInfo, config: cleanConfig })
      }
    } else {
      sessions.value.push({ ...sessionInfo, config: cleanConfig })
      activeSessionId.value = sessionInfo.id
    }
    return sessionInfo
  }

  async function reconnect(sessionId: string): Promise<ITerminalSessionInfo | void> {
    const session = sessions.value.find((s) => s.id === sessionId)
    if (!session) return
    session.status = 'connecting'
    session.error = undefined
    const cachedDims = sessionDimensions.get(sessionId)
    return connect(session.config, cachedDims?.cols, cachedDims?.rows, sessionId)
  }

  function write(sessionId: string, data: string): void {
    window.electron.ipcRenderer.send('mt::terminal:write', { sessionId, data })
  }

  function resize(sessionId: string, cols: number, rows: number): void {
    if (cols > 0 && rows > 0) {
      sessionDimensions.set(sessionId, { cols, rows })
    }
    window.electron.ipcRenderer.send('mt::terminal:resize', { sessionId, cols, rows })
  }

  async function disconnect(sessionId: string): Promise<void> {
    try {
      await window.electron.ipcRenderer.invoke('mt::terminal:disconnect', sessionId)
    } finally {
      const index = sessions.value.findIndex((s) => s.id === sessionId)
      if (index >= 0) {
        const closed = sessions.value[index]
        if (closed?.config && typeof closed.config === 'object') {
          closed.config = stripSensitiveServerFields(closed.config)
        }
        sessions.value.splice(index, 1)
      }
      delete sessionStats.value[sessionId]
      delete sessionStatsStatus.value[sessionId]
      sessionDimensions.delete(sessionId)
      dataListeners.delete(sessionId)
      sessionDataBuffers.delete(sessionId)
      sftpTransfers.value = sftpTransfers.value.filter((item) => item.sessionId !== sessionId)

      if (activeSessionId.value === sessionId) {
        activeSessionId.value = sessions.value.length > 0 ? sessions.value[sessions.value.length - 1].id : ''
      }
      delete sftpDrawerOpenMap.value[sessionId]
      delete sftpEverOpenedMap.value[sessionId]
      delete sftpTransferPanelVisibleMap.value[sessionId]
      clearSftpTransfers(sessionId, 'all')
      hostKeyQueue.value = hostKeyQueue.value.filter((item) => item.sessionId !== sessionId)
      if (pendingHostKey.value?.sessionId === sessionId) {
        pendingHostKey.value = hostKeyQueue.value.shift() || null
      }
    }
  }

  async function refreshStats(sessionId: string, mode: HardwareProbeMode = 'default'): Promise<boolean> {
    if (!sessionId) return false
    sessionStatsStatus.value = { ...sessionStatsStatus.value, [sessionId]: 'collecting' }
    try {
      const started = Boolean(await window.electron.ipcRenderer.invoke('mt::terminal:stats-refresh', sessionId, mode))
      if (!started) {
        sessionStatsStatus.value = { ...sessionStatsStatus.value, [sessionId]: 'error' }
      }
      return started
    } catch {
      sessionStatsStatus.value = { ...sessionStatsStatus.value, [sessionId]: 'error' }
      return false
    }
  }

  async function setStatsActive(
    sessionId: string,
    active: boolean,
    mode: HardwareProbeMode = 'default'
  ): Promise<void> {
    if (!sessionId) return
    try {
      await window.electron.ipcRenderer.invoke('mt::terminal:stats-set-active', sessionId, active, mode)
    } catch {
      // ignore
    }
  }

  function send2faAnswer(promptId: string, code: string): void {
    window.electron.ipcRenderer.send('mt::terminal:2fa-answer', { promptId, code })
    is2faDialogOpen.value = false
    pending2fa.value = null
  }

  function sendHostKeyAnswer(promptId: string, action: HostKeyAction): void {
    window.electron.ipcRenderer.send('mt::terminal:host-key-answer', { promptId, action })
    if (pendingHostKey.value?.promptId === promptId) {
      pendingHostKey.value = hostKeyQueue.value.shift() || null
    } else {
      hostKeyQueue.value = hostKeyQueue.value.filter((item) => item.promptId !== promptId)
    }
  }

  function setPreference(key: 'fontFamily' | 'fontSize' | 'cursorBlink' | 'scrollback' | 'theme', val: any): void {
    if (key === 'fontFamily') {
      fontFamily.value = val
      localStorage.setItem('mt::term:fontFamily', val)
    } else if (key === 'fontSize') {
      fontSize.value = Number(val)
      localStorage.setItem('mt::term:fontSize', String(val))
    } else if (key === 'cursorBlink') {
      cursorBlink.value = !!val
      localStorage.setItem('mt::term:cursorBlink', String(val))
    } else if (key === 'scrollback') {
      scrollback.value = Number(val)
      localStorage.setItem('mt::term:scrollback', String(val))
    } else if (key === 'theme') {
      selectedThemeName.value = val
      localStorage.setItem('mt::term:theme', val)
    }
  }

  const activeSession = computed(() => {
    return sessions.value.find((s) => s.id === activeSessionId.value) || null
  })

  return {
    sessions,
    activeSessionId,
    activeSession,
    savedServers,
    sessionStats,
    sessionStatsStatus,
    pending2fa,
    is2faDialogOpen,
    pendingHostKey,
    fontFamily,
    fontSize,
    cursorBlink,
    scrollback,
    selectedThemeName,
    sftpDrawerOpenMap,
    isSftpOpen,
    hasEverOpenedSftp,
    toggleSftp,
    setSftpOpen,
    sftpTransfers,
    sftpTransferPanelVisibleMap,
    isSftpTransfersVisible,
    setSftpTransfersVisible,
    toggleSftpTransfersVisible,
    dismissSftpTransfer,
    cancelSftpTransfers,
    clearSftpTransfers,
    initIpcListeners,
    registerDataListener,
    loadSavedServers,
    saveServer,
    deleteServer,
    testLatency,
    connect,
    reconnect,
    write,
    resize,
    disconnect,
    refreshStats,
    setStatsActive,
    send2faAnswer,
    sendHostKeyAnswer,
    setPreference
  }
})
