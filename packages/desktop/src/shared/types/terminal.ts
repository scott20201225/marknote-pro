export type TerminalProtocolType = 'ssh' | 'telnet' | 'serial' | 'rawSocket'
export type TerminalConnectionType = TerminalProtocolType

export interface ITerminalConnectionConfig {
  id: string
  name: string
  type: TerminalProtocolType
  host?: string
  port?: number
  username?: string
  authType?: 'password' | 'privateKey' | 'agent' | 'interactive'
  password?: string
  privateKey?: string
  passphrase?: string
  totpSecret?: string
  jumpHost?: string
  jumpPort?: number
  jumpUsername?: string
  jumpPassword?: string
  jumpAuthType?: 'password' | 'privateKey' | 'interactive'
  jumpPrivateKey?: string
  jumpPassphrase?: string
  jumpTotpSecret?: string
  isBastion?: boolean
  keepaliveInterval?: number
  readyTimeout?: number
  serialPort?: string
  portPath?: string
  baudRate?: number
  dataBits?: number
  stopBits?: number
  parity?: 'none' | 'even' | 'odd' | 'mark' | 'space'
  socketProtocol?: 'tcp' | 'udp'
  group?: string
  groupName?: string
  kdbxFilePath?: string
  kdbxEntryId?: string
}

export const SENSITIVE_SERVER_FIELDS = [
  'password',
  'privateKey',
  'passphrase',
  'totpSecret',
  'jumpPassword',
  'jumpPrivateKey',
  'jumpPassphrase',
  'jumpTotpSecret'
] as const

export function hasSensitiveServerFields(config: unknown): boolean {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return false
  for (const key of SENSITIVE_SERVER_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(config, key)) return true
  }
  return false
}

export function stripSensitiveServerFields<T extends Record<string, any>>(config: T): T {
  const clone = { ...config }
  for (const key of SENSITIVE_SERVER_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(clone, key)) {
      delete clone[key]
    }
  }
  return clone
}

export type TerminalSessionStatus = 'connecting' | 'connected' | 'disconnected' | 'error'
export type HardwareStatsStatus = 'collecting' | 'ready' | 'waiting' | 'bastion' | 'unsupported' | 'error'
export type HardwareProbeMode = 'default' | 'bastion'

export interface ITerminalSessionInfo {
  id: string
  title: string
  type: TerminalProtocolType
  name?: string
  status: TerminalSessionStatus
  has2fa?: boolean
  error?: string
  host?: string
  port?: number
  username?: string
  connectedAt?: number
  kdbxEntryId?: string
  config: ITerminalConnectionConfig
}

export interface IDiskUsage {
  filesystem: string
  mount: string
  total: number
  used: number
  available: number
  percent: number
}

export interface IHardwareStats {
  hostname?: string
  cpuCores?: number
  cpuUsage: number
  cpuPercent?: number
  memoryPercent: number
  memPercent?: number
  memoryUsed: number
  memUsedBytes?: number
  memoryTotal: number
  memTotalBytes?: number
  memUsedFormatted?: string
  memTotalFormatted?: string
  swapTotal?: number
  swapUsed?: number
  swapPercent?: number
  processCount?: number
  loggedInUsers?: number
  ipAddresses?: string[]
  osName?: string
  kernelVersion?: string
  onBastionHost?: boolean
  loadAvg: [number, number, number]
  networkRx: number
  networkTx: number
  rxSpeedBytes?: number
  txSpeedBytes?: number
  rxSpeedFormatted?: string
  txSpeedFormatted?: string
  diskUsage?: IDiskUsage[]
  uptime?: string
  uptimeSeconds?: number
}

export interface ISftpItem {
  name: string
  path: string
  isDirectory: boolean
  isSymlink: boolean
  size: number
  sizeFormatted: string
  modifyTime: number
  permissions: string
}

export type ISftpFileItem = ISftpItem

export interface ISftpTransferProgress {
  id: string
  type: 'upload' | 'download'
  localPath: string
  remotePath: string
  name: string
  fileName?: string
  totalBytes: number
  transferredBytes: number
  percent: number
  speedFormatted: string
  status: 'pending' | 'transferring' | 'completed' | 'error'
  error?: string
}

export interface ITerminal2faPrompt {
  sessionId: string
  promptId: string
  prompt: string
  instruction?: string
}

export type HostKeyStatus = 'match' | 'unknown' | 'mismatch'
export type HostKeyAction = 'trust' | 'once' | 'reject'

export interface ITerminalHostKeyPrompt {
  sessionId: string
  promptId: string
  host: string
  port: number
  keyType: string
  fingerprint: string
  previousFingerprint?: string
  status: Exclude<HostKeyStatus, 'match'>
  isJumpHost?: boolean
}
