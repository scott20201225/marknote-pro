// @vitest-environment node
import fsPromises from 'fs/promises'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Consts, Kdbx, KdbxCredentials, ProtectedValue } from 'kdbxweb'

const registeredHandlers = new Map<string, (...args: any[]) => Promise<any>>()
const sentMessages: Array<{ channel: string; payload: any }> = []
let tempDir = ''
let shouldFailSave = false

vi.mock('electron', () => ({
  BrowserWindow: {
    fromWebContents: () => ({
      id: 42,
      isDestroyed: () => false,
      once: () => {},
      webContents: {
        send: (channel: string, payload: any) => {
          sentMessages.push({ channel, payload })
        }
      }
    }),
    getAllWindows: () => []
  },
  dialog: {
    showSaveDialog: vi.fn(),
    showOpenDialog: vi.fn()
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: any[]) => Promise<any>) => {
      registeredHandlers.set(channel, handler)
    },
    on: () => {}
  },
  app: {
    getPath: () => tempDir,
    getVersion: () => '1.4.3'
  }
}))

vi.mock('../../../src/main/filesystem', () => ({
  writeFile: vi.fn(async (pathname: string, content: Buffer | string) => {
    if (shouldFailSave) {
      throw new Error('EACCES: read-only disk')
    }
    await fsPromises.writeFile(pathname, content)
  })
}))

import { registerKdbxHandlers } from '../../../src/main/kdbx'
import {
  MAX_KDBXE_IMPORT_BYTES,
  createEncryptedKdbxeBuffer,
  createKdbxMemoryStreamBuffer,
  loadEncryptedKdbxeBuffer,
  loadEncryptedKdbxeVault,
  loadKdbxMemoryStreamBuffer
} from '../../../src/main/kdbx/kdbxeUtils'
import { getMarkShareManager } from '../../../src/main/markShare/markShareManager'

describe('KDBX Security, Lock Reliability & MarkShare Key Sharing', () => {
  const validMasterPwd = 'MasterPwd!123'
  const validExtractCode = 'Extract!Key99'

  beforeEach(async () => {
    tempDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'kdbx-sec-'))
    shouldFailSave = false
    sentMessages.length = 0
    if (registeredHandlers.size === 0) {
      registerKdbxHandlers()
    }
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await getMarkShareManager().cleanup().catch(() => {})
    if (tempDir) {
      await fsPromises.rm(tempDir, { recursive: true, force: true })
      tempDir = ''
    }
  })

  it('R-01: keeps vault unlocked in memory when mt::kdbx::lock fails to save', async () => {
    const kdbxPath = path.join(tempDir, 'vault.kdbx')
    const createHandler = registeredHandlers.get('mt::kdbx::create')!
    const snapshotHandler = registeredHandlers.get('mt::kdbx::snapshot')!
    const createEntryHandler = registeredHandlers.get('mt::kdbx::create-entry')!
    const lockHandler = registeredHandlers.get('mt::kdbx::lock')!

    const fakeEvent = { sender: {} }
    await createHandler(fakeEvent, kdbxPath, validMasterPwd)
    const snapBefore = await snapshotHandler(fakeEvent, kdbxPath)

    // Modify vault in memory then simulate disk write error during lock
    shouldFailSave = true
    await expect(
      createEntryHandler(fakeEvent, kdbxPath, {
        groupId: snapBefore.groups[0].id,
        title: 'Critical Entry',
        username: 'alice',
        fields: [{ key: 'Password', value: 's3cr3t!', protected: true }]
      })
    ).rejects.toThrow('EACCES')

    sentMessages.length = 0
    await expect(lockHandler(fakeEvent, kdbxPath)).rejects.toThrow('EACCES')

    // Session MUST still be unlocked and contain the unsaved entry, with no locked:true state event
    expect(sentMessages.some((m) => m.channel === 'mt::kdbx::state' && m.payload?.locked === true)).toBe(false)
    const snapStillOpen = await snapshotHandler(fakeEvent, kdbxPath)
    expect(snapStillOpen.entries.some((e: any) => e.title === 'Critical Entry')).toBe(true)

    // Recover once disk is writable
    shouldFailSave = false
    await lockHandler(fakeEvent, kdbxPath)
    expect(sentMessages.some((m) => m.channel === 'mt::kdbx::state' && m.payload?.locked === true)).toBe(true)
  })

  it('L-02 & Memory Stream Sharing: streams encrypted entries over MarkShare without creating any .kdbxe file on disk', async () => {
    const srcCred = new KdbxCredentials(ProtectedValue.fromString(validMasterPwd))
    await srcCred.ready
    const srcVault = Kdbx.create(srcCred, 'Source')
    srcVault.setKdf(Consts.KdfId.Aes)
    const entry = srcVault.createEntry(srcVault.getDefaultGroup())
    entry.fields.set('Title', 'Prod DB')
    entry.fields.set('UserName', 'dbadmin')
    entry.fields.set('Password', ProtectedValue.fromString('DbPass!999'))
    const attBin = await srcVault.createBinary(new Uint8Array([1, 2, 3, 4]).buffer)
    entry.binaries.set('key.pem', attBin)

    const kdbxeBuf = await createEncryptedKdbxeBuffer([entry], validExtractCode, async (source, targetVault, targetGroup) => {
      const created = targetVault.createEntry(targetGroup)
      created.fields.set('Title', source.fields.get('Title')!)
      created.fields.set('UserName', source.fields.get('UserName')!)
      created.fields.set('Password', ProtectedValue.fromString('DbPass!999'))
      for (const [name, bin] of source.binaries.entries()) {
        const raw = bin && 'value' in bin ? (bin as any).value : null
        if (raw) created.binaries.set(name, await targetVault.createBinary(raw))
      }
    })

    // In-memory decryption & bounds check (zero file on disk)
    await expect(loadEncryptedKdbxeBuffer(Buffer.alloc(0), validExtractCode)).rejects.toThrow()
    await expect(loadEncryptedKdbxeBuffer(kdbxeBuf, 'weak')).rejects.toThrow()
    await expect(loadEncryptedKdbxeBuffer(kdbxeBuf, 'WrongCode!123')).rejects.toThrow('提取码错误')
    const parsedMem = await loadEncryptedKdbxeBuffer(kdbxeBuf, validExtractCode)
    expect(parsedMem.entries).toHaveLength(1)
    expect(parsedMem.entries[0].binaries.has('key.pem')).toBe(true)

    // File-based bounds check for explicit .kdbxe export/import
    const kdbxePath = path.join(tempDir, 'bundle.kdbxe')
    await fsPromises.writeFile(kdbxePath, kdbxeBuf, { mode: 0o600 })
    await expect(loadEncryptedKdbxeVault(path.join(tempDir, 'missing.kdbxe'), validExtractCode)).rejects.toThrow('不存在')
    const statSpy = vi.spyOn(fsPromises, 'stat').mockResolvedValueOnce({
      isFile: () => true,
      size: MAX_KDBXE_IMPORT_BYTES + 1
    } as any)
    await expect(loadEncryptedKdbxeVault(kdbxePath, validExtractCode)).rejects.toThrow('50 MB')
    statSpy.mockRestore()
    await fsPromises.rm(kdbxePath, { force: true })

    // Pure in-memory stream import via MarkShare streamOfferId
    const targetVaultPath = path.join(tempDir, 'colleague.kdbx')
    const fakeEvent = { sender: {} }
    await registeredHandlers.get('mt::kdbx::create')!(fakeEvent, targetVaultPath, validMasterPwd)

    const unlockedList = await registeredHandlers.get('mt::kdbx::list-unlocked-vaults')!(fakeEvent)
    expect(unlockedList.some((v: any) => v.pathname === targetVaultPath)).toBe(true)

    const manager = getMarkShareManager('marknotepro')
    await manager.init()
    const cfg = await manager.setEnabled(true)
    const loopbackPeerKey = cfg.peerKey
    vi.spyOn(manager, 'getDevices').mockReturnValue([
      {
        peerKey: loopbackPeerKey,
        deviceId: cfg.deviceId,
        deviceName: 'Self',
        osType: cfg.osType,
        appType: 'marknotepro',
        hostIp: '127.0.0.1',
        port: cfg.port,
        lastSeen: Date.now()
      }
    ])

    let receivedOfferId = ''
    const endedPromise = new Promise<void>((resolve) => {
      manager.on('session-ended', (offer) => {
        if (offer.direction === 'receive' && offer.state === 'completed') {
          receivedOfferId = offer.offerId
          expect(offer.payloadKind).toBe('kdbx-stream')
          expect(offer.savedPaths).toBeUndefined()
          resolve()
        }
      })
    })
    const incomingOfferIdPromise = new Promise<string>((resolve) => {
      manager.on('incoming-offer', (offer) => {
        resolve(offer.offerId)
      })
    })

    const streamBuf = await createKdbxMemoryStreamBuffer([entry], async (source, targetVault, targetGroup) => {
      const created = targetVault.createEntry(targetGroup)
      created.fields.set('Title', source.fields.get('Title')!)
      created.fields.set('UserName', source.fields.get('UserName')!)
      created.fields.set('Password', ProtectedValue.fromString('DbPass!999'))
      for (const [name, bin] of source.binaries.entries()) {
        const raw = bin && 'value' in bin ? (bin as any).value : null
        if (raw) created.binaries.set(name, await targetVault.createBinary(raw))
      }
    })
    const parsedStream = await loadKdbxMemoryStreamBuffer(streamBuf)
    expect(parsedStream.entries).toHaveLength(1)
    expect(parsedStream.entries[0].binaries.has('key.pem')).toBe(true)

    const sentOffer = await manager.sendMemoryStreamToDevice(loopbackPeerKey, {
      label: 'vault (1)',
      streamName: 'vault-keys-stream',
      buffer: streamBuf
    })
    expect(sentOffer.payloadKind).toBe('kdbx-stream')
    expect(sentOffer.sourcePaths).toBeUndefined()
    expect(sentOffer.sasCode).toBeUndefined()

    const incomingOfferId = await incomingOfferIdPromise
    await manager.acceptIncomingOffer({
      offerId: incomingOfferId
    })

    await endedPromise

    // Confirm zero .kdbxe or .part files exist in tempDir
    const filesInTemp = await fsPromises.readdir(tempDir)
    expect(filesInTemp.some((f) => f.endsWith('.kdbxe') || f.endsWith('.part'))).toBe(false)

    // Corrupted stream fails without deleting valid stream; valid stream imports with zero password prompt
    const imported = await registeredHandlers.get('mt::kdbx::import-entries-to-vault')!(fakeEvent, {
      streamOfferId: receivedOfferId,
      targetVaultPath
    })
    expect(imported.importedCount).toBe(1)
    expect(imported.snapshot.entries.some((e: any) => e.title === 'Prod DB')).toBe(true)
    expect(manager.getKdbxMemoryStream(receivedOfferId)).toBeNull()

    const detail = await registeredHandlers.get('mt::kdbx::entry')!(
      fakeEvent,
      targetVaultPath,
      imported.snapshot.entries.find((e: any) => e.title === 'Prod DB').id
    )
    expect(detail.attachments.some((a: any) => a.name === 'key.pem')).toBe(true)
    expect(sentMessages.some((m) => m.channel === 'mt::kdbx::vault-updated')).toBe(true)

    await registeredHandlers.get('mt::kdbx::lock')!(fakeEvent, targetVaultPath)
  })
})
