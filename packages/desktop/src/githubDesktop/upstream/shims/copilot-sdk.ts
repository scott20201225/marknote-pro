export interface ModelCapabilitiesSupports {
  vision?: boolean
  reasoningEffort?: boolean
  adaptive_thinking?: unknown
}

export interface ModelCapabilitiesLimits {
  max_prompt_tokens?: number
  max_context_window_tokens?: number
  vision?: unknown
}

export interface ModelCapabilities {
  supports?: ModelCapabilitiesSupports
  limits?: ModelCapabilitiesLimits
}

export interface ModelPolicy {
  state?: string
  terms?: string
}

export interface ModelBillingTokenPrices {
  inputPrice?: number
  outputPrice?: number
  cachePrice?: number
  cacheReadPrice?: number
  cacheWritePrice?: number
}

export interface ModelBilling {
  multiplier?: number
  tokenPrices?: ModelBillingTokenPrices
  discountPercent?: number
  promo?: unknown
}

export interface Model {
  id: string
  name: string
  capabilities: ModelCapabilities
  policy?: ModelPolicy
  billing?: ModelBilling
  supportedReasoningEfforts?: string[]
  defaultReasoningEffort?: string
  modelPickerCategory?: unknown
  modelPickerPriceCategory?: unknown
}

export interface AccountQuotaSnapshot {
  isUnlimitedEntitlement: boolean
  entitlementRequests: number
  usedRequests: number
  usageAllowedWithExhaustedQuota: boolean
  remainingPercentage: number
  resetDate?: string
}

export interface SessionFsFileInfo {
  isFile: boolean
  isDirectory: boolean
  size: number
  mtimeMs?: number
  birthtimeMs?: number
}

export interface SessionFsConfig {
  initialCwd: string
  sessionStatePath: string
  conventions: 'posix' | 'windows'
}

export interface SessionFsProvider {
  readFile(path: string): Promise<string>
  writeFile(path: string, content: string, mode?: number): Promise<void>
  appendFile(path: string, content: string, mode?: number): Promise<void>
  exists(path: string): Promise<boolean>
  stat(path: string): Promise<SessionFsFileInfo>
  mkdir(path: string, recursive: boolean, mode?: number): Promise<void>
  readdir(path: string): Promise<string[]>
  readdirWithTypes(path: string): Promise<Array<{ name: string; type: 'file' | 'directory' }>>
  rm(path: string, recursive: boolean, force: boolean): Promise<void>
  rename(src: string, dest: string): Promise<void>
}

export interface SessionConfig {
  model?: string
  reasoningEffort?: string
  systemMessage?: unknown
  provider?: {
    type?: 'openai' | 'azure' | 'anthropic'
    baseUrl: string
    apiKey?: string
    bearerToken?: string
    wireApi?: 'completions' | 'responses'
    azure?: { apiVersion?: string }
  }
  onPermissionRequest?: unknown
  workingDirectory?: string
  availableTools?: string[]
  infiniteSessions?: { enabled?: boolean }
}

export interface MessageOptions {
  prompt: string
  attachments?: unknown[]
}

export interface AssistantMessageEvent {
  data?: {
    content?: string
  }
}

export type SessionEvent = { type: string; data?: any }

export class CopilotSession {
  async sendAndWait(_options: MessageOptions, _timeout?: number): Promise<AssistantMessageEvent | undefined> {
    throw new Error('Copilot SDK is disabled in this build')
  }
  on(_handler: (event: SessionEvent) => void): () => void {
    return () => {}
  }
  async disconnect(): Promise<void> {}
  async destroy(): Promise<void> {}
}

export class RuntimeConnection {
  static forStdio(_opts: { path: string; args?: string[] }): RuntimeConnection {
    return new RuntimeConnection()
  }
}

export class CopilotClient {
  constructor(_opts?: any) {}
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async createSession(_config?: SessionConfig): Promise<CopilotSession> {
    throw new Error('Copilot SDK is disabled in this build')
  }
  async listModels(): Promise<Model[]> {
    return []
  }
  rpc = {
    account: {
      getQuota: async (): Promise<{ quotaSnapshots: Record<string, AccountQuotaSnapshot> }> => ({
        quotaSnapshots: {},
      }),
    },
  }
}

export const approveAll = () => ({ kind: 'approved' })

export default { CopilotClient, CopilotSession, RuntimeConnection, approveAll }
