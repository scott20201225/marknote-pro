import type { App } from 'vue'
import { ElMessage, type MessageHandler } from 'element-plus'

export type TopNoticeType = 'success' | 'warning' | 'error' | 'info' | 'primary'

export interface TopNoticeCallOptions {
  type?: TopNoticeType
  message: string
  title?: string
  duration?: number
}

const createNoopHandle = (): MessageHandler => ({
  close: () => {
    window.electron?.ipcRenderer?.send('mt::notice:clear')
  }
})

const normalizeArg = (
  input: unknown,
  fallbackType: TopNoticeType
): { type: TopNoticeType; message: string; duration?: number } | null => {
  if (typeof input === 'string') {
    const msg = input.trim()
    return msg ? { type: fallbackType, message: msg } : null
  }
  if (input && typeof input === 'object') {
    const obj = input as { message?: unknown; type?: unknown; duration?: unknown }
    const msg = typeof obj.message === 'string' ? obj.message.trim() : String(obj.message ?? '').trim()
    if (!msg) return null
    const type =
      obj.type === 'success' ||
      obj.type === 'warning' ||
      obj.type === 'error' ||
      obj.type === 'info' ||
      obj.type === 'primary'
        ? obj.type
        : fallbackType
    const duration = typeof obj.duration === 'number' ? obj.duration : undefined
    return { type, message: msg, duration }
  }
  return null
}

export const showTopNotice = (options: TopNoticeCallOptions): MessageHandler => {
  const message = options.message?.trim() ?? ''
  const title = options.title?.trim() ?? ''
  if (message || title) {
    window.electron?.ipcRenderer?.send('mt::notice:show', {
      type: options.type || 'info',
      title: title || undefined,
      message,
      duration: options.duration
    })
  }
  return createNoopHandle()
}

export const clearTopNotices = (): void => {
  window.electron?.ipcRenderer?.send('mt::notice:clear')
}

export const hasVisibleNativeEditorSurface = (): boolean => {
  const surfaces = document.querySelectorAll<HTMLElement>(
    '.mindmap-surface, .drawio-surface, .geogebra-surface, .pdf-surface, .github-desktop-surface'
  )
  for (const el of surfaces) {
    const rect = el.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) {
      return true
    }
  }
  return false
}

let bridgeInstalled = false

export const installTopNoticeBridge = (app?: App): void => {
  if (bridgeInstalled) return
  bridgeInstalled = true

  const wrapMethod = (fallbackType: TopNoticeType) => {
    return (optionsOrMsg: unknown): MessageHandler => {
      const normalized = normalizeArg(optionsOrMsg, fallbackType)
      if (!normalized) return createNoopHandle()
      return showTopNotice(normalized)
    }
  }

  ElMessage.success = wrapMethod('success') as typeof ElMessage.success
  ElMessage.warning = wrapMethod('warning') as typeof ElMessage.warning
  ElMessage.error = wrapMethod('error') as typeof ElMessage.error
  ElMessage.info = wrapMethod('info') as typeof ElMessage.info
  ElMessage.primary = wrapMethod('primary') as typeof ElMessage.primary
  ElMessage.closeAll = () => {
    clearTopNotices()
  }

  if (app) {
    const unified = (optionsOrMsg: unknown): MessageHandler => {
      const normalized = normalizeArg(optionsOrMsg, 'info')
      if (!normalized) return createNoopHandle()
      return showTopNotice(normalized)
    }
    Object.assign(unified, ElMessage)
    app.config.globalProperties.$message = unified as typeof ElMessage
  }
}
