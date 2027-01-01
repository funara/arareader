import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { defaultAiSettings } from '@arareader/ai-provider'
import { AI_CHANNELS } from '../src/shared/ai-api'

const electron = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  userDataPath: '',
  mainSender: { id: 1, isDestroyed: () => false, send: vi.fn(), once: vi.fn() },
  settingsSender: { id: 2, isDestroyed: () => false, send: vi.fn(), once: vi.fn() },
  pdfSender: { id: 3, isDestroyed: () => false, send: vi.fn(), once: vi.fn() },
}))

vi.mock('electron', () => ({
  app: { getPath: () => electron.userDataPath },
  BrowserWindow: { fromWebContents: () => null },
  dialog: {},
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
      electron.handlers.set(channel, handler),
  },
  webContents: { getAllWebContents: () => [] },
}))

import { registerAiBridge } from '../src/main/ai-bridge'

let dir: string
const invoke = async (
  channel: string,
  sender: typeof electron.mainSender,
  ...args: unknown[]
): Promise<unknown> => {
  const handler = electron.handlers.get(channel)
  if (!handler) throw new Error(`Missing handler: ${channel}`)
  return await handler({ sender }, ...args)
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'arareader-settings-win-'))
  electron.userDataPath = dir
  await writeFile(join(dir, 'ai-settings.json'), JSON.stringify(defaultAiSettings(), null, 2))
  registerAiBridge({
    getHostWindow: () => ({ isDestroyed: () => false, webContents: electron.mainSender }) as never,
    isHostWebContents: (wc) =>
      wc === (electron.mainSender as never) || wc === (electron.settingsSender as never),
  })
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('standalone settings window host authorization', () => {
  it('allows the host settings modal window to save settings while rejecting PDF views', async () => {
    await expect(
      invoke(AI_CHANNELS.setSettings, electron.settingsSender, defaultAiSettings()),
    ).resolves.toBeUndefined()

    await expect(
      invoke(AI_CHANNELS.setSettings, electron.pdfSender, defaultAiSettings()),
    ).rejects.toThrow(/host window/i)
  })
})
