import { inflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { PDFDocument, PDFName, PDFRawStream, degrees } from 'pdf-lib'
import { embedOcrTextLayerBytes } from '../src/main/ocr-pdf'

function decodePageContent(doc: PDFDocument, pageIndex: number): string {
  const page = doc.getPage(pageIndex)
  const contents = page.node.get(PDFName.of('Contents'))
  const obj = doc.context.lookup(contents)
  if (obj instanceof PDFRawStream) {
    return inflateSync(obj.contents).toString('latin1')
  }
  return ''
}

describe('embedOcrTextLayerBytes', () => {
  it.each([0, 90, 180, 270])(
    'embeds invisible 3 Tr text layer across %d deg rotation and reloads cleanly',
    async (rot) => {
      const doc = await PDFDocument.create()
      const page = doc.addPage([600, 800])
      page.setRotation(degrees(rot))
      const input = await doc.save({ useObjectStreams: false })

      const res = await embedOcrTextLayerBytes(input, 0, [
        {
          text: 'Hello “World” 你好',
          words: [
            { text: 'Hello', x: 0.1, y: 0.1, width: 0.12, height: 0.03 },
            { text: '“World”', x: 0.24, y: 0.1, width: 0.15, height: 0.03 },
            { text: '你好', x: 0.42, y: 0.1, width: 0.08, height: 0.03 },
          ],
        },
      ])

      // Non-WinAnsi glyphs dropped without throwing
      expect(res.wordCount).toBe(2)

      const reloaded = await PDFDocument.load(res.bytes)
      expect(reloaded.getPageCount()).toBe(1)
      const streamText = decodePageContent(reloaded, 0)
      expect(streamText).toContain('3 Tr')
      expect(streamText).toContain('/AraOcrF0')
      expect(streamText).toContain('Tj')
    },
  )

  it('throws on out-of-range page index', async () => {
    const doc = await PDFDocument.create()
    doc.addPage([200, 200])
    const input = await doc.save({ useObjectStreams: false })
    await expect(embedOcrTextLayerBytes(input, 5, [])).rejects.toThrow(/Invalid page index/)
  })
})
