import fs from 'fs/promises'
import path from 'path'
import { Consts, Kdbx, KdbxCredentials, ProtectedValue } from 'kdbxweb'
import type { KdbxEntry, KdbxGroup } from 'kdbxweb'
import { isKdbxPasswordValid } from '../../shared/kdbxPassword'

export const KDBXE_EXTENSION = '.kdbxe'
export const MAX_KDBXE_IMPORT_BYTES = 50 * 1024 * 1024
export const MAX_KDBXE_IMPORT_ENTRIES = 5000
export const KDBX_PASSWORD_ERROR =
  '密码必须为 8-16 位，且同时包含大写字母、小写字母、数字和特殊符号（支持：!@#$%^&*()_+-=[]{}|;:,.<>?~）'

export const asArrayBuffer = (buffer: Buffer): ArrayBuffer =>
  buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer

export const allKdbxEntries = (groups: KdbxGroup[]): KdbxEntry[] =>
  groups.flatMap((group) => [...group.entries, ...allKdbxEntries(group.groups)])

const KDBX_MEMORY_STREAM_KEY = 'MarkSuite::MarkShare::KdbxMemoryStream::v1'

const buildKdbxeBuffer = async (
  entries: KdbxEntry[],
  secret: string,
  copyEntryFn: (source: KdbxEntry, targetVault: Kdbx, targetGroup: KdbxGroup) => Promise<void>
): Promise<Buffer> => {
  if (!entries || entries.length === 0) {
    throw new Error('请选择至少一个非回收站密钥条目')
  }
  const credentials = new KdbxCredentials(ProtectedValue.fromString(secret))
  await credentials.ready
  const exportedVault = Kdbx.create(credentials, 'MarkNotePro 导出')
  exportedVault.setKdf(Consts.KdfId.Aes)
  const rootGroup = exportedVault.getDefaultGroup()
  for (const entry of entries) {
    await copyEntryFn(entry, exportedVault, rootGroup)
  }
  return Buffer.from(await exportedVault.save())
}

const parseKdbxeBuffer = async (
  rawBuffer: Buffer,
  secret: string,
  badCredentialMessage: string
): Promise<{ vault: Kdbx; entries: KdbxEntry[] }> => {
  if (!Buffer.isBuffer(rawBuffer) || rawBuffer.length === 0) {
    throw new Error('密钥数据流为空或已失效')
  }
  if (rawBuffer.length > MAX_KDBXE_IMPORT_BYTES) {
    throw new Error('密钥数据包超过 50 MB 大小限制')
  }

  let importedVault: Kdbx
  try {
    const credentials = new KdbxCredentials(ProtectedValue.fromString(secret))
    await credentials.ready
    importedVault = await Kdbx.load(asArrayBuffer(rawBuffer), credentials)
  } catch {
    throw new Error(badCredentialMessage)
  }

  const entries = allKdbxEntries(importedVault.groups)
  if (entries.length === 0) {
    throw new Error('密钥数据包没有可导入的条目')
  }
  if (entries.length > MAX_KDBXE_IMPORT_ENTRIES) {
    throw new Error(`单次最多导入 ${MAX_KDBXE_IMPORT_ENTRIES} 条密钥条目`)
  }

  return { vault: importedVault, entries }
}

export const createEncryptedKdbxeBuffer = async (
  entries: KdbxEntry[],
  extractionCode: string,
  copyEntryFn: (source: KdbxEntry, targetVault: Kdbx, targetGroup: KdbxGroup) => Promise<void>
): Promise<Buffer> => {
  if (!isKdbxPasswordValid(extractionCode)) {
    throw new Error(KDBX_PASSWORD_ERROR)
  }
  return buildKdbxeBuffer(entries, extractionCode, copyEntryFn)
}

export const loadEncryptedKdbxeBuffer = async (
  rawBuffer: Buffer,
  extractionCode: string
): Promise<{ vault: Kdbx; entries: KdbxEntry[] }> => {
  if (!extractionCode || !extractionCode.trim()) {
    throw new Error('请输入提取码')
  }
  if (!isKdbxPasswordValid(extractionCode)) {
    throw new Error(KDBX_PASSWORD_ERROR)
  }
  return parseKdbxeBuffer(rawBuffer, extractionCode, '提取码错误或密钥数据已损坏')
}

export const createKdbxMemoryStreamBuffer = async (
  entries: KdbxEntry[],
  copyEntryFn: (source: KdbxEntry, targetVault: Kdbx, targetGroup: KdbxGroup) => Promise<void>
): Promise<Buffer> => {
  return buildKdbxeBuffer(entries, KDBX_MEMORY_STREAM_KEY, copyEntryFn)
}

export const loadKdbxMemoryStreamBuffer = async (
  rawBuffer: Buffer
): Promise<{ vault: Kdbx; entries: KdbxEntry[] }> => {
  return parseKdbxeBuffer(rawBuffer, KDBX_MEMORY_STREAM_KEY, '密钥数据流已损坏或格式不支持')
}

export const loadEncryptedKdbxeVault = async (
  importFilePath: string,
  extractionCode: string
): Promise<{ vault: Kdbx; entries: KdbxEntry[] }> => {
  if (!importFilePath || path.extname(importFilePath).toLowerCase() !== KDBXE_EXTENSION) {
    throw new Error('请选择 .kdbxe 密钥导出文件')
  }
  if (!extractionCode || !extractionCode.trim()) {
    throw new Error('请输入提取码')
  }
  if (!isKdbxPasswordValid(extractionCode)) {
    throw new Error(KDBX_PASSWORD_ERROR)
  }

  let stat: Awaited<ReturnType<typeof fs.stat>>
  try {
    stat = await fs.stat(importFilePath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') {
      throw new Error('密钥导出文件不存在')
    }
    throw new Error(`无法读取密钥导出文件：${err instanceof Error ? err.message : String(err)}`)
  }
  if (!stat.isFile()) {
    throw new Error('所选路径不是有效的文件')
  }
  if (stat.size > MAX_KDBXE_IMPORT_BYTES) {
    throw new Error('密钥导出文件超过 50 MB 大小限制')
  }

  let rawBuffer: Buffer
  try {
    rawBuffer = await fs.readFile(importFilePath)
  } catch (err) {
    throw new Error(`读取密钥导出文件失败：${err instanceof Error ? err.message : String(err)}`)
  }

  return loadEncryptedKdbxeBuffer(rawBuffer, extractionCode)
}
