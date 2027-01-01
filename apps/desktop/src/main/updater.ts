import { app, webContents } from 'electron'
import type { BrowserWindow } from 'electron'
import { autoUpdater } from 'electron-updater'
import type { UpdateInfo } from 'electron-updater'
import { join } from 'node:path'
import type { AppUpdateState, ChangelogEntry } from '../shared/update-api'
import { HOME_CHANNELS } from '../shared/home-api'
import { readAppSettings, writeAppSetting } from './app-settings'
import { araGithubOwner, araGithubRepo, araUpdateUrl } from './service-config'
/**
 * Full-package auto-update using the provider packaged by electron-builder.
 *
 * Packaged builds default to the GitHub repository configured for the app
 * (funara/arareader); ARAREADER_UPDATE_URL optionally selects a generic static
 * feed instead. electron-builder writes the provider to resources/app-update.yml
 * and generates the platform update metadata files alongside the installer
 * artifacts.
 *
 * UX lives in the home renderer's modal cards (ChangelogModal /
 * UpdateRestartModal); update state broadcasts to every WebContentsView over
 * HOME_CHANNELS.updateStateChanged. Windows updates through the NSIS installer
 * (latest.yml); macOS through the zip target (latest-mac.yml), both published
 * by the release pipeline.
 *
 * Dev preview: ARAREADER_FAKE_UPDATE=<version> in an unpacked run simulates a
 * download through AppUpdateState so the in-app update UI can be exercised end
 * to end. ARAREADER_FAKE_JUST_UPDATED=1 simulates the post-update launch.
 */

const FIRST_CHECK_DELAY_MS = 5_000
const RECHECK_INTERVAL_MS = 4 * 60 * 60 * 1000

/** Release repo for the changelog feed + manual-download link. '' = not configured. */
function releasesUrl(): string | null {
  const owner = araGithubOwner()
  const repo = araGithubRepo()
  return owner && repo ? `https://github.com/${owner}/${repo}/releases` : null
}

let started = false
let updaterActive = false
let justUpdated = false
let cachedChangelog: ChangelogEntry[] | null = null

const APP_SETTINGS_PATH = (): string => join(app.getPath('userData'), 'app-settings.json')

let currentUpdateState: AppUpdateState = {
  status: 'idle',
  currentVersion: app.getVersion(),
}

function log(...args: unknown[]): void {
  console.log('[updater]', ...args)
}

function broadcastUpdateState(state: AppUpdateState): void {
  for (const wc of webContents.getAllWebContents()) {
    try {
      if (!wc.isDestroyed()) {
        wc.send(HOME_CHANNELS.updateStateChanged, state)
      }
    } catch {
      // ignore webContents errors during teardown
    }
  }
}

export function getAppUpdateState(): AppUpdateState {
  return currentUpdateState
}

export function setAppUpdateState(patch: Partial<AppUpdateState>): void {
  currentUpdateState = { ...currentUpdateState, ...patch }
  broadcastUpdateState(currentUpdateState)
}

export function getJustUpdated(): boolean {
  return justUpdated
}

export function clearJustUpdated(): void {
  justUpdated = false
}

/** Packaged builds on platforms electron-updater cannot service (Linux/other): no auto-update path exists. */
function manualDownloadNotice(): void {
  const url = releasesUrl()
  setAppUpdateState({
    status: 'error',
    error: url
      ? `Auto-update is not available on this platform. Download the update manually: ${url}`
      : 'Auto-update is not available on this platform.',
    availableVersion: undefined,
    percent: undefined,
  })
}

export function checkForUpdates(): void {
  if (
    currentUpdateState.status === 'checking' ||
    currentUpdateState.status === 'downloading' ||
    currentUpdateState.status === 'downloaded'
  ) {
    return
  }
  if (!updaterActive) {
    if (!app.isPackaged && process.env.ARAREADER_FAKE_UPDATE) {
      triggerFakeUpdate(process.env.ARAREADER_FAKE_UPDATE)
    } else if (app.isPackaged && process.platform !== 'win32' && process.platform !== 'darwin') {
      // no auto-update path exists here: re-assert the manual notice instead of faking a check
      manualDownloadNotice()
    }
    return
  }
  setAppUpdateState({ status: 'checking', error: undefined })
  autoUpdater.checkForUpdates().catch((err) => {
    log('check failed:', err?.message ?? err)
    setAppUpdateState({ status: 'error', error: err?.message ?? String(err) })
  })
}

export function restartAndInstall(): void {
  log('restart and install requested')
  if (!app.isPackaged) {
    log('[dev] fake restart and install')
    setAppUpdateState({ status: 'idle', percent: 100 })
    return
  }
  setImmediate(() => {
    autoUpdater.quitAndInstall(true, true)
  })
}

export async function fetchChangelog(): Promise<ChangelogEntry[]> {
  if (cachedChangelog && cachedChangelog.length > 0) {
    return cachedChangelog
  }
  const owner = araGithubOwner()
  const repo = araGithubRepo()
  if (!owner || !repo) return []
  try {
    const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/releases?per_page=10`, {
      headers: {
        'User-Agent': 'ARAReader',
        Accept: 'application/vnd.github.v3+json',
      },
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) {
      throw new Error(`GitHub API returned ${res.status}`)
    }
    const data = (await res.json()) as Array<{
      tag_name?: string
      name?: string
      body?: string
      published_at?: string
      html_url?: string
      draft?: boolean
    }>
    const entries: ChangelogEntry[] = data
      .filter((rel) => !rel.draft)
      .map((rel) => ({
        version: (rel.tag_name ?? rel.name ?? '').replace(/^v/, ''),
        title: rel.name || rel.tag_name || `Version ${(rel.tag_name ?? '').replace(/^v/, '')}`,
        body: rel.body ?? '',
        publishedAt: rel.published_at ?? new Date().toISOString(),
        htmlUrl: rel.html_url,
      }))
    if (entries.length > 0) {
      cachedChangelog = entries
      return entries
    }
  } catch (err) {
    log('failed to fetch changelog from GitHub:', err)
  }
  // Fallback entry if offline or no releases yet
  const fallback: ChangelogEntry[] = [
    {
      version: app.getVersion(),
      title: `v${app.getVersion()}`,
      body:
        currentUpdateState.releaseNotes ||
        `- **NEW**: Hybrid single-page OCR (on-device System OCR with searchable PDF embedding and AI Vision).\n- **NEW**: Offline PDF compression & resize with Lossless, Balanced, Smallest, and Custom presets.\n- **NEW**: Click-to-place draggable and resizable image insertion.\n- **IMPROVED**: Neutral Charcoal dark mode, direct Settings window over PDF tabs, unified modal headers, and polished AI chatbox.`,
      publishedAt: new Date().toISOString(),
    },
  ]
  return fallback
}

export async function initAutoUpdater(_getWindow?: () => BrowserWindow | null): Promise<void> {
  if (started) return
  started = true

  // Version bump check for post-restart changelog popup
  try {
    const currentVer = app.getVersion()
    const settings = await readAppSettings(APP_SETTINGS_PATH())
    const lastSeenVer = settings.lastSeenAppVersion
    if (process.env.ARAREADER_FAKE_JUST_UPDATED === '1') {
      justUpdated = true
    } else if (typeof lastSeenVer === 'string' && lastSeenVer !== currentVer) {
      justUpdated = true
    }
    await writeAppSetting(APP_SETTINGS_PATH(), 'lastSeenAppVersion', currentVer)
  } catch (err) {
    log('failed to check lastSeenAppVersion:', err)
  }

  // dev preview with simulated download
  if (!app.isPackaged && process.env.ARAREADER_FAKE_UPDATE) {
    setTimeout(() => {
      triggerFakeUpdate(process.env.ARAREADER_FAKE_UPDATE!)
    }, 2000)
    return
  }

  if (!app.isPackaged) return
  if (process.platform !== 'win32' && process.platform !== 'darwin') {
    manualDownloadNotice()
    return
  }

  updaterActive = true
  autoUpdater.allowDowngrade = false
  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true
  // Enable differential blockmap downloads on Windows NSIS (~5-15MB patch instead of the full installer)
  autoUpdater.disableDifferentialDownload = false
  // A generic static feed replaces the provider electron-builder packaged.
  const feedUrl = araUpdateUrl()
  if (feedUrl) {
    let validFeed: URL | null = null
    try {
      const parsed = new URL(feedUrl)
      if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) validFeed = parsed
    } catch {
      validFeed = null
    }
    if (validFeed) {
      log('using static update feed:', validFeed.toString())
      autoUpdater.setFeedURL({ provider: 'generic', url: validFeed.toString() })
    } else {
      log('ignoring unsafe ARAREADER_UPDATE_URL override (requires https without credentials)')
    }
  }
  autoUpdater.on('checking-for-update', () => {
    log('checking for update...')
    setAppUpdateState({ status: 'checking', error: undefined })
  })

  autoUpdater.on('update-available', (info: UpdateInfo) => {
    log('update available:', info.version)
    const notes =
      typeof info.releaseNotes === 'string'
        ? info.releaseNotes
        : Array.isArray(info.releaseNotes)
          ? info.releaseNotes.map((n) => (typeof n === 'string' ? n : n.note)).join('\n')
          : undefined
    setAppUpdateState({
      status: 'downloading',
      availableVersion: info.version,
      percent: 0,
      releaseNotes: notes,
    })
  })

  autoUpdater.on('download-progress', (progress) => {
    setAppUpdateState({
      status: 'downloading',
      percent: Math.round(progress.percent),
    })
  })

  autoUpdater.on('update-downloaded', (info: UpdateInfo) => {
    log('update downloaded:', info.version)
    setAppUpdateState({
      status: 'downloaded',
      availableVersion: info.version,
      percent: 100,
    })
  })

  autoUpdater.on('update-not-available', () => {
    log('up to date')
    setAppUpdateState({ status: 'idle' })
  })

  autoUpdater.on('error', (err) => {
    log('updater error:', err?.message ?? err)
    setAppUpdateState({ status: 'error', error: err?.message ?? String(err) })
  })

  setTimeout(() => checkForUpdates(), FIRST_CHECK_DELAY_MS)
  setInterval(() => checkForUpdates(), RECHECK_INTERVAL_MS)
}

function triggerFakeUpdate(version: string): void {
  log('[fake] simulating update for version', version)
  setAppUpdateState({ status: 'checking' })
  setTimeout(() => {
    setAppUpdateState({
      status: 'downloading',
      availableVersion: version,
      percent: 0,
      releaseNotes: `### What's New in v${version}\n- Real-time updater and changelog\n- Performance improvements and UI refinements\n- Bug fixes across PDF viewing and editing`,
    })
    let pct = 0
    const timer = setInterval(() => {
      pct += 15
      if (pct >= 100) {
        clearInterval(timer)
        setAppUpdateState({
          status: 'downloaded',
          availableVersion: version,
          percent: 100,
        })
      } else {
        setAppUpdateState({
          status: 'downloading',
          availableVersion: version,
          percent: pct,
        })
      }
    }, 500)
  }, 1500)
}
