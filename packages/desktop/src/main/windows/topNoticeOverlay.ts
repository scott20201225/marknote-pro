import { BrowserWindow, nativeTheme, WebContentsView, type WebContents } from 'electron'

export type TopNoticeType = 'success' | 'warning' | 'error' | 'info'

export interface TopNoticeOptions {
  ownerWindow?: BrowserWindow | null
  type?: TopNoticeType | 'primary'
  message: string
  title?: string
  duration?: number
}

export interface TopTooltipOptions {
  ownerWindow?: BrowserWindow | null
  visible: boolean
  text?: string
  x?: number
  y?: number
  isDark?: boolean
  frostedOpaque?: boolean
  duration?: number
}

interface ActiveNoticeItem {
  id: string
  type: TopNoticeType
  title?: string
  message: string
  durationMs: number
  expiresAt: number
  timer: ReturnType<typeof setTimeout> | null
}

interface TooltipState {
  visible: boolean
  text: string
  x: number
  y: number
  isDark?: boolean
  frostedOpaque?: boolean
  expiresAt: number
  timer: ReturnType<typeof setTimeout> | null
}

interface OwnerNoticeSession {
  ownerWin: BrowserWindow
  noticeWin: BrowserWindow | null
  noticeReady: boolean
  tooltipWin: BrowserWindow | null
  tooltipReady: boolean
  notices: ActiveNoticeItem[]
  tooltip: TooltipState
  isDark: boolean | null
  onBoundsOrState: () => void
  onFullScreenChanged: () => void
  onHidden: () => void
  onClosed: () => void
}

const topOverlayWindows = new Set<BrowserWindow>()

export function registerTopOverlayWindow(win: BrowserWindow): void {
  topOverlayWindows.add(win)
}

export function unregisterTopOverlayWindow(win: BrowserWindow): void {
  topOverlayWindows.delete(win)
}

export function isTopOverlayWindow(win: BrowserWindow | null | undefined): boolean {
  return Boolean(win && topOverlayWindows.has(win))
}

export function resolveOwnerWindowForWebContents(sender?: WebContents | null): BrowserWindow | null {
  if (sender && !sender.isDestroyed()) {
    const direct = BrowserWindow.fromWebContents(sender)
    if (direct && !direct.isDestroyed() && !isTopOverlayWindow(direct)) {
      return direct
    }

    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed() || isTopOverlayWindow(win)) continue
      try {
        const children = win.contentView?.children ?? []
        for (const child of children) {
          const maybeView = child as WebContentsView
          if (maybeView.webContents && maybeView.webContents.id === sender.id) {
            return win
          }
        }
      } catch {}
    }
  }

  const candidates = BrowserWindow.getAllWindows().filter(
    (w) => !w.isDestroyed() && !isTopOverlayWindow(w) && !w.getParentWindow()
  )
  if (candidates.length === 0) return null
  const focused = BrowserWindow.getFocusedWindow()
  if (focused && candidates.includes(focused) && focused.isVisible() && !focused.isMinimized()) {
    return focused
  }
  return candidates.find((w) => w.isVisible() && !w.isMinimized()) ?? candidates[0] ?? null
}

const NOTICE_HUD_HTML = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; script-src-attr 'none'; img-src 'none'; connect-src 'none';" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%;
    height: 100%;
    background: transparent;
    overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", Roboto, Arial, sans-serif;
    user-select: none;
    pointer-events: none;
  }
  @keyframes pill-enter {
    from { opacity: 0; transform: translateY(-8px) scale(0.98); }
    to { opacity: 1; transform: translateY(0) scale(1); }
  }
  .notice-stack {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    padding: 6px 12px 12px;
    width: 100%;
  }
  .pill {
    display: inline-flex;
    align-items: flex-start;
    gap: 8px;
    max-width: 100%;
    padding: 9px 15px;
    border-radius: 9px;
    font-size: 13px;
    line-height: 1.4;
    font-weight: 500;
    box-shadow: 0 8px 22px rgba(0, 0, 0, 0.24);
    animation: pill-enter 0.16s cubic-bezier(0.16, 1, 0.3, 1);
  }
  body.dark .pill.success { background: rgba(20, 44, 30, 0.96); color: #86efac; border: 1px solid rgba(74, 222, 128, 0.35); }
  body.dark .pill.warning { background: rgba(48, 35, 16, 0.96); color: #fcd34d; border: 1px solid rgba(251, 191, 36, 0.35); }
  body.dark .pill.error   { background: rgba(54, 22, 26, 0.96); color: #fca5a5; border: 1px solid rgba(248, 113, 113, 0.38); }
  body.dark .pill.info    { background: rgba(30, 36, 48, 0.96); color: #cbd5e1; border: 1px solid rgba(148, 163, 184, 0.32); }

  body.light .pill.success { background: rgba(240, 249, 235, 0.98); color: #529b2e; border: 1px solid #c2e7b0; box-shadow: 0 8px 20px rgba(15, 23, 42, 0.12); }
  body.light .pill.warning { background: rgba(253, 246, 236, 0.98); color: #b88230; border: 1px solid #f3d19e; box-shadow: 0 8px 20px rgba(15, 23, 42, 0.12); }
  body.light .pill.error   { background: rgba(254, 240, 240, 0.98); color: #c45656; border: 1px solid #fab6b6; box-shadow: 0 8px 20px rgba(15, 23, 42, 0.12); }
  body.light .pill.info    { background: rgba(244, 244, 245, 0.98); color: #606266; border: 1px solid #d3d4d6; box-shadow: 0 8px 20px rgba(15, 23, 42, 0.12); }

  .dot {
    width: 16px;
    height: 16px;
    margin-top: 1px;
    border-radius: 50%;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 11px;
    font-weight: 700;
    flex-shrink: 0;
  }
  .pill.success .dot { background: #22c55e; color: #fff; }
  .pill.warning .dot { background: #f59e0b; color: #fff; }
  .pill.error   .dot { background: #ef4444; color: #fff; }
  .pill.info    .dot { background: #64748b; color: #fff; }

  .content {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .title {
    font-size: 12.5px;
    font-weight: 600;
    opacity: 0.96;
    word-break: break-word;
  }
  .msg {
    white-space: pre-wrap;
    word-break: break-word;
  }
</style>
</head>
<body>
<div id="notices" class="notice-stack"></div>
<script>
  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
  function badge(type) {
    if (type === 'success') return '✓';
    if (type === 'warning') return '!';
    if (type === 'error') return '✕';
    return 'i';
  }
  let lastIds = '';
  window.updateNotices = function (payload) {
    const isDark = payload && payload.isDark !== false;
    document.body.className = isDark ? 'dark' : 'light';
    const root = document.getElementById('notices');
    if (!root) return;
    const list = Array.isArray(payload && payload.items) ? payload.items : [];
    const nextIds = list.map(function (n) { return n.id; }).join('|');
    if (nextIds === lastIds) return;
    lastIds = nextIds;
    root.innerHTML = list.map(function (n) {
      const titleHtml = n.title ? '<span class="title">' + esc(n.title) + '</span>' : '';
      return '<div class="pill ' + esc(n.type) + '" data-id="' + esc(n.id) + '"><span class="dot">' + badge(n.type) + '</span><span class="content">' + titleHtml + '<span class="msg">' + esc(n.message) + '</span></span></div>';
    }).join('');
  };
</script>
</body>
</html>`

const TOOLTIP_HUD_HTML = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; script-src-attr 'none'; img-src 'none'; connect-src 'none';" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%;
    height: 100%;
    background: transparent;
    overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    user-select: none;
    pointer-events: none;
  }
  .wrap {
    display: flex;
    align-items: center;
    height: 100%;
    padding-left: 8px;
  }
  .tip {
    position: relative;
    display: inline-flex;
    align-items: center;
    padding: 5px 9px;
    font-size: 12px;
    line-height: 1.25;
    font-weight: 450;
    color: #4b5563;
    background: rgba(255, 255, 255, 0.94);
    border: 1px solid rgba(0, 0, 0, 0.12);
    border-radius: 8px;
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.14), 0 1px 3px rgba(0, 0, 0, 0.08);
    white-space: nowrap;
  }
  body.dark .tip {
    font-weight: 500;
    color: #f0f3f6;
    background: rgba(30, 35, 42, 0.94);
    border: 1px solid rgba(255, 255, 255, 0.15);
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.36), 0 1px 3px rgba(0, 0, 0, 0.2);
  }
  body.frosted-opaque .tip,
  body.frosted-opaque .arrow {
    background: #ffffff;
  }
  body.dark.frosted-opaque .tip,
  body.dark.frosted-opaque .arrow {
    background: #1e232a;
  }
  .arrow {
    position: absolute;
    left: -4px;
    top: 50%;
    width: 7px;
    height: 7px;
    background: rgba(255, 255, 255, 0.94);
    border-left: 1px solid rgba(0, 0, 0, 0.12);
    border-bottom: 1px solid rgba(0, 0, 0, 0.12);
    transform: translateY(-50%) rotate(45deg);
    border-bottom-left-radius: 1px;
  }
  body.dark .arrow {
    background: rgba(30, 35, 42, 0.94);
    border-left: 1px solid rgba(255, 255, 255, 0.15);
    border-bottom: 1px solid rgba(255, 255, 255, 0.15);
  }
  .text {
    position: relative;
    z-index: 1;
  }
</style>
</head>
<body>
<div class="wrap">
  <div id="tip" class="tip" style="display:none;">
    <span class="arrow"></span>
    <span id="tipText" class="text"></span>
  </div>
</div>
<script>
  window.updateTooltip = function (payload) {
    const isDark = payload && payload.isDark !== false;
    const frostedOpaque = Boolean(payload && payload.frostedOpaque);
    document.body.className = (isDark ? 'dark' : 'light') + (frostedOpaque ? ' frosted-opaque' : '');
    const tip = document.getElementById('tip');
    const txt = document.getElementById('tipText');
    if (!tip || !txt) return;
    if (!payload || !payload.visible || !payload.text) {
      tip.style.display = 'none';
      txt.textContent = '';
      return;
    }
    txt.textContent = String(payload.text);
    tip.style.display = 'inline-flex';
  };
</script>
</body>
</html>`

const normalizeNoticeType = (type?: string): TopNoticeType => {
  if (type === 'success' || type === 'warning' || type === 'error' || type === 'info') {
    return type
  }
  return 'info'
}

export class TopNoticeOverlayManager {
  private readonly sessions = new Map<number, OwnerNoticeSession>()
  private globalIsDark = nativeTheme.shouldUseDarkColors
  private noticeCounter = 0

  public setThemeDark(ownerWindow: BrowserWindow | null | undefined, isDark: boolean): void {
    this.globalIsDark = isDark
    if (ownerWindow && !ownerWindow.isDestroyed()) {
      const session = this.sessions.get(ownerWindow.id)
      if (session) {
        session.isDark = isDark
        if (session.notices.length > 0) this.flushNoticeState(session)
        if (session.tooltip.visible) this.flushTooltipState(session)
      }
      return
    }

    for (const session of this.sessions.values()) {
      session.isDark = isDark
      if (session.notices.length > 0) this.flushNoticeState(session)
      if (session.tooltip.visible) this.flushTooltipState(session)
    }
  }

  public showNotice(options: TopNoticeOptions): void {
    const cleanMsg = String(options.message ?? '').trim()
    const cleanTitle = options.title ? String(options.title).trim() : ''
    if (!cleanMsg && !cleanTitle) return

    const owner =
      options.ownerWindow && !options.ownerWindow.isDestroyed() && !isTopOverlayWindow(options.ownerWindow)
        ? options.ownerWindow
        : resolveOwnerWindowForWebContents(null)
    if (!owner) return

    const session = this.ensureSession(owner)
    this.pruneExpiredNotices(session)
    const type = normalizeNoticeType(options.type)
    const defaultDuration = type === 'error' ? 4200 : 3000
    const durationMs =
      typeof options.duration === 'number' && options.duration >= 0 ? options.duration : defaultDuration
    const expiresAt = durationMs > 0 ? Date.now() + durationMs : 0

    const id = `top-notice-${++this.noticeCounter}`
    session.notices.push({
      id,
      type,
      title: cleanTitle || undefined,
      message: cleanMsg,
      durationMs,
      expiresAt,
      timer: null
    })

    while (session.notices.length > 3) {
      const dropped = session.notices.shift()
      if (dropped?.timer) clearTimeout(dropped.timer)
    }

    this.armNoticeTimers(session)

    const win = this.ensureNoticeWindow(session)
    this.syncNoticeBounds(session, win)
    this.flushNoticeState(session)

    if (this.canShowOverOwner(owner)) {
      if (!win.isVisible()) win.showInactive()
    } else if (win.isVisible()) {
      win.hide()
    }
  }

  public clearNotices(ownerWindow?: BrowserWindow | null): void {
    const owner =
      ownerWindow && !ownerWindow.isDestroyed() && !isTopOverlayWindow(ownerWindow)
        ? ownerWindow
        : resolveOwnerWindowForWebContents(null)
    if (!owner) return
    const session = this.sessions.get(owner.id)
    if (!session) return

    this.clearNoticeTimers(session)
    session.notices = []
    this.flushNoticeState(session)
    if (session.noticeWin && !session.noticeWin.isDestroyed()) {
      session.noticeWin.hide()
    }
  }

  public showTooltip(options: TopTooltipOptions): void {
    const text = String(options.text ?? '').trim()
    if (!options.visible || !text) {
      this.hideTooltip(options.ownerWindow)
      return
    }

    const owner =
      options.ownerWindow && !options.ownerWindow.isDestroyed() && !isTopOverlayWindow(options.ownerWindow)
        ? options.ownerWindow
        : resolveOwnerWindowForWebContents(null)
    if (!owner || !this.canShowOverOwner(owner)) return

    const session = this.ensureSession(owner)
    if (session.tooltip.timer) {
      clearTimeout(session.tooltip.timer)
      session.tooltip.timer = null
    }
    const durationMs = typeof options.duration === 'number' && options.duration > 0 ? options.duration : 0
    const expiresAt = durationMs > 0 ? Date.now() + durationMs : 0
    session.tooltip = {
      visible: true,
      text,
      x: typeof options.x === 'number' ? options.x : 53,
      y: typeof options.y === 'number' ? options.y : 100,
      isDark: options.isDark,
      frostedOpaque: options.frostedOpaque,
      expiresAt,
      timer: null
    }
    if (expiresAt > 0) {
      session.tooltip.timer = setTimeout(() => {
        this.clearSessionTooltip(session)
      }, durationMs)
    }
    if (typeof options.isDark === 'boolean') {
      session.isDark = options.isDark
    }

    const win = this.ensureTooltipWindow(session)
    this.syncTooltipBounds(session, win)
    this.flushTooltipState(session)
    if (!win.isVisible()) win.showInactive()
  }

  public hideTooltip(ownerWindow?: BrowserWindow | null): void {
    if (ownerWindow && !ownerWindow.isDestroyed()) {
      const session = this.sessions.get(ownerWindow.id)
      if (!session) return
      this.clearSessionTooltip(session)
      return
    }

    for (const session of this.sessions.values()) {
      this.clearSessionTooltip(session)
    }
  }

  public dispose(): void {
    for (const ownerId of Array.from(this.sessions.keys())) {
      this.disposeSession(ownerId)
    }
  }

  private ensureSession(owner: BrowserWindow): OwnerNoticeSession {
    const existing = this.sessions.get(owner.id)
    if (existing) return existing

    const session: OwnerNoticeSession = {
      ownerWin: owner,
      noticeWin: null,
      noticeReady: false,
      tooltipWin: null,
      tooltipReady: false,
      notices: [],
      tooltip: { visible: false, text: '', x: 53, y: 100, expiresAt: 0, timer: null },
      isDark: null,
      onBoundsOrState: () => this.syncSessionVisibilityAndBounds(session),
      onFullScreenChanged: () => {
        this.destroySessionWindows(session)
        this.syncSessionVisibilityAndBounds(session)
      },
      onHidden: () => {
        this.clearSessionTooltip(session)
        this.hideSessionWindows(session)
      },
      onClosed: () => this.disposeSession(owner.id)
    }

    owner.on('move', session.onBoundsOrState)
    owner.on('resize', session.onBoundsOrState)
    owner.on('show', session.onBoundsOrState)
    owner.on('restore', session.onBoundsOrState)
    owner.on('focus', session.onBoundsOrState)
    owner.on('blur', session.onBoundsOrState)
    owner.on('enter-full-screen', session.onFullScreenChanged)
    owner.on('leave-full-screen', session.onFullScreenChanged)
    owner.on('minimize', session.onHidden)
    owner.on('hide', session.onHidden)
    owner.on('closed', session.onClosed)

    this.sessions.set(owner.id, session)
    return session
  }

  private disposeSession(ownerId: number): void {
    const session = this.sessions.get(ownerId)
    if (!session) return
    this.sessions.delete(ownerId)
    this.clearNoticeTimers(session)
    session.notices = []
    this.clearTooltipTimer(session)
    session.tooltip.visible = false
    session.tooltip.text = ''
    session.tooltip.expiresAt = 0

    const owner = session.ownerWin
    if (owner && !owner.isDestroyed()) {
      owner.removeListener('move', session.onBoundsOrState)
      owner.removeListener('resize', session.onBoundsOrState)
      owner.removeListener('show', session.onBoundsOrState)
      owner.removeListener('restore', session.onBoundsOrState)
      owner.removeListener('focus', session.onBoundsOrState)
      owner.removeListener('blur', session.onBoundsOrState)
      owner.removeListener('enter-full-screen', session.onFullScreenChanged)
      owner.removeListener('leave-full-screen', session.onFullScreenChanged)
      owner.removeListener('minimize', session.onHidden)
      owner.removeListener('hide', session.onHidden)
      owner.removeListener('closed', session.onClosed)
    }
    this.destroySessionWindows(session)
  }

  private isDarwinFullScreen(owner: BrowserWindow): boolean {
    return process.platform === 'darwin' && (owner.isFullScreen() || owner.isSimpleFullScreen())
  }

  private canShowOverOwner(owner: BrowserWindow): boolean {
    return (
      !owner.isDestroyed() &&
      owner.isVisible() &&
      !owner.isMinimized() &&
      (!this.isDarwinFullScreen(owner) || owner.isFocused())
    )
  }

  private ensureNoticeWindow(session: OwnerNoticeSession): BrowserWindow {
    if (session.noticeWin && !session.noticeWin.isDestroyed()) {
      return session.noticeWin
    }
    session.noticeReady = false
    const isOsx = process.platform === 'darwin'
    const isFs = this.isDarwinFullScreen(session.ownerWin)
    const win = new BrowserWindow({
      parent: isFs ? undefined : session.ownerWin,
      width: 540,
      height: 240,
      minWidth: 260,
      maxWidth: 640,
      type: isOsx ? 'panel' : undefined,
      transparent: true,
      frame: false,
      hasShadow: false,
      focusable: false,
      skipTaskbar: true,
      fullscreen: false,
      fullscreenable: false,
      maximizable: false,
      minimizable: false,
      useContentSize: true,
      alwaysOnTop: isFs,
      resizable: false,
      movable: false,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    })
    if (isFs) {
      win.setAlwaysOnTop(true, 'floating')
      win.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true
      })
    }
    win.setIgnoreMouseEvents(true)
    registerTopOverlayWindow(win)
    session.noticeWin = win

    win.on('closed', () => {
      unregisterTopOverlayWindow(win)
      if (session.noticeWin === win) {
        session.noticeWin = null
        session.noticeReady = false
      }
    })

    win.webContents.once('did-finish-load', () => {
      if (session.noticeWin !== win) return
      session.noticeReady = true
      this.pruneExpiredNotices(session)
      this.flushNoticeState(session)
      if (session.notices.length === 0) {
        if (win.isVisible()) win.hide()
        return
      }
      if (this.canShowOverOwner(session.ownerWin)) {
        this.syncNoticeBounds(session, win)
        if (!win.isVisible()) win.showInactive()
      }
      this.armNoticeTimers(session)
    })

    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(NOTICE_HUD_HTML)}`)
    return win
  }

  private ensureTooltipWindow(session: OwnerNoticeSession): BrowserWindow {
    if (session.tooltipWin && !session.tooltipWin.isDestroyed()) {
      return session.tooltipWin
    }
    session.tooltipReady = false
    const isOsx = process.platform === 'darwin'
    const isFs = this.isDarwinFullScreen(session.ownerWin)
    const win = new BrowserWindow({
      parent: isFs ? undefined : session.ownerWin,
      width: 340,
      height: 56,
      minWidth: 120,
      maxWidth: 480,
      type: isOsx ? 'panel' : undefined,
      transparent: true,
      frame: false,
      hasShadow: false,
      focusable: false,
      skipTaskbar: true,
      fullscreen: false,
      fullscreenable: false,
      maximizable: false,
      minimizable: false,
      useContentSize: true,
      alwaysOnTop: isFs,
      resizable: false,
      movable: false,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    })
    if (isFs) {
      win.setAlwaysOnTop(true, 'floating')
      win.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true
      })
    }
    win.setIgnoreMouseEvents(true)
    registerTopOverlayWindow(win)
    session.tooltipWin = win

    win.on('closed', () => {
      unregisterTopOverlayWindow(win)
      if (session.tooltipWin === win) {
        session.tooltipWin = null
        session.tooltipReady = false
      }
    })

    win.webContents.once('did-finish-load', () => {
      if (session.tooltipWin !== win) return
      session.tooltipReady = true
      if (
        !session.tooltip.visible ||
        !session.tooltip.text ||
        (session.tooltip.expiresAt > 0 && Date.now() >= session.tooltip.expiresAt) ||
        !this.canShowOverOwner(session.ownerWin) ||
        !session.ownerWin.isFocused()
      ) {
        this.clearSessionTooltip(session)
        return
      }
      this.flushTooltipState(session)
    })

    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(TOOLTIP_HUD_HTML)}`)
    return win
  }

  private hideSessionWindows(session: OwnerNoticeSession): void {
    if (session.noticeWin && !session.noticeWin.isDestroyed()) session.noticeWin.hide()
    if (session.tooltipWin && !session.tooltipWin.isDestroyed()) session.tooltipWin.hide()
  }

  private destroySessionWindows(session: OwnerNoticeSession): void {
    if (session.noticeWin && !session.noticeWin.isDestroyed()) {
      unregisterTopOverlayWindow(session.noticeWin)
      session.noticeWin.destroy()
    }
    session.noticeWin = null
    session.noticeReady = false

    if (session.tooltipWin && !session.tooltipWin.isDestroyed()) {
      unregisterTopOverlayWindow(session.tooltipWin)
      session.tooltipWin.destroy()
    }
    session.tooltipWin = null
    session.tooltipReady = false
  }

  private syncSessionVisibilityAndBounds(session: OwnerNoticeSession): void {
    const owner = session.ownerWin
    if (!owner || owner.isDestroyed()) return
    this.pruneExpiredNotices(session)
    if (!this.canShowOverOwner(owner)) {
      this.clearSessionTooltip(session)
      this.hideSessionWindows(session)
      return
    }
    if (session.notices.length > 0) {
      const win = this.ensureNoticeWindow(session)
      this.syncNoticeBounds(session, win)
      if (!win.isVisible()) {
        this.flushNoticeState(session)
        win.showInactive()
      }
      this.armNoticeTimers(session)
    } else if (session.noticeWin && !session.noticeWin.isDestroyed() && session.noticeWin.isVisible()) {
      session.noticeWin.hide()
    }
    if (session.tooltip.visible && session.tooltip.text) {
      if (
        !owner.isFocused() ||
        (session.tooltip.expiresAt > 0 && Date.now() >= session.tooltip.expiresAt)
      ) {
        this.clearSessionTooltip(session)
      } else {
        const win = this.ensureTooltipWindow(session)
        this.syncTooltipBounds(session, win)
        if (!win.isVisible()) win.showInactive()
      }
    }
  }

  private clearTooltipTimer(session: OwnerNoticeSession): void {
    if (session.tooltip.timer) {
      clearTimeout(session.tooltip.timer)
      session.tooltip.timer = null
    }
  }

  private clearSessionTooltip(session: OwnerNoticeSession): void {
    this.clearTooltipTimer(session)
    session.tooltip.visible = false
    session.tooltip.text = ''
    session.tooltip.expiresAt = 0
    if (session.tooltipWin && !session.tooltipWin.isDestroyed()) {
      this.flushTooltipState(session)
      if (session.tooltipWin.isVisible()) session.tooltipWin.hide()
    }
  }

  private syncNoticeBounds(session: OwnerNoticeSession, win: BrowserWindow): void {
    const rect = session.ownerWin.getContentBounds()
    const count = Math.max(1, session.notices.length)
    const width = Math.min(540, Math.max(260, rect.width - 32))
    const height = Math.min(260, count * 64 + 36)
    const x = Math.round(rect.x + (rect.width - width) / 2)
    const y = Math.round(rect.y + 44)
    win.setMinimumSize(width, height)
    win.setMaximumSize(width, height)
    win.setContentBounds({ x, y, width, height })
  }

  private syncTooltipBounds(session: OwnerNoticeSession, win: BrowserWindow): void {
    const rect = session.ownerWin.getContentBounds()
    const width = 340
    const height = 56
    const x = Math.round(rect.x + session.tooltip.x - 8)
    const rawY = Math.round(rect.y + session.tooltip.y - height / 2)
    const y = Math.max(rect.y + 2, Math.min(rect.y + rect.height - height - 2, rawY))
    win.setMinimumSize(width, height)
    win.setMaximumSize(width, height)
    win.setContentBounds({ x, y, width, height })
  }

  private pruneExpiredNotices(session: OwnerNoticeSession): void {
    if (session.notices.length === 0) return
    const now = Date.now()
    let changed = false
    for (let i = session.notices.length - 1; i >= 0; i--) {
      const item = session.notices[i]
      if (item.expiresAt > 0 && now >= item.expiresAt) {
        if (item.timer) clearTimeout(item.timer)
        session.notices.splice(i, 1)
        changed = true
      }
    }
    if (!changed) return
    this.flushNoticeState(session)
    if (session.notices.length === 0) {
      if (session.noticeWin && !session.noticeWin.isDestroyed()) {
        session.noticeWin.hide()
      }
    } else if (session.noticeWin && !session.noticeWin.isDestroyed()) {
      this.syncNoticeBounds(session, session.noticeWin)
    }
  }

  private armNoticeTimers(session: OwnerNoticeSession): void {
    const now = Date.now()
    for (let i = session.notices.length - 1; i >= 0; i--) {
      const item = session.notices[i]
      if (item.durationMs <= 0 || item.expiresAt <= 0) continue
      const remaining = item.expiresAt - now
      if (remaining <= 0) {
        this.dismissNotice(session, item.id)
        continue
      }
      if (item.timer) continue
      item.timer = setTimeout(() => {
        this.dismissNotice(session, item.id)
      }, remaining)
    }
  }

  private clearNoticeTimers(session: OwnerNoticeSession): void {
    for (const item of session.notices) {
      if (item.timer) {
        clearTimeout(item.timer)
        item.timer = null
      }
    }
  }

  private dismissNotice(session: OwnerNoticeSession, id: string): void {
    const idx = session.notices.findIndex((n) => n.id === id)
    if (idx < 0) return
    const [removed] = session.notices.splice(idx, 1)
    if (removed?.timer) clearTimeout(removed.timer)
    if (session.notices.length === 0) {
      this.flushNoticeState(session)
      if (session.noticeWin && !session.noticeWin.isDestroyed()) {
        session.noticeWin.hide()
      }
      return
    }
    if (session.noticeWin && !session.noticeWin.isDestroyed()) {
      this.syncNoticeBounds(session, session.noticeWin)
    }
    this.flushNoticeState(session)
  }

  private flushNoticeState(session: OwnerNoticeSession): void {
    if (!session.noticeWin || session.noticeWin.isDestroyed() || !session.noticeReady) return
    const isDark = session.isDark ?? this.globalIsDark
    const payload = JSON.stringify({
      isDark,
      items: session.notices.map((n) => ({
        id: n.id,
        type: n.type,
        title: n.title || '',
        message: n.message
      }))
    })
    void session.noticeWin.webContents.executeJavaScript(`window.updateNotices && window.updateNotices(${payload});`).catch(() => {})
  }

  private flushTooltipState(session: OwnerNoticeSession): void {
    if (!session.tooltipWin || session.tooltipWin.isDestroyed() || !session.tooltipReady) return
    const isDark = session.tooltip.isDark ?? session.isDark ?? this.globalIsDark
    const payload = JSON.stringify({
      visible: session.tooltip.visible,
      text: session.tooltip.text,
      isDark,
      frostedOpaque: Boolean(session.tooltip.frostedOpaque)
    })
    void session.tooltipWin.webContents.executeJavaScript(`window.updateTooltip && window.updateTooltip(${payload});`).catch(() => {})
  }
}

let singleton: TopNoticeOverlayManager | null = null

export function getTopNoticeOverlay(): TopNoticeOverlayManager {
  if (!singleton) {
    singleton = new TopNoticeOverlayManager()
  }
  return singleton
}
