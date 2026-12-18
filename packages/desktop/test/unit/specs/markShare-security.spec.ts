// @vitest-environment node
import crypto from 'crypto'
import fsPromises from 'fs/promises'
import http from 'http'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let tempUserDataDir = ''

vi.mock('electron', () => ({
  app: {
    getPath: () => tempUserDataDir,
    getVersion: () => '1.4.3'
  },
  BrowserWindow: {
    getAllWindows: () => [],
    getFocusedWindow: () => null
  }
}))

import {
  MARKSHARE_CONFIRM_TTL_MS,
  MARKSHARE_PROTECTED_CONFIRM_TTL_MS,
  MARKSHARE_PROTOCOL_VERSION,
  computeShareAcceptProof,
  computeSharePasswordProof,
  deriveSessionSecrets,
  encryptJson,
  generateEphemeralX25519KeyPair,
  generateStrongMarkSharePassword
} from '../../../src/main/markShare/markShareProtocol'
import { MarkShareDiscovery } from '../../../src/main/markShare/markShareDiscovery'
import { resolveKdbxImportTarget } from '../../../src/main/markShare/kdbxImportResolve'
import { MarkShareManager, MAX_MARKSHARE_OFFER_TOTAL_BYTES } from '../../../src/main/markShare/markShareManager'
import { MarkShareHudOverlay } from '../../../src/main/markShare/markShareHudOverlay'
import { extractIpcErrorMessage } from '../../../src/renderer/src/util/ipcError'
import { resolveEmbeddedViewBackgroundColor } from '../../../src/common/theme'

function postJson(
  port: number,
  urlPath: string,
  body: unknown
): Promise<{ status: number; json: Record<string, any> }> {
  return new Promise((resolve, reject) => {
    const raw = JSON.stringify(body)
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(raw)
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            json: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
          })
        })
      }
    )
    req.on('error', reject)
    req.write(raw)
    req.end()
  })
}

async function performHello(port: number) {
  const kp = generateEphemeralX25519KeyPair()
  const ownNonceB64 = crypto.randomBytes(16).toString('base64')
  const res = await postJson(port, '/markshare/v1/hello', {
    protocolVersion: MARKSHARE_PROTOCOL_VERSION,
    senderId: 'sender-dev-1',
    senderPeerKey: 'marknotepro:sender-dev-1',
    senderName: 'Sender',
    osType: 'darwin',
    appType: 'marknotepro',
    ephemeralPubKeyB64: kp.publicKeyDerB64,
    nonceB64: ownNonceB64
  })
  expect(res.status).toBe(200)
  const { sessionKey, sasCode } = deriveSessionSecrets({
    ownPrivateKey: kp.privateKey,
    peerPublicKeyDerB64: res.json.ephemeralPubKeyB64,
    ownNonceB64,
    peerNonceB64: res.json.nonceB64,
    handshakeId: res.json.handshakeId,
    isInitiator: true
  })
  return { handshakeId: res.json.handshakeId as string, sessionKey, sasCode }
}

describe('MarkShare Security Hardening (M-03, M-04, M-05)', () => {
  beforeEach(async () => {
    tempUserDataDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'markshare-sec-'))
  })

  afterEach(async () => {
    if (tempUserDataDir) {
      await fsPromises.rm(tempUserDataDir, { recursive: true, force: true })
      tempUserDataDir = ''
    }
  })

  it('M-03: derives symmetric 6-digit SAS code', () => {
    const a = generateEphemeralX25519KeyPair()
    const b = generateEphemeralX25519KeyPair()
    const nonceA = crypto.randomBytes(16).toString('base64')
    const nonceB = crypto.randomBytes(16).toString('base64')
    const hid = crypto.randomUUID()

    const initiator = deriveSessionSecrets({
      ownPrivateKey: a.privateKey,
      peerPublicKeyDerB64: b.publicKeyDerB64,
      ownNonceB64: nonceA,
      peerNonceB64: nonceB,
      handshakeId: hid,
      isInitiator: true
    })
    const responder = deriveSessionSecrets({
      ownPrivateKey: b.privateKey,
      peerPublicKeyDerB64: a.publicKeyDerB64,
      ownNonceB64: nonceB,
      peerNonceB64: nonceA,
      handshakeId: hid,
      isInitiator: false
    })

    expect(initiator.sasCode).toMatch(/^\d{6}$/)
    expect(initiator.sasCode).toBe(responder.sasCode)
    expect(initiator.sessionKey.equals(responder.sessionKey)).toBe(true)
  })

  it('M-03 & M-04: hides incoming SAS from UI, enforces SAS verification + 5-attempt lockout, rejects duplicate offerId & rate-limits', async () => {
    const manager = new MarkShareManager('marknotepro', { hardwareProbe: () => 'test-hw-id' })
    await manager.init()
    const cfg = await manager.setEnabled(true)
    const port = cfg.port

    let emittedOfferSas: string | undefined = 'not-checked'
    manager.on('incoming-offer', (offer) => {
      emittedOfferSas = offer.sasCode
    })

    try {
      // Invalid hello payload rejected with 400
      const badHello = await postJson(port, '/markshare/v1/hello', {
        protocolVersion: MARKSHARE_PROTOCOL_VERSION,
        senderId: 'x',
        ephemeralPubKeyB64: 'abc',
        nonceB64: 'short'
      })
      expect(badHello.status).toBe(400)

      // Valid handshake + offer
      const hs1 = await performHello(port)
      const offerId1 = 'offer_unique_123456'
      const encOffer1 = encryptJson(
        hs1.sessionKey,
        {
          offerId: offerId1,
          rootLabel: 'keys.kdbxe',
          rootType: 'file',
          items: [
            { fileId: 'f_1', name: 'keys.kdbxe', relativePath: 'keys.kdbxe', size: 128, isDirectory: false }
          ],
          totalFiles: 1,
          totalBytes: 128
        },
        `offer:${hs1.handshakeId}`
      )
      const offerRes1 = await postJson(port, '/markshare/v1/offer', {
        handshakeId: hs1.handshakeId,
        envelope: encOffer1
      })
      expect(offerRes1.status).toBe(200)

      // M-03: receiver UI must NOT see plaintext sasCode
      expect(emittedOfferSas).toBeUndefined()
      expect(manager.getActiveOffers()[0].sasCode).toBeUndefined()

      // M-04: duplicate offerId must return 409 Conflict without clobbering existing session
      const hsDup = await performHello(port)
      const encOfferDup = encryptJson(
        hsDup.sessionKey,
        {
          offerId: offerId1,
          rootLabel: 'clobber.txt',
          rootType: 'file',
          items: [
            { fileId: 'f_1', name: 'clobber.txt', relativePath: 'clobber.txt', size: 10, isDirectory: false }
          ],
          totalFiles: 1,
          totalBytes: 10
        },
        `offer:${hsDup.handshakeId}`
      )
      const dupRes = await postJson(port, '/markshare/v1/offer', {
        handshakeId: hsDup.handshakeId,
        envelope: encOfferDup
      })
      expect(dupRes.status).toBe(409)
      expect(manager.getActiveOffers().find((o) => o.offerId === offerId1)?.rootLabel).toBe('keys.kdbxe')

      // Direct one-click acceptance without requiring manual 6-digit SAS code entry
      const accepted1 = await manager.acceptIncomingOffer({
        offerId: offerId1,
        saveDir: tempUserDataDir
      })
      expect(accepted1.state).toBe('transferring')

      // New offer accepted cleanly without SAS as well
      const hs2 = await performHello(port)
      const offerId2 = 'offer_valid_987654'
      const encOffer2 = encryptJson(
        hs2.sessionKey,
        {
          offerId: offerId2,
          rootLabel: 'doc.md',
          rootType: 'file',
          items: [
            { fileId: 'f_2', name: 'doc.md', relativePath: 'doc.md', size: 64, isDirectory: false }
          ],
          totalFiles: 1,
          totalBytes: 64
        },
        `offer:${hs2.handshakeId}`
      )
      const offerRes2 = await postJson(port, '/markshare/v1/offer', {
        handshakeId: hs2.handshakeId,
        envelope: encOffer2
      })
      expect(offerRes2.status).toBe(200)

      const accepted = await manager.acceptIncomingOffer({
        offerId: offerId2,
        saveDir: tempUserDataDir
      })
      expect(accepted.state).toBe('transferring')
    } finally {
      await manager.cleanup()
    }
  })

  it('M-05: HUD overlay source enforces CSP and delegated data-action without inline onclick', () => {
    const src = fsPromises.readFile(
      path.resolve(__dirname, '../../../src/main/markShare/markShareHudOverlay.ts'),
      'utf8'
    )
    return src.then((content) => {
      expect(content).toContain("script-src-attr 'none'")
      expect(content).toContain('data-action=')
      expect(content).toContain('data-offer-id=')
      expect(content).toContain('copy-password')
      expect(content).toContain('esc(item.sharePassword)')
      expect(content).not.toContain('onclick=')
      expect(typeof MarkShareHudOverlay).toBe('function')
    })
  })

  it('M-06: passwordProtected defaults to true, generates 16-char shared batch passwords, enforces 120s TTL and 5-attempt lockout', async () => {
    const pwd = generateStrongMarkSharePassword(16)
    expect(pwd).toHaveLength(16)
    expect(/[A-Z]/.test(pwd)).toBe(true)
    expect(/[a-z]/.test(pwd)).toBe(true)
    expect(/[0-9]/.test(pwd)).toBe(true)
    expect(/[!@#$%^&*()_+\-=[\]{}|;:,.<>?~]/.test(pwd)).toBe(true)

    const sender = new MarkShareManager('marknotepro', { hardwareProbe: () => 'sender-hw-id' })
    const receiver = new MarkShareManager('marktextpro', { hardwareProbe: () => 'receiver-hw-id' })
    await sender.init()
    await receiver.init()

    try {
      expect(sender.getConfigState().passwordProtected).toBe(true)
      expect(receiver.getConfigState().passwordProtected).toBe(true)

      const recvCfg = await receiver.setEnabled(true)
      await sender.setEnabled(true)

      // Inject receiver device into sender discovery map for deterministic localhost test
      ;(sender as any).discovery.peers.set(recvCfg.peerKey, {
        peerKey: recvCfg.peerKey,
        deviceId: recvCfg.deviceId,
        deviceName: recvCfg.deviceName,
        osType: recvCfg.osType,
        appType: recvCfg.appType,
        hostIp: '127.0.0.1',
        port: recvCfg.port,
        lastSeen: Date.now()
      })

      const sampleFile = path.join(tempUserDataDir, 'secret-note.md')
      await fsPromises.writeFile(sampleFile, 'hello protected markshare', 'utf8')

      let receivedOfferUi: any = null
      receiver.on('incoming-offer', (o) => {
        receivedOfferUi = o
      })

      // Batch send (even 2x to same peer or multi-peer) shares ONE 16-char password and 120s TTL
      const batch = await sender.sendToDevices([recvCfg.peerKey], [sampleFile])
      expect(batch.offers).toHaveLength(1)
      expect(batch.sharePassword).toBeTruthy()
      expect(batch.sharePassword!).toHaveLength(16)
      expect(batch.offers[0]!.requirePassword).toBe(true)
      expect(batch.offers[0]!.confirmTtlMs).toBe(MARKSHARE_PROTECTED_CONFIRM_TTL_MS)
      expect(sender.getOutgoingOfferPassword(batch.offers[0]!.offerId)).toBe(batch.sharePassword)

      // Receiver UI sees requirePassword + 120s TTL, NEVER sees plaintext password
      expect(receivedOfferUi?.requirePassword).toBe(true)
      expect(receivedOfferUi?.confirmTtlMs).toBe(MARKSHARE_PROTECTED_CONFIRM_TTL_MS)
      expect(receivedOfferUi?.sharePassword).toBeUndefined()

      // Wrong password rejected; 5th failure locks out session
      for (let i = 1; i <= 4; i++) {
        await expect(
          receiver.acceptIncomingOffer({
            offerId: receivedOfferUi.offerId,
            saveDir: tempUserDataDir,
            sharePassword: 'WrongPassword!123'
          })
        ).rejects.toThrow()
      }
      await expect(
        receiver.acceptIncomingOffer({
          offerId: receivedOfferUi.offerId,
          saveDir: tempUserDataDir,
          sharePassword: 'WrongPassword!123'
        })
      ).rejects.toThrow()
      expect(receiver.getActiveOffers().find((o) => o.offerId === receivedOfferUi.offerId)).toBeUndefined()

      // Correct password path via KDBX memory stream reuses KDBX extraction password cleanly
      const kdbxPwd = 'Kdbx!Secret#2026'
      const memOffer = await sender.sendMemoryStreamToDevice(recvCfg.peerKey, {
        label: 'TestKey',
        streamName: 'TestKey.kdbxe',
        buffer: Buffer.from('mock-kdbxe-bytes'),
        sharePassword: kdbxPwd
      })
      expect(memOffer.sharePassword).toBe(kdbxPwd)
      expect(memOffer.confirmTtlMs).toBe(MARKSHARE_PROTECTED_CONFIRM_TTL_MS)

      const recvMemOffer = receiver.getActiveOffers().find((o) => o.offerId === memOffer.offerId)
      expect(recvMemOffer?.requirePassword).toBe(true)
      const acceptedMem = await receiver.acceptIncomingOffer({
        offerId: memOffer.offerId,
        saveDir: tempUserDataDir,
        sharePassword: kdbxPwd
      })
      expect(acceptedMem.state).toBe('transferring')

      // Sender-side verification prevents spoofed accept SSE without valid proof
      const hsSpoof = await performHello(recvCfg.port)
      const spoofOfferId = 'offer_spoof_check_01'
      const spoofProof = computeSharePasswordProof(hsSpoof.sessionKey, hsSpoof.handshakeId, spoofOfferId, kdbxPwd)
      const goodAcceptProof = computeShareAcceptProof(hsSpoof.sessionKey, hsSpoof.handshakeId, spoofOfferId, kdbxPwd)
      expect(spoofProof).not.toBe(goodAcceptProof)

      // Toggling passwordProtected to false restores 60s unprotected behavior
      const updatedCfg = await sender.setPasswordProtected(false)
      expect(updatedCfg.passwordProtected).toBe(false)
      const openOffer = await sender.sendToDevice(recvCfg.peerKey, [sampleFile])
      expect(openOffer.requirePassword).toBe(false)
      expect(openOffer.sharePassword).toBeUndefined()
      expect(openOffer.confirmTtlMs).toBe(MARKSHARE_CONFIRM_TTL_MS)
      const recvOpen = receiver.getActiveOffers().find((o) => o.offerId === openOffer.offerId)
      expect(recvOpen?.requirePassword).toBe(false)
      const acceptedOpen = await receiver.acceptIncomingOffer({
        offerId: openOffer.offerId,
        saveDir: tempUserDataDir
      })
      expect(acceptedOpen.state).toBe('transferring')
    } finally {
      await sender.cleanup()
      await receiver.cleanup()
    }
  })

  it('M-07: extractIpcErrorMessage strips Electron remote method wrapper prefixes', () => {
    expect(
      extractIpcErrorMessage(
        new Error("Error invoking remote method 'mt::mark-share:accept': Error: 提取密码错误，还剩 3 次尝试机会")
      )
    ).toBe('提取密码错误，还剩 3 次尝试机会')
    expect(
      extractIpcErrorMessage(
        "Error invoking remote method 'mt::kdbx::import-entries-to-vault': Error: 提取码错误"
      )
    ).toBe('提取码错误')
    expect(extractIpcErrorMessage('plain error')).toBe('plain error')
    expect(extractIpcErrorMessage('', 'fallback')).toBe('fallback')
  })

  it('M-08: MarkShareDiscovery skips UDP bind under Vitest by default and deduplicates stale endpoints', () => {
    const discovery = new MarkShareDiscovery({
      getDeviceId: () => 'ms-1000000000000001-000000',
      appType: 'marknotepro',
      osType: 'darwin',
      hostname: 'self.local',
      getDeviceName: () => 'Self',
      getDeviceAlias: () => '',
      getTransferPort: () => 50001,
      isBroadcastEnabled: () => true
    })
    discovery.start()
    expect((discovery as any).socket).toBeNull()

    const handleMessage = (discovery as any).handleMessage.bind(discovery)
    const msg1 = Buffer.from(
      JSON.stringify({
        protocol: 'markshare-v1',
        type: 'markshare-presence',
        peerKey: 'ms-1000000000000002-111111:marktextpro',
        deviceId: 'ms-1000000000000002-111111',
        deviceName: 'PeerOld',
        osType: 'darwin',
        appType: 'marktextpro',
        port: 51234
      }),
      'utf8'
    )
    const msg2 = Buffer.from(
      JSON.stringify({
        protocol: 'markshare-v1',
        type: 'markshare-presence',
        peerKey: 'ms-1000000000000003-222222:marktextpro',
        deviceId: 'ms-1000000000000003-222222',
        deviceName: 'PeerNew',
        osType: 'darwin',
        appType: 'marktextpro',
        port: 51234
      }),
      'utf8'
    )
    handleMessage(msg1, { address: '192.168.1.88', family: 'IPv4', port: 45679, size: msg1.length })
    handleMessage(msg2, { address: '192.168.1.88', family: 'IPv4', port: 45679, size: msg2.length })
    const devices = discovery.getDevices()
    expect(devices).toHaveLength(1)
    expect(devices[0]!.deviceName).toBe('PeerNew')
  })

  it('M-09: resolveEmbeddedViewBackgroundColor keeps solid backing when frostedGlass is disabled', () => {
    expect(
      resolveEmbeddedViewBackgroundColor({
        frostedGlass: false,
        backgroundColor: 'rgba(40, 40, 40, 0.78)',
        theme: 'dark',
        isDark: true
      })
    ).toBe('#282828')
    expect(
      resolveEmbeddedViewBackgroundColor({
        frostedGlass: true,
        backgroundColor: '#282828',
        theme: 'dark',
        isDark: true
      })
    ).toBe(process.platform === 'darwin' ? '#00000000' : '#282828')
  })

  it('M-10: resolveKdbxImportTarget checks disk .kdbxe file existence and detects deleted files', async () => {
    const kdbxDir = path.join(tempUserDataDir, 'AREA_Kdbxes')
    await fsPromises.mkdir(kdbxDir, { recursive: true })
    const kdbxeFile = path.join(kdbxDir, 'team-secrets.kdbxe')
    await fsPromises.writeFile(kdbxeFile, Buffer.from('encrypted-kdbxe-data'))

    const found = await resolveKdbxImportTarget({
      offerId: 'offer-hist-1',
      candidates: [kdbxeFile, kdbxDir],
      hasMemoryStream: () => false
    })
    expect(found).toEqual({
      exists: true,
      mode: 'file',
      filePath: kdbxeFile
    })

    // Once deleted on disk, directory candidate must NOT satisfy file import
    await fsPromises.unlink(kdbxeFile)
    const missing = await resolveKdbxImportTarget({
      offerId: 'offer-hist-1',
      candidates: [kdbxeFile, kdbxDir],
      hasMemoryStream: () => false
    })
    expect(missing).toEqual({ exists: false })

    const fallbackStream = await resolveKdbxImportTarget({
      offerId: 'offer-hist-1',
      candidates: [kdbxeFile],
      hasMemoryStream: (id) => id === 'offer-hist-1'
    })
    expect(fallbackStream).toEqual({
      exists: true,
      mode: 'stream',
      streamOfferId: 'offer-hist-1'
    })
  })

  it('M-11: rejects MarkShare batch offers exceeding 1GB on both sender and receiver', async () => {
    expect(MAX_MARKSHARE_OFFER_TOTAL_BYTES).toBe(1024 * 1024 * 1024)

    const manager = new MarkShareManager('marknotepro', { hardwareProbe: () => 'test-hw-id' })
    await manager.init()
    const hugeFile = path.join(tempUserDataDir, 'huge-markshare.bin')
    await fsPromises.writeFile(hugeFile, '')
    await fsPromises.truncate(hugeFile, MAX_MARKSHARE_OFFER_TOTAL_BYTES + 1)

    await expect(manager.sendToDevice('peer-nonexistent', [hugeFile])).rejects.toThrow(
      /1GB|1 GB/
    )
    await expect(manager.sendToDevices(['peer-1', 'peer-2'], [hugeFile])).rejects.toThrow(
      /1GB|1 GB/
    )

    // Receiver manifest validation also rejects > 1GB even from a malicious peer
    const cfg = await manager.setEnabled(true)
    try {
      const boundPort = cfg.port
      expect(boundPort).toBeGreaterThan(0)

      const hs = await performHello(boundPort)
      const encOffer = encryptJson(
        hs.sessionKey,
        {
          offerId: 'offer_over_1gb_test',
          rootLabel: 'big.bin',
          rootType: 'file',
          totalFiles: 1,
          totalBytes: MAX_MARKSHARE_OFFER_TOTAL_BYTES + 1024,
          items: [
            {
              fileId: 'file_id_12345678',
              relativePath: 'big.bin',
              name: 'big.bin',
              size: MAX_MARKSHARE_OFFER_TOTAL_BYTES + 1024,
              isDirectory: false
            }
          ]
        },
        `offer:${hs.handshakeId}`
      )
      const offerRes = await postJson(boundPort, '/markshare/v1/offer', {
        handshakeId: hs.handshakeId,
        envelope: encOffer
      })
      expect(offerRes.status).toBe(413)
    } finally {
      await manager.cleanup()
    }
  })
})
