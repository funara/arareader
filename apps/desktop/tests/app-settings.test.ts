import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readAppSettings, updateAppSetting, writeAppSetting } from '../src/main/app-settings'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'arareader-app-settings-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('app-settings persistence', () => {
  it('creates missing parent directories when writing settings', async () => {
    const file = join(dir, 'nested', 'dir', 'app-settings.json')
    await writeAppSetting(file, 'language', 'id')
    expect(await readAppSettings(file)).toEqual({ language: 'id' })
  })

  it('serializes concurrent updates without losing keys', async () => {
    const file = join(dir, 'app-settings.json')
    await Promise.all([
      updateAppSetting(file, 'language', () => 'ja'),
      updateAppSetting(file, 'theme', () => 'dark'),
      updateAppSetting(file, 'lastSeenAppVersion', () => '0.3.0'),
    ])
    expect(await readAppSettings(file)).toEqual({
      language: 'ja',
      theme: 'dark',
      lastSeenAppVersion: '0.3.0',
    })
  })
})
