import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type {
  OcrCapability,
  OcrLineResult,
  OcrRunLocalRequest,
  OcrRunLocalResult,
  OcrWordBox,
} from '../shared/ipc'

const execFileAsync = promisify(execFile)

const MAX_OCR_IMAGE_BYTES = 20 * 1024 * 1024
const SAFE_LANG_RE = /^[A-Za-z0-9_-]{2,20}$/

const clamp01 = (v: number): number => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0)

function toEncodedCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

function asArray<T>(value: T | T[] | null | undefined): T[] {
  if (Array.isArray(value)) return value
  if (value === null || value === undefined) return []
  return [value]
}

/**
 * Parse JSON produced by Windows.Media.Ocr PowerShell script.
 * Handles PowerShell's quirk where single-element arrays serialize as objects.
 */
export function parseWinOcrJson(
  raw: string,
  imageWidth: number,
  imageHeight: number,
): { text: string; lines: OcrLineResult[] } {
  if (!raw.trim() || imageWidth <= 0 || imageHeight <= 0) return { text: '', lines: [] }
  const parsed = JSON.parse(raw) as {
    Text?: string
    Lines?:
      | {
          Text?: string
          Words?:
            | {
                Text?: string
                X?: number
                Y?: number
                Width?: number
                Height?: number
              }
            | Array<{
                Text?: string
                X?: number
                Y?: number
                Width?: number
                Height?: number
              }>
        }
      | Array<{
          Text?: string
          Words?:
            | {
                Text?: string
                X?: number
                Y?: number
                Width?: number
                Height?: number
              }
            | Array<{
                Text?: string
                X?: number
                Y?: number
                Width?: number
                Height?: number
              }>
        }>
  }

  const lines: OcrLineResult[] = []
  for (const line of asArray(parsed.Lines)) {
    const words: OcrWordBox[] = []
    for (const w of asArray(line.Words)) {
      const text = typeof w.Text === 'string' ? w.Text.trim() : ''
      if (!text) continue
      const x = clamp01((Number(w.X) || 0) / imageWidth)
      const y = clamp01((Number(w.Y) || 0) / imageHeight)
      const width = clamp01((Number(w.Width) || 0) / imageWidth)
      const height = clamp01((Number(w.Height) || 0) / imageHeight)
      words.push({ text, x, y, width, height })
    }
    const lineText =
      typeof line.Text === 'string' ? line.Text.trim() : words.map((w) => w.text).join(' ')
    if (lineText || words.length > 0) lines.push({ text: lineText, words })
  }
  const text =
    lines.length > 0
      ? lines.map((l) => l.text).join('\n')
      : typeof parsed.Text === 'string'
        ? parsed.Text.trim()
        : ''
  return { text, lines }
}

/**
 * Parse JSON array emitted by macOS Vision Swift helper.
 * Coordinates are already normalized 0..1 with top-left origin.
 */
export function parseMacVisionJson(raw: string): { text: string; lines: OcrLineResult[] } {
  if (!raw.trim()) return { text: '', lines: [] }
  const items = JSON.parse(raw) as Array<{
    text?: string
    x?: number
    y?: number
    width?: number
    height?: number
  }>
  if (!Array.isArray(items)) return { text: '', lines: [] }
  const lines: OcrLineResult[] = []
  for (const item of items) {
    const text = typeof item.text === 'string' ? item.text.trim() : ''
    if (!text) continue
    const x = clamp01(Number(item.x) || 0)
    const y = clamp01(Number(item.y) || 0)
    const width = clamp01(Number(item.width) || 0)
    const height = clamp01(Number(item.height) || 0)
    const parts = text.split(/\s+/).filter(Boolean)
    const totalChars = parts.reduce((sum, p) => sum + p.length, 0) || 1
    let cursor = x
    const words: OcrWordBox[] = parts.map((part, idx) => {
      const share = part.length / totalChars
      const w = idx === parts.length - 1 ? Math.max(0, x + width - cursor) : width * share
      const word: OcrWordBox = { text: part, x: cursor, y, width: w, height }
      cursor += w
      return word
    })
    lines.push({ text, words })
  }
  return { text: lines.map((l) => l.text).join('\n'), lines }
}

/**
 * Parse `tesseract <img.png> stdout tsv` output (level 5 word rows).
 */
export function parseTesseractTsv(
  tsv: string,
  imageWidth: number,
  imageHeight: number,
): { text: string; lines: OcrLineResult[] } {
  if (!tsv.trim() || imageWidth <= 0 || imageHeight <= 0) return { text: '', lines: [] }
  const grouped = new Map<string, OcrWordBox[]>()
  const rows = tsv.split(/\r?\n/)
  for (let i = 1; i < rows.length; i++) {
    const cols = rows[i]!.split('\t')
    if (cols.length < 12) continue
    if (cols[0] !== '5') continue
    const wordText = cols[11]?.trim() ?? ''
    if (!wordText) continue
    const key = `${cols[2]}:${cols[3]}:${cols[4]}`
    const x = clamp01((Number(cols[6]) || 0) / imageWidth)
    const y = clamp01((Number(cols[7]) || 0) / imageHeight)
    const width = clamp01((Number(cols[8]) || 0) / imageWidth)
    const height = clamp01((Number(cols[9]) || 0) / imageHeight)
    const list = grouped.get(key) ?? []
    list.push({ text: wordText, x, y, width, height })
    grouped.set(key, list)
  }
  const lines: OcrLineResult[] = []
  for (const words of grouped.values()) {
    lines.push({ text: words.map((w) => w.text).join(' '), words })
  }
  return { text: lines.map((l) => l.text).join('\n'), lines }
}

const WIN_CAPS_SCRIPT = `
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
[void][Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$langs = @([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag })
@{ languages = $langs } | ConvertTo-Json -Compress
`

const WIN_OCR_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
[void][Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
[void][Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
[void][Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime]
[void][Windows.Graphics.Imaging.SoftwareBitmap, Windows.Foundation, ContentType=WindowsRuntime]
[void][Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime]

$awaiter = [WindowsRuntimeSystemExtensions].GetMember('GetAwaiter', 'Method', 'Public,Static') |
  Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' } |
  Select-Object -First 1

function Await-WinRt([object]$op, [Type]$t) {
  return $awaiter.MakeGenericMethod($t).Invoke($null, @($op)).GetResult()
}

$imgPath = $env:ARAREADER_OCR_IMG
$reqLang = $env:ARAREADER_OCR_LANG
$file = Await-WinRt ([Windows.Storage.StorageFile]::GetFileFromPathAsync($imgPath)) ([Windows.Storage.StorageFile])
$stream = Await-WinRt ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
try {
  $decoder = Await-WinRt ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bitmap = Await-WinRt ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $engine = $null
  if ($reqLang) {
    $langObj = [Windows.Globalization.Language]::new($reqLang)
    if ([Windows.Media.Ocr.OcrEngine]::IsLanguageSupported($langObj)) {
      $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($langObj)
    }
  }
  if (-not $engine) {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  }
  if (-not $engine) {
    throw 'No Windows OCR language pack is available.'
  }
  $result = Await-WinRt ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
  $linesOut = @()
  foreach ($line in $result.Lines) {
    $wordsOut = @()
    foreach ($word in $line.Words) {
      $wordsOut += @{
        Text = $word.Text
        X = $word.BoundingRect.X
        Y = $word.BoundingRect.Y
        Width = $word.BoundingRect.Width
        Height = $word.BoundingRect.Height
      }
    }
    $linesOut += @{ Text = $line.Text; Words = @($wordsOut) }
  }
  @{ Text = $result.Text; Lines = @($linesOut) } | ConvertTo-Json -Depth 6 -Compress
} finally {
  $stream.Dispose()
}
`

const MAC_VISION_SWIFT = `
import Foundation
import Vision
import CoreGraphics
import ImageIO

struct OcrItem: Codable {
  let text: String
  let x: Double
  let y: Double
  let width: Double
  let height: Double
}

let args = CommandLine.arguments
guard args.count >= 2 else { exit(1) }
let url = URL(fileURLWithPath: args[1])
guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
      let img = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
  fputs("Could not load image\\n", stderr)
  exit(2)
}

var items: [OcrItem] = []
let req = VNRecognizeTextRequest { request, _ in
  guard let obs = request.results as? [VNRecognizedTextObservation] else { return }
  for o in obs {
    guard let best = o.topCandidates(1).first else { continue }
    let b = o.boundingBox
    items.append(OcrItem(
      text: best.string,
      x: Double(b.origin.x),
      y: Double(1.0 - b.origin.y - b.size.height),
      width: Double(b.size.width),
      height: Double(b.size.height)
    ))
  }
}
req.recognitionLevel = .accurate
req.usesLanguageCorrection = true
if args.count >= 3 && !args[2].isEmpty {
  req.recognitionLanguages = [args[2]]
}

let handler = VNImageRequestHandler(cgImage: img, options: [:])
try handler.perform([req])
let data = try JSONEncoder().encode(items)
if let str = String(data: data, encoding: .utf8) {
  print(str)
}
`

let cachedCapability: Promise<OcrCapability> | null = null

export function getOcrCapability(): Promise<OcrCapability> {
  if (cachedCapability) return cachedCapability
  cachedCapability = detectCapability()
  return cachedCapability
}

async function detectCapability(): Promise<OcrCapability> {
  if (process.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-EncodedCommand',
          toEncodedCommand(WIN_CAPS_SCRIPT),
        ],
        { timeout: 10_000, windowsHide: true },
      )
      const parsed = JSON.parse(stdout.trim() || '{}') as { languages?: string | string[] }
      const languages = asArray(parsed.languages).filter((l) => typeof l === 'string' && l.trim())
      if (languages.length > 0) {
        return {
          available: true,
          engine: 'windows-ocr',
          detail: 'Windows OCR',
          languages,
        }
      }
      return {
        available: false,
        engine: 'windows-ocr',
        detail: 'No Windows OCR language pack installed. Use AI Vision OCR instead.',
        languages: [],
      }
    } catch {
      return {
        available: false,
        engine: 'none',
        detail: 'Windows OCR is unavailable on this system. Use AI Vision OCR instead.',
        languages: [],
      }
    }
  }

  if (process.platform === 'darwin') {
    if (existsSync('/usr/bin/swift')) {
      return {
        available: true,
        engine: 'macos-vision',
        detail: 'Apple Vision OCR',
        languages: ['en-US', 'id-ID'],
      }
    }
    return {
      available: false,
      engine: 'none',
      detail: 'Apple Vision CLI (/usr/bin/swift) is unavailable. Use AI Vision OCR instead.',
      languages: [],
    }
  }

  try {
    const { stdout } = await execFileAsync('tesseract', ['--list-langs'], { timeout: 5_000 })
    const langs = stdout
      .split(/\r?\n/)
      .slice(1)
      .map((l) => l.trim())
      .filter(Boolean)
    return {
      available: true,
      engine: 'linux-tesseract',
      detail: 'System Tesseract OCR',
      languages: langs,
    }
  } catch {
    return {
      available: false,
      engine: 'none',
      detail: 'Install tesseract-ocr (e.g. sudo apt install tesseract-ocr) or use AI Vision OCR.',
      languages: [],
    }
  }
}

export async function runLocalOcr(request: OcrRunLocalRequest): Promise<OcrRunLocalResult> {
  const { image, imageWidth, imageHeight, language } = request ?? {}
  if (
    typeof image !== 'string' ||
    image.length === 0 ||
    !Number.isFinite(imageWidth) ||
    !Number.isFinite(imageHeight) ||
    imageWidth <= 0 ||
    imageHeight <= 0
  ) {
    return { ok: false, error: 'Invalid OCR image request.' }
  }
  const pngBytes = Buffer.from(image, 'base64')
  if (pngBytes.length === 0 || pngBytes.length > MAX_OCR_IMAGE_BYTES) {
    return { ok: false, error: 'OCR image is empty or exceeds the 20 MB limit.' }
  }
  const safeLang =
    typeof language === 'string' && SAFE_LANG_RE.test(language.trim()) ? language.trim() : ''

  const cap = await getOcrCapability()
  if (!cap.available || cap.engine === 'none') {
    return { ok: false, error: cap.detail }
  }

  const tempDir = await mkdtemp(join(tmpdir(), 'arareader-ocr-'))
  const imgPath = join(tempDir, 'page.png')
  try {
    await writeFile(imgPath, pngBytes)
    if (cap.engine === 'windows-ocr') {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-EncodedCommand',
          toEncodedCommand(WIN_OCR_SCRIPT),
        ],
        {
          timeout: 30_000,
          maxBuffer: 8 * 1024 * 1024,
          windowsHide: true,
          env: {
            ...process.env,
            ARAREADER_OCR_IMG: imgPath,
            ARAREADER_OCR_LANG: safeLang,
          },
        },
      )
      const parsed = parseWinOcrJson(stdout, imageWidth, imageHeight)
      return { ok: true, ...parsed, engine: 'windows-ocr' }
    }

    if (cap.engine === 'macos-vision') {
      const scriptPath = join(tempDir, 'ocr.swift')
      await writeFile(scriptPath, MAC_VISION_SWIFT, 'utf8')
      const { stdout } = await execFileAsync('/usr/bin/swift', [scriptPath, imgPath, safeLang], {
        timeout: 30_000,
        maxBuffer: 8 * 1024 * 1024,
      })
      const parsed = parseMacVisionJson(stdout)
      return { ok: true, ...parsed, engine: 'macos-vision' }
    }

    const args = [imgPath, 'stdout', '--psm', '3', ...(safeLang ? ['-l', safeLang] : []), 'tsv']
    const { stdout } = await execFileAsync('tesseract', args, {
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
    })
    const parsed = parseTesseractTsv(stdout, imageWidth, imageHeight)
    return { ok: true, ...parsed, engine: 'linux-tesseract' }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}
