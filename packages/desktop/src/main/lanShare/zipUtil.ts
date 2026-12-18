import fs from 'fs'
import type { Writable } from 'stream'
import zlib from 'zlib'

export interface ZipFileInput {
  name: string
  content: Buffer
}

export interface ZipStreamInput {
  name: string
  absolutePath: string
}

export interface StreamZipOptions {
  maxTotalBytes?: number
  signal?: AbortSignal
}

function writeBufferWithBackpressure(stream: Writable, chunk: Buffer, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || stream.destroyed || stream.writableEnded) {
    return Promise.reject(new Error('Stream aborted'))
  }
  if (chunk.length === 0) return Promise.resolve()

  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      stream.off('drain', onDrain)
      stream.off('error', onError)
      stream.off('close', onClose)
      signal?.removeEventListener('abort', onAbort)
    }
    const onDrain = (): void => {
      cleanup()
      resolve()
    }
    const onError = (err: Error): void => {
      cleanup()
      reject(err)
    }
    const onClose = (): void => {
      cleanup()
      reject(new Error('Stream closed prematurely'))
    }
    const onAbort = (): void => {
      cleanup()
      reject(new Error('Stream aborted'))
    }

    stream.once('error', onError)
    stream.once('close', onClose)
    signal?.addEventListener('abort', onAbort, { once: true })

    const ok = stream.write(chunk)
    if (ok) {
      cleanup()
      resolve()
    } else {
      stream.once('drain', onDrain)
    }
  })
}

function waitWritableDrain(stream: Writable, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || stream.destroyed) {
    return Promise.reject(new Error('Deflate stream aborted'))
  }
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      stream.off('drain', onDrain)
      stream.off('error', onError)
      stream.off('close', onClose)
      signal?.removeEventListener('abort', onAbort)
    }
    const onDrain = (): void => {
      cleanup()
      resolve()
    }
    const onError = (err: Error): void => {
      cleanup()
      reject(err)
    }
    const onClose = (): void => {
      cleanup()
      reject(new Error('Deflate stream closed'))
    }
    const onAbort = (): void => {
      cleanup()
      reject(new Error('Deflate stream aborted'))
    }
    stream.once('drain', onDrain)
    stream.once('error', onError)
    stream.once('close', onClose)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function openReadStreamWaitOpen(filePath: string): Promise<fs.ReadStream | null> {
  return new Promise((resolve) => {
    const rs = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 })
    const onOpen = (): void => {
      rs.off('error', onOpenError)
      resolve(rs)
    }
    const onOpenError = (err: Error): void => {
      rs.off('open', onOpen)
      rs.destroy()
      console.warn('[ZipUtil] Skip unreadable file:', filePath, err)
      resolve(null)
    }
    rs.once('open', onOpen)
    rs.once('error', onOpenError)
  })
}

/**
 * Streams a standard PKZip archive incrementally directly to a Writable output
 * using bounded chunk memory, Deflate compression, Data Descriptors (0x0808),
 * and incremental CRC-32 without loading full files or the whole archive into memory.
 */
export async function streamZipToResponse(
  files: ZipStreamInput[],
  output: Writable,
  options: StreamZipOptions = {}
): Promise<void> {
  const { maxTotalBytes, signal } = options
  const centralHeaders: Buffer[] = []
  let offset = 0
  let totalUncompressedBytes = 0

  for (const file of files) {
    if (signal?.aborted || output.destroyed) {
      throw new Error('ZIP stream aborted')
    }

    const readStream = await openReadStreamWaitOpen(file.absolutePath)
    if (!readStream) continue

    const nameBuf = Buffer.from(file.name.replace(/\\/g, '/'), 'utf8')
    const deflate = zlib.createDeflateRaw()

    let crc = 0
    let uncompressedSize = 0
    let compressedSize = 0

    // Local File Header (30 bytes) with bit 3 (Data Descriptor) + bit 11 (UTF-8) = 0x0808
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(20, 4)
    lh.writeUInt16LE(0x0808, 6)
    lh.writeUInt16LE(8, 8)
    lh.writeUInt16LE(0, 10)
    lh.writeUInt16LE(0, 12)
    lh.writeUInt32LE(0, 14)
    lh.writeUInt32LE(0, 18)
    lh.writeUInt32LE(0, 22)
    lh.writeUInt16LE(nameBuf.length, 26)
    lh.writeUInt16LE(0, 28)

    try {
      await writeBufferWithBackpressure(output, Buffer.concat([lh, nameBuf]), signal)

      const pumpPromise = (async () => {
        try {
          for await (const chunk of readStream) {
            if (signal?.aborted || output.destroyed) {
              throw new Error('ZIP stream aborted')
            }
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
            totalUncompressedBytes += buf.length
            if (maxTotalBytes && totalUncompressedBytes > maxTotalBytes) {
              throw new Error(`ZIP total size exceeds limit (${maxTotalBytes} bytes)`)
            }
            crc = zlib.crc32(buf, crc) >>> 0
            uncompressedSize += buf.length
            if (!deflate.write(buf)) {
              await waitWritableDrain(deflate, signal)
            }
          }
          deflate.end()
        } catch (err) {
          deflate.destroy(err as Error)
          throw err
        }
      })()

      for await (const defChunk of deflate) {
        const cBuf = Buffer.isBuffer(defChunk) ? defChunk : Buffer.from(defChunk)
        compressedSize += cBuf.length
        await writeBufferWithBackpressure(output, cBuf, signal)
      }

      await pumpPromise

      // 16-byte Data Descriptor
      const dd = Buffer.alloc(16)
      dd.writeUInt32LE(0x08074b50, 0)
      dd.writeUInt32LE(crc >>> 0, 4)
      dd.writeUInt32LE(compressedSize >>> 0, 8)
      dd.writeUInt32LE(uncompressedSize >>> 0, 12)
      await writeBufferWithBackpressure(output, dd, signal)

      // Central Directory Header (46 bytes)
      const cd = Buffer.alloc(46)
      cd.writeUInt32LE(0x02014b50, 0)
      cd.writeUInt16LE(20, 4)
      cd.writeUInt16LE(20, 6)
      cd.writeUInt16LE(0x0808, 8)
      cd.writeUInt16LE(8, 10)
      cd.writeUInt16LE(0, 12)
      cd.writeUInt16LE(0, 14)
      cd.writeUInt32LE(crc >>> 0, 16)
      cd.writeUInt32LE(compressedSize >>> 0, 20)
      cd.writeUInt32LE(uncompressedSize >>> 0, 24)
      cd.writeUInt16LE(nameBuf.length, 28)
      cd.writeUInt16LE(0, 30)
      cd.writeUInt16LE(0, 32)
      cd.writeUInt16LE(0, 34)
      cd.writeUInt16LE(0, 36)
      cd.writeUInt32LE(0, 38)
      cd.writeUInt32LE(offset >>> 0, 42)

      centralHeaders.push(Buffer.concat([cd, nameBuf]))
      offset += 30 + nameBuf.length + compressedSize + 16
    } catch (err) {
      readStream.destroy()
      deflate.destroy()
      throw err
    }
  }

  const centralDir = Buffer.concat(centralHeaders)
  const centralDirOffset = offset >>> 0
  const centralDirSize = centralDir.length >>> 0

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(centralHeaders.length, 8)
  eocd.writeUInt16LE(centralHeaders.length, 10)
  eocd.writeUInt32LE(centralDirSize, 12)
  eocd.writeUInt32LE(centralDirOffset, 16)
  eocd.writeUInt16LE(0, 20)

  await writeBufferWithBackpressure(output, Buffer.concat([centralDir, eocd]), signal)
}

/**
 * Creates a valid, uncorrupted standard PKZip Buffer in memory
 * using Node.js built-in zlib without any external dependencies.
 */
export function createZipBuffer(files: ZipFileInput[]): Buffer {
  const localHeaders: Buffer[] = []
  const centralHeaders: Buffer[] = []
  let offset = 0

  for (const file of files) {
    const nameBuf = Buffer.from(file.name.replace(/\\/g, '/'), 'utf8')
    const content = file.content
    const crc = zlib.crc32(content)
    const compressed = zlib.deflateRawSync(content)
    const uncompressedSize = content.length
    const compressedSize = compressed.length

    // Local File Header (30 bytes)
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0) // Signature: PK\x03\x04
    lh.writeUInt16LE(20, 4) // Version needed to extract: 2.0
    lh.writeUInt16LE(0x0800, 6) // General purpose bit flag: UTF-8
    lh.writeUInt16LE(8, 8) // Compression method: Deflate
    lh.writeUInt16LE(0, 10) // File last mod time
    lh.writeUInt16LE(0, 12) // File last mod date
    lh.writeUInt32LE(crc, 14) // CRC-32
    lh.writeUInt32LE(compressedSize, 18) // Compressed size
    lh.writeUInt32LE(uncompressedSize, 22) // Uncompressed size
    lh.writeUInt16LE(nameBuf.length, 26) // File name length
    lh.writeUInt16LE(0, 28) // Extra field length

    const localChunk = Buffer.concat([lh, nameBuf, compressed])
    localHeaders.push(localChunk)

    // Central Directory Header (46 bytes)
    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0) // Signature: PK\x01\x02
    cd.writeUInt16LE(20, 4) // Version made by: 2.0
    cd.writeUInt16LE(20, 6) // Version needed: 2.0
    cd.writeUInt16LE(0x0800, 8) // Bit flag: UTF-8
    cd.writeUInt16LE(8, 10) // Compression: Deflate
    cd.writeUInt16LE(0, 12) // Mod time
    cd.writeUInt16LE(0, 14) // Mod date
    cd.writeUInt32LE(crc, 16) // CRC-32
    cd.writeUInt32LE(compressedSize, 20) // Compressed size
    cd.writeUInt32LE(uncompressedSize, 24) // Uncompressed size
    cd.writeUInt16LE(nameBuf.length, 28) // File name length
    cd.writeUInt16LE(0, 30) // Extra field length: 0
    cd.writeUInt16LE(0, 32) // Comment length: 0
    cd.writeUInt16LE(0, 34) // Disk number start: 0
    cd.writeUInt16LE(0, 36) // Internal file attributes: 0
    cd.writeUInt32LE(0, 38) // External file attributes: 0
    cd.writeUInt32LE(offset, 42) // Relative offset of local header

    const cdChunk = Buffer.concat([cd, nameBuf])
    centralHeaders.push(cdChunk)

    offset += localChunk.length
  }

  const centralDir = Buffer.concat(centralHeaders)
  const centralDirOffset = offset
  const centralDirSize = centralDir.length

  // End of Central Directory Record (22 bytes)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0) // Signature: PK\x05\x06
  eocd.writeUInt16LE(0, 4) // Number of this disk
  eocd.writeUInt16LE(0, 6) // Disk where central directory starts
  eocd.writeUInt16LE(files.length, 8) // Number of central directory records on this disk
  eocd.writeUInt16LE(files.length, 10) // Total number of central directory records
  eocd.writeUInt32LE(centralDirSize, 12) // Size of central directory
  eocd.writeUInt32LE(centralDirOffset, 16) // Offset of start of central directory
  eocd.writeUInt16LE(0, 20) // Comment length

  return Buffer.concat([...localHeaders, centralDir, eocd])
}
