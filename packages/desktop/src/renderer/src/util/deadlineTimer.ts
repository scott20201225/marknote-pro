export interface DeadlineTimerOptions {
  /**
   * Optional callback invoked when the host page blurs or becomes hidden
   * (useful for transient tooltips/hover states that should dismiss immediately).
   */
  onDeactivate?: () => void
}

export interface DeadlineTimer {
  arm: (durationMs: number) => void
  pause: () => void
  reconcile: () => void
  cancel: () => void
  isArmed: () => boolean
  dispose: () => void
}

/**
 * Wall-clock deadline timer for renderer popups, toasts, and tooltips.
 *
 * Uses a single one-shot setTimeout paired with `visibilitychange` and `focus`
 * reconciliation (attached only while armed, so idle cost is zero). That keeps
 * auto-close reliable even when Chromium throttles/suspends renderer timers
 * while minimized or backgrounded.
 */
export function createDeadlineTimer(
  onExpire: () => void,
  options?: DeadlineTimerOptions
): DeadlineTimer {
  let timer: ReturnType<typeof setTimeout> | null = null
  let expiresAt = 0
  let armed = false
  let paused = false
  let disposed = false
  let listenersAttached = false

  const clearTimerHandle = (): void => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  const detachListeners = (): void => {
    if (!listenersAttached) return
    listenersAttached = false
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', handleFocus)
      if (options?.onDeactivate) {
        window.removeEventListener('blur', handleBlur)
      }
    }
  }

  const attachListeners = (): void => {
    if (listenersAttached || disposed) return
    listenersAttached = true
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange)
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', handleFocus)
      if (options?.onDeactivate) {
        window.addEventListener('blur', handleBlur)
      }
    }
  }

  const fire = (): void => {
    cancel()
    if (!disposed) {
      onExpire()
    }
  }

  const schedule = (delayMs: number): void => {
    clearTimerHandle()
    timer = setTimeout(() => {
      timer = null
      if (disposed || !armed || paused) return
      if (Date.now() < expiresAt) {
        schedule(Math.max(1, expiresAt - Date.now()))
        return
      }
      fire()
    }, Math.max(1, delayMs))
  }

  const handleVisibilityChange = (): void => {
    if (disposed) return
    if (typeof document !== 'undefined' && document.hidden) {
      options?.onDeactivate?.()
      return
    }
    reconcile()
  }

  const handleFocus = (): void => {
    if (!disposed) reconcile()
  }

  const handleBlur = (): void => {
    if (!disposed) options?.onDeactivate?.()
  }

  function reconcile(): void {
    if (disposed || !armed || paused) return
    const remaining = expiresAt - Date.now()
    if (remaining <= 0) {
      fire()
      return
    }
    if (timer === null) {
      schedule(remaining)
    }
  }

  function cancel(): void {
    armed = false
    paused = false
    expiresAt = 0
    clearTimerHandle()
    detachListeners()
  }

  function pause(): void {
    if (!armed || disposed) return
    paused = true
    clearTimerHandle()
  }

  function arm(durationMs: number): void {
    if (disposed) return
    if (!Number.isFinite(durationMs) || durationMs <= 0) {
      cancel()
      onExpire()
      return
    }
    armed = true
    paused = false
    expiresAt = Date.now() + durationMs
    attachListeners()
    schedule(durationMs)
  }

  function isArmed(): boolean {
    return armed && !disposed
  }

  function dispose(): void {
    disposed = true
    cancel()
  }

  return {
    arm,
    pause,
    reconcile,
    cancel,
    isArmed,
    dispose
  }
}
