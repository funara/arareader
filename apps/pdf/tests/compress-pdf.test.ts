import { deflateSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import { PDFBool, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream } from 'pdf-lib'
import { compressPdfBytes, resolveCompressOptions, unfilterPngRows } from '../src/main/compress-pdf'
import type { ImageRecompressor } from '../src/main/compress-pdf'

function makeFakeRecompressor(outSize = 128): ImageRecompressor {
  const fakeJpeg = (fill: number) => {
    const out = new Uint8Array(outSize)
    out.fill(fill)
    // JPEG SOI/EOI markers for sanity
    out[0] = 0xff
    out[1] = 0xd8
    out[out.length - 2] = 0xff
    out[out.length - 1] = 0xd9
    return out
  }
  return {
    recompressJpeg: vi.fn(() => fakeJpeg(0xaa)),
    encodeRgbaToJpeg: vi.fn(() => fakeJpeg(0xbb)),
  }
}

describe('resolveCompressOptions', () => {
  it('resolves presets and clamps custom values', () => {
    expect(resolveCompressOptions({ preset: 'lossless' }).recompressImages).toBe(false)
    expect(resolveCompressOptions({ preset: 'balanced' }).maxDpi).toBe(200)
    expect(resolveCompressOptions({ preset: 'smallest' }).maxDpi).toBe(120)
    const custom = resolveCompressOptions({ preset: 'custom', maxDpi: 999, imageQuality: 5 })
    expect(custom.maxDpi).toBe(300)
    expect(custom.imageQuality).toBe(30)
  })
})

describe('unfilterPngRows', () => {
  it('decodes None, Sub, Up, Average, and Paeth filters', () => {
    // 2x2 RGB? Use 2x2 1-channel for easy hand verification:
    // Row 0: [10, 20], Row 1: [30, 40]
    const w = 2
    const h = 2
    const c = 1
    // Row 0 None (0): 0, 10, 20; Row 1 Up (2): 2, (30-10)=20, (40-20)=20
    const up = new Uint8Array([0, 10, 20, 2, 20, 20])
    expect(Array.from(unfilterPngRows(up, w, h, c)!)).toEqual([10, 20, 30, 40])

    // Row 0 Sub (1): 1, 10, 10; Row 1 Average (3):
    // x=0: avg(0, 10)=5 -> raw=25; x=1: avg(30, 20)=25 -> raw=15
    const avg = new Uint8Array([1, 10, 10, 3, 25, 15])
    expect(Array.from(unfilterPngRows(avg, w, h, c)!)).toEqual([10, 20, 30, 40])

    // Row 0 None: 0, 10, 20; Row 1 Paeth (4):
    // x=0: a=0,b=10,c=0 -> paeth=10 -> raw=20
    // x=1: a=30,b=20,c=10 -> p=40, pa=10, pb=20, pc=30 -> paeth=30 -> raw=10
    const paeth = new Uint8Array([0, 10, 20, 4, 20, 10])
    expect(Array.from(unfilterPngRows(paeth, w, h, c)!)).toEqual([10, 20, 30, 40])

    // Invalid filter returns null
    const bad = new Uint8Array([9, 10, 20, 0, 30, 40])
    expect(unfilterPngRows(bad, w, h, c)).toBeNull()
  })
})

describe('compressPdfBytes', () => {
  it('compresses uncompressed streams and strips metadata/thumbnails/PieceInfo in lossless mode', async () => {
    const doc = await PDFDocument.create()
    doc.setTitle('Secret Title')
    doc.setAuthor('Author Name')
    const page = doc.addPage([612, 792])
    const bigText = new Uint8Array(
      Buffer.from('BT /F1 12 Tf 72 720 Td (Hello world) Tj ET\n'.repeat(60)),
    )
    const rawStream = doc.context.stream(bigText)
    const rawRef = doc.context.register(rawStream)
    page.node.set(PDFName.of('Contents'), rawRef)
    page.node.set(PDFName.of('Thumb'), doc.context.register(doc.context.stream(new Uint8Array(64))))
    page.node.set(PDFName.of('PieceInfo'), doc.context.obj({ Foo: 1 }))
    doc.catalog.set(PDFName.of('PieceInfo'), doc.context.obj({ Bar: 2 }))

    const input = await doc.save({ useObjectStreams: false })
    const result = await compressPdfBytes(input, {
      preset: 'lossless',
      stripMetadata: true,
      stripExtraData: true,
    })

    expect(result.stats.streamsRecompressed).toBeGreaterThanOrEqual(1)
    expect(result.bytes.byteLength).toBeLessThan(input.byteLength)

    const reloaded = await PDFDocument.load(result.bytes)
    expect(reloaded.getTitle() ?? '').toBe('')
    expect(reloaded.getAuthor() ?? '').toBe('')
    expect(reloaded.getPage(0).node.has(PDFName.of('Thumb'))).toBe(false)
    expect(reloaded.getPage(0).node.has(PDFName.of('PieceInfo'))).toBe(false)
    expect(reloaded.catalog.has(PDFName.of('PieceInfo'))).toBe(false)
  })

  it('deduplicates identical image XObjects across pages', async () => {
    const doc = await PDFDocument.create()
    const payload = new Uint8Array(400).fill(0x55)
    const makeImg = () =>
      doc.context.register(
        PDFRawStream.of(
          doc.context.obj({
            Type: 'XObject',
            Subtype: 'Image',
            Width: 200,
            Height: 200,
            ColorSpace: 'DeviceRGB',
            BitsPerComponent: 8,
            Filter: 'DCTDecode',
          }) as PDFDict,
          payload,
        ),
      )
    const ref1 = makeImg()
    const ref2 = makeImg()
    const p1 = doc.addPage([200, 200])
    const p2 = doc.addPage([200, 200])
    p1.node.set(PDFName.of('Resources'), doc.context.obj({ XObject: { Im1: ref1 } }))
    p2.node.set(PDFName.of('Resources'), doc.context.obj({ XObject: { Im2: ref2 } }))

    const input = await doc.save({ useObjectStreams: false })
    const result = await compressPdfBytes(input, { preset: 'lossless' })

    expect(result.stats.imagesDeduplicated).toBe(1)
    const reloaded = await PDFDocument.load(result.bytes)
    const r1 = reloaded
      .getPage(0)
      .node.Resources()
      ?.lookupMaybe(PDFName.of('XObject'), PDFDict)
      ?.get(PDFName.of('Im1'))
    const r2 = reloaded
      .getPage(1)
      .node.Resources()
      ?.lookupMaybe(PDFName.of('XObject'), PDFDict)
      ?.get(PDFName.of('Im2'))
    expect(r1?.toString()).toBe(r2?.toString())
  })

  it('downsamples by effective DPI, converts DeviceGray to DeviceRGB, and preserves /SMask', async () => {
    const doc = await PDFDocument.create()
    const w = 1000
    const h = 1000
    const grayPixels = new Uint8Array(w * h).fill(128)
    const compressed = new Uint8Array(deflateSync(grayPixels))
    const smaskRef = doc.context.register(
      PDFRawStream.of(
        doc.context.obj({
          Type: 'XObject',
          Subtype: 'Image',
          Width: 2,
          Height: 2,
          ColorSpace: 'DeviceGray',
          BitsPerComponent: 8,
        }) as PDFDict,
        new Uint8Array([255, 255, 255, 255]),
      ),
    )
    const imgRef = doc.context.register(
      PDFRawStream.of(
        doc.context.obj({
          Type: 'XObject',
          Subtype: 'Image',
          Width: w,
          Height: h,
          ColorSpace: 'DeviceGray',
          BitsPerComponent: 8,
          Filter: 'FlateDecode',
          SMask: smaskRef,
        }) as PDFDict,
        compressed,
      ),
    )
    const page = doc.addPage([612, 792])
    page.node.set(PDFName.of('Resources'), doc.context.obj({ XObject: { Im0: imgRef } }))
    // Draw at 144x144 pt (2 inches x 2 inches) -> at 120 DPI target = 240x240 px
    page.node.set(
      PDFName.of('Contents'),
      doc.context.register(doc.context.stream('q 144 0 0 144 10 10 cm /Im0 Do Q')),
    )

    const input = await doc.save({ useObjectStreams: false })
    const recompressor = makeFakeRecompressor(64)
    const result = await compressPdfBytes(input, { preset: 'smallest' }, recompressor)

    expect(result.stats.imagesRecompressed).toBe(1)
    expect(result.stats.imagesDownsampled).toBe(1)
    expect(recompressor.encodeRgbaToJpeg).toHaveBeenCalledWith(
      expect.any(Uint8Array),
      1000,
      1000,
      240,
      240,
      68,
    )

    const reloaded = await PDFDocument.load(result.bytes)
    const xobjs = reloaded.getPage(0).node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict)
    const img = reloaded.context.lookup(xobjs?.get(PDFName.of('Im0'))) as PDFRawStream
    expect((img.dict.get(PDFName.of('ColorSpace')) as PDFName).decodeText()).toBe('DeviceRGB')
    expect((img.dict.get(PDFName.of('Filter')) as PDFName).decodeText()).toBe('DCTDecode')
    expect((img.dict.get(PDFName.of('Width')) as PDFNumber).asNumber()).toBe(240)
    expect((img.dict.get(PDFName.of('Height')) as PDFNumber).asNumber()).toBe(240)
    expect(img.dict.has(PDFName.of('SMask'))).toBe(true)
  })

  it('skips ImageMask streams and enforces monotonic size guard', async () => {
    const doc = await PDFDocument.create()
    const tinyJpeg = new Uint8Array(100).fill(0x22)
    const jpegRef = doc.context.register(
      PDFRawStream.of(
        doc.context.obj({
          Type: 'XObject',
          Subtype: 'Image',
          Width: 200,
          Height: 200,
          ColorSpace: 'DeviceRGB',
          BitsPerComponent: 8,
          Filter: 'DCTDecode',
        }) as PDFDict,
        tinyJpeg,
      ),
    )
    const maskRef = doc.context.register(
      PDFRawStream.of(
        doc.context.obj({
          Type: 'XObject',
          Subtype: 'Image',
          Width: 200,
          Height: 200,
          BitsPerComponent: 1,
          ImageMask: PDFBool.True,
          Filter: 'FlateDecode',
        }) as PDFDict,
        new Uint8Array(deflateSync(new Uint8Array(5000))),
      ),
    )
    const page = doc.addPage([200, 200])
    page.node.set(
      PDFName.of('Resources'),
      doc.context.obj({ XObject: { Im0: jpegRef, ImMask: maskRef } }),
    )

    const input = await doc.save({ useObjectStreams: false })
    // Return larger output (500 > 100) so monotonic guard must reject it
    const recompressor = makeFakeRecompressor(500)
    const result = await compressPdfBytes(input, { preset: 'balanced' }, recompressor)

    expect(result.stats.imagesRecompressed).toBe(0)
    expect(recompressor.encodeRgbaToJpeg).not.toHaveBeenCalled()
  })
})
