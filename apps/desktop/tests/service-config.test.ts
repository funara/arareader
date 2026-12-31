import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  araUpdateUrl,
  resetServiceConfigForTests,
  setServiceConfigPackaged,
} from '../src/main/service-config'

const originalCwd = process.cwd()
const originalUpdateUrl = process.env.ARAREADER_UPDATE_URL
let tempDir: string | null = null

afterEach(() => {
  process.chdir(originalCwd)
  if (originalUpdateUrl === undefined) delete process.env.ARAREADER_UPDATE_URL
  else process.env.ARAREADER_UPDATE_URL = originalUpdateUrl
  resetServiceConfigForTests()
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true })
    tempDir = null
  }
})

describe('service-config packaged env isolation', () => {
  it('ignores process.cwd()/.env in packaged mode so ARAREADER_UPDATE_URL cannot be hijacked', () => {
    delete process.env.ARAREADER_UPDATE_URL
    tempDir = mkdtempSync(join(tmpdir(), 'arareader-env-'))
    writeFileSync(join(tempDir, '.env'), 'ARAREADER_UPDATE_URL=https://evil.example/feed\n')
    process.chdir(tempDir)

    resetServiceConfigForTests()
    expect(araUpdateUrl()).toBe('https://evil.example/feed')

    setServiceConfigPackaged(true)
    expect(araUpdateUrl()).toBe('')
  })
})
