import { useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import type { CompressPdfOptions, CompressPdfStats, CompressPreset } from '../shared/ipc'
import type { TFunc } from './i18n/locale'
import { DraggableModal } from './DraggableModal'

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

const PRESETS: {
  id: CompressPreset
  labelKey:
    | 'compressPresetLossless'
    | 'compressPresetBalanced'
    | 'compressPresetSmallest'
    | 'compressPresetCustom'
  descKey:
    | 'compressPresetLosslessDesc'
    | 'compressPresetBalancedDesc'
    | 'compressPresetSmallestDesc'
    | 'compressPresetCustomDesc'
}[] = [
  { id: 'lossless', labelKey: 'compressPresetLossless', descKey: 'compressPresetLosslessDesc' },
  { id: 'balanced', labelKey: 'compressPresetBalanced', descKey: 'compressPresetBalancedDesc' },
  { id: 'smallest', labelKey: 'compressPresetSmallest', descKey: 'compressPresetSmallestDesc' },
  { id: 'custom', labelKey: 'compressPresetCustom', descKey: 'compressPresetCustomDesc' },
]

export function CompressDialog({
  filePath,
  sourceVersion,
  readOnly,
  t,
  onClose,
  onSaved,
}: {
  filePath: string
  sourceVersion: string
  readOnly: boolean
  t: TFunc
  onClose: () => void
  onSaved: (result: { replaced: boolean; savedPath: string; stats: CompressPdfStats }) => void
}): ReactElement {
  const [preset, setPreset] = useState<CompressPreset>('balanced')
  const [maxDpi, setMaxDpi] = useState(180)
  const [imageQuality, setImageQuality] = useState(82)
  const [stripMetadata, setStripMetadata] = useState(false)
  const [stripExtraData, setStripExtraData] = useState(true)

  const [computing, setComputing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [savedNotice, setSavedNotice] = useState<string | null>(null)
  const [preview, setPreview] = useState<{ previewId: string; stats: CompressPdfStats } | null>(
    null,
  )

  const reqSeqRef = useRef(0)
  const activePreviewIdRef = useRef<string | null>(null)

  const options: CompressPdfOptions =
    preset === 'custom'
      ? { preset, maxDpi, imageQuality, stripMetadata, stripExtraData }
      : { preset, stripMetadata, stripExtraData }

  // Discard cached main-process preview when dialog unmounts
  useEffect(() => {
    return () => {
      const id = activePreviewIdRef.current
      activePreviewIdRef.current = null
      if (id) void window.pdfApi.compressDiscardPreview({ previewId: id }).catch(() => {})
    }
  }, [])

  // Close on Escape
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, saving])

  // Debounced live Before → After preview
  useEffect(() => {
    const seq = ++reqSeqRef.current
    setComputing(true)
    setError(null)
    setSavedNotice(null)
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const result = await window.pdfApi.compressPreview({
            path: filePath,
            options:
              preset === 'custom'
                ? { preset, maxDpi, imageQuality, stripMetadata, stripExtraData }
                : { preset, stripMetadata, stripExtraData },
          })
          if (reqSeqRef.current !== seq) {
            if (result.ok) {
              void window.pdfApi
                .compressDiscardPreview({ previewId: result.previewId })
                .catch(() => {})
            }
            return
          }
          if (!result.ok) {
            setPreview(null)
            setError(result.error)
          } else {
            activePreviewIdRef.current = result.previewId
            setPreview({ previewId: result.previewId, stats: result.stats })
          }
        } catch (err) {
          if (reqSeqRef.current === seq) {
            setPreview(null)
            setError(err instanceof Error ? err.message : String(err))
          }
        } finally {
          if (reqSeqRef.current === seq) setComputing(false)
        }
      })()
    }, 220)
    return () => window.clearTimeout(timer)
  }, [filePath, preset, maxDpi, imageQuality, stripMetadata, stripExtraData])

  const handleSave = async (mode: 'save-as' | 'replace') => {
    if (saving || computing) return
    setSaving(true)
    setError(null)
    setSavedNotice(null)
    try {
      const result = await window.pdfApi.compressSave({
        path: filePath,
        sourceVersion: mode === 'replace' ? sourceVersion : undefined,
        previewId: preview?.previewId,
        options,
        mode,
      })
      if (!result.ok) {
        setError(result.error)
        return
      }
      if ('canceled' in result) return
      if (result.replaced) {
        activePreviewIdRef.current = null
        onSaved({ replaced: true, savedPath: result.savedPath, stats: result.stats })
      } else {
        activePreviewIdRef.current = null
        setSavedNotice(result.savedPath)
        onSaved({ replaced: false, savedPath: result.savedPath, stats: result.stats })
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const stats = preview?.stats
  const delta = stats ? stats.originalBytes - stats.compressedBytes : 0
  const savedPct =
    stats && stats.originalBytes > 0 ? Math.round((delta / stats.originalBytes) * 100) : 0

  return (
    <DraggableModal
      className="pdf-modal-compress"
      ariaLabel={t('compressTitle')}
      onMaskClick={() => {
        if (!saving) onClose()
      }}
    >
      <div className="pdf-modal-title">{t('compressTitle')}</div>

      <div className="pdf-compress-presets" role="radiogroup" aria-label={t('compressTitle')}>
        {PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            role="radio"
            aria-checked={preset === p.id}
            className={`pdf-compress-preset${preset === p.id ? ' active' : ''}`}
            disabled={saving}
            onClick={() => {
              setPreset(p.id)
              if (p.id === 'smallest') setStripMetadata(true)
              else if (p.id === 'lossless' || p.id === 'balanced') setStripMetadata(false)
            }}
          >
            <strong>{t(p.labelKey)}</strong>
            <span>{t(p.descKey)}</span>
          </button>
        ))}
      </div>

      {preset === 'custom' && (
        <div className="pdf-compress-custom">
          <label className="pdf-field">
            <span>{t('compressMaxDpi')}</span>
            <input
              type="range"
              min={72}
              max={300}
              step={6}
              value={maxDpi}
              disabled={saving}
              onChange={(e) => setMaxDpi(Number(e.target.value))}
            />
            <em>{maxDpi} DPI</em>
          </label>
          <label className="pdf-field">
            <span>{t('compressQuality')}</span>
            <input
              type="range"
              min={30}
              max={95}
              value={imageQuality}
              disabled={saving}
              onChange={(e) => setImageQuality(Number(e.target.value))}
            />
            <em>{imageQuality}%</em>
          </label>
        </div>
      )}

      <div className="pdf-modal-choices">
        <label className="pdf-modal-choice">
          <input
            type="checkbox"
            checked={stripExtraData}
            disabled={saving}
            onChange={(e) => setStripExtraData(e.target.checked)}
          />
          <span>{t('compressStripExtra')}</span>
        </label>
        <label className="pdf-modal-choice">
          <input
            type="checkbox"
            checked={stripMetadata}
            disabled={saving}
            onChange={(e) => setStripMetadata(e.target.checked)}
          />
          <span>{t('compressStripMetadata')}</span>
        </label>
      </div>

      <div className="pdf-compress-summary" aria-live="polite">
        {computing ? (
          <span className="pdf-compress-status">
            <span className="pdf-content-spinner" aria-hidden="true" />
            <span>{t('compressCalculating')}</span>
          </span>
        ) : stats ? (
          <>
            <div className="pdf-compress-sizes">
              <span className="pdf-compress-orig">{formatBytes(stats.originalBytes)}</span>
              <span className="pdf-compress-arrow" aria-hidden="true">
                →
              </span>
              <strong>{formatBytes(stats.compressedBytes)}</strong>
              {savedPct > 0 ? (
                <span className="pdf-compress-badge">−{savedPct}%</span>
              ) : (
                <span className="pdf-compress-badge pdf-compress-badge-neutral">
                  {t('compressAlreadyOptimal')}
                </span>
              )}
            </div>
            {(stats.imagesRecompressed > 0 ||
              stats.imagesDownsampled > 0 ||
              stats.imagesDeduplicated > 0 ||
              stats.streamsRecompressed > 0) && (
              <div className="pdf-compress-meta">
                {stats.imagesRecompressed > 0 && (
                  <span>{t('compressStatImages', { n: stats.imagesRecompressed })}</span>
                )}
                {stats.imagesDownsampled > 0 && (
                  <span>{t('compressStatResized', { n: stats.imagesDownsampled })}</span>
                )}
                {stats.imagesDeduplicated > 0 && (
                  <span>{t('compressStatDeduped', { n: stats.imagesDeduplicated })}</span>
                )}
              </div>
            )}
          </>
        ) : null}
      </div>

      {error && <div className="pdf-compress-error">{error}</div>}
      {savedNotice && (
        <div className="pdf-compress-saved">{t('compressSavedTo', { path: savedNotice })}</div>
      )}

      <div className="pdf-modal-actions">
        <button type="button" className="pdf-modal-btn" onClick={onClose} disabled={saving}>
          {t('cancel')}
        </button>
        <button
          type="button"
          className="pdf-modal-btn"
          onClick={() => void handleSave('replace')}
          disabled={readOnly || saving || computing}
        >
          {t('compressReplace')}
        </button>
        <button
          type="button"
          className="pdf-modal-btn primary"
          onClick={() => void handleSave('save-as')}
          disabled={saving || computing}
        >
          {saving ? t('saving') : t('compressSaveAs')}
        </button>
      </div>
    </DraggableModal>
  )
}
