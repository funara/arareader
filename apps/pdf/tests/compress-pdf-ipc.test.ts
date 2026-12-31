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
      emitDestroyed: () => {
        for (const cb of listeners.get('destroyed') ?? []) cb()
      },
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

describe('compress PDF IPC handlers', () => {
  let dir: string
  let source: string
  let other: string
  let dest: string

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'arareader-compress-ipc-'))
    source = join(dir, 'source.pdf')
    other = join(dir, 'other.pdf')
    dest = join(dir, 'source-compressed.pdf')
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

  it('enforces per-view path grants on preview and save', async () => {
    const view = createPdfView(source)
    const wc = view.webContents

    expect(
      await invoke(PDF_CHANNELS.compressPreview, wc, {
        path: other,
        options: { preset: 'lossless' },
      }),
    ).toEqual({ ok: false, error: 'pdf: path not granted to this view' })

    expect(
      await invoke(PDF_CHANNELS.compressSave, wc, {
        path: other,
        options: { preset: 'lossless' },
        mode: 'save-as',
      }),
    ).toEqual({ ok: false, error: 'pdf: path not granted to this view' })
  })

  it('previews, saves-as atomically, handles cancel, and discards preview', async () => {
    const view = createPdfView(source)
    const wc = view.webContents

    const preview = (await invoke(PDF_CHANNELS.compressPreview, wc, {
      path: source,
      options: { preset: 'lossless' },
    })) as {
      ok: true
      previewId: string
      stats: { originalBytes: number; compressedBytes: number }
    }
    expect(preview.ok).toBe(true)
    expect(preview.previewId).toBeTruthy()
    expect(preview.stats.originalBytes).toBeGreaterThan(0)

    // Cancel save-as
    showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: undefined })
    expect(
      await invoke(PDF_CHANNELS.compressSave, wc, {
        path: source,
        previewId: preview.previewId,
        options: { preset: 'lossless' },
        mode: 'save-as',
      }),
    ).toEqual({ ok: true, canceled: true })

    // Complete save-as
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: dest })
    const saved = (await invoke(PDF_CHANNELS.compressSave, wc, {
      path: source,
      previewId: preview.previewId,
      options: { preset: 'lossless' },
      mode: 'save-as',
    })) as { ok: true; savedPath: string; replaced: boolean }
    expect(saved.ok).toBe(true)
    expect(saved.savedPath).toBe(dest)
    expect(saved.replaced).toBe(false)
    const reloaded = await PDFDocument.load(new Uint8Array(readFileSync(dest)))
    expect(reloaded.getPageCount()).toBe(1)

    // Discard preview does not throw
    await expect(
      invoke(PDF_CHANNELS.compressDiscardPreview, wc, { previewId: preview.previewId }),
    ).resolves.toBeUndefined()
  })

  it('rejects replace on stale sourceVersion and succeeds at current sourceVersion', async () => {
    const view = createPdfView(source)
    const wc = view.webContents
    const loaded = (await invoke(PDF_CHANNELS.readFile, wc, source)) as { sourceVersion: string }

    expect(
      await invoke(PDF_CHANNELS.compressSave, wc, {
        path: source,
        sourceVersion: 'stale-version',
        options: { preset: 'lossless' },
        mode: 'replace',
      }),
    ).toEqual({ ok: false, error: PDF_SOURCE_CONFLICT_ERROR })

    const replaced = (await invoke(PDF_CHANNELS.compressSave, wc, {
      path: source,
      sourceVersion: loaded.sourceVersion,
      options: { preset: 'lossless' },
      mode: 'replace',
    })) as { ok: true; savedPath: string; replaced: boolean }
    expect(replaced.ok).toBe(true)
    expect(replaced.replaced).toBe(true)
    expect(replaced.savedPath).toBe(source)
  })
})
