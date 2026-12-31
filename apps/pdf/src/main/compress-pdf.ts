import { createHash } from 'node:crypto'
import { deflateSync, inflateSync } from 'node:zlib'
import {
  PDFArray,
  PDFBool,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
} from 'pdf-lib'
import type { CompressPdfOptions, CompressPdfStats } from '../shared/ipc'

export interface ImageRecompressor {
  recompressJpeg(
    jpegBytes: Uint8Array,
    targetWidth: number,
    targetHeight: number,
    quality: number,
  ): Uint8Array | null
  encodeRgbaToJpeg(
    bgraPixels: Uint8Array,
    srcWidth: number,
    srcHeight: number,
    targetWidth: number,
    targetHeight: number,
    quality: number,
  ): Uint8Array | null
}

export interface ResolvedCompressOptions {
  recompressImages: boolean
  maxDpi: number
  maxImagePx: number
  imageQuality: number
  stripMetadata: boolean
  stripExtraData: boolean
}

const MAX_PIXELS = 64_000_000
const MIN_RECOMPRESS_DIM = 96
const MAX_CONTENT_INFLATE = 8 * 1024 * 1024
const MAX_STREAM_RECOMPRESS_IN = 16 * 1024 * 1024
const MAX_STREAM_RECOMPRESS_OUT = 32 * 1024 * 1024
const MAX_FORM_DEPTH = 4

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

export function resolveCompressOptions(options: CompressPdfOptions): ResolvedCompressOptions {
  const stripExtraData = options.stripExtraData ?? true
  switch (options.preset) {
    case 'lossless':
      return {
        recompressImages: false,
        maxDpi: 0,
        maxImagePx: 0,
        imageQuality: 100,
        stripMetadata: Boolean(options.stripMetadata),
        stripExtraData,
      }
    case 'smallest':
      return {
        recompressImages: true,
        maxDpi: 120,
        maxImagePx: 1500,
        imageQuality: 68,
        stripMetadata: options.stripMetadata ?? true,
        stripExtraData,
      }
    case 'custom': {
      const maxDpi = clamp(Math.round(options.maxDpi ?? 180), 72, 300)
      return {
        recompressImages: true,
        maxDpi,
        maxImagePx: Math.round(maxDpi * 12),
        imageQuality: clamp(Math.round(options.imageQuality ?? 82), 30, 95),
        stripMetadata: Boolean(options.stripMetadata),
        stripExtraData,
      }
    }
    case 'balanced':
    default:
      return {
        recompressImages: true,
        maxDpi: 200,
        maxImagePx: 2400,
        imageQuality: 85,
        stripMetadata: Boolean(options.stripMetadata),
        stripExtraData,
      }
  }
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

/**
 * Undo PNG row predictor filters (0=None, 1=Sub, 2=Up, 3=Average, 4=Paeth).
 * Returns tightly-packed width * height * channels bytes, or null on malformed data.
 */
export function unfilterPngRows(
  decoded: Uint8Array,
  width: number,
  height: number,
  channels: number,
): Uint8Array | null {
  if (width <= 0 || height <= 0 || channels <= 0) return null
  const stride = width * channels
  const rowLen = 1 + stride
  if (decoded.length !== height * rowLen) return null
  const out = new Uint8Array(height * stride)
  for (let y = 0; y < height; y++) {
    const srcOff = y * rowLen
    const dstOff = y * stride
    const filter = decoded[srcOff]!
    for (let x = 0; x < stride; x++) {
      const raw = decoded[srcOff + 1 + x]!
      const a = x >= channels ? out[dstOff + x - channels]! : 0
      const b = y > 0 ? out[dstOff - stride + x]! : 0
      const c = y > 0 && x >= channels ? out[dstOff - stride + x - channels]! : 0
      switch (filter) {
        case 0:
          out[dstOff + x] = raw
          break
        case 1:
          out[dstOff + x] = (raw + a) & 0xff
          break
        case 2:
          out[dstOff + x] = (raw + b) & 0xff
          break
        case 3:
          out[dstOff + x] = (raw + ((a + b) >>> 1)) & 0xff
          break
        case 4:
          out[dstOff + x] = (raw + paethPredictor(a, b, c)) & 0xff
          break
        default:
          return null
      }
    }
  }
  return out
}

function filtersOf(dict: PDFDict, ctx: PDFDocument['context']): string[] {
  const raw = ctx.lookup(dict.get(PDFName.of('Filter')))
  if (raw instanceof PDFName) return [raw.decodeText()]
  if (!(raw instanceof PDFArray)) return []
  const out: string[] = []
  for (let i = 0; i < raw.size(); i++) {
    const name = ctx.lookup(raw.get(i))
    if (!(name instanceof PDFName)) return []
    out.push(name.decodeText())
  }
  return out
}

function predictorOf(dict: PDFDict, ctx: PDFDocument['context']): number {
  const rawParms = ctx.lookup(dict.get(PDFName.of('DecodeParms')))
  const first =
    rawParms instanceof PDFArray && rawParms.size() > 0 ? ctx.lookup(rawParms.get(0)) : undefined
  const parms =
    rawParms instanceof PDFDict ? rawParms : first instanceof PDFDict ? first : undefined
  if (!parms) return 1
  const val = ctx.lookup(parms.get(PDFName.of('Predictor')))
  return val instanceof PDFNumber ? val.asNumber() : 1
}

type Affine = [number, number, number, number, number, number]
const IDENTITY: Affine = [1, 0, 0, 1, 0, 0]

function multiplyAffine(m1: Affine, m2: Affine): Affine {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ]
}

function decodeContentStream(stream: PDFRawStream, ctx: PDFDocument['context']): string | null {
  const filters = filtersOf(stream.dict, ctx)
  let bytes: Uint8Array
  if (filters.length === 0) {
    bytes = stream.contents
  } else if (filters.length === 1 && filters[0] === 'FlateDecode') {
    try {
      bytes = inflateSync(stream.contents, { maxOutputLength: MAX_CONTENT_INFLATE })
    } catch {
      return null
    }
  } else {
    return null
  }
  return Buffer.from(bytes).toString('latin1')
}

function scanContentOperators(
  text: string,
  xobjects: PDFDict | undefined,
  ctx: PDFDocument['context'],
  baseCtm: Affine,
  depth: number,
  sizes: Map<string, { maxW: number; maxH: number }>,
): void {
  if (!xobjects || depth > MAX_FORM_DEPTH) return
  const stack: Affine[] = []
  let ctm: Affine = baseCtm
  let nums: number[] = []
  let lastName: string | null = null

  // Match PDF operators, numbers, names, and skip comments/strings loosely
  const tokenRe = /%[^\r\n]*|\/([^\s/()<>[\]{}%]+)|[-+]?(?:\d+\.?\d*|\.\d+)|[A-Za-z*'"]+/g
  let match: RegExpExecArray | null
  while ((match = tokenRe.exec(text)) !== null) {
    const tok = match[0]
    if (tok.startsWith('%')) continue
    if (match[1] !== undefined) {
      lastName = match[1]
      continue
    }
    const asNum = Number(tok)
    if (Number.isFinite(asNum) && /^[-+.\d]/.test(tok)) {
      nums.push(asNum)
      if (nums.length > 6) nums = nums.slice(-6)
      continue
    }
    if (tok === 'q') {
      stack.push(ctm)
      nums = []
      lastName = null
    } else if (tok === 'Q') {
      ctm = stack.pop() ?? baseCtm
      nums = []
      lastName = null
    } else if (tok === 'cm' && nums.length >= 6) {
      const m = nums.slice(-6) as Affine
      ctm = multiplyAffine(ctm, m)
      nums = []
      lastName = null
    } else if (tok === 'Do' && lastName) {
      const entry = xobjects.get(PDFName.of(lastName))
      const obj = ctx.lookup(entry)
      if (obj instanceof PDFRawStream) {
        const subtypeObj = ctx.lookup(obj.dict.get(PDFName.of('Subtype')))
        const subtype = subtypeObj instanceof PDFName ? subtypeObj.decodeText() : undefined
        if (subtype === 'Image' && entry instanceof PDFRef) {
          const drawnW = Math.hypot(ctm[0], ctm[1])
          const drawnH = Math.hypot(ctm[2], ctm[3])
          if (Number.isFinite(drawnW) && Number.isFinite(drawnH) && drawnW > 0 && drawnH > 0) {
            const prev = sizes.get(entry.tag)
            if (prev) {
              prev.maxW = Math.max(prev.maxW, drawnW)
              prev.maxH = Math.max(prev.maxH, drawnH)
            } else {
              sizes.set(entry.tag, { maxW: drawnW, maxH: drawnH })
            }
          }
        } else if (subtype === 'Form') {
          const formMatrixObj = ctx.lookup(obj.dict.get(PDFName.of('Matrix')))
          let formCtm = ctm
          if (formMatrixObj instanceof PDFArray && formMatrixObj.size() === 6) {
            const vals: number[] = []
            for (let i = 0; i < 6; i++) {
              const n = ctx.lookup(formMatrixObj.get(i))
              if (n instanceof PDFNumber) vals.push(n.asNumber())
            }
            if (vals.length === 6) formCtm = multiplyAffine(ctm, vals as Affine)
          }
          const formRes = ctx.lookup(obj.dict.get(PDFName.of('Resources')))
          const formXObj =
            formRes instanceof PDFDict ? ctx.lookup(formRes.get(PDFName.of('XObject'))) : undefined
          const decoded = decodeContentStream(obj, ctx)
          if (decoded && formXObj instanceof PDFDict) {
            scanContentOperators(decoded, formXObj, ctx, formCtm, depth + 1, sizes)
          }
        }
      }
      nums = []
      lastName = null
    } else {
      nums = []
      lastName = null
    }
  }
}

function collectImageDisplaySizes(
  pdfDoc: PDFDocument,
): Map<string, { maxW: number; maxH: number }> {
  const ctx = pdfDoc.context
  const sizes = new Map<string, { maxW: number; maxH: number }>()
  for (const page of pdfDoc.getPages()) {
    const res = page.node.Resources()
    const xobjRaw = res ? ctx.lookup(res.get(PDFName.of('XObject'))) : undefined
    const xobjects = xobjRaw instanceof PDFDict ? xobjRaw : undefined
    if (!xobjects) continue
    const contentsRaw = ctx.lookup(page.node.get(PDFName.of('Contents')))
    const streams: PDFRawStream[] = []
    if (contentsRaw instanceof PDFRawStream) {
      streams.push(contentsRaw)
    } else if (contentsRaw instanceof PDFArray) {
      for (let i = 0; i < contentsRaw.size(); i++) {
        const item = ctx.lookup(contentsRaw.get(i))
        if (item instanceof PDFRawStream) streams.push(item)
      }
    }
    const parts: string[] = []
    for (const s of streams) {
      const decoded = decodeContentStream(s, ctx)
      if (decoded) parts.push(decoded)
    }
    if (parts.length > 0) {
      scanContentOperators(parts.join('\n'), xobjects, ctx, IDENTITY, 0, sizes)
    }
  }
  return sizes
}

function expandToBgra(
  pixels: Uint8Array,
  width: number,
  height: number,
  channels: 1 | 3,
): Uint8Array {
  const count = width * height
  const out = new Uint8Array(count * 4)
  if (channels === 1) {
    for (let i = 0; i < count; i++) {
      const v = pixels[i]!
      const o = i * 4
      out[o] = v
      out[o + 1] = v
      out[o + 2] = v
      out[o + 3] = 255
    }
  } else {
    for (let i = 0; i < count; i++) {
      const p = i * 3
      const o = i * 4
      out[o] = pixels[p + 2]! // B
      out[o + 1] = pixels[p + 1]! // G
      out[o + 2] = pixels[p]! // R
      out[o + 3] = 255
    }
  }
  return out
}

function imageDedupeHash(stream: PDFRawStream, ctx: PDFDocument['context']): string {
  const dict = stream.dict
  const hash = createHash('sha256')
  for (const key of [
    'Width',
    'Height',
    'ColorSpace',
    'BitsPerComponent',
    'Filter',
    'DecodeParms',
    'SMask',
    'Mask',
    'Decode',
    'ImageMask',
  ]) {
    const val = dict.get(PDFName.of(key))
    hash.update(key)
    hash.update('=')
    if (val instanceof PDFRef) {
      hash.update(val.tag)
    } else if (val !== undefined) {
      const resolved = ctx.lookup(val)
      hash.update(resolved ? resolved.toString() : val.toString())
    }
    hash.update(';')
  }
  hash.update(stream.contents)
  return hash.digest('hex')
}

function rewriteXObjectRefs(
  xobjects: PDFDict | undefined,
  replacements: Map<string, PDFRef>,
): void {
  if (!xobjects || replacements.size === 0) return
  for (const [name, value] of xobjects.entries()) {
    if (value instanceof PDFRef) {
      const canonical = replacements.get(value.tag)
      if (canonical) xobjects.set(name, canonical)
    }
  }
}

export async function compressPdfBytes(
  bytes: Uint8Array,
  options: CompressPdfOptions,
  recompressor?: ImageRecompressor,
): Promise<{ bytes: Uint8Array; stats: CompressPdfStats }> {
  const resolved = resolveCompressOptions(options)
  const pdfDoc = await PDFDocument.load(bytes, { updateMetadata: false })
  const ctx = pdfDoc.context
  const stats: CompressPdfStats = {
    originalBytes: bytes.byteLength,
    compressedBytes: bytes.byteLength,
    imagesRecompressed: 0,
    imagesDownsampled: 0,
    imagesDeduplicated: 0,
    streamsRecompressed: 0,
  }

  // Step A: Optional metadata & extra data cleanup
  const catalog = pdfDoc.catalog
  if (resolved.stripExtraData) {
    catalog.delete(PDFName.of('PieceInfo'))
    for (const page of pdfDoc.getPages()) {
      page.node.delete(PDFName.of('Thumb'))
      page.node.delete(PDFName.of('PieceInfo'))
    }
  }
  if (resolved.stripMetadata) {
    pdfDoc.setTitle('')
    pdfDoc.setAuthor('')
    pdfDoc.setSubject('')
    pdfDoc.setKeywords([])
    pdfDoc.setCreator('')
    pdfDoc.setProducer('')
    catalog.delete(PDFName.of('Metadata'))
  }

  // Step B: Smart image resize & JPEG recompression
  if (resolved.recompressImages && recompressor) {
    const displaySizes = collectImageDisplaySizes(pdfDoc)
    const entries = ctx.enumerateIndirectObjects()
    for (const [ref, obj] of entries) {
      if (!(obj instanceof PDFRawStream)) continue
      const dict = obj.dict
      const subtypeObj = ctx.lookup(dict.get(PDFName.of('Subtype')))
      if (!(subtypeObj instanceof PDFName) || subtypeObj.decodeText() !== 'Image') continue

      const imageMaskObj = ctx.lookup(dict.get(PDFName.of('ImageMask')))
      if (imageMaskObj instanceof PDFBool && imageMaskObj.asBoolean()) continue
      if (dict.has(PDFName.of('Mask')) || dict.has(PDFName.of('Decode'))) continue

      const bpcObj = ctx.lookup(dict.get(PDFName.of('BitsPerComponent')))
      if (!(bpcObj instanceof PDFNumber) || bpcObj.asNumber() !== 8) continue

      const csObj = ctx.lookup(dict.get(PDFName.of('ColorSpace')))
      const cs = csObj instanceof PDFName ? csObj.decodeText() : undefined
      if (cs !== 'DeviceRGB' && cs !== 'DeviceGray') continue

      const widthObj = ctx.lookup(dict.get(PDFName.of('Width')))
      const heightObj = ctx.lookup(dict.get(PDFName.of('Height')))
      const width = widthObj instanceof PDFNumber ? widthObj.asNumber() : 0
      const height = heightObj instanceof PDFNumber ? heightObj.asNumber() : 0
      if (width < MIN_RECOMPRESS_DIM || height < MIN_RECOMPRESS_DIM) continue
      if (width * height > MAX_PIXELS) continue

      const disp = displaySizes.get(ref.tag)
      let scale = Math.min(1, resolved.maxImagePx / Math.max(width, height))
      if (disp && disp.maxW > 0 && disp.maxH > 0) {
        const dpiW = Math.ceil((disp.maxW / 72) * resolved.maxDpi)
        const dpiH = Math.ceil((disp.maxH / 72) * resolved.maxDpi)
        scale = Math.min(scale, dpiW / width, dpiH / height)
      }
      const targetW = Math.max(1, Math.round(width * scale))
      const targetH = Math.max(1, Math.round(height * scale))
      const wasDownsampled = targetW < width || targetH < height

      const filters = filtersOf(dict, ctx)
      let newJpeg: Uint8Array | null = null
      if (filters.length === 1 && filters[0] === 'DCTDecode') {
        newJpeg = recompressor.recompressJpeg(obj.contents, targetW, targetH, resolved.imageQuality)
      } else if (filters.length === 0 || (filters.length === 1 && filters[0] === 'FlateDecode')) {
        const channels: 1 | 3 = cs === 'DeviceGray' ? 1 : 3
        const predictor = filters.length === 1 ? predictorOf(dict, ctx) : 1
        let rawPixels: Uint8Array | null = null
        if (predictor === 1) {
          const expected = width * height * channels
          if (filters.length === 0) {
            rawPixels = obj.contents.length === expected ? obj.contents : null
          } else {
            try {
              const inflated = inflateSync(obj.contents, { maxOutputLength: expected })
              rawPixels = inflated.length === expected ? inflated : null
            } catch {
              rawPixels = null
            }
          }
        } else if (predictor >= 10 && predictor <= 15 && filters.length === 1) {
          const expected = height * (width * channels + 1)
          try {
            const inflated = inflateSync(obj.contents, { maxOutputLength: expected })
            rawPixels = unfilterPngRows(inflated, width, height, channels)
          } catch {
            rawPixels = null
          }
        }
        if (rawPixels) {
          const bgra = expandToBgra(rawPixels, width, height, channels)
          newJpeg = recompressor.encodeRgbaToJpeg(
            bgra,
            width,
            height,
            targetW,
            targetH,
            resolved.imageQuality,
          )
        }
      }

      // Monotonic guard: only replace if strictly smaller by at least 5%
      if (!newJpeg || newJpeg.length === 0 || newJpeg.length >= obj.contents.length * 0.95) continue

      const nextDict = dict.clone(ctx)
      nextDict.set(PDFName.of('Width'), PDFNumber.of(targetW))
      nextDict.set(PDFName.of('Height'), PDFNumber.of(targetH))
      nextDict.set(PDFName.of('BitsPerComponent'), PDFNumber.of(8))
      // nativeImage.toJPEG always outputs 3-channel RGB JFIF
      nextDict.set(PDFName.of('ColorSpace'), PDFName.of('DeviceRGB'))
      nextDict.set(PDFName.of('Filter'), PDFName.of('DCTDecode'))
      nextDict.set(PDFName.of('Length'), PDFNumber.of(newJpeg.length))
      nextDict.delete(PDFName.of('DecodeParms'))
      ctx.assign(ref, PDFRawStream.of(nextDict, newJpeg))

      stats.imagesRecompressed++
      if (wasDownsampled) stats.imagesDownsampled++
    }
  }

  // Step C: Lossless image deduplication across pages and Form XObjects
  const seenImages = new Map<string, PDFRef>()
  const dupToCanonical = new Map<string, PDFRef>()
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream)) continue
    const subtypeObj = ctx.lookup(obj.dict.get(PDFName.of('Subtype')))
    if (!(subtypeObj instanceof PDFName) || subtypeObj.decodeText() !== 'Image') continue
    const hash = imageDedupeHash(obj, ctx)
    const canonical = seenImages.get(hash)
    if (canonical) {
      dupToCanonical.set(ref.tag, canonical)
    } else {
      seenImages.set(hash, ref)
    }
  }
  if (dupToCanonical.size > 0) {
    for (const page of pdfDoc.getPages()) {
      const res = page.node.Resources()
      const xobjRaw = res ? ctx.lookup(res.get(PDFName.of('XObject'))) : undefined
      rewriteXObjectRefs(xobjRaw instanceof PDFDict ? xobjRaw : undefined, dupToCanonical)
    }
    for (const [, obj] of ctx.enumerateIndirectObjects()) {
      if (!(obj instanceof PDFRawStream)) continue
      const subtypeObj = ctx.lookup(obj.dict.get(PDFName.of('Subtype')))
      if (!(subtypeObj instanceof PDFName) || subtypeObj.decodeText() !== 'Form') continue
      const res = ctx.lookup(obj.dict.get(PDFName.of('Resources')))
      const xobjRaw =
        res instanceof PDFDict ? ctx.lookup(res.get(PDFName.of('XObject'))) : undefined
      rewriteXObjectRefs(xobjRaw instanceof PDFDict ? xobjRaw : undefined, dupToCanonical)
    }
    for (const [ref] of ctx.enumerateIndirectObjects()) {
      if (dupToCanonical.has(ref.tag)) {
        ctx.delete(ref)
        stats.imagesDeduplicated++
      }
    }
  }

  // Step D: Lossless compression for non-image streams
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream)) continue
    const subtypeObj = ctx.lookup(obj.dict.get(PDFName.of('Subtype')))
    if (subtypeObj instanceof PDFName && subtypeObj.decodeText() === 'Image') continue
    const filters = filtersOf(obj.dict, ctx)
    const len = obj.contents.length
    if (filters.length === 0 && len > 64 && len < MAX_STREAM_RECOMPRESS_IN) {
      const deflated = deflateSync(obj.contents, { level: 9 })
      if (deflated.length < len) {
        const nextDict = obj.dict.clone(ctx)
        nextDict.set(PDFName.of('Filter'), PDFName.of('FlateDecode'))
        nextDict.set(PDFName.of('Length'), PDFNumber.of(deflated.length))
        ctx.assign(ref, PDFRawStream.of(nextDict, deflated))
        stats.streamsRecompressed++
      }
    } else if (
      filters.length === 1 &&
      filters[0] === 'FlateDecode' &&
      !obj.dict.has(PDFName.of('DecodeParms')) &&
      len > 256 &&
      len < MAX_STREAM_RECOMPRESS_IN
    ) {
      try {
        const inflated = inflateSync(obj.contents, { maxOutputLength: MAX_STREAM_RECOMPRESS_OUT })
        const deflated = deflateSync(inflated, { level: 9 })
        if (deflated.length < len - 128 && deflated.length < len * 0.95) {
          const nextDict = obj.dict.clone(ctx)
          nextDict.set(PDFName.of('Length'), PDFNumber.of(deflated.length))
          ctx.assign(ref, PDFRawStream.of(nextDict, deflated))
          stats.streamsRecompressed++
        }
      } catch {
        // Leave streams that cannot be cleanly re-inflated untouched
      }
    }
  }

  // Step E: Serialize with object streams (falling back if traditional xref is smaller)
  let best = await pdfDoc.save({ useObjectStreams: true, objectsPerTick: Infinity })
  if (best.byteLength > bytes.byteLength) {
    const plain = await pdfDoc.save({ useObjectStreams: false, objectsPerTick: Infinity })
    if (plain.byteLength < best.byteLength) best = plain
  }
  stats.compressedBytes = best.byteLength
  return { bytes: best, stats }
}
