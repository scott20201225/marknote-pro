export type MarkShareAppType = 'marknotepro' | 'marktextpro'

export type MarkShareOsType = 'darwin' | 'win32' | 'linux' | 'harmonyos'

export type MarkShareSessionState =
  | 'pending'
  | 'transferring'
  | 'completed'
  | 'rejected'
  | 'expired'
  | 'cancelled'
  | 'stopped'
  | 'failed'

export interface MarkShareDevice {
  /** Canonical unique key: `${deviceId}:${appType}` */
  peerKey: string
  /** Hardware-derived persistent machine identifier */
  deviceId: string
  /** Effective display name (custom alias if set, otherwise OS hostname) */
  deviceName: string
  /** Optional custom alias set on peer */
  deviceAlias?: string
  /** Raw OS hostname */
  hostname?: string
  /** Operating system platform */
  osType: MarkShareOsType
  /** Which application is running MarkShare */
  appType: MarkShareAppType
  /** Reachable LAN IPv4 address */
  hostIp: string
  /** P2P MarkShare HTTP/SSE transfer port */
  port: number
  /** Whether this peer runs on the same physical host (different appType) */
  isSameHost?: boolean
  /** Last heartbeat timestamp in ms */
  lastSeen: number
}

export interface MarkShareManifestItem {
  fileId: string
  /** POSIX-style relative path under root/saveDir */
  relativePath: string
  name: string
  size: number
  isDirectory: boolean
  sha256?: string
}

export interface MarkShareOffer {
  offerId: string
  direction: 'send' | 'receive'
  peerDevice: MarkShareDevice
  /** 6-digit SAS code (populated for sender; omitted on incoming offers so receiver must enter it). */
  sasCode?: string
  /** Whether receiver must enter the sender's transfer password before downloading. */
  requirePassword?: boolean
  /** Populated ONLY on sender's UI offer; never sent to or shown on receiver UI. */
  sharePassword?: string
  /** Confirmation timeout window in ms (60000 when open, 120000 when password-protected). */
  confirmTtlMs?: number
  payloadKind?: 'files' | 'kdbx-stream'
  rootLabel: string
  rootType: 'file' | 'folder' | 'mixed'
  items: MarkShareManifestItem[]
  totalFiles: number
  totalBytes: number
  state: MarkShareSessionState
  createdAt: number
  /** Only enforced while state === 'pending' (60s); 0 once accepted */
  expiresAt: number
  transferredBytes: number
  transferredFiles: number
  currentFileName?: string
  saveDir?: string
  savedRootPath?: string
  savedPaths?: string[]
  sourcePaths?: string[]
  errorMessage?: string
}

export interface MarkShareHistoryRecord {
  id: string
  direction: 'send' | 'receive'
  peerDeviceId: string
  peerDeviceName: string
  peerOsType: MarkShareOsType
  peerAppType: MarkShareAppType
  peerHostIp: string
  rootLabel: string
  rootType: 'file' | 'folder' | 'mixed'
  payloadKind?: 'files' | 'kdbx-stream'
  totalFiles: number
  totalBytes: number
  state: Exclude<MarkShareSessionState, 'pending' | 'transferring'>
  createdAt: number
  finishedAt: number
  saveDir?: string
  savedRootPath?: string
  savedPaths?: string[]
  sourcePaths?: string[]
  errorMessage?: string
}

export interface MarkShareConfigState {
  enabled: boolean
  autoStart: boolean
  passwordProtected: boolean
  defaultSaveDir: string
  deviceId: string
  peerKey: string
  deviceName: string
  deviceAlias: string
  hostname: string
  osType: MarkShareOsType
  appType: MarkShareAppType
  port: number
  localIps: string[]
}

export interface MarkShareSendRequest {
  targetPeerKey?: string
  targetPeerKeys?: string[]
  paths: string[]
}

export interface MarkShareBatchSendResult {
  offers: MarkShareOffer[]
  failed: Array<{ peerKey: string; error: string }>
  sharePassword?: string
}

export type MarkShareConflictStrategy = 'rename' | 'skip' | 'overwrite'
export type MarkSharePathMode = 'preserve' | 'flatten'

export interface MarkShareAcceptRequest {
  offerId: string
  sasCode?: string
  sharePassword?: string
  saveDir?: string
  setAsDefaultSaveDir?: boolean
  workspaceRoot?: string
  pathMode?: MarkSharePathMode
  conflictStrategy?: MarkShareConflictStrategy
  customFileName?: string
}

export interface MarkShareConflictPreviewRequest {
  offerId: string
  saveDir?: string
  workspaceRoot?: string
  pathMode?: MarkSharePathMode
  customFileName?: string
}

export interface MarkShareConflictPreview {
  targetDir: string
  totalFiles: number
  conflictCount: number
  conflictSamples: string[]
}
