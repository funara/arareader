import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PDFDocument } from 'pdf-lib'

const { handlers, showSaveDialog, makeWebContents } = vi.hoisted(() => {
  const handlers = new Map<
    string,
    (event: { sender: { id: number } }, ...args: unknown[]) => unknown
  >()
  const showSaveDialog = vi.fn()
  let nextId = 1
  const makeWebContents = () => {
    const listeners = new Map<string, Array<() => void>>()
    return {
      id: nextId++,
      once: vi.fn((event: string, cb: () => void) => {
        const list = listeners.get(event) ?? []
        list.push(cb)
        listeners.set(event, list)
      }),
      on: vi.fn(),
      setWindowOpenHandler: vi.fn(),
    }
  }
  return { handlers, showSaveDialog, makeWebContents }
})

vi.mock('electron', () => ({
  app: { on: vi.fn(), whenReady: vi.fn(() => new Promise(() => {})) },
  dialog: { showSaveDialog, showMessageBox: vi.fn() },
  nativeTheme: { shouldUseDarkColors: true },
  shell: {},
  BrowserWindow: class {
    static fromWebContents = vi.fn(() => null)
    static getFocusedWindow = vi.fn(() => null)
  },
  WebContentsView: class {
    webContents = makeWebContents()
    setBackgroundColor = vi.fn()
  },
  ipcMain: {
    handle: vi.fn(
      (
        channel: string,
        handler: (event: { sender: { id: number } }, ...args: unknown[]) => unknown,
      ) => {
        handlers.set(channel, handler)
      },
    ),
    on: vi.fn(),
  },
}))

import { createPdfView } from '../src/main/pdf-main'
import { PDF_CHANNELS, PDF_SOURCE_CONFLICT_ERROR } from '../src/shared/ipc'

const invoke = (channel: string, wc: { id: number }, payload: unknown) =>
  Promise.resolve(handlers.get(channel)?.({ sender: { id: wc.id } }, payload))

const SAMPLE_LINES = [
  { text: 'Invoice', words: [{ text: 'Invoice', x: 0.1, y: 0.1, width: 0.2, height: 0.04 }] },
]

describe('OCR IPC handlers', () => {
  let dir: string
  let source: string
  let other: string
  let dest: string

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'arareader-ocr-ipc-'))
    source = join(dir, 'scan.pdf')
    other = join(dir, 'other.pdf')
    dest = join(dir, 'scan-ocr.pdf')
    const doc = await PDFDocument.create()
    doc.addPage([300, 400])
    const bytes = await doc.save({ useObjectStreams: false })
    writeFileSync(source, bytes)
    writeFileSync(other, bytes)
    showSaveDialog.mockReset()
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('enforces path grants on ocrEmbedText', async () => {
    const view = createPdfView(source)
    expect(
      await invoke(PDF_CHANNELS.ocrEmbedText, view.webContents, {
        path: other,
        pageIndex: 0,
        lines: SAMPLE_LINES,
        mode: 'save-as',
      }),
    ).toEqual({ ok: false, error: 'pdf: path not granted to this view' })
  })

  it('saves searchable PDF via save-as and handles cancel', async () => {
    const view = createPdfView(source)
    const wc = view.webContents

    showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: undefined })
    expect(
      await invoke(PDF_CHANNELS.ocrEmbedText, wc, {
        path: source,
        pageIndex: 0,
        lines: SAMPLE_LINES,
        mode: 'save-as',
      }),
    ).toEqual({ ok: true, canceled: true })

    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: dest })
    const saved = (await invoke(PDF_CHANNELS.ocrEmbedText, wc, {
      path: source,
      pageIndex: 0,
      lines: SAMPLE_LINES,
      mode: 'save-as',
    })) as { ok: true; savedPath: string; replaced: boolean; wordCount: number }
    expect(saved.ok).toBe(true)
    expect(saved.replaced).toBe(false)
    expect(saved.wordCount).toBe(1)
    const reloaded = await PDFDocument.load(new Uint8Array(readFileSync(dest)))
    expect(reloaded.getPageCount()).toBe(1)
  })

  it('rejects replace on stale sourceVersion and succeeds at current sourceVersion', async () => {
    const view = createPdfView(source)
    const wc = view.webContents
    const loaded = (await invoke(PDF_CHANNELS.readFile, wc, source)) as { sourceVersion: string }

    expect(
      await invoke(PDF_CHANNELS.ocrEmbedText, wc, {
        path: source,
        sourceVersion: 'stale',
        pageIndex: 0,
        lines: SAMPLE_LINES,
        mode: 'replace',
      }),
    ).toEqual({ ok: false, error: PDF_SOURCE_CONFLICT_ERROR })

    const replaced = (await invoke(PDF_CHANNELS.ocrEmbedText, wc, {
      path: source,
      sourceVersion: loaded.sourceVersion,
      pageIndex: 0,
      lines: SAMPLE_LINES,
      mode: 'replace',
    })) as { ok: true; savedPath: string; replaced: boolean; wordCount: number }
    expect(replaced.ok).toBe(true)
    expect(replaced.replaced).toBe(true)
    expect(replaced.wordCount).toBe(1)
  })

  it('rejects invalid ocrRunLocal requests', async () => {
    const view = createPdfView(source)
    expect(
      await invoke(PDF_CHANNELS.ocrRunLocal, view.webContents, {
        image: '',
        imageWidth: 100,
        imageHeight: 100,
      }),
    ).toEqual({ ok: false, error: 'Invalid OCR image request.' })
  })
})
