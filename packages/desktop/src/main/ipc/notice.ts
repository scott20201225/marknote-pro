import { app, ipcMain } from 'electron'
import {
  getTopNoticeOverlay,
  resolveOwnerWindowForWebContents,
  type TopNoticeType
} from '../windows/topNoticeOverlay'

export interface NoticeShowPayload {
  type?: TopNoticeType | 'primary'
  message: string
  title?: string
  duration?: number
}

export interface NoticeTooltipPayload {
  visible: boolean
  text?: string
  x?: number
  y?: number
  isDark?: boolean
  frostedOpaque?: boolean
  duration?: number
}

let noticeHandlersRegistered = false

export const registerNoticeHandlers = (): void => {
  if (noticeHandlersRegistered) return
  noticeHandlersRegistered = true

  app.on('before-quit', () => {
    getTopNoticeOverlay().dispose()
  })

  ipcMain.on('mt::notice:show', (event, payload: NoticeShowPayload) => {
    if (!payload || (!payload.message && !payload.title)) return
    const ownerWindow = resolveOwnerWindowForWebContents(event.sender)
    getTopNoticeOverlay().showNotice({
      ownerWindow,
      type: payload.type,
      title: payload.title,
      message: payload.message ?? '',
      duration: payload.duration
    })
  })

  ipcMain.on('mt::notice:clear', (event) => {
    const ownerWindow = resolveOwnerWindowForWebContents(event.sender)
    getTopNoticeOverlay().clearNotices(ownerWindow)
  })

  ipcMain.on('mt::notice:sync-theme', (event, payload: { isDark?: boolean }) => {
    if (typeof payload?.isDark !== 'boolean') return
    const ownerWindow = resolveOwnerWindowForWebContents(event.sender)
    getTopNoticeOverlay().setThemeDark(ownerWindow, payload.isDark)
  })

  ipcMain.on('mt::notice:tooltip', (event, payload: NoticeTooltipPayload) => {
    const ownerWindow = resolveOwnerWindowForWebContents(event.sender)
    if (!payload || !payload.visible || !payload.text) {
      getTopNoticeOverlay().hideTooltip(ownerWindow)
      return
    }
    getTopNoticeOverlay().showTooltip({
      ownerWindow,
      visible: true,
      text: payload.text,
      x: payload.x,
      y: payload.y,
      isDark: payload.isDark,
      frostedOpaque: payload.frostedOpaque,
      duration: payload.duration
    })
  })
}
