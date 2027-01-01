import { useEffect, useState } from 'react'
import { useI18n } from './locale'

const REPO_URL = 'https://github.com/funara/arareader'
const LICENSE = 'GPL-3.0-or-later'

/** About card: version from the host, license, and the public repository link. */
export function AboutModal({ onClose }: { onClose: () => void }) {
  const { t } = useI18n()
  const [version, setVersion] = useState('')

  useEffect(() => {
    void window.reader
      .getAppVersion()
      .then(setVersion)
      .catch(() => {})
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  const openRepo = () => void window.readerWindow.openExternal(REPO_URL).catch(() => {})

  return (
    <div
      className="modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={t('aboutTitle')}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="modal">
        <div className="about-modal-head">
          <h3>{t('aboutTitle')}</h3>
          <button
            type="button"
            className="ai-provider-close"
            onClick={onClose}
            aria-label={t('close')}
            title={t('close')}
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
        <p className="about-tagline">{t('tagline')}</p>
        <dl className="about-rows">
          <dt>{t('versionLabel')}</dt>
          <dd>{version || '—'}</dd>
          <dt>{t('licenseLabel')}</dt>
          <dd>{LICENSE}</dd>
          <dt>{t('repositoryLabel')}</dt>
          <dd>
            <button type="button" className="about-link" onClick={openRepo}>
              github.com/funara/arareader
            </button>
          </dd>
        </dl>
      </div>
    </div>
  )
}
