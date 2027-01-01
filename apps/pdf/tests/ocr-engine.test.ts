import { describe, expect, it } from 'vitest'
import {
  parseMacVisionJson,
  parseTesseractTsv,
  parseWinOcrJson,
  runLocalOcr,
} from '../src/main/ocr-engine'

describe('parseWinOcrJson', () => {
  it('handles PowerShell single-object quirk and normalizes pixel bounds', () => {
    const raw = JSON.stringify({
      Text: 'Hello',
      Lines: {
        Text: 'Hello',
        Words: { Text: 'Hello', X: 100, Y: 200, Width: 300, Height: 40 },
      },
    })
    const parsed = parseWinOcrJson(raw, 1000, 1000)
    expect(parsed.text).toBe('Hello')
    expect(parsed.lines).toHaveLength(1)
    expect(parsed.lines[0]?.words[0]).toEqual({
      text: 'Hello',
      x: 0.1,
      y: 0.2,
      width: 0.3,
      height: 0.04,
    })
  })

  it('clamps out-of-range coordinates to [0, 1]', () => {
    const raw = JSON.stringify({
      Text: 'Edge',
      Lines: [
        {
          Text: 'Edge',
          Words: [{ Text: 'Edge', X: -10, Y: 1200, Width: 5000, Height: 200 }],
        },
      ],
    })
    const parsed = parseWinOcrJson(raw, 1000, 1000)
    expect(parsed.lines[0]?.words[0]).toEqual({
      text: 'Edge',
      x: 0,
      y: 1,
      width: 1,
      height: 0.2,
    })
  })
})

describe('parseMacVisionJson', () => {
  it('splits line observations into proportional word boxes', () => {
    const raw = JSON.stringify([{ text: 'AB CD', x: 0.1, y: 0.2, width: 0.4, height: 0.05 }])
    const parsed = parseMacVisionJson(raw)
    expect(parsed.text).toBe('AB CD')
    expect(parsed.lines[0]?.words).toHaveLength(2)
    expect(parsed.lines[0]?.words[0]?.text).toBe('AB')
    expect(parsed.lines[0]?.words[1]?.text).toBe('CD')
    expect(parsed.lines[0]?.words[0]?.x).toBeCloseTo(0.1, 4)
    expect(parsed.lines[0]?.words[1]?.x).toBeCloseTo(0.3, 4)
  })
})

describe('parseTesseractTsv', () => {
  it('groups level-5 word rows by block/par/line and normalizes coordinates', () => {
    const tsv = [
      'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
      '4\t1\t1\t1\t1\t0\t10\t20\t200\t30\t-1\t',
      '5\t1\t1\t1\t1\t1\t100\t200\t80\t30\t95\tHello',
      '5\t1\t1\t1\t1\t2\t200\t200\t90\t30\t92\tWorld',
    ].join('\n')
    const parsed = parseTesseractTsv(tsv, 1000, 1000)
    expect(parsed.text).toBe('Hello World')
    expect(parsed.lines).toHaveLength(1)
    expect(parsed.lines[0]?.words[0]).toEqual({
      text: 'Hello',
      x: 0.1,
      y: 0.2,
      width: 0.08,
      height: 0.03,
    })
  })
})

describe('runLocalOcr validation', () => {
  it('rejects empty or invalid image inputs cleanly', async () => {
    expect(await runLocalOcr({ image: '', imageWidth: 100, imageHeight: 100 })).toEqual({
      ok: false,
      error: 'Invalid OCR image request.',
    })
    expect(await runLocalOcr({ image: 'AAAA', imageWidth: 0, imageHeight: 100 })).toEqual({
      ok: false,
      error: 'Invalid OCR image request.',
    })
  })
})
