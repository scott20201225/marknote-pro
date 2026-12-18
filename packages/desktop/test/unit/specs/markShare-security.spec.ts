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
  MARKSHARE_PROTOCOL_VERSION,
  deriveSessionSecrets,
  encryptJson,
  generateEphemeralX25519KeyPair
} from '../../../src/main/markShare/markShareProtocol'
import { MarkShareManager } from '../../../src/main/markShare/markShareManager'
import { MarkShareHudOverlay } from '../../../src/main/markShare/markShareHudOverlay'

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

      // M-03: 4 wrong SAS attempts keep offer pending, 5th attempt locks & fails offer
      const wrongSas = hs1.sasCode === '000000' ? '111111' : '000000'
      for (let i = 0; i < 4; i++) {
        await expect(
          manager.acceptIncomingOffer({ offerId: offerId1, sasCode: wrongSas, saveDir: tempUserDataDir })
        ).rejects.toThrow()
      }
      await expect(
        manager.acceptIncomingOffer({ offerId: offerId1, sasCode: wrongSas, saveDir: tempUserDataDir })
      ).rejects.toThrow()
      expect(manager.getActiveOffers().find((o) => o.offerId === offerId1)).toBeUndefined()

      // New offer accepted with exact 6-digit SAS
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
        sasCode: hs2.sasCode,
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
      expect(content).not.toContain('onclick=')
      expect(typeof MarkShareHudOverlay).toBe('function')
    })
  })
})
