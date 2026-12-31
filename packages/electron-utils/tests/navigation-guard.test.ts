import { describe, expect, it, vi } from 'vitest'
import { installNavigationGuard } from '../src/navigation-guard'

describe('installNavigationGuard', () => {
  it('blocks off-origin navigate/redirect/frame-navigate, webview attach, and window.open', () => {
    const appListeners = new Map<string, (...args: unknown[]) => void>()
    const app = {
      on: (event: string, handler: (...args: unknown[]) => void) => {
        appListeners.set(event, handler)
      },
    }

    installNavigationGuard(app as never)
    const created = appListeners.get('web-contents-created')
    expect(created).toBeTypeOf('function')

    const wcListeners = new Map<
      string,
      (event: { url?: string; preventDefault: () => void }) => void
    >()
    let openHandler: (() => { action: string }) | undefined
    const contents = {
      getURL: () => 'file:///app/index.html',
      on: (
        event: string,
        handler: (event: { url?: string; preventDefault: () => void }) => void,
      ) => {
        wcListeners.set(event, handler)
      },
      setWindowOpenHandler: (handler: () => { action: string }) => {
        openHandler = handler
      },
    }

    created!({}, contents)

    for (const evt of ['will-navigate', 'will-redirect', 'will-frame-navigate']) {
      const blocked = { url: 'https://evil.example/', preventDefault: vi.fn() }
      wcListeners.get(evt)!(blocked)
      expect(blocked.preventDefault, evt).toHaveBeenCalledTimes(1)

      const same = { url: 'file:///app/index.html', preventDefault: vi.fn() }
      wcListeners.get(evt)!(same)
      expect(same.preventDefault, `${evt} same-url`).not.toHaveBeenCalled()
    }

    const webview = { preventDefault: vi.fn() }
    wcListeners.get('will-attach-webview')!(webview)
    expect(webview.preventDefault).toHaveBeenCalledTimes(1)

    expect(openHandler?.()).toEqual({ action: 'deny' })
  })
})
