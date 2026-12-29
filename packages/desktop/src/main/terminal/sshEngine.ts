import { BrowserWindow } from 'electron'
import * as dgram from 'dgram'
import { StringDecoder } from 'string_decoder'
import { Client, type ClientChannel, type ConnectConfig } from 'ssh2'
import { t } from '../i18n'
import { generateTotp } from '../../shared/totp'
import {
  stripSensitiveServerFields,
  type ITerminalConnectionConfig,
  type ITerminalSessionInfo,
  type IHardwareStats,
  type HardwareStatsStatus,
  type HardwareProbeMode,
  type ISftpItem,
  type ISftpTransferProgress,
  type HostKeyAction,
  type ITerminalHostKeyPrompt
} from '../../shared/types/terminal'
import { LinuxHardwareProbe } from './probeEngine'
import { TerminalProbeChannel, quoteForCsh, quoteForFish } from './terminalProbeChannel'
import { BastionSftpClient, quoteShellPath } from './shellSftpClient'
import { ZModemSessionHandler } from './zmodemEngine'
import { TerminalHostKeyStore } from './hostKeyStore'

const BASTION_HOST_VERDICT_TTL_MS = 10000

function isManualZmodemCommand(commandLine: string): boolean {
  const segments = commandLine.split(/(?:&&|\|\||[;|()])/)
  return segments.some((segment) => {
    const trimmed = segment.trim()
    if (!trimmed) return false
    return /^(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*)(?:sudo\s+)?(?:sz|rz)(?:\s|$)/.test(trimmed)
  })
}

function isShellSessionSwitchCommand(commandLine: string): boolean {
  const segments = commandLine.split(/(?:&&|\|\||[;|()])/)
  return segments.some((segment) => {
    const trimmed = segment.trim()
    if (!trimmed) return false
    return /^(?:exec\s+)?(?:exit|logout|ssh)(?:\s|$)/.test(trimmed)
  })
}

/**
 * Proactively triggers macOS Local Network privacy permission check on macOS Sequoia / Sonoma
 * by sending an mDNS query so the application is registered in System Settings -> Privacy & Security -> Local Network.
 */
export function triggerLocalNetworkPrompt(): void {
  if (process.platform !== 'darwin') return
  try {
    const socket = dgram.createSocket('udp4')
    socket.bind(0, () => {
      try {
        const buf = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
        socket.send(buf, 0, buf.length, 5353, '224.0.0.251', () => {
          try {
            socket.close()
          } catch {
            // ignore
          }
        })
      } catch {
        try {
          socket.close()
        } catch {
          // ignore
        }
      }
    })
    socket.on('error', () => {
      try {
        socket.close()
      } catch {
        // ignore
      }
    })
  } catch {
    // ignore
  }
}
// 全局记录已消费的 2FA 动态口令及主机排队锁，防止多终端同时登录同一主机触发 Linux PAM 防重放拦截
const consumedTotpMap = new Map<string, { code: string; step: number; timestamp: number }>()
const totpMutexMap = new Map<string, Promise<void>>()

async function acquireUniqueTotp(
  hostKey: string,
  secret: string,
  onNotify?: (msg: string) => void
): Promise<string> {
  // 清理 120 秒前过期的防重放记录，防止内存泄漏
  const now = Date.now()
  for (const [key, val] of consumedTotpMap.entries()) {
    if (now - val.timestamp > 120000) {
      consumedTotpMap.delete(key)
    }
  }

  // 1. 获取该主机的排队锁，确保多个并发连接按顺序申请 2FA 动态码
  while (totpMutexMap.has(hostKey)) {
    await totpMutexMap.get(hostKey)
  }

  let releaseLock: () => void = () => {}
  const lockPromise = new Promise<void>((resolve) => {
    releaseLock = resolve
  })
  totpMutexMap.set(hostKey, lockPromise)

  try {
    let res = generateTotp(secret)
    if (!res) return ''

    // 2. 如果当前动态码处于周期末尾（剩余有效期 <= 2 秒），主动延迟进入新周期，防止网络延迟导致服务端拒登
    if (res.remainingSeconds <= 2) {
      const waitMs = res.remainingSeconds * 1000 + 300
      onNotify?.(`\x1b[33m${t('terminal.twoFactor.expiringWait', { sec: res.remainingSeconds })}\x1b[0m\r\n`)
      await new Promise((r) => setTimeout(r, waitMs))
      res = generateTotp(secret)
      if (!res) return ''
    }

    // 3. 检查当前 30 秒周期是否已被其他会话消费（Linux pam_google_authenticator 默认启用防重放规则：同一周期内同一验证码只能使用一次）
    const period = res.period || 30
    let currentStep = Math.floor(Date.now() / (1000 * period))
    const lastConsumed = consumedTotpMap.get(hostKey)

    if (lastConsumed && lastConsumed.step === currentStep) {
      const totalWaitSeconds = res.remainingSeconds || period
      onNotify?.(
        `\x1b[33m${t('terminal.twoFactor.replayNotice')}\x1b[0m\r\n`
      )
      for (let sec = totalWaitSeconds; sec > 0; sec--) {
        onNotify?.(`\r\x1b[33m${t('terminal.twoFactor.waitingNextCycle', { sec })}\x1b[0m`)
        await new Promise((r) => setTimeout(r, 1000))
      }
      onNotify?.(`\r\x1b[32m${t('terminal.twoFactor.readyConnecting')}\x1b[0m\r\n`)
      await new Promise((r) => setTimeout(r, 300))
      res = generateTotp(secret)
      if (!res) return ''
      currentStep = Math.floor(Date.now() / (1000 * period))
    }

    // 记录本次消费
    consumedTotpMap.set(hostKey, {
      code: res.code,
      step: currentStep,
      timestamp: Date.now()
    })

    return res.code
  } finally {
    totpMutexMap.delete(hostKey)
    releaseLock()
  }
}

export class SshEngineSession {
  public id: string
  public config: ITerminalConnectionConfig
  public client: Client
  private jumpClient: Client | null = null
  public shellStream: ClientChannel | null = null
  public sftpClient: any = null
  private nativeSftpClient: any = null
  private sftpPromise: Promise<any> | null = null
  private lastHardwareStats: IHardwareStats | null = null
  public probe: LinuxHardwareProbe | null = null
  private probeChannel: TerminalProbeChannel | null = null
  private probeMode: HardwareProbeMode = 'default'
  private monitorProbeCount = 0
  private activeSftpTransfers = 0
  private interactiveZmodemPending = false
  private interactiveZmodemTimer: NodeJS.Timeout | null = null
  private zmodemLaunchAwaitingHandshake = false
  private zmodemLaunchSawOutput = false
  private zmodemWasActive = false
  private lastBastionHostVerdict: { onBastionHost: boolean; checkedAt: number } | null = null
  private get monitorProbePending(): boolean {
    return this.monitorProbeCount > 0
  }
  private bastionIdentity: { hostname?: string; ips: string[] } | null = null
  public status: ITerminalSessionInfo['status'] = 'connecting'
  public has2fa = false
  public zmodemHandler: ZModemSessionHandler | null = null
  private currentCols = 80
  private currentRows = 24
  private utf8Decoder = new StringDecoder('utf8')

  private onDataCallback: (data: string) => void
  private onStatusCallback: (info: ITerminalSessionInfo) => void
  private onStatsCallback: (stats: IHardwareStats) => void
  private onStatsStatusCallback: (status: HardwareStatsStatus) => void
  private on2faPromptCallback: (prompt: string, instruction?: string) => Promise<string>
  private onHostKeyPromptCallback?: (payload: Omit<ITerminalHostKeyPrompt, 'promptId'>) => Promise<HostKeyAction>
  private onTransferProgressCallback: (progress: ISftpTransferProgress) => void
  private hostKeyStore: TerminalHostKeyStore

  constructor(
    id: string,
    config: ITerminalConnectionConfig,
    callbacks: {
      onData: (data: string) => void
      onStatus: (info: ITerminalSessionInfo) => void
      onStats: (stats: IHardwareStats) => void
      onStatsStatus: (status: HardwareStatsStatus) => void
      on2faPrompt: (prompt: string, instruction?: string) => Promise<string>
      onHostKeyPrompt?: (payload: Omit<ITerminalHostKeyPrompt, 'promptId'>) => Promise<HostKeyAction>
      onTransferProgress: (progress: ISftpTransferProgress) => void
    },
    hostKeyStore?: TerminalHostKeyStore
  ) {
    this.id = id
    this.config = config
    this.client = new Client()
    this.onDataCallback = callbacks.onData
    this.onStatusCallback = callbacks.onStatus
    this.onStatsCallback = callbacks.onStats
    this.onStatsStatusCallback = callbacks.onStatsStatus
    this.on2faPromptCallback = callbacks.on2faPrompt
    this.onHostKeyPromptCallback = callbacks.onHostKeyPrompt
    this.onTransferProgressCallback = callbacks.onTransferProgress
    this.hostKeyStore = hostKeyStore || new TerminalHostKeyStore()
  }

  private createHostVerifier(
    host: string,
    port: number,
    isJumpHost: boolean,
    isActive: () => boolean,
    onReject: (reason: string) => void,
    pauseTimer?: () => void,
    resumeTimer?: () => void
  ): (key: Buffer, verify: (valid: boolean) => void) => void {
    return (key: Buffer, verify: (valid: boolean) => void) => {
      if (!isActive()) {
        verify(false)
        return
      }
      const result = this.hostKeyStore.check(host, port, key)
      if (result.status === 'match') {
        verify(true)
        return
      }
      if (!this.onHostKeyPromptCallback) {
        onReject(
          result.status === 'mismatch'
            ? 'Host key mismatch rejected'
            : 'Host key verification cancelled'
        )
        verify(false)
        return
      }
      pauseTimer?.()
      this.onHostKeyPromptCallback({
        sessionId: this.id,
        host,
        port,
        keyType: result.keyType,
        fingerprint: result.fingerprint,
        previousFingerprint: result.previousFingerprint,
        status: result.status,
        isJumpHost
      })
        .then((action) => {
          if (!isActive()) {
            verify(false)
            return
          }
          if (action === 'trust') {
            try {
              this.hostKeyStore.trust(host, port, result.keyType, result.fingerprint)
            } catch (err) {
              console.error('[Terminal/SSH] Failed to persist trusted host key:', err)
            }
            resumeTimer?.()
            verify(true)
            return
          }
          if (action === 'once') {
            resumeTimer?.()
            verify(true)
            return
          }
          const reason =
            result.status === 'mismatch'
              ? 'Host key mismatch rejected'
              : 'Host key verification cancelled'
          onReject(reason)
          verify(false)
        })
        .catch(() => {
          if (!isActive()) {
            verify(false)
            return
          }
          const reason =
            result.status === 'mismatch'
              ? 'Host key mismatch rejected'
              : 'Host key verification cancelled'
          onReject(reason)
          verify(false)
        })
    }
  }

  public async connect(cols = 80, rows = 24): Promise<void> {
    if (cols > 0 && rows > 0) {
      this.currentCols = cols
      this.currentRows = rows
    }
    this.cleanupJump()
    if (this.sftpClient) {
      try {
        this.sftpClient.end()
      } catch {
        // ignore
      }
      this.sftpClient = null
    }
    this.clearPendingZmodemState()
    this.zmodemWasActive = false
    this.lastBastionHostVerdict = null
    this.closeNativeSftpClient()
    if (this.shellStream) {
      this.shellStream.removeAllListeners()
      try {
        this.shellStream.end()
      } catch {
        // ignore
      }
      this.shellStream = null
    }
    if (this.client) {
      try {
        this.client.removeAllListeners()
        this.client.destroy()
      } catch {
        // ignore
      }
    }
    this.probe?.stop()
    this.probe = null
    this.probeChannel?.dispose()
    this.probeChannel = null
    this.bastionIdentity = null
    this.lastHardwareStats = null
    triggerLocalNetworkPrompt()
    this.client = new Client()
    this.status = 'connecting'
    this.has2fa = false

    return new Promise<void>((resolve, reject) => {
      let isResolved = false

      // In ssh2, keepaliveInterval is in milliseconds (0 to disable).
      // UI / configs pass seconds. If > 0 and <= 600, convert to milliseconds.
      let kaInterval = 0
      if (typeof this.config.keepaliveInterval === 'number') {
        if (this.config.keepaliveInterval > 0 && this.config.keepaliveInterval <= 600) {
          kaInterval = this.config.keepaliveInterval * 1000
        } else if (this.config.keepaliveInterval > 600) {
          kaInterval = this.config.keepaliveInterval
        }
      }

      let targetHost = (this.config.host || '').trim()
      if (targetHost.toLowerCase() === 'localhost') {
        targetHost = '127.0.0.1'
      }

      const baseTimeoutMs =
        this.config.readyTimeout && this.config.readyTimeout > 100
          ? this.config.readyTimeout
          : this.config.totpSecret
            ? 60000
            : 20000
      const targetPort = Number(this.config.port) || 22
      const activeClient = this.client
      let hostKeyRejectReason: string | null = null
      let connectTimer: NodeJS.Timeout | null = null
      const clearConnectTimer = (): void => {
        if (connectTimer) {
          clearTimeout(connectTimer)
          connectTimer = null
        }
      }
      const startConnectTimer = (): void => {
        clearConnectTimer()
        connectTimer = setTimeout(() => {
          connectTimer = null
          if (isResolved || activeClient !== this.client) return
          handleConnectionError(new Error('SSH 连接超时'))
          try {
            activeClient.destroy()
          } catch {
            // ignore
          }
        }, baseTimeoutMs)
      }

      const connectConfig: ConnectConfig = {
        host: targetHost,
        port: targetPort,
        username: (this.config.username || 'root').trim(),
        keepaliveInterval: kaInterval,
        keepaliveCountMax: 10,
        // Keep ssh2's internal timer longer than the 60s host key confirmation dialog;
        // `connectTimer` enforces the real `baseTimeoutMs` outside prompt wait windows.
        readyTimeout: Math.max(baseTimeoutMs, 75000),
        tryKeyboard: true,
        hostVerifier: this.createHostVerifier(
          targetHost,
          targetPort,
          false,
          () => !isResolved && activeClient === this.client && this.status === 'connecting',
          (reason) => {
            hostKeyRejectReason = reason
          },
          clearConnectTimer,
          startConnectTimer
        )
      }

      if (this.config.authType === 'privateKey' && this.config.privateKey) {
        connectConfig.privateKey = this.config.privateKey
        if (this.config.passphrase) {
          connectConfig.passphrase = this.config.passphrase
        }
      } else if (this.config.password) {
        connectConfig.password = this.config.password
      }

      console.log(`[Terminal/SSH] Connecting to ${connectConfig.username}@${connectConfig.host}:${connectConfig.port}`, {
        authType: this.config.authType,
        hasPassword: Boolean(this.config.password),
        hasKey: Boolean(this.config.privateKey),
        hasTotp: Boolean(this.config.totpSecret)
      })

      this.client.on('keyboard-interactive', (name, instructions, instructionsLang, prompts, finish) => {
        console.log('[Terminal/SSH] 2FA / keyboard-interactive prompt:', prompts.map(p => p.prompt))
        this.has2fa = true
        const responses: string[] = []

        const processPrompts = async (): Promise<void> => {
          for (const p of prompts) {
            const promptText = p.prompt.trim()
            const isPassword = /password/i.test(promptText)
            const isTotp = /verification|code|otp|token|one-time|2fa/i.test(promptText)

            if (isTotp && this.config.totpSecret) {
              const hostKey = `${this.config.username || 'root'}@${this.config.host}:${this.config.port || 22}`
              const code = await acquireUniqueTotp(hostKey, this.config.totpSecret, (msg) => {
                this.onDataCallback(msg)
              })
              if (code) {
                console.log(`[Terminal/SSH] 自动提交 2FA 动态码: [******] for ${hostKey}`)
                responses.push(code)
                continue
              }
            }

            if (isPassword && this.config.password) {
              responses.push(this.config.password)
              continue
            }

            try {
              const userInput = await this.on2faPromptCallback(promptText, instructions)
              responses.push(userInput)
            } catch {
              responses.push('')
            }
          }

          // 增加 150ms 自然缓冲，符合人机交互与 PAM 管道读取时序
          await new Promise((resolve) => setTimeout(resolve, 150))
          finish(responses)
        }

        processPrompts().catch(() => finish([]))
      })

      this.client.on('ready', () => {
        clearConnectTimer()
        console.log(`[Terminal/SSH] Successfully connected to ${this.config.host}:${this.config.port || 22}`)
        this.status = 'connected'
        this.onStatusCallback(this.getSessionInfo())
        if (this.config.isBastion && !this.config.jumpHost) {
          void this.loadBastionIdentity()
        }

        // 1. Open Shell channel
        this.client.shell({ term: 'xterm-256color', cols: this.currentCols, rows: this.currentRows }, (err, stream) => {
          if (err) {
            console.error('[Terminal/SSH] Failed to open shell channel:', err)
            if (!isResolved) {
              isResolved = true
              reject(err)
            }
            return
          }

          this.shellStream = stream
          // Apply any window resize that arrived during SSH/2FA handshake after shell channel creation
          if (stream.setWindow) {
            stream.setWindow(this.currentRows, this.currentCols, 0, 0)
          }
          this.probeChannel?.dispose()
          this.probeChannel = new TerminalProbeChannel(stream, {
            onTerminalData: (text) => this.onDataCallback(text),
            isTransferActive: () => Boolean(this.zmodemHandler?.isSessionActive())
          })

          this.zmodemHandler = new ZModemSessionHandler({
            onTerminalData: (text) => {
              if (this.probeChannel) {
                this.probeChannel.handleTerminalData(text)
              } else {
                this.onDataCallback(text)
              }
            },
            sendToSession: (data) => {
              if (this.shellStream && this.shellStream.writable) {
                this.shellStream.write(data)
              }
            },
            getWindow: () => BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0],
            onAbortDrainComplete: () => {
              // Refresh shell prompt after ZMODEM abort drain settles
              if (this.shellStream && this.shellStream.writable) {
                this.shellStream.write('\x03')
              }
            }
          })

          this.zmodemWasActive = false
          stream.on('data', (chunk: Buffer) => {
            this.handleShellDataChunk(chunk)
          })

          stream.on('close', () => {
            if (this.shellStream !== stream) return
            console.log('[Terminal/SSH] Shell stream closed')
            this.shellStream = null
            this.zmodemHandler?.abort({ silent: true, sendCancelSequence: false, skipDrain: true })
            this.probe?.stop()
            this.probe = null
            if (this.sftpClient) {
              try {
                this.sftpClient.end()
              } catch {
                // ignore
              }
              this.sftpClient = null
            }
            this.closeNativeSftpClient()
            this.probeChannel?.dispose()
            this.probeChannel = null
            this.monitorProbeCount = 0
            this.activeSftpTransfers = 0
            this.clearPendingZmodemState()
            this.lastBastionHostVerdict = null
            this.status = 'disconnected'
            this.onStatusCallback(this.getSessionInfo())
          })

          if (!isResolved) {
            isResolved = true
            resolve()
          }
        })
      })

      const target = `${this.config.username ? `${this.config.username}@` : ''}${this.config.host}:${this.config.port || 22}`
      const jumpHost = (this.config.jumpHost || '').trim()
      const jumpPortForDisplay = Number(this.config.jumpPort) || 22
      this.onDataCallback(`\x1b[90m${t('terminal.connecting', { target })}${jumpHost ? ` (via ${jumpHost}:${jumpPortForDisplay})` : ''}\x1b[0m\r\n`)

      const handleConnectionError = (err: any): void => {
        clearConnectTimer()
        const effectiveErr = hostKeyRejectReason ? new Error(hostKeyRejectReason) : err
        console.error(`[Terminal/SSH] Connection error on ${this.config.host}:`, effectiveErr)
        this.status = 'error'
        this.probe?.stop()
        this.probe = null
        this.probeChannel?.dispose()
        this.probeChannel = null
        this.cleanupJump()
        const errMsg = effectiveErr?.message || String(effectiveErr)
        const errDetail = effectiveErr?.code ? ` (${effectiveErr.code})` : (effectiveErr?.level ? ` [${effectiveErr.level}]` : '')
        const forwardDisabled = /port forwarding is disabled|administratively prohibited/i.test(errMsg)
        const fullErr = `${errMsg}${errDetail}${forwardDisabled ? `\n${t('terminal.jumpForwardDisabled')}` : ''}`
        this.onDataCallback(`\r\n\x1b[31;1m${t('terminal.connectionFailed', { error: fullErr })}\x1b[0m\r\n`)
        this.onStatusCallback({ ...this.getSessionInfo(), error: fullErr })
        if (!isResolved) {
          isResolved = true
          reject(effectiveErr)
        }
      }

      this.client.on('error', handleConnectionError)

      this.client.on('close', () => {
        clearConnectTimer()
        console.log(`[Terminal/SSH] Connection closed: ${this.config.host}`)
        if (hostKeyRejectReason && !isResolved) {
          handleConnectionError(new Error(hostKeyRejectReason))
          return
        }
        this.status = 'disconnected'
        this.onStatusCallback(this.getSessionInfo())
        this.cleanup()
      })

      if (jumpHost) {
        console.log(`[Terminal/SSH] Connecting to target via jump host ${jumpHost}`)
        this.connectJumpHost(jumpHost, targetHost, Number(this.config.port) || 22)
          .then((sock) => {
            if (this.status !== 'connecting') {
              try {
                sock.destroy()
              } catch {
                // ignore
              }
              return
            }
            connectConfig.sock = sock
            startConnectTimer()
            this.client.connect(connectConfig)
          })
          .catch((err) => {
            handleConnectionError(err)
          })
      } else {
        startConnectTimer()
        this.client.connect(connectConfig)
      }
    })
  }

  private connectJumpHost(jumpHost: string, targetHost: string, targetPort: number): Promise<ClientChannel> {
    return new Promise((resolve, reject) => {
      const jumpClient = new Client()
      this.jumpClient = jumpClient
      let settled = false

      const timeoutMs =
        this.config.readyTimeout && this.config.readyTimeout > 100
          ? this.config.readyTimeout
          : this.config.totpSecret
            ? 60000
            : 20000

      let hostKeyRejectReason: string | null = null
      let timer: NodeJS.Timeout | null = null
      const clearJumpTimer = (): void => {
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
      }

      const cleanupOnError = (err: any): void => {
        if (settled) return
        settled = true
        clearJumpTimer()
        try {
          jumpClient.removeAllListeners()
          jumpClient.destroy()
        } catch {
          // ignore
        }
        if (this.jumpClient === jumpClient) {
          this.jumpClient = null
        }
        reject(hostKeyRejectReason ? new Error(hostKeyRejectReason) : err)
      }

      const startJumpTimer = (): void => {
        clearJumpTimer()
        timer = setTimeout(() => {
          cleanupOnError(new Error('跳转机连接超时'))
        }, timeoutMs)
      }
      startJumpTimer()

      const jumpUsername = (this.config.jumpUsername || this.config.username || 'root').trim()
      const jumpPassword = this.config.jumpPassword || ''
      const jumpPort = Number(this.config.jumpPort) || 22
      const jumpAuthType =
        this.config.jumpAuthType ||
        (this.config.jumpPrivateKey ? 'privateKey' : 'password')
      const jumpConfig: ConnectConfig = {
        host: jumpHost,
        port: jumpPort,
        username: jumpUsername,
        readyTimeout: Math.max(timeoutMs, 75000),
        tryKeyboard: true,
        hostVerifier: this.createHostVerifier(
          jumpHost,
          jumpPort,
          true,
          () => !settled && this.jumpClient === jumpClient && this.status === 'connecting',
          (reason) => {
            hostKeyRejectReason = reason
          },
          clearJumpTimer,
          startJumpTimer
        )
      }

      if (jumpAuthType === 'privateKey') {
        const jumpKey =
          this.config.jumpPrivateKey ||
          (this.config.authType === 'privateKey' ? this.config.privateKey : '')
        jumpConfig.privateKey = jumpKey
        const jumpPassphrase =
          this.config.jumpPassphrase ||
          (this.config.jumpPrivateKey ? '' : this.config.passphrase)
        if (jumpPassphrase) jumpConfig.passphrase = jumpPassphrase
        if (this.config.jumpPassword && !jumpKey) {
          jumpConfig.password = this.config.jumpPassword
        }
      } else if (this.config.jumpPassword) {
        jumpConfig.password = this.config.jumpPassword
      } else if (this.config.authType === 'privateKey' && this.config.privateKey && !this.config.jumpPrivateKey) {
        // Backward compatibility: reuse target private key for the jump host.
        jumpConfig.privateKey = this.config.privateKey
        if (this.config.passphrase) jumpConfig.passphrase = this.config.passphrase
      } else if (jumpPassword) {
        jumpConfig.password = jumpPassword
      }

      console.log(`[Terminal/SSH] Jump host connecting: ${jumpUsername}@${jumpHost}:${jumpConfig.port}`, {
        jumpAuthType,
        hasJumpPassword: Boolean(jumpPassword),
        hasJumpKey: Boolean(jumpConfig.privateKey),
        hasJumpTotp: Boolean(this.config.jumpTotpSecret)
      })

      jumpClient.on('keyboard-interactive', (_name, instructions, _lang, prompts, finish) => {
        const processPrompts = async (): Promise<void> => {
          const responses: string[] = []
          for (const p of prompts) {
            const promptText = p.prompt.trim()
            const isPassword = /password/i.test(promptText)
            const isTotp = /verification|code|otp|token|one-time|2fa|authenticator/i.test(promptText)
            if (isTotp && this.config.jumpTotpSecret) {
              const hostKey = `${jumpUsername}@${jumpHost}:${this.config.jumpPort || 22}`
              const code = await acquireUniqueTotp(hostKey, this.config.jumpTotpSecret, (msg) => {
                this.onDataCallback(msg)
              })
              if (code) {
                responses.push(code)
                continue
              }
            }
            if (isPassword && jumpPassword) {
              responses.push(jumpPassword)
              continue
            }
            try {
              const userInput = await this.on2faPromptCallback(promptText, instructions)
              responses.push(userInput)
            } catch {
              responses.push('')
            }
          }
          await new Promise((resolve) => setTimeout(resolve, 100))
          finish(responses)
        }
        processPrompts().catch(() => finish([]))
      })

      jumpClient.on('ready', () => {
        // Use a non-zero originator port for servers that validate direct-tcpip requests.
        const sourcePort = 40000 + Math.floor(Math.random() * 20000)
        jumpClient.forwardOut('127.0.0.1', sourcePort, targetHost, targetPort, (err, stream) => {
          if (settled) {
            try {
              stream?.destroy()
            } catch {
              // ignore
            }
            return
          }
          if (err) {
            cleanupOnError(err)
            return
          }
          settled = true
          clearJumpTimer()
          console.log(`[Terminal/SSH] Jump tunnel established: ${jumpHost} -> ${targetHost}:${targetPort}`)
          resolve(stream)
        })
      })

      jumpClient.on('error', (err: any) => {
        if (!settled) {
          cleanupOnError(err)
        } else {
          console.error('[Terminal/SSH] Jump host error:', err)
        }
      })

      jumpClient.on('close', () => {
        if (!settled) {
          cleanupOnError(new Error('跳转机连接已关闭'))
        }
      })

      jumpClient.connect(jumpConfig)
    })
  }

  private cleanupJump(): void {
    if (this.jumpClient) {
      try {
        this.jumpClient.removeAllListeners()
        this.jumpClient.end()
        this.jumpClient.destroy()
      } catch {
        // ignore
      }
      this.jumpClient = null
    }
  }

  private startHardwareProbe(mode?: HardwareProbeMode): void {
    if (this.status !== 'connected' || !this.client) return
    if (mode) this.probeMode = mode
    this.probe?.stop()
    // A new probe run starts without a verified host verdict; SFTP falls back
    // to prompt/menu detection until fresh stats identify the current host.
    this.lastHardwareStats = null
    const runner =
      this.probeMode === 'bastion'
        ? (command: string, options?: { timeoutMs?: number }) => {
            if (this.status !== 'connected' || !this.probeChannel) {
              const err: any = new Error('Terminal is not ready')
              err.code = 'BUSY'
              return Promise.reject(err)
            }
            if (this.zmodemHandler?.isSessionActive() || this.interactiveZmodemPending) {
              const err: any = new Error('Terminal is busy with a file transfer')
              err.code = 'BUSY'
              return Promise.reject(err)
            }
            if (this.probeChannel.isAtBastionMenu()) {
              this.lastBastionHostVerdict = null
              const err: any = new Error('Current terminal is on the bastion host menu')
              err.code = 'BASTION'
              return Promise.reject(err)
            }
            return this.runBastionMonitorProbe(command, options?.timeoutMs ?? 8000)
          }
        : (command: string, options?: { timeoutMs?: number }) => this.runExecProbeCommand(command, options?.timeoutMs)

    this.probe = new LinuxHardwareProbe(
      runner,
      (stats) => {
        const annotated = this.annotateBastionStats(stats)
        this.lastHardwareStats = annotated
        this.onStatsCallback(annotated)
      },
      (status) => {
        if (status === 'bastion' || status === 'error' || status === 'unsupported') {
          this.lastHardwareStats = null
          if (status === 'bastion') {
            this.lastBastionHostVerdict = null
          }
        }
        this.onStatsStatusCallback(status)
      }
    )
    this.probe.start(5000)
  }

  private async loadBastionIdentity(): Promise<void> {
    if (!this.config.isBastion || this.status !== 'connected') return
    try {
      const output = await this.runExecProbeCommand(
        "cat /proc/sys/kernel/hostname 2>/dev/null; echo; hostname -I 2>/dev/null",
        3000
      )
      const lines = output
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
      if (lines.length === 0) return
      const hostname = /^[A-Za-z0-9._-]{1,255}$/.test(lines[0]) ? lines[0] : undefined
      const ips = lines
        .slice(1)
        .join(' ')
        .split(/\s+/)
        .map((value) => value.trim())
        .filter(Boolean)
      if (!hostname && ips.length === 0) return
      this.bastionIdentity = { hostname, ips }
    } catch {
      // Bastion SSH servers often disable extra exec channels; fall back to
      // comparing the configured host and collected hostname/IP.
      this.bastionIdentity = null
    }
  }

  private handleShellDataChunk(chunk: Buffer): void {
    if (this.zmodemHandler) {
      this.zmodemHandler.consume(chunk)
      const zmodemActive = this.zmodemHandler.isSessionActive()
      if (zmodemActive) {
        this.setInteractiveZmodemPending(false)
        this.probeChannel?.cancelActiveProbe()
      } else if (this.zmodemWasActive) {
        this.probeChannel?.resumeAfterTransfer()
      } else if (this.interactiveZmodemPending && this.zmodemLaunchAwaitingHandshake) {
        const sawNewline = chunk.includes(0x0a)
        const atPrompt = this.probeChannel?.isIdleAtPrompt?.(Date.now(), true) ?? false
        if (sawNewline || !atPrompt) {
          this.zmodemLaunchSawOutput = true
        }
        if (this.zmodemLaunchSawOutput && atPrompt) {
          // Command returned to a shell prompt without initiating ZMODEM
          // (e.g. missing `rz`/`sz` or invalid file); release lock and
          // clear any preset upload queue so later manual `rz` won't reuse it.
          this.clearPendingZmodemState()
        }
      }
      this.zmodemWasActive = zmodemActive
      return
    }

    const text = this.utf8Decoder.write(chunk)
    if (text) {
      if (this.probeChannel) {
        this.probeChannel.handleTerminalData(text)
      } else {
        this.onDataCallback(text)
      }
    }
  }

  private isMatchingBastionHost(hostname?: string, ipAddresses?: string[]): boolean {
    if (!this.config.isBastion) return false
    const isProxyJump = Boolean((this.config.jumpHost || '').trim())
    const candidates = [
      ...(isProxyJump ? [this.config.jumpHost] : [this.config.host, this.config.jumpHost]),
      this.bastionIdentity?.hostname,
      ...(this.bastionIdentity?.ips || [])
    ]
      .map((value) => (value || '').trim().toLowerCase())
      .filter(Boolean)
    if (candidates.length === 0) return false
    const ips = (ipAddresses || []).map((value) => value.toLowerCase())
    const host = (hostname || '').toLowerCase()
    return candidates.some((candidate) => ips.includes(candidate) || (Boolean(host) && host === candidate))
  }

  private annotateBastionStats(stats: IHardwareStats): IHardwareStats {
    if (!this.config.isBastion) return stats
    const onBastionHost = this.isMatchingBastionHost(stats.hostname, stats.ipAddresses)
    if (!(this.config.jumpHost || '').trim()) {
      this.lastBastionHostVerdict = { onBastionHost, checkedAt: Date.now() }
    }
    return { ...stats, onBastionHost }
  }

  private runExecProbeCommand(command: string, timeoutMs = 8000): Promise<string> {
    return new Promise((resolve, reject) => {
      if (this.status !== 'connected' || !this.client) {
        reject(new Error('SSH session is not connected'))
        return
      }
      let settled = false
      let activeStream: ClientChannel | null = null
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try {
          activeStream?.close?.()
        } catch {
          // ignore
        }
        reject(new Error('SSH exec probe timed out'))
      }, timeoutMs)

      const finish = (err: Error | null, output?: string): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err) reject(err)
        else resolve(output || '')
      }

      try {
        this.client.exec(command, (err, stream) => {
          if (err || !stream) {
            finish(err || new Error('SSH exec channel failed'))
            return
          }
          activeStream = stream
          let output = ''
          stream.on('data', (data: Buffer) => {
            output += data.toString()
          })
          stream.on('error', (streamErr: Error) => {
            finish(streamErr)
          })
          stream.on('close', () => {
            finish(null, output)
          })
        })
      } catch (err: any) {
        finish(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  public restartProbe(mode?: HardwareProbeMode): void {
    this.startHardwareProbe(mode)
  }

  public setProbeActive(active: boolean, mode?: HardwareProbeMode): void {
    if (!active) {
      this.probe?.stop()
      this.probe = null
      this.lastHardwareStats = null
      return
    }
    if (this.status === 'connected') {
      this.startHardwareProbe(mode)
    }
  }

  public write(data: string): void {
    if (data === '\x03') {
      if (this.interactiveZmodemPending && !this.zmodemHandler?.isSessionActive()) {
        this.clearPendingZmodemState()
      }
      const abortedZmodem = this.zmodemHandler?.abort() ?? false
      if (!abortedZmodem && this.shellStream && this.shellStream.writable) {
        if (this.probeChannel) {
          this.probeChannel.handleUserInput(data)
        } else {
          this.shellStream.write(data)
        }
      }
      return
    }
    if (this.zmodemHandler?.isSessionActive()) {
      return
    }
    if (data.includes('\x04')) {
      this.lastBastionHostVerdict = null
      if (this.lastHardwareStats?.onBastionHost === false) {
        this.lastHardwareStats = null
      }
    }
    if (/[\r\n]/.test(data)) {
      const firstBreakIdx = data.search(/[\r\n]/)
      const beforeBreak = firstBreakIdx >= 0 ? data.slice(0, firstBreakIdx) : data
      const submittedCommand = `${this.probeChannel?.getPendingInputLine?.() || ''}${beforeBreak}`

      // Never allow manual terminal commands to pick up preset UI drag/drop paths.
      this.zmodemHandler?.clearQueuedSendFilePaths?.()

      if (isManualZmodemCommand(submittedCommand)) {
        // Protect manual `sz`/`rz` between Enter and ZMODEM handshake detection so
        // periodic monitor probes cannot slip in and corrupt the transfer stream.
        this.setInteractiveZmodemPending(true)
        this.zmodemLaunchAwaitingHandshake = true
        this.zmodemLaunchSawOutput = false
      } else if (this.interactiveZmodemPending) {
        this.clearPendingZmodemState()
      }

      if (isShellSessionSwitchCommand(submittedCommand)) {
        this.lastBastionHostVerdict = null
        if (this.lastHardwareStats?.onBastionHost === false) {
          this.lastHardwareStats = null
        }
      }
    }
    if (this.shellStream && this.shellStream.writable) {
      if (this.probeChannel) {
        this.probeChannel.handleUserInput(data)
      } else {
        this.shellStream.write(data)
      }
    }
  }

  public resize(cols: number, rows: number): void {
    if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols <= 0 || rows <= 0) return
    if (cols === this.currentCols && rows === this.currentRows) return
    this.currentCols = cols
    this.currentRows = rows
    if (this.shellStream && this.shellStream.setWindow) {
      this.shellStream.setWindow(this.currentRows, this.currentCols, 0, 0)
    }
  }

  public getSessionInfo(): ITerminalSessionInfo {
    return {
      id: this.id,
      title: this.config.name || `SSH: ${this.config.host}:${this.config.port}`,
      type: 'ssh',
      name: this.config.name,
      status: this.status,
      has2fa: this.has2fa || Boolean(this.config.totpSecret),
      host: this.config.host,
      port: this.config.port,
      username: this.config.username,
      kdbxEntryId: this.config.kdbxEntryId,
      config: stripSensitiveServerFields(this.config)
    }
  }

  private async runBastionMonitorProbe(command: string, timeoutMs: number): Promise<string> {
    if (!this.probeChannel) {
      const err: any = new Error('Terminal is not ready')
      err.code = 'BUSY'
      throw err
    }
    // Pause periodic monitor probes while an SFTP shell transfer is active so
    // probes never preempt or interrupt long uploads/downloads.
    if (this.activeSftpTransfers > 0 || this.interactiveZmodemPending || this.zmodemHandler?.isSessionActive()) {
      const err: any = new Error('Skipped monitor probe during active file transfer')
      err.code = 'BUSY'
      throw err
    }
    this.monitorProbeCount++
    const deadline = Date.now() + Math.min(Math.max(timeoutMs, 1500), 5000)
    try {
      for (;;) {
        if (this.activeSftpTransfers > 0 || this.interactiveZmodemPending || this.zmodemHandler?.isSessionActive()) {
          const err: any = new Error('Skipped monitor probe during active file transfer')
          err.code = 'BUSY'
          throw err
        }
        try {
          return await this.probeChannel.runCommand(command, timeoutMs)
        } catch (err: any) {
          const message = err?.message || String(err)
          const retryable =
            err?.code === 'BUSY' && !/timed out|interrupted|cancelled|disposed/i.test(message)
          if (retryable && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 120))
            continue
          }
          throw err
        }
      }
    } finally {
      this.monitorProbeCount = Math.max(0, this.monitorProbeCount - 1)
    }
  }

  private async runShellSftpCommand(
    command: string,
    timeoutMs = 15000,
    options?: { fast?: boolean }
  ): Promise<string> {
    // Let a pending monitor probe take the shared shell channel first; bound
    // the wait so disconnects or stuck probes can never block SFTP forever.
    const waitDeadline = Date.now() + 10000
    while (this.monitorProbePending) {
      if (this.status !== 'connected') {
        return Promise.reject(new Error(t('terminal.sftp.waitAuth')))
      }
      if (Date.now() >= waitDeadline) {
        const err: any = new Error('Timed out waiting for active monitor probe')
        err.code = 'MONITOR_BUSY'
        return Promise.reject(err)
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    if (this.status !== 'connected') {
      return Promise.reject(new Error(t('terminal.sftp.waitAuth')))
    }
    if (!this.probeChannel) {
      const err: any = new Error('Terminal shell channel is not ready yet')
      err.code = 'BUSY'
      return Promise.reject(err)
    }
    if (this.zmodemHandler?.isSessionActive() || this.interactiveZmodemPending) {
      const err: any = new Error('Terminal is busy with a file transfer')
      err.code = 'BUSY'
      return Promise.reject(err)
    }
    if (this.probeChannel.isAtBastionMenu()) {
      const err: any = new Error(t('terminal.sftp.bastionMenuHint'))
      err.code = 'BASTION'
      return Promise.reject(err)
    }
    return this.probeChannel.runCommand(command, timeoutMs, options)
  }

  private setInteractiveZmodemPending(pending: boolean, ttlMs = 12000): void {
    if (this.interactiveZmodemTimer) {
      clearTimeout(this.interactiveZmodemTimer)
      this.interactiveZmodemTimer = null
    }
    this.interactiveZmodemPending = pending
    if (!pending) {
      this.zmodemLaunchAwaitingHandshake = false
      this.zmodemLaunchSawOutput = false
      return
    }
    this.interactiveZmodemTimer = setTimeout(() => {
      this.clearPendingZmodemState()
    }, ttlMs)
    this.interactiveZmodemTimer.unref?.()
  }

  private clearPendingZmodemState(): void {
    this.setInteractiveZmodemPending(false)
    this.zmodemHandler?.clearQueuedSendFilePaths?.()
  }

  private getValidBastionHostVerdict(ttlMs = BASTION_HOST_VERDICT_TTL_MS): boolean | null {
    if (!this.lastBastionHostVerdict) return null
    if (Date.now() - this.lastBastionHostVerdict.checkedAt >= ttlMs) {
      this.lastBastionHostVerdict = null
      return null
    }
    return this.lastBastionHostVerdict.onBastionHost
  }

  public isNestedBastionShellActive(): boolean {
    return Boolean(this.config.isBastion && !(this.config.jumpHost || '').trim() && !this.shouldUseNativeBastionSftp())
  }

  private async runQuickBastionHostCheck(): Promise<boolean | null> {
    if (
      this.status !== 'connected' ||
      !this.probeChannel ||
      this.probeChannel.isAtBastionMenu() ||
      this.probeChannel.hasActiveOperation?.() ||
      this.monitorProbePending ||
      this.activeSftpTransfers > 0 ||
      this.interactiveZmodemPending ||
      this.zmodemHandler?.isSessionActive()
    ) {
      return null
    }
    if (!this.probeChannel.isIdleAtPrompt(Date.now(), true)) {
      return null
    }

    this.monitorProbeCount++
    try {
      const output = await this.probeChannel.runCommand(
        '(cat /proc/sys/kernel/hostname 2>/dev/null || hostname 2>/dev/null); echo; (hostname -I 2>/dev/null || true)',
        1500,
        { fast: true }
      )
      const lines = output
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
      const hostname = lines[0] && /^[A-Za-z0-9._-]{1,255}$/.test(lines[0]) ? lines[0] : undefined
      const ips = lines
        .slice(1)
        .join(' ')
        .split(/\s+/)
        .map((value) => value.trim())
        .filter((value) => /^[0-9a-fA-F:.]+$/.test(value))
      if (!hostname && ips.length === 0) {
        return null
      }
      const onBastionHost = this.isMatchingBastionHost(hostname, ips)
      this.lastBastionHostVerdict = { onBastionHost, checkedAt: Date.now() }
      if (!onBastionHost && this.lastHardwareStats?.onBastionHost === true) {
        this.lastHardwareStats = null
      }
      return onBastionHost
    } catch {
      return null
    } finally {
      this.monitorProbeCount = Math.max(0, this.monitorProbeCount - 1)
    }
  }

  public async resolveNestedBastionShellActive(): Promise<boolean> {
    if (!this.config.isBastion || Boolean((this.config.jumpHost || '').trim())) {
      return false
    }
    if (this.status !== 'connected' || !this.probeChannel) {
      return this.isNestedBastionShellActive()
    }
    if (this.probeChannel.isAtBastionMenu()) {
      this.lastBastionHostVerdict = null
      return false
    }

    // If a monitor probe is already running, let it finish so we reuse its verdict.
    const waitDeadline = Date.now() + 2000
    while (this.monitorProbePending && this.status === 'connected' && Date.now() < waitDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 40))
    }

    if (this.probeChannel.isAtBastionMenu()) {
      this.lastBastionHostVerdict = null
      return false
    }
    if (this.probeMode === 'bastion' && this.lastHardwareStats?.onBastionHost === false) {
      return true
    }
    const cachedOnBastion = this.getValidBastionHostVerdict(5000)
    if (cachedOnBastion === false) {
      return true
    }

    // When monitor stats are missing/stale (e.g. just entered target host, monitor
    // paused, or monitor errored) or previously showed bastion shell, trigger a quick
    // host identity probe while respecting active shell/transfer locks.
    const quickOnBastion = await this.runQuickBastionHostCheck()
    if (quickOnBastion !== null) {
      return !quickOnBastion
    }

    // If no stats verdict exists yet (or monitor errored and cleared stats), combine
    // with the live interactive prompt state so newly entered target shells still
    // offer mode selection instead of silently pinning to bastion native SFTP.
    if (
      !this.probeChannel.isAtBastionMenu() &&
      this.probeChannel.isIdleAtPrompt(Date.now(), true) &&
      this.lastHardwareStats?.onBastionHost !== true &&
      this.getValidBastionHostVerdict() !== true
    ) {
      return true
    }

    return this.isNestedBastionShellActive()
  }

  private ensureMainShellZmodemReady(): void {
    if (this.status !== 'connected' || !this.shellStream || !this.shellStream.writable) {
      throw new Error('SSH 连接未就绪或已断开')
    }
    if (this.probeChannel?.isAtBastionMenu()) {
      throw new Error(t('terminal.sftp.bastionMenuHint'))
    }
    if (this.zmodemHandler?.isSessionActive() || this.interactiveZmodemPending) {
      throw new Error(t('terminal.sftp.zmodemBusy'))
    }
  }

  private quoteForActiveDialect(value: string): { posixQuoted: string; dialectQuoted: string; dialect: 'posix' | 'fish' | 'csh' } {
    // Validate control characters regardless of shell dialect before quoting
    const posixQuoted = quoteShellPath(value)
    const dialect = this.probeChannel?.getShellDialect() ?? 'posix'
    const dialectQuoted = dialect === 'fish'
      ? quoteForFish(value)
      : dialect === 'csh'
        ? quoteForCsh(value)
        : posixQuoted
    return { posixQuoted, dialectQuoted, dialect }
  }

  private async runInteractiveZmodemCommand(command: string, queuedLocalPaths?: string[]): Promise<void> {
    this.ensureMainShellZmodemReady()
    this.setInteractiveZmodemPending(true)
    let keepPending = false

    try {
      // Wait for any in-flight monitor probe or probeChannel operation to finish
      // cleanly instead of cancelling it mid-flight and leaking markers/output.
      const monitorDeadline = Date.now() + 5000
      while (this.monitorProbePending || this.probeChannel?.hasActiveOperation?.()) {
        if (this.status !== 'connected' || !this.shellStream || !this.shellStream.writable) {
          throw new Error('SSH 连接未就绪或已断开')
        }
        if (this.probeChannel?.isAtBastionMenu()) {
          throw new Error(t('terminal.sftp.bastionMenuHint'))
        }
        if (this.zmodemHandler?.isSessionActive()) {
          throw new Error(t('terminal.sftp.zmodemBusy'))
        }
        if (Date.now() >= monitorDeadline) {
          throw new Error(t('terminal.sftp.zmodemWaitMonitorTimeout'))
        }
        await new Promise((resolve) => setTimeout(resolve, 40))
      }

      if (this.status !== 'connected' || !this.shellStream || !this.shellStream.writable) {
        throw new Error('SSH 连接未就绪或已断开')
      }
      if (this.probeChannel?.isAtBastionMenu()) {
        throw new Error(t('terminal.sftp.bastionMenuHint'))
      }
      if (this.zmodemHandler?.isSessionActive()) {
        throw new Error(t('terminal.sftp.zmodemBusy'))
      }

      if (this.probeChannel) {
        // If we are already at a recognized prompt with no pending input, allow
        // the short foreground output/input quiet window to settle before giving up.
        const settleDeadline = Date.now() + 800
        while (!this.probeChannel.isIdleAtPrompt(Date.now(), false)) {
          if (!this.probeChannel.isIdleAtPrompt(Date.now(), true) || Date.now() >= settleDeadline) {
            throw new Error(t('terminal.sftp.zmodemTerminalBusy'))
          }
          await new Promise((resolve) => setTimeout(resolve, 40))
          if (this.monitorProbePending || this.probeChannel.hasActiveOperation?.() || this.zmodemHandler?.isSessionActive()) {
            throw new Error(t('terminal.sftp.zmodemTerminalBusy'))
          }
        }
      }

      if (queuedLocalPaths !== undefined) {
        this.zmodemHandler?.setQueuedSendFilePaths(queuedLocalPaths.length > 0 ? queuedLocalPaths : null)
      }

      this.zmodemLaunchAwaitingHandshake = true
      this.zmodemLaunchSawOutput = false
      keepPending = true

      if (this.probeChannel) {
        this.probeChannel.handleUserInput(`${command}\r`)
      } else {
        this.shellStream!.write(`${command}\r`)
      }
    } finally {
      if (!keepPending) {
        this.clearPendingZmodemState()
      }
    }
  }

  public async triggerZmodemDownload(remotePath: string): Promise<void> {
    this.ensureMainShellZmodemReady()
    const { dialectQuoted } = this.quoteForActiveDialect(remotePath)
    await this.runInteractiveZmodemCommand(`sz ${dialectQuoted}`)
  }

  public async triggerZmodemUpload(remoteDir: string, localPaths?: string[]): Promise<void> {
    this.ensureMainShellZmodemReady()
    const targetDir = (remoteDir || '').trim() || '.'
    const { posixQuoted, dialect } = this.quoteForActiveDialect(targetDir)
    const validLocalPaths = (localPaths || []).filter(Boolean)
    const subshellCmd = `cd -- ${posixQuoted} && rz`
    const command = dialect === 'fish'
      ? `sh -c ${quoteForFish(subshellCmd)}`
      : dialect === 'csh'
        ? `sh -c ${quoteForCsh(subshellCmd)}`
        : `(${subshellCmd})`
    await this.runInteractiveZmodemCommand(command, validLocalPaths)
  }

  public async getSftpClient(): Promise<any> {
    if (this.sftpClient) return this.sftpClient
    if (this.sftpPromise) return this.sftpPromise

    if (this.status === 'connecting') {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          cleanup()
          reject(new Error('SSH 正在连接中，等待超时'))
        }, 15000)

        const checkInterval = setInterval(() => {
          if (this.status === 'connected') {
            cleanup()
            resolve()
          } else if (this.status === 'disconnected' || this.status === 'error') {
            cleanup()
            reject(new Error('SSH 连接失败或已断开'))
          }
        }, 150)

        const cleanup = () => {
          clearTimeout(timer)
          clearInterval(checkInterval)
        }
      })
    }

    if (!this.client || this.status !== 'connected') {
      throw new Error('SSH 连接未就绪或已断开')
    }

    // Direct bastion entries terminate the SSH transport on the bastion.
    // While the terminal is still on the bastion menu / shell, use the native
    // SFTP subsystem so the bastion host itself remains browsable (with its
    // normal account permissions). Once the user enters a nested target shell,
    // operations are routed through the active shell so SFTP follows the target.
    if (this.config.isBastion && !(this.config.jumpHost || '').trim()) {
      this.sftpClient = new BastionSftpClient(
        (command, timeoutMs, options) => this.runShellSftpCommand(command, timeoutMs, options),
        () => this.getNativeSftpClient(),
        () => this.shouldUseNativeBastionSftp(),
        () => this.closeNativeSftpClient(),
        (delta) => {
          this.activeSftpTransfers = Math.max(0, this.activeSftpTransfers + delta)
        }
      )
      return this.sftpClient
    }

    return this.getNativeSftpClient()
  }

  private shouldUseNativeBastionSftp(): boolean {
    // A visible bastion menu is always served by the host's native SFTP.
    if (this.probeChannel?.isAtBastionMenu()) return true
    // Monitor's shell probe identifies whether the current foreground shell
    // is the bastion host or a nested target. Only route through the active
    // shell once a probe explicitly confirms we are on a target host.
    if (this.probeMode === 'bastion' && this.lastHardwareStats) {
      return this.lastHardwareStats.onBastionHost !== false
    }
    // Unknown state (no probe verdict yet): conservatively stay on native SFTP
    // so we never inject shell commands into an unrecognized bastion menu.
    const cachedOnBastion = this.getValidBastionHostVerdict()
    if (cachedOnBastion !== null) {
      return cachedOnBastion
    }
    return true
  }

  private getNativeSftpClient(): Promise<any> {
    if (this.nativeSftpClient) return Promise.resolve(this.nativeSftpClient)
    if (this.sftpPromise) return this.sftpPromise
    if (!this.client || this.status !== 'connected') {
      return Promise.reject(new Error('SSH 连接未就绪或已断开'))
    }
    const activeClient = this.client
    let promise: Promise<any>
    promise = new Promise((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        if (this.sftpPromise === promise) this.sftpPromise = null
        reject(new Error('打开 SFTP 通道超时'))
      }, 10000)
      try {
        activeClient.sftp((err: any, sftp: any) => {
          if (settled) {
            try {
              sftp?.end?.()
            } catch {
              // ignore
            }
            return
          }
          settled = true
          clearTimeout(timer)
          if (err || activeClient !== this.client || this.status !== 'connected') {
            if (sftp) {
              try {
                sftp.end?.()
              } catch {
                // ignore
              }
            }
            if (err) console.error(`[Terminal/SSH] Failed to open SFTP channel:`, err)
            if (this.sftpPromise === promise) this.sftpPromise = null
            return reject(err || new Error('SSH 连接未就绪或已断开'))
          }
          this.nativeSftpClient = sftp
          sftp.on('close', () => {
            console.log('[Terminal/SSH] SFTP channel closed')
            if (this.nativeSftpClient === sftp) this.nativeSftpClient = null
            if (this.sftpPromise === promise) this.sftpPromise = null
          })
          sftp.on('error', (sftpErr: any) => {
            console.error('[Terminal/SSH] SFTP channel error:', sftpErr)
            if (this.nativeSftpClient === sftp) this.nativeSftpClient = null
            if (this.sftpPromise === promise) this.sftpPromise = null
          })
          resolve(sftp)
        })
      } catch (syncErr) {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          if (this.sftpPromise === promise) this.sftpPromise = null
          reject(syncErr)
        }
      }
    })
    this.sftpPromise = promise
    return promise
  }

  private closeNativeSftpClient(): void {
    if (this.nativeSftpClient) {
      try {
        this.nativeSftpClient.end()
      } catch {
        // ignore
      }
      this.nativeSftpClient = null
    }
    this.sftpPromise = null
  }

  public cleanup(): void {
    if (this.zmodemHandler) {
      this.zmodemHandler.abort({ silent: true, sendCancelSequence: false, skipDrain: true })
      this.zmodemHandler = null
    }
    if (this.probe) {
      this.probe.stop()
      this.probe = null
    }
    if (this.sftpClient) {
      try {
        this.sftpClient.end()
      } catch {
        // ignore
      }
      this.sftpClient = null
    }
    this.clearPendingZmodemState()
    this.zmodemWasActive = false
    this.lastBastionHostVerdict = null
    this.closeNativeSftpClient()
    if (this.probeChannel) {
      this.probeChannel.dispose()
      this.probeChannel = null
    }
    this.bastionIdentity = null
    this.lastHardwareStats = null
    this.lastBastionHostVerdict = null
    this.monitorProbeCount = 0
    this.activeSftpTransfers = 0
    this.clearPendingZmodemState()
    if (this.shellStream) {
      this.shellStream.removeAllListeners()
      try {
        this.shellStream.end()
      } catch {
        // ignore
      }
      this.shellStream = null
    }
    if (this.client) {
      this.client.removeAllListeners()
      try {
        this.client.end()
        this.client.destroy()
      } catch {
        // ignore
      }
    }
    this.cleanupJump()
    // Release all in-memory sensitive credentials once the session is cleaned up.
    this.has2fa = this.has2fa || Boolean(this.config.totpSecret)
    this.config = stripSensitiveServerFields(this.config)
  }
}
