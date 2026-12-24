import type { HardwareStatsStatus, IDiskUsage, IHardwareStats } from '../../shared/types/terminal'

export interface IHardwareProbeRunOptions {
  timeoutMs?: number
}

export type HardwareProbeRunner = (command: string, options?: IHardwareProbeRunOptions) => Promise<string>

const SECTIONS = {
  cpu: '__MT_S_CPU__',
  mem: '__MT_S_MEM__',
  load: '__MT_S_LOAD__',
  net: '__MT_S_NET__',
  uptime: '__MT_S_UP__',
  host: '__MT_S_HOST__',
  df: '__MT_S_DF__',
  proc: '__MT_S_PROC__',
  users: '__MT_S_USERS__',
  ip: '__MT_S_IP__',
  os: '__MT_S_OS__',
  kernel: '__MT_S_KERNEL__'
} as const

export function buildHardwareProbeCommand(): string {
  return [
    `printf '%s\\n' ${SECTIONS.cpu}; cat /proc/stat 2>/dev/null`,
    `printf '%s\\n' ${SECTIONS.mem}; cat /proc/meminfo 2>/dev/null`,
    `printf '%s\\n' ${SECTIONS.load}; cat /proc/loadavg 2>/dev/null`,
    `printf '%s\\n' ${SECTIONS.net}; cat /proc/net/dev 2>/dev/null`,
    `printf '%s\\n' ${SECTIONS.uptime}; cat /proc/uptime 2>/dev/null`,
    `printf '%s\\n' ${SECTIONS.host}; cat /proc/sys/kernel/hostname 2>/dev/null`,
    `printf '%s\\n' ${SECTIONS.df}; df -Pk 2>/dev/null`,
    `printf '%s\\n' ${SECTIONS.proc}; ls -d /proc/[0-9]* 2>/dev/null | wc -l`,
    `printf '%s\\n' ${SECTIONS.users}; who 2>/dev/null | wc -l`,
    `printf '%s\\n' ${SECTIONS.ip}; hostname -I 2>/dev/null`,
    `printf '%s\\n' ${SECTIONS.os}; cat /etc/os-release 2>/dev/null`,
    `printf '%s\\n' ${SECTIONS.kernel}; uname -sr 2>/dev/null`
  ].join('; ')
}

export class LinuxHardwareProbe {
  private timer: NodeJS.Timeout | null = null
  private runCommand: HardwareProbeRunner
  private onStatsCallback: (stats: IHardwareStats) => void
  private onStatusCallback?: (status: HardwareStatsStatus) => void
  private active = false
  private pollInFlight = false
  private hasStats = false

  private lastCpuIdle = 0
  private lastCpuTotal = 0
  private lastRxBytes = 0
  private lastTxBytes = 0
  private lastNetTime = 0
  private lastHostKey = ''

  constructor(
    runCommand: HardwareProbeRunner,
    onStats: (stats: IHardwareStats) => void,
    onStatus?: (status: HardwareStatsStatus) => void
  ) {
    this.runCommand = runCommand
    this.onStatsCallback = onStats
    this.onStatusCallback = onStatus
  }

  private consecutiveErrors = 0

  public start(intervalMs = 5000): void {
    this.stop()
    this.active = true
    this.hasStats = false
    this.consecutiveErrors = 0
    this.onStatusCallback?.('collecting')
    // Poll once immediately so the panel does not sit empty for a whole interval.
    this.poll()
    this.timer = setInterval(() => {
      this.poll()
    }, intervalMs)
  }

  public stop(): void {
    this.active = false
    this.pollInFlight = false
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  private failPoll(): void {
    if (!this.active) return
    this.consecutiveErrors++
    if (this.consecutiveErrors >= 3) {
      this.onStatusCallback?.('error')
      this.stop()
    }
  }

  private poll(): void {
    if (!this.active || this.pollInFlight) return
    this.pollInFlight = true
    this.runCommand(buildHardwareProbeCommand(), { timeoutMs: 8000 })
      .then((output) => {
        this.pollInFlight = false
        if (!this.active) return
        const stats = this.parseOutput(output)
        if (!stats) {
          this.onStatusCallback?.('unsupported')
          this.stop()
          return
        }
        this.consecutiveErrors = 0
        this.hasStats = true
        this.onStatusCallback?.('ready')
        this.onStatsCallback(stats)
      })
      .catch((err: any) => {
        this.pollInFlight = false
        if (!this.active) return
        // Terminal is busy (user is typing / running a fullscreen app). Skip this
        // tick and try again later instead of treating it as a probe failure.
        if (err?.code === 'BASTION') {
          this.hasStats = false
          this.onStatusCallback?.('bastion')
          return
        }
        if (err?.code === 'BUSY') {
          if (!this.hasStats) {
            this.onStatusCallback?.('waiting')
          }
          return
        }
        this.failPoll()
      })
  }

  private parseSections(raw: string): Record<string, string[]> {
    const sections: Record<string, string[]> = {
      cpu: [],
      mem: [],
      load: [],
      net: [],
      uptime: [],
      host: [],
      df: [],
      proc: [],
      users: [],
      ip: [],
      os: [],
      kernel: []
    }
    let current: string | null = null
    const markerToSection: Record<string, string> = {
      [SECTIONS.cpu]: 'cpu',
      [SECTIONS.mem]: 'mem',
      [SECTIONS.load]: 'load',
      [SECTIONS.net]: 'net',
      [SECTIONS.uptime]: 'uptime',
      [SECTIONS.host]: 'host',
      [SECTIONS.df]: 'df',
      [SECTIONS.proc]: 'proc',
      [SECTIONS.users]: 'users',
      [SECTIONS.ip]: 'ip',
      [SECTIONS.os]: 'os',
      [SECTIONS.kernel]: 'kernel'
    }
    for (const line of raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')) {
      const markerSection = markerToSection[line.trim()]
      if (markerSection) {
        current = markerSection
        continue
      }
      if (current) {
        sections[current].push(line)
      }
    }
    return sections
  }

  private parseOutput(raw: string): IHardwareStats | null {
    try {
      const sections = this.parseSections(raw)
      let cpuPercent = 0
      let cpuCores = 0
      let memPercent = 0
      let memUsedBytes = 0
      let memTotalBytes = 0
      let swapTotal = 0
      let swapUsed = 0
      let swapPercent = 0
      let loadAvg: [number, number, number] = [0, 0, 0]
      let rxSpeedBytes = 0
      let txSpeedBytes = 0
      let uptime: string | undefined
      let uptimeSeconds: number | undefined
      let hostname: string | undefined
      let processCount: number | undefined
      let loggedInUsers: number | undefined
      let ipAddresses: string[] | undefined
      let osName: string | undefined
      let kernelVersion: string | undefined
      const diskUsage: IDiskUsage[] = []

      // Identify current host first so jump-host -> target transitions reset
      // CPU/network baselines instead of diffing counters from two machines.
      const hostLine = sections.host.find((line) => line.trim())
      if (hostLine) hostname = hostLine.trim().slice(0, 255)
      const ipTokens = sections.ip
        .join(' ')
        .trim()
        .split(/\s+/)
        .filter(Boolean)
      const ips = ipTokens.filter((token) => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(token) && !token.startsWith('127.'))
      if (ips.length > 0) ipAddresses = Array.from(new Set(ips))
      const hostKey = `${hostname || ''}|${(ipAddresses || []).join(',')}`
      if (hostKey !== '|' && this.lastHostKey && hostKey !== this.lastHostKey) {
        this.lastCpuTotal = 0
        this.lastCpuIdle = 0
        this.lastRxBytes = 0
        this.lastTxBytes = 0
        this.lastNetTime = 0
      }
      if (hostKey !== '|') this.lastHostKey = hostKey

      // 1. Parse CPU from /proc/stat
      for (const line of sections.cpu) {
        if (/^cpu\d+\s/.test(line)) {
          cpuCores++
        }
        const cpuMatch = line.match(/^cpu\s+(.+)$/)
        if (!cpuMatch) continue
        const values = cpuMatch[1]
          .trim()
          .split(/\s+/)
          .map((value) => parseInt(value, 10))
        if (values.length < 4 || values.some((value) => !Number.isFinite(value))) continue

        // user nice system idle iowait irq softirq steal (guest is already included in user/nice)
        const total = values.slice(0, 8).reduce((sum, value) => sum + value, 0)
        const idleAll = values[3] + (values[4] || 0)

        if (this.lastCpuTotal > 0 && total > this.lastCpuTotal) {
          const totalDiff = total - this.lastCpuTotal
          const idleDiff = idleAll - this.lastCpuIdle
          cpuPercent = Math.max(0, Math.min(100, Math.round(((totalDiff - idleDiff) / totalDiff) * 100)))
        }

        this.lastCpuTotal = total
        this.lastCpuIdle = idleAll
      }

      // 2. Parse memory/swap from /proc/meminfo
      const memInfo: Record<string, number> = {}
      for (const line of sections.mem) {
        const match = line.match(/^([A-Za-z0-9_()]+):\s+(\d+)(?:\s+kB)?/)
        if (match) {
          memInfo[match[1]] = parseInt(match[2], 10) * 1024
        }
      }
      const memTotal = memInfo.MemTotal
      if (!memTotal) {
        // /proc files are Linux-only. Avoid showing an all-zero panel as real data.
        return null
      }
      memTotalBytes = memTotal
      const availBytes =
        memInfo.MemAvailable ??
        (memInfo.MemFree || 0) + (memInfo.Buffers || 0) + (memInfo.Cached || 0)
      const usedBytes = Math.max(0, memTotal - availBytes)
      memUsedBytes = usedBytes
      memPercent = memTotal > 0 ? Math.round((usedBytes / memTotal) * 100) : 0

      if (memInfo.SwapTotal && memInfo.SwapTotal > 0) {
        swapTotal = memInfo.SwapTotal
        swapUsed = Math.max(0, swapTotal - (memInfo.SwapFree || 0))
        swapPercent = Math.round((swapUsed / swapTotal) * 100)
      }

      // 3. Parse LoadAvg from /proc/loadavg
      const loadText = sections.load.join('\n')
      const loadMatch = loadText.match(/^(\d+\.\d+)\s+(\d+\.\d+)\s+(\d+\.\d+)/m)
      if (loadMatch) {
        loadAvg = [parseFloat(loadMatch[1]), parseFloat(loadMatch[2]), parseFloat(loadMatch[3])]
      }

      // 4. Parse Network IO from /proc/net/dev
      const now = Date.now()
      let totalRx = 0
      let totalTx = 0
      for (const line of sections.net) {
        const match = line.match(/^\s*([^:\s]+):\s*(\d+)(?:\s+\d+){6}\s+\d+\s+(\d+)/)
        if (match) {
          const iface = match[1]
          if (iface === 'lo') continue
          totalRx += parseInt(match[2], 10)
          totalTx += parseInt(match[3], 10)
        }
      }

      if (this.lastNetTime > 0 && now > this.lastNetTime) {
        const seconds = (now - this.lastNetTime) / 1000
        rxSpeedBytes = Math.max(0, Math.round((totalRx - this.lastRxBytes) / seconds))
        txSpeedBytes = Math.max(0, Math.round((totalTx - this.lastTxBytes) / seconds))
      }

      this.lastRxBytes = totalRx
      this.lastTxBytes = totalTx
      this.lastNetTime = now

      // 5. Parse Uptime from /proc/uptime
      const uptimeMatch = sections.uptime
        .join('\n')
        .match(/^(\d+\.\d+)\s+\d+\.\d+\s*$/m)
      if (uptimeMatch) {
        uptimeSeconds = Math.floor(parseFloat(uptimeMatch[1]))
        uptime = this.formatUptime(uptimeSeconds)
      }

      // 6. Hostname
      // (hostname / IP addresses were parsed before CPU so host changes can reset baselines)

      // Process count / logged in users
      const procValue = parseInt((sections.proc.join('') || '').trim(), 10)
      if (Number.isFinite(procValue) && procValue >= 0) processCount = procValue
      const usersValue = parseInt((sections.users.join('') || '').trim(), 10)
      if (Number.isFinite(usersValue) && usersValue >= 0) loggedInUsers = usersValue

      // OS name from /etc/os-release
      const osLine = sections.os.find((line) => /^PRETTY_NAME=/.test(line.trim()))
      if (osLine) {
        osName = osLine
          .trim()
          .replace(/^PRETTY_NAME=/, '')
          .replace(/^["']|["']$/g, '')
      }

      const kernelLine = sections.kernel.find((line) => line.trim())
      if (kernelLine) kernelVersion = kernelLine.trim().slice(0, 120)

      // 7. Disk usage from `df -Pk`
      const ignoredFs = /^(tmpfs|devtmpfs|udev|none|shm|proc|sysfs|cgroup2?|devpts|mqueue|securityfs|pstore|debugfs|tracefs|configfs|fusectl|hugetlbfs|bpf|autofs|nsfs|binfmt_misc|squashfs)$/i
      const seenMounts = new Set<string>()
      const parsedDisks: IDiskUsage[] = []
      for (const line of sections.df) {
        const parts = line.trim().split(/\s+/)
        if (parts.length < 6 || parts[0] === 'Filesystem') continue
        const totalKb = parseInt(parts[1], 10)
        const usedKb = parseInt(parts[2], 10)
        const availKb = parseInt(parts[3], 10)
        if (!Number.isFinite(totalKb) || !Number.isFinite(usedKb) || totalKb <= 0) continue
        const filesystem = parts[0]
        const mount = parts.slice(5).join(' ')
        if (!mount.startsWith('/')) continue
        if (ignoredFs.test(filesystem)) continue
        if (/^\/(dev|sys|proc|run)(\/|$)/.test(mount)) continue
        if (seenMounts.has(mount)) continue
        seenMounts.add(mount)
        const percentRaw = parseInt(parts[4].replace('%', ''), 10)
        const percent = Number.isFinite(percentRaw)
          ? percentRaw
          : Math.round((usedKb / totalKb) * 100)
        parsedDisks.push({
          filesystem,
          mount,
          total: totalKb * 1024,
          used: usedKb * 1024,
          available: Number.isFinite(availKb) ? availKb * 1024 : Math.max(0, (totalKb - usedKb) * 1024),
          percent: Math.max(0, Math.min(100, percent))
        })
      }
      parsedDisks.sort((a, b) => {
        if (a.mount === '/' && b.mount !== '/') return -1
        if (b.mount === '/' && a.mount !== '/') return 1
        return a.mount.localeCompare(b.mount)
      })
      diskUsage.push(...parsedDisks.slice(0, 6))

      return {
        hostname,
        cpuCores,
        cpuUsage: cpuPercent,
        cpuPercent,
        memoryPercent: memPercent,
        memPercent,
        memoryUsed: memUsedBytes,
        memUsedBytes,
        memoryTotal: memTotalBytes,
        memTotalBytes,
        memUsedFormatted: this.formatBytes(memUsedBytes),
        memTotalFormatted: this.formatBytes(memTotalBytes),
        swapTotal,
        swapUsed,
        swapPercent,
        processCount,
        loggedInUsers,
        ipAddresses,
        osName,
        kernelVersion,
        loadAvg,
        networkRx: rxSpeedBytes,
        networkTx: txSpeedBytes,
        rxSpeedBytes,
        txSpeedBytes,
        rxSpeedFormatted: `${this.formatBytes(rxSpeedBytes)}/s`,
        txSpeedFormatted: `${this.formatBytes(txSpeedBytes)}/s`,
        diskUsage,
        uptime,
        uptimeSeconds
      }
    } catch {
      return null
    }
  }

  private formatUptime(seconds: number): string {
    const days = Math.floor(seconds / 86400)
    const hours = Math.floor((seconds % 86400) / 3600)
    const minutes = Math.floor((seconds % 3600) / 60)
    if (days > 0) return `${days}d ${hours}h ${minutes}m`
    if (hours > 0) return `${hours}h ${minutes}m`
    if (minutes > 0) return `${minutes}m`
    return `${Math.floor(seconds % 60)}s`
  }

  private formatBytes(bytes: number): string {
    if (bytes === 0) return '0 B'
    const k = 1024
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB']
    const i = Math.floor(Math.log(bytes) / Math.log(k))
    return `${(bytes / Math.pow(k, i)).toFixed(1)} ${sizes[i]}`
  }
}
