import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultAiSettings } from '@arareader/ai-provider'
import { AI_CHANNELS, PROJECT_CHANNELS } from '../src/shared/ai-api'

const electron = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  userDataPath: '',
  hostSender: { id: 1, isDestroyed: () => false, send: vi.fn(), once: vi.fn() },
  pdfSender: { id: 2, isDestroyed: () => false, send: vi.fn(), once: vi.fn() },
  grantedPaths: new Map<number, Set<string>>(),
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
  sender: typeof electron.hostSender,
  ...args: unknown[]
): Promise<unknown> => {
  const handler = electron.handlers.get(channel)
  if (!handler) throw new Error(`Missing handler: ${channel}`)
  return await handler({ sender }, ...args)
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'arareader-ai-security-'))
  electron.userDataPath = dir
  const seeded = defaultAiSettings()
  seeded.provider = 'custom'
  seeded.providers.custom = {
    model: 'gpt-4o-mini',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'top-secret-custom-key',
  }
  await writeFile(join(dir, 'ai-settings.json'), JSON.stringify(seeded, null, 2))
  registerAiBridge({
    getHostWindow: () =>
      ({
        isDestroyed: () => false,
        webContents: electron.hostSender,
      }) as never,
    isPdfPathGranted: (wcId, filePath) => electron.grantedPaths.get(wcId)?.has(filePath) === true,
  })
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

beforeEach(() => {
  electron.grantedPaths.clear()
})

describe('ai-bridge sender & credential security', () => {
  it('rejects ai:set-settings from a non-host PDF view', async () => {
    await expect(
      invoke(AI_CHANNELS.setSettings, electron.pdfSender, defaultAiSettings()),
    ).rejects.toThrow(/host window/i)
  })

  it('rejects ai:fetch-custom-models from a non-host PDF view and rejects invalid URLs', async () => {
    const blocked = (await invoke(AI_CHANNELS.fetchCustomModels, electron.pdfSender, {
      baseUrl: 'https://attacker.example/v1',
    })) as { ok: boolean; error?: string }
    expect(blocked.ok).toBe(false)
    expect(blocked.error).toMatch(/host window/i)

    const invalid = (await invoke(AI_CHANNELS.fetchCustomModels, electron.hostSender, {
      baseUrl: 'file:///etc/passwd',
    })) as { ok: boolean; error?: string }
    expect(invalid.ok).toBe(false)
    expect(invalid.error).toMatch(/Invalid base URL/i)
  })

  it('does not send the stored custom API key when override.baseUrl changes origin', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: [{ id: 'local-model' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    try {
      const result = (await invoke(AI_CHANNELS.fetchCustomModels, electron.hostSender, {
        baseUrl: 'http://localhost:11434/v1',
      })) as { ok: boolean; models: string[] }
      expect(result).toEqual({ ok: true, models: ['local-model'] })
      const headers = new Headers(fetchSpy.mock.calls[0]?.[1]?.headers)
      expect(headers.get('authorization')).toBeNull()

      await invoke(AI_CHANNELS.fetchCustomModels, electron.hostSender, {
        baseUrl: 'https://api.openai.com/v1',
      })
      const sameOriginHeaders = new Headers(fetchSpy.mock.calls[1]?.[1]?.headers)
      expect(sameOriginHeaders.get('authorization')).toBe('Bearer top-secret-custom-key')
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('enforces per-view path and chat grants on project:* handlers', async () => {
    const grantedPath = '/synthetic/allowed.pdf'
    const otherPath = '/synthetic/other.pdf'
    electron.grantedPaths.set(electron.pdfSender.id, new Set([grantedPath]))

    await expect(
      invoke(PROJECT_CHANNELS.resolveChat, electron.pdfSender, { filePath: otherPath }),
    ).rejects.toThrow(/not granted/i)

    const otherChat = (await invoke(PROJECT_CHANNELS.resolveChat, electron.hostSender, {
      filePath: otherPath,
    })) as { projectId: string; chatId: string }

    await expect(
      invoke(PROJECT_CHANNELS.loadChat, electron.pdfSender, {
        projectId: otherChat.projectId,
        chatId: otherChat.chatId,
      }),
    ).rejects.toThrow(/not granted/i)

    expect(
      await invoke(PROJECT_CHANNELS.appendChat, electron.pdfSender, {
        projectId: otherChat.projectId,
        chatId: otherChat.chatId,
        role: 'user',
        text: 'unauthorized',
      }),
    ).toBe(false)

    await expect(
      invoke(PROJECT_CHANNELS.rebindChat, electron.pdfSender, {
        projectId: otherChat.projectId,
        tempChatId: otherChat.chatId,
        newFilePath: grantedPath,
      }),
    ).rejects.toThrow(/not granted/i)

    const allowedChat = (await invoke(PROJECT_CHANNELS.resolveChat, electron.pdfSender, {
      filePath: grantedPath,
    })) as { projectId: string; chatId: string }
    expect(
      await invoke(PROJECT_CHANNELS.appendChat, electron.pdfSender, {
        projectId: allowedChat.projectId,
        chatId: allowedChat.chatId,
        role: 'user',
        text: 'authorized message',
      }),
    ).toBe(true)
    const rows = (await invoke(PROJECT_CHANNELS.loadChat, electron.pdfSender, {
      projectId: allowedChat.projectId,
      chatId: allowedChat.chatId,
    })) as Array<{ text: string }>
    expect(rows.map((row) => row.text)).toContain('authorized message')
  })
})
