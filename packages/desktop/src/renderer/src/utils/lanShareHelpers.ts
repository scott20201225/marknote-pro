export const MIN_LAN_SHARE_DURATION_MINUTES = 1
export const MAX_LAN_SHARE_DURATION_MINUTES = 60
export const DEFAULT_LAN_SHARE_DURATION_MINUTES = 60
export const LAN_SHARE_DURATION_PRESETS = [15, 30, 45, 60] as const
export const MAX_LAN_SHARE_TOTAL_BYTES = 500 * 1024 * 1024

export function clampLanShareDuration(minutes?: number): number {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes)) {
    return DEFAULT_LAN_SHARE_DURATION_MINUTES
  }
  return Math.min(
    MAX_LAN_SHARE_DURATION_MINUTES,
    Math.max(MIN_LAN_SHARE_DURATION_MINUTES, Math.round(minutes))
  )
}

function secureRandomIndex(maxExclusive: number): number {
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    const limit = Math.floor(0x100000000 / maxExclusive) * maxExclusive
    const buf = new Uint32Array(1)
    while (true) {
      globalThis.crypto.getRandomValues(buf)
      if (buf[0] < limit) {
        return buf[0] % maxExclusive
      }
    }
  }
  return Math.floor(Math.random() * maxExclusive)
}

export function generateLanSharePassword(length = 12): string {
  const uppers = 'ABCDEFGHJKLMNPQRSTUVWXYZ'
  const lowers = 'abcdefghijkmnopqrstuvwxyz'
  const digits = '23456789'
  const all = uppers + lowers + digits

  const len = Math.max(10, Math.min(18, length))
  const chars = [
    uppers.charAt(secureRandomIndex(uppers.length)),
    lowers.charAt(secureRandomIndex(lowers.length)),
    digits.charAt(secureRandomIndex(digits.length))
  ]

  for (let i = 3; i < len; i++) {
    chars.push(all.charAt(secureRandomIndex(all.length)))
  }

  for (let i = chars.length - 1; i > 0; i--) {
    const j = secureRandomIndex(i + 1)
    ;[chars[i], chars[j]] = [chars[j], chars[i]]
  }

  return chars.join('')
}

export function validateLanSharePassword(pwd: string): 'length' | 'format' | null {
  const trimmed = pwd.trim()
  if (!trimmed) return null
  if (trimmed.length < 10 || trimmed.length > 18) return 'length'
  if (!/^[A-Za-z0-9]+$/.test(trimmed)) return 'format'
  return null
}

export function formatRemainingCountdown(expiresAt?: number, now = Date.now()): string {
  if (!expiresAt || expiresAt <= now) return '00:00'
  const totalSec = Math.max(0, Math.ceil((expiresAt - now) / 1000))
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}
