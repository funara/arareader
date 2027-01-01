import { PDFArray, PDFDict, PDFDocument, PDFName, StandardFonts } from 'pdf-lib'
import type { OcrLineResult } from '../shared/ipc'

const num = (v: number): string => (Math.round(v * 100) / 100).toString()
const clamp = (v: number, min: number, max: number): number => Math.min(max, Math.max(min, v))

const CHAR_REPLACEMENTS: Record<string, string> = {
  '\u2018': "'",
  '\u2019': "'",
  '\u201c': '"',
  '\u201d': '"',
  '\u2013': '-',
  '\u2014': '-',
  '\u2026': '...',
  '\u00a0': ' ',
}

function toWinAnsiSafe(input: string): string {
  let out = ''
  for (const ch of input) {
    const mapped = CHAR_REPLACEMENTS[ch] ?? ch
    for (const c of mapped) {
      const code = c.charCodeAt(0)
      if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff)) {
        out += c
      }
    }
  }
  return out.trim()
}

interface PlacedWord {
  tx: number
  ty: number
  boxW: number
  boxH: number
  angleRad: number
}

/**
 * Map a normalized top-left box `(x, y, w, h)` in displayed page space
 * to unrotated PDF user space across all 4 `/Rotate` orientations.
 */
function mapNormalizedBoxToPdf(
  x: number,
  y: number,
  w: number,
  h: number,
  pw: number,
  ph: number,
  rot: number,
): PlacedWord {
  if (rot === 90) {
    // Viewer rotates +90° CW: displayed X runs down (-Y), displayed Y runs right (+X)
    return {
      tx: (y + h * 0.82) * pw,
      ty: (1 - x) * ph,
      boxW: w * ph,
      boxH: h * pw,
      angleRad: -Math.PI / 2,
    }
  }
  if (rot === 180) {
    return {
      tx: (1 - x) * pw,
      ty: (y + h * 0.82) * ph,
      boxW: w * pw,
      boxH: h * ph,
      angleRad: Math.PI,
    }
  }
  if (rot === 270) {
    return {
      tx: (1 - (y + h * 0.82)) * pw,
      ty: x * ph,
      boxW: w * ph,
      boxH: h * pw,
      angleRad: Math.PI / 2,
    }
  }
  return {
    tx: x * pw,
    ty: ph - (y + h * 0.82) * ph,
    boxW: w * pw,
    boxH: h * ph,
    angleRad: 0,
  }
}

/**
 * Embed an invisible searchable text layer (`3 Tr`) onto one PDF page using `pdf-lib`.
 * Original page content and image streams stay untouched.
 */
export async function embedOcrTextLayerBytes(
  bytes: Uint8Array,
  pageIndex: number,
  lines: OcrLineResult[],
): Promise<{ bytes: Uint8Array; wordCount: number }> {
  const pdfDoc = await PDFDocument.load(bytes, { updateMetadata: false })
  const pageCount = pdfDoc.getPageCount()
  if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= pageCount) {
    throw new Error('Invalid page index for OCR text layer.')
  }

  const page = pdfDoc.getPage(pageIndex)
  const { width: pw, height: ph } = page.getSize()
  const rot = ((page.getRotation().angle % 360) + 360) % 360
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica)

  const ctx = pdfDoc.context
  let resources = page.node.Resources()
  if (!resources) {
    resources = ctx.obj({})
    page.node.set(PDFName.of('Resources'), resources)
  }
  let fonts = ctx.lookup(resources.get(PDFName.of('Font')))
  if (!(fonts instanceof PDFDict)) {
    fonts = ctx.obj({})
    resources.set(PDFName.of('Font'), fonts)
  }
  const fontDict = fonts as PDFDict
  let fontKey = 'AraOcrF0'
  let seq = 0
  while (fontDict.has(PDFName.of(fontKey))) {
    fontKey = `AraOcrF${++seq}`
  }
  fontDict.set(PDFName.of(fontKey), font.ref)

  const ops: string[] = ['q', 'BT', '3 Tr']
  let wordCount = 0

  for (const line of lines) {
    for (const word of line.words) {
      const clean = toWinAnsiSafe(word.text)
      if (!clean) continue
      const placed = mapNormalizedBoxToPdf(word.x, word.y, word.width, word.height, pw, ph, rot)
      const fontSize = Math.max(4, placed.boxH * 0.85)
      const measuredW = font.widthOfTextAtSize(clean, fontSize)
      const tz = measuredW > 0.1 ? clamp((placed.boxW / measuredW) * 100, 20, 400) : 100
      const cos = Math.cos(placed.angleRad)
      const sin = Math.sin(placed.angleRad)
      const hex = font.encodeText(clean).toString()
      ops.push(
        `/${fontKey} ${num(fontSize)} Tf ${num(tz)} Tz ${num(cos)} ${num(sin)} ${num(-sin)} ${num(cos)} ${num(placed.tx)} ${num(placed.ty)} Tm ${hex} Tj`,
      )
      wordCount++
    }
  }

  ops.push('ET', 'Q')

  if (wordCount === 0) {
    return { bytes: await pdfDoc.save({ useObjectStreams: false }), wordCount: 0 }
  }

  const streamRef = ctx.register(ctx.flateStream(ops.join('\n')))
  const existingContents = page.node.get(PDFName.of('Contents'))
  if (!existingContents) {
    page.node.set(PDFName.of('Contents'), streamRef)
  } else {
    const looked = ctx.lookup(existingContents)
    if (looked instanceof PDFArray) {
      looked.push(streamRef)
    } else {
      page.node.set(PDFName.of('Contents'), ctx.obj([existingContents, streamRef]))
    }
  }

  return { bytes: await pdfDoc.save({ useObjectStreams: false }), wordCount }
}
