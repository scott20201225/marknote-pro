import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createDeadlineTimer } from '@/util/deadlineTimer'

describe('createDeadlineTimer', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-30T10:00:00.000Z'))
    Object.defineProperty(document, 'hidden', { configurable: true, value: false })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('fires onExpire immediately on visibilitychange/focus when wall-clock deadline passed while hidden', () => {
    const onExpire = vi.fn()
    const timer = createDeadlineTimer(onExpire)

    timer.arm(3000)
    expect(timer.isArmed()).toBe(true)

    // Simulate window minimized for 5 minutes while setTimeout was throttled/paused
    vi.setSystemTime(Date.now() + 5 * 60 * 1000)
    Object.defineProperty(document, 'hidden', { configurable: true, value: false })
    document.dispatchEvent(new Event('visibilitychange'))

    expect(onExpire).toHaveBeenCalledTimes(1)
    expect(timer.isArmed()).toBe(false)
    timer.dispose()
  })

  it('does not fire early when paused and resumes cleanly until deadline', () => {
    const onExpire = vi.fn()
    const timer = createDeadlineTimer(onExpire)

    timer.arm(3000)
    vi.advanceTimersByTime(1000)
    timer.pause()

    // Focus while paused should not expire prematurely
    window.dispatchEvent(new Event('focus'))
    expect(onExpire).not.toHaveBeenCalled()

    // Re-arm for remaining / fresh duration
    timer.arm(1000)
    vi.advanceTimersByTime(1000)
    expect(onExpire).toHaveBeenCalledTimes(1)
    timer.dispose()
  })

  it('invokes onDeactivate on window blur or document becoming hidden', () => {
    const onExpire = vi.fn()
    const onDeactivate = vi.fn()
    const timer = createDeadlineTimer(onExpire, { onDeactivate })

    timer.arm(2500)
    window.dispatchEvent(new Event('blur'))
    expect(onDeactivate).toHaveBeenCalledTimes(1)

    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    document.dispatchEvent(new Event('visibilitychange'))
    expect(onDeactivate).toHaveBeenCalledTimes(2)
    timer.dispose()
  })
})
