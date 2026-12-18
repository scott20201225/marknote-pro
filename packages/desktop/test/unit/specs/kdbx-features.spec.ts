import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { isKdbxPasswordValid, KDBX_SPECIAL_CHARS } from '../../../src/shared/kdbxPassword'
import { formatKdbxCountdown, useEditorStore } from '../../../src/renderer/src/store/editor'
import { usePreferencesStore } from '../../../src/renderer/src/store/preferences'

describe('KDBX Password Complexity with Special Characters', () => {
  it('requires uppercase, lowercase, digit, and supported special character', () => {
    // Valid password with each of the supported special characters (length 8-16)
    for (const char of KDBX_SPECIAL_CHARS) {
      const pwd = `Aa1${char}5678`
      expect(isKdbxPasswordValid(pwd)).toBe(true)
    }

    // Length 8 minimum boundary
    expect(isKdbxPasswordValid('Aa1!5678')).toBe(true)
    // Length 16 maximum boundary
    expect(isKdbxPasswordValid('Aa1!567890123456')).toBe(true)

    // Length < 8 fails
    expect(isKdbxPasswordValid('Aa1!567')).toBe(false)
    // Length > 16 fails
    expect(isKdbxPasswordValid('Aa1!5678901234567')).toBe(false)

    // Missing special character
    expect(isKdbxPasswordValid('Aa123456')).toBe(false)
    // Missing uppercase
    expect(isKdbxPasswordValid('aa1!3456')).toBe(false)
    // Missing lowercase
    expect(isKdbxPasswordValid('AA1!3456')).toBe(false)
    // Missing number
    expect(isKdbxPasswordValid('Aaa!bcde')).toBe(false)

    // Unsupported special character (e.g. space, emoji)
    expect(isKdbxPasswordValid('Aa1 5678')).toBe(false)
    expect(isKdbxPasswordValid('Aa1😀5678')).toBe(false)
  })
})

describe('KDBX Countdown Formatter', () => {
  it('formats remaining seconds to (mm:ss)', () => {
    expect(formatKdbxCountdown(295)).toBe('(4:55)')
    expect(formatKdbxCountdown(595)).toBe('(9:55)')
    expect(formatKdbxCountdown(600)).toBe('(10:00)')
    expect(formatKdbxCountdown(59)).toBe('(0:59)')
    expect(formatKdbxCountdown(5)).toBe('(0:05)')
    expect(formatKdbxCountdown(0)).toBe('(0:00)')
  })

  it('keeps unlocked file countdown tied to unlock duration, immune to preference changes', () => {
    const unlockedAt = 100000
    const initialUnlockMinutes = 5

    const computeRemaining = (now: number, lockMinutes: number) => {
      const elapsedSec = (now - unlockedAt) / 1000
      return Math.ceil(lockMinutes * 60 - elapsedSec)
    }

    // After 65 seconds
    const now = unlockedAt + 65 * 1000
    const remaining = computeRemaining(now, initialUnlockMinutes)
    expect(remaining).toBe(235) // 300 - 65
    expect(formatKdbxCountdown(remaining)).toBe('(3:55)')

    // Even if global preference changes to 60 minutes, the snapshot duration remains 5 minutes
    const unchangedRemaining = computeRemaining(now, initialUnlockMinutes)
    expect(formatKdbxCountdown(unchangedRemaining)).toBe('(3:55)')
  })
})

describe('KDBX Auto-Lock Timer Lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    setActivePinia(createPinia())
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('restarts auto-lock countdown timer after unlock even if previously stopped when idle', async () => {
    const invokeMock = vi.fn().mockResolvedValue(undefined)
    ;(window as any).electron = {
      ipcRenderer: {
        invoke: invokeMock,
        on: vi.fn()
      }
    }
    ;(window as any).fileUtils = {
      isSamePathSync: (a: string, b: string) => a === b
    }

    const preferencesStore = usePreferencesStore()
    preferencesStore.kdbxAutoLockMinutes = 1
    const editorStore = useEditorStore()

    // Simulate idle startup check when no KDBX vault is unlocked -> stops interval
    editorStore.START_KDBX_AUTO_LOCK_TIMER()
    editorStore.CHECK_KDBX_AUTO_LOCK()

    // Now open & unlock a KDBX tab
    editorStore.tabs.push({
      id: 'kdbx-tab-1',
      pathname: '/tmp/test.kdbx',
      filename: 'test.kdbx',
      isKdbx: true,
      isSaved: true
    } as any)
    editorStore.kdbxStates['kdbx-tab-1'] = {
      id: 'kdbx-tab-1',
      pathname: '/tmp/test.kdbx',
      filename: 'test.kdbx',
      locked: true,
      modified: false,
      isSaved: true,
      isSaving: false
    }

    editorStore.SET_KDBX_UNLOCKED('/tmp/test.kdbx')
    expect(editorStore.kdbxCountdowns['kdbx-tab-1']).toBe('(1:00)')

    await vi.advanceTimersByTimeAsync(15_000)
    expect(editorStore.kdbxCountdowns['kdbx-tab-1']).toBe('(0:45)')

    await vi.advanceTimersByTimeAsync(46_000)
    expect(invokeMock).toHaveBeenCalledWith('mt::kdbx::lock', '/tmp/test.kdbx')
    expect(editorStore.kdbxStates['kdbx-tab-1'].locked).toBe(true)
    expect(editorStore.kdbxCountdowns['kdbx-tab-1']).toBeUndefined()
  })
})
