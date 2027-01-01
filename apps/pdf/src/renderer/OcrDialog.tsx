import { useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import {
  activeProviderConfig,
  effectiveOcrModel,
  isProviderConfigured,
} from '@arareader/ai-provider'
import type { AiSettings } from '@arareader/ai-provider'
import type { OcrCapability, OcrLineResult } from '../shared/ipc'
import type { TFunc } from './i18n/locale'
import { DraggableModal } from './DraggableModal'

type OcrMode = 'local' | 'ai'
type OcrPageScope = 'current' | 'custom'

export interface OcrSessionState {
  mode: OcrMode
  pageScope: OcrPageScope
  customPage: string
  text: string
  lines: OcrLineResult[]
  resultMode: OcrMode | null
  resultPageNumber: number | null
  resultPageIndex: number | null
  hasRun: boolean
}

const AI_OCR_SYSTEM =
  'You are an accurate OCR transcription engine. Extract all visible text from the provided document page image verbatim. Preserve reading order, line breaks, and format tables as clean Markdown tables when present. Output only the extracted text with no preamble, explanation, or code fences.'

async function renderPageForOcr(
  doc: PDFDocumentProxy,
  pageIndex: number,
  rotation: number,
  scale: number,
  mime: 'image/png' | 'image/jpeg',
): Promise<{ base64: string; width: number; height: number }> {
  const page = await doc.getPage(pageIndex + 1)
  const viewport = page.getViewport({ scale, rotation: ((rotation % 360) + 360) % 360 })
  const canvas = document.createElement('canvas')
  try {
    canvas.width = Math.max(1, Math.floor(viewport.width))
    canvas.height = Math.max(1, Math.floor(viewport.height))
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('2d canvas context unavailable')
    if (mime === 'image/jpeg') {
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
    }
    await page.render({ canvas, viewport }).promise
    const dataUrl =
      mime === 'image/jpeg' ? canvas.toDataURL('image/jpeg', 0.82) : canvas.toDataURL('image/png')
    return {
      base64: dataUrl.split(',')[1] ?? '',
      width: canvas.width,
      height: canvas.height,
    }
  } finally {
    canvas.width = 0
    canvas.height = 0
  }
}

export function OcrDialog({
  doc,
  pageCount,
  currentPageNumber,
  resolvePage,
  filePath,
  sourceVersion,
  readOnly,
  initialState,
  onStateChange,
  t,
  onClose,
  onEmbedded,
}: {
  doc: PDFDocumentProxy
  pageCount: number
  currentPageNumber: number
  resolvePage: (pageNumber: number) => { origIdx: number; rotation: number } | null
  filePath: string
  sourceVersion: string
  readOnly: boolean
  initialState: OcrSessionState | null
  onStateChange: (state: OcrSessionState) => void
  t: TFunc
  onClose: () => void
  onEmbedded: (result: { replaced: boolean; savedPath: string }) => void
}): ReactElement {
  const [mode, setMode] = useState<OcrMode>(initialState?.mode ?? 'local')
  const [pageScope, setPageScope] = useState<OcrPageScope>(initialState?.pageScope ?? 'current')
  const [customPage, setCustomPage] = useState(
    initialState?.customPage ?? String(currentPageNumber),
  )
  const [capability, setCapability] = useState<OcrCapability | null>(null)
  const [aiSettings, setAiSettings] = useState<AiSettings | null>(null)

  const [running, setRunning] = useState(false)
  const [embedding, setEmbedding] = useState(false)
  const [text, setText] = useState(initialState?.text ?? '')
  const [lines, setLines] = useState<OcrLineResult[]>(initialState?.lines ?? [])
  const [resultMode, setResultMode] = useState<OcrMode | null>(initialState?.resultMode ?? null)
  const [resultPageNumber, setResultPageNumber] = useState<number | null>(
    initialState?.resultPageNumber ?? null,
  )
  const [resultPageIndex, setResultPageIndex] = useState<number | null>(
    initialState?.resultPageIndex ?? null,
  )
  const [hasRun, setHasRun] = useState(initialState?.hasRun ?? false)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [savedNotice, setSavedNotice] = useState<string | null>(null)

  // Keep parent session in sync so reopening OCR on the same file preserves output
  useEffect(() => {
    onStateChange({
      mode,
      pageScope,
      customPage,
      text,
      lines,
      resultMode,
      resultPageNumber,
      resultPageIndex,
      hasRun,
    })
  }, [
    mode,
    pageScope,
    customPage,
    text,
    lines,
    resultMode,
    resultPageNumber,
    resultPageIndex,
    hasRun,
    onStateChange,
  ])

  useEffect(() => {
    let active = true
    void window.pdfApi
      .ocrStatus()
      .then((cap) => {
        if (active) setCapability(cap)
      })
      .catch(() => {})
    void window.pdfApi
      .getAiSettings()
      .then((s) => {
        if (active) setAiSettings(s)
      })
      .catch(() => {})
    const unsub = window.pdfApi.onAiSettingsChanged((s) => setAiSettings(s))
    return () => {
      active = false
      unsub()
    }
  }, [])

  const aiActive = aiSettings ? activeProviderConfig(aiSettings) : null
  const aiConfigured = aiSettings ? isProviderConfigured(aiSettings) : false
  const ocrModelId = aiActive ? effectiveOcrModel(aiActive.config) : ''

  const parsedCustom = Math.trunc(Number(customPage))
  const validCustom =
    Number.isFinite(parsedCustom) && parsedCustom >= 1 && parsedCustom <= pageCount
  const targetPageNumber = pageScope === 'current' ? currentPageNumber : parsedCustom
  const targetInfo =
    targetPageNumber >= 1 && targetPageNumber <= pageCount ? resolvePage(targetPageNumber) : null

  const canRun =
    !running &&
    !embedding &&
    targetInfo !== null &&
    (mode === 'local'
      ? Boolean(capability?.available)
      : aiConfigured && Boolean(window.pdfApi.aiChat))

  const handleRun = async () => {
    if (!canRun || !targetInfo) return
    setRunning(true)
    setError(null)
    setSavedNotice(null)
    setCopied(false)
    try {
      if (mode === 'local') {
        const rendered = await renderPageForOcr(
          doc,
          targetInfo.origIdx,
          targetInfo.rotation,
          200 / 72,
          'image/png',
        )
        const res = await window.pdfApi.ocrRunLocal({
          image: rendered.base64,
          imageWidth: rendered.width,
          imageHeight: rendered.height,
        })
        if (!res.ok) {
          setError(res.error)
          return
        }
        setText(res.text)
        setLines(res.lines)
        setResultMode('local')
        setResultPageNumber(targetPageNumber)
        setResultPageIndex(targetInfo.origIdx)
        setHasRun(true)
      } else {
        if (!window.pdfApi.aiChat) {
          setError('AI Vision OCR is unavailable in this build.')
          return
        }
        const rendered = await renderPageForOcr(
          doc,
          targetInfo.origIdx,
          targetInfo.rotation,
          150 / 72,
          'image/jpeg',
        )
        const res = await window.pdfApi.aiChat({
          system: AI_OCR_SYSTEM,
          user: `Transcribe all text from page ${targetPageNumber}.`,
          images: [{ base64: rendered.base64, mime: 'image/jpeg' }],
          useOcrModel: true,
        })
        if (!res.ok) {
          setError(res.error ?? 'AI OCR request failed.')
          return
        }
        setText((res.content ?? '').trim())
        setLines([])
        setResultMode('ai')
        setResultPageNumber(targetPageNumber)
        setResultPageIndex(targetInfo.origIdx)
        setHasRun(true)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setRunning(false)
    }
  }

  const handleCopy = async () => {
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    } catch {
      // Ignore clipboard write failure
    }
  }

  const handleExportTxt = async () => {
    if (!text) return
    const stem = filePath.replace(/^.*[/\\]/, '').replace(/\.pdf$/i, '') || 'page'
    await window.pdfApi.exportText({
      text,
      suggestedName: `${stem}-p${resultPageNumber ?? targetPageNumber}-ocr.txt`,
    })
  }

  const handleEmbed = async (saveMode: 'save-as' | 'replace') => {
    if (
      embedding ||
      running ||
      resultMode !== 'local' ||
      lines.length === 0 ||
      resultPageIndex === null
    ) {
      return
    }
    setEmbedding(true)
    setError(null)
    setSavedNotice(null)
    try {
      const res = await window.pdfApi.ocrEmbedText({
        path: filePath,
        sourceVersion: saveMode === 'replace' ? sourceVersion : undefined,
        pageIndex: resultPageIndex,
        lines,
        mode: saveMode,
      })
      if (!res.ok) {
        setError(res.error)
        return
      }
      if ('canceled' in res) return
      if (res.replaced) {
        onEmbedded({ replaced: true, savedPath: res.savedPath })
      } else {
        setSavedNotice(res.savedPath)
        onEmbedded({ replaced: false, savedPath: res.savedPath })
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setEmbedding(false)
    }
  }

  const wordCount = text.trim() ? text.trim().split(/\s+/).length : 0

  return (
    <DraggableModal
      className="pdf-modal-ocr"
      ariaLabel={t('ocrTitle')}
      closeOnMaskClick={false}
      handleSelector=".pdf-modal"
      onMaskClick={() => {
        if (!running && !embedding) onClose()
      }}
    >
      <div className="pdf-modal-header pdf-ocr-head">
        <div className="pdf-modal-title">{t('ocrTitle')}</div>
        <button
          type="button"
          className="pdf-ocr-close"
          aria-label={t('ocrClose')}
          title={t('ocrClose')}
          disabled={running || embedding}
          onClick={onClose}
        >
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      </div>

      <div className="pdf-compress-presets" role="radiogroup" aria-label={t('ocrTitle')}>
        <button
          type="button"
          role="radio"
          aria-checked={mode === 'local'}
          className={`pdf-compress-preset${mode === 'local' ? ' active' : ''}`}
          disabled={running || embedding}
          onClick={() => {
            setMode('local')
            setError(null)
          }}
        >
          <strong>{t('ocrEngineLocal')}</strong>
          <span>{t('ocrEngineLocalDesc')}</span>
          {capability?.available && <em className="pdf-ocr-card-meta">{capability.detail}</em>}
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={mode === 'ai'}
          className={`pdf-compress-preset${mode === 'ai' ? ' active' : ''}`}
          disabled={running || embedding}
          onClick={() => {
            setMode('ai')
            setError(null)
          }}
        >
          <strong>{t('ocrEngineAi')}</strong>
          <span>{t('ocrEngineAiDesc')}</span>
          {aiConfigured && <em className="pdf-ocr-card-meta">{ocrModelId}</em>}
        </button>
      </div>

      {mode === 'local' && capability && !capability.available && (
        <div className="pdf-ocr-engine-bar">
          <span className="pdf-ocr-hint pdf-ocr-warn">{capability.detail}</span>
        </div>
      )}
      {mode === 'ai' && !aiConfigured && (
        <div className="pdf-ocr-engine-bar">
          <span className="pdf-ocr-hint pdf-ocr-warn">{t('ocrAiNotConfigured')}</span>
          <button
            type="button"
            className="pdf-modal-btn pdf-ocr-cfg-btn"
            disabled={running || embedding}
            onClick={() => void window.pdfApi.configureAi()}
          >
            {t('ocrConfigureAi')}
          </button>
        </div>
      )}

      <div className="pdf-ocr-controls">
        <div className="pdf-ocr-scope-group">
          <div className="pdf-ocr-pills" role="radiogroup" aria-label="Page selection">
            <button
              type="button"
              role="radio"
              aria-checked={pageScope === 'current'}
              className={`pdf-ocr-pill${pageScope === 'current' ? ' active' : ''}`}
              disabled={running || embedding}
              onClick={() => setPageScope('current')}
            >
              {t('ocrPageCurrent', { page: currentPageNumber })}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={pageScope === 'custom'}
              className={`pdf-ocr-pill${pageScope === 'custom' ? ' active' : ''}`}
              disabled={running || embedding}
              onClick={() => setPageScope('custom')}
            >
              {t('ocrPageCustom')}
            </button>
          </div>
          {pageScope === 'custom' && (
            <div className="pdf-ocr-custom-page">
              <input
                type="number"
                className={`pdf-modal-input pdf-ocr-page-input${validCustom ? '' : ' invalid'}`}
                min={1}
                max={pageCount}
                value={customPage}
                disabled={running || embedding}
                aria-label="Page number"
                onChange={(e) => setCustomPage(e.target.value)}
              />
              <span className="pdf-ocr-hint">/ {pageCount}</span>
            </div>
          )}
        </div>
        <button
          type="button"
          className="pdf-modal-btn primary"
          disabled={!canRun}
          onClick={() => void handleRun()}
        >
          {running ? (
            <>
              <span className="pdf-content-spinner" aria-hidden="true" />
              <span>{t('ocrRunning')}</span>
            </>
          ) : (
            t('ocrRun')
          )}
        </button>
      </div>

      {error && <div className="pdf-compress-error">{error}</div>}
      {savedNotice && (
        <div className="pdf-compress-saved">{t('compressSavedTo', { path: savedNotice })}</div>
      )}

      {hasRun && (
        <div className="pdf-ocr-result">
          <div className="pdf-ocr-toolbar">
            <span className="pdf-ocr-hint">
              {resultPageNumber ? `p. ${resultPageNumber} · ` : ''}
              {text ? `${wordCount} words` : t('ocrNoText')}
            </span>
            <div className="pdf-ocr-toolbar-btns">
              <button
                type="button"
                className="pdf-modal-btn pdf-ocr-sm-btn"
                disabled={!text}
                onClick={() => void handleCopy()}
              >
                {copied ? t('ocrCopied') : t('ocrCopy')}
              </button>
              <button
                type="button"
                className="pdf-modal-btn pdf-ocr-sm-btn"
                disabled={!text}
                onClick={() => void handleExportTxt()}
              >
                {t('ocrExportTxt')}
              </button>
            </div>
          </div>
          <textarea
            className="pdf-modal-textarea pdf-ocr-output"
            readOnly
            value={text}
            placeholder={t('ocrNoText')}
          />
        </div>
      )}

      {resultMode === 'local' && lines.length > 0 && resultPageIndex !== null && (
        <div className="pdf-modal-actions pdf-ocr-footer">
          <div className="pdf-ocr-footer-right">
            <button
              type="button"
              className="pdf-modal-btn"
              disabled={readOnly || running || embedding}
              onClick={() => void handleEmbed('replace')}
            >
              {t('compressReplace')}
            </button>
            <button
              type="button"
              className="pdf-modal-btn primary"
              disabled={running || embedding}
              onClick={() => void handleEmbed('save-as')}
            >
              {embedding ? t('saving') : t('ocrMakeSearchable')}
            </button>
          </div>
        </div>
      )}
    </DraggableModal>
  )
}
