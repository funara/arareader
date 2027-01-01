import React from 'react'
import { createRoot } from 'react-dom/client'
import { htmlLang } from '@arareader/i18n'
import { AppFrame } from './AppFrame'
import { LocaleProvider } from './locale'
import { ProviderModal, type SettingsSection } from './ProviderModal'
import './home.css'
import './tabbar.css'

const VALID_SETTINGS_SECTIONS = new Set<SettingsSection>(['profile', 'ai', 'esign', 'general'])

// macOS shell window is created with vibrancy; a transparent body lets the
// PDF views' translucent regions show it
if (navigator.platform.toLowerCase().includes('mac')) document.body.classList.add('vib')

const params = new URLSearchParams(window.location.search)
const isStandaloneSettings = params.get('modal') === 'settings'
const rawSection = params.get('section') as SettingsSection | null
const initialSettingsSection: SettingsSection =
  rawSection && VALID_SETTINGS_SECTIONS.has(rawSection) ? rawSection : 'ai'

// Resolve persisted state before first paint so the theme never flashes.
void Promise.all([
  window.reader.getLanguage().catch(() => 'en' as const),
  window.reader.getTheme().catch(() => 'system' as const),
]).then(([lang, theme]) => {
  document.documentElement.lang = htmlLang(lang)
  const applyResolvedTheme = (value: string) => {
    if (value === 'system') {
      const isDark = window.matchMedia('(prefers-color-scheme: dark)').matches
      document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light')
    } else {
      document.documentElement.setAttribute('data-theme', value)
    }
  }
  applyResolvedTheme(theme)
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (event) => {
    void window.reader.getTheme().then((current) => {
      if (current === 'system') {
        document.documentElement.setAttribute('data-theme', event.matches ? 'dark' : 'light')
      }
    })
  })
  createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <LocaleProvider initial={lang}>
        {isStandaloneSettings ? (
          <ProviderModal
            standalone
            initialSection={initialSettingsSection}
            onClose={() => void window.readerWindow.close()}
          />
        ) : (
          <AppFrame initialTheme={theme} />
        )}
      </LocaleProvider>
    </React.StrictMode>,
  )
})
