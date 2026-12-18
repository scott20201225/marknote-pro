// @vitest-environment node
import fsPromises from 'fs/promises'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Consts, Kdbx, KdbxCredentials, ProtectedValue } from 'kdbxweb'
import { dialog } from 'electron'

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

    const expectedKdbxesDir = path.join(tempDir, 'GROUP_Dump', 'AREA_Kdbxes')
    let savedKdbxePath = ''
    const endedPromise = new Promise<void>((resolve) => {
      manager.on('session-ended', (offer) => {
        if (offer.direction === 'receive' && offer.state === 'completed') {
          expect(offer.payloadKind).toBe('kdbx-stream')
          expect(offer.saveDir).toBe(expectedKdbxesDir)
          expect(offer.savedPaths).toHaveLength(1)
          savedKdbxePath = offer.savedPaths![0]!
          resolve()
        }
      })
    })
    const incomingOfferIdPromise = new Promise<string>((resolve) => {
      manager.on('incoming-offer', (offer) => {
        resolve(offer.offerId)
      })
    })

    // Sender encrypts via extraction code strictly in memory — zero .kdbxe file created on sender
    const srcVaultPath = path.join(tempDir, 'source.kdbx')
    await registeredHandlers.get('mt::kdbx::create')!(fakeEvent, srcVaultPath, validMasterPwd)
    const srcCreatedEntry = await registeredHandlers.get('mt::kdbx::create-entry')!(fakeEvent, srcVaultPath, {
      groupId: (await registeredHandlers.get('mt::kdbx::snapshot')!(fakeEvent, srcVaultPath)).groups[0].id,
      title: 'Prod/DB:test?',
      username: 'dbadmin',
      fields: [{ key: 'Password', value: 'DbPass!999', protected: true }],
      attachments: {
        add: [{ name: 'key.pem', data: new Uint8Array([1, 2, 3, 4]).buffer }],
        remove: []
      }
    })
    const srcEntryId = srcCreatedEntry.id

    const sentOffers = await registeredHandlers.get('mt::kdbx::share-entries-via-markshare')!(fakeEvent, {
      pathname: srcVaultPath,
      entryIds: [srcEntryId],
      extractionCode: validExtractCode,
      peerKeys: [loopbackPeerKey]
    })
    const sentOffer = sentOffers[0]!
    expect(sentOffer.payloadKind).toBe('kdbx-stream')
    expect(sentOffer.rootLabel).toBe('Prod/DB:test?')
    expect(sentOffer.items[0]?.name).toBe('Prod_DB_test_.kdbxe')
    expect(sentOffer.sourcePaths).toBeUndefined()
    expect(sentOffer.sasCode).toBeUndefined()
    expect(sentOffer.requirePassword).toBe(true)
    expect(sentOffer.sharePassword).toBe(validExtractCode)

    // Confirm sender created ZERO .kdbxe or .part files in tempDir before receiver accepts
    const filesBeforeAccept = await fsPromises.readdir(tempDir)
    expect(filesBeforeAccept.some((f) => f.endsWith('.kdbxe') || f.endsWith('.part'))).toBe(false)

    // Pre-create same-name file inside expectedKdbxesDir so duplicate conflict resolution can be verified
    await fsPromises.mkdir(expectedKdbxesDir, { recursive: true })
    await fsPromises.writeFile(path.join(expectedKdbxesDir, 'Prod_DB_test_.kdbxe'), Buffer.from('existing'))

    // Conflict preview detects collision with default sanitized name, and clears when receiver customizes filename
    const incomingOfferId = await incomingOfferIdPromise
    const conflictDefault = manager.previewIncomingConflicts(incomingOfferId, expectedKdbxesDir, tempDir, 'preserve')
    expect(conflictDefault.conflictCount).toBe(1)
    const conflictCustom = manager.previewIncomingConflicts(
      incomingOfferId,
      expectedKdbxesDir,
      tempDir,
      'preserve',
      'Custom:Key/Name?'
    )
    expect(conflictCustom.conflictCount).toBe(0)

    // Accepting with default sanitized name + rename conflict strategy auto-renames without overwriting existing
    await manager.acceptIncomingOffer({
      offerId: incomingOfferId,
      workspaceRoot: tempDir,
      conflictStrategy: 'rename',
      sharePassword: validExtractCode
    })

    await endedPromise

    expect(path.dirname(savedKdbxePath)).toBe(expectedKdbxesDir)
    expect(path.basename(savedKdbxePath)).toBe('Prod_DB_test_ (1).kdbxe')
    const rawSavedBytes = await fsPromises.readFile(savedKdbxePath)
    expect(rawSavedBytes.includes(Buffer.from('DbPass!999'))).toBe(false)

    // Select-import-file prefers GROUP_Dump/AREA_Kdbxes when workspaceRoot is provided
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: true, filePaths: [] } as any)
    await registeredHandlers.get('mt::kdbx::select-import-file')!(fakeEvent, tempDir)
    expect(vi.mocked(dialog.showOpenDialog)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ defaultPath: expectedKdbxesDir })
    )

    // Importing saved .kdbxe rejects wrong extraction code and succeeds with valid code
    await expect(
      registeredHandlers.get('mt::kdbx::import-entries-to-vault')!(fakeEvent, {
        importFilePath: savedKdbxePath,
        extractionCode: 'WrongCode!123',
        targetVaultPath
      })
    ).rejects.toThrow('提取码错误')

    const imported = await registeredHandlers.get('mt::kdbx::import-entries-to-vault')!(fakeEvent, {
      importFilePath: savedKdbxePath,
      extractionCode: validExtractCode,
      targetVaultPath
    })
    expect(imported.importedCount).toBe(1)
    expect(imported.snapshot.entries.some((e: any) => e.title === 'Prod/DB:test?')).toBe(true)

    const detail = await registeredHandlers.get('mt::kdbx::entry')!(
      fakeEvent,
      targetVaultPath,
      imported.snapshot.entries.find((e: any) => e.title === 'Prod/DB:test?').id
    )
    expect(detail.attachments.some((a: any) => a.name === 'key.pem')).toBe(true)
    expect(sentMessages.some((m) => m.channel === 'mt::kdbx::vault-updated')).toBe(true)

    // Optional post-import deletion handler only deletes valid .kdbxe files
    await expect(registeredHandlers.get('mt::kdbx::delete-import-file')!(fakeEvent, targetVaultPath)).rejects.toThrow()
    expect(await registeredHandlers.get('mt::kdbx::delete-import-file')!(fakeEvent, savedKdbxePath)).toBe(true)
    await expect(fsPromises.stat(savedKdbxePath)).rejects.toThrow()

    await registeredHandlers.get('mt::kdbx::lock')!(fakeEvent, srcVaultPath)
    await registeredHandlers.get('mt::kdbx::lock')!(fakeEvent, targetVaultPath)
  })
})
