import { describe, expect, it } from 'vitest'
import {
  AI_PROVIDERS,
  DEFAULT_CUSTOM_MODEL,
  DEFAULT_GOOGLE_MODEL,
  defaultAiSettings,
  effectiveOcrModel,
  isLikelyVisionModel,
  isProviderConfigured,
  mergeAiSettings,
  redactAiSettings,
  resolveAiSettings,
  sameUrlOrigin,
  sanitizeCustomBaseUrl,
} from '../src/providers'

describe('AI provider settings', () => {
  it('exposes Gemini and an OpenAI-compatible provider', () => {
    const settings = defaultAiSettings()
    expect(settings.provider).toBe('google')
    expect(AI_PROVIDERS.map((provider) => provider.id)).toEqual(['google', 'custom'])
    expect(settings.providers.google.model).toBe(DEFAULT_GOOGLE_MODEL)
    expect(settings.providers.custom.model).toBe(DEFAULT_CUSTOM_MODEL)
  })

  it('lists the supported Gemini models with flash recommended first', () => {
    const google = AI_PROVIDERS.find((entry) => entry.id === 'google')
    expect(google?.defaultModel).toBe('gemini-3.8-flash')
    expect(google?.models).toEqual(['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-pro'])
    expect(google?.modelDetails).toHaveLength(3)
  })

  it('normalizes unknown and removed provider settings', () => {
    const resolved = resolveAiSettings(
      {
        provider: 'removed',
        providers: {
          google: { model: 'unknown', apiKey: '' },
          custom: { model: 'm', baseUrl: '', apiKey: '' },
        },
      } as never,
      defaultAiSettings(),
    )
    expect(resolved.provider).toBe('google')
    // Any model string is preserved: Gemini ships new models continuously and
    // the user may pick one the picker does not list yet.
    expect(resolved.providers.google.model).toBe('unknown')
  })

  it('falls back to the default model when none is stored', () => {
    const resolved = resolveAiSettings({ provider: 'google' }, defaultAiSettings())
    expect(resolved.providers.google.model).toBe(DEFAULT_GOOGLE_MODEL)
    expect(resolved.providers.custom.model).toBe(DEFAULT_CUSTOM_MODEL)
  })

  it('keeps a stored Gemini key and model across a resolve', () => {
    const resolved = resolveAiSettings(
      {
        provider: 'google',
        providers: {
          google: { model: 'gemini-3.1-pro', apiKey: 'key-123' },
          custom: { model: 'm', baseUrl: '', apiKey: '' },
        },
      },
      defaultAiSettings(),
    )
    expect(resolved.providers.google).toEqual({
      model: 'gemini-3.1-pro',
      ocrModel: '',
      apiKey: 'key-123',
    })
  })

  it('treats a provider as configured only when its credentials are present', () => {
    const defaults = defaultAiSettings()
    expect(isProviderConfigured(defaults)).toBe(false)
    expect(
      isProviderConfigured({
        ...defaults,
        providers: { ...defaults.providers, google: { model: 'm', apiKey: 'k' } },
      }),
    ).toBe(true)
    expect(
      isProviderConfigured({
        ...defaults,
        provider: 'custom',
        providers: {
          ...defaults.providers,
          custom: { model: 'm', baseUrl: 'http://localhost:11434/v1', apiKey: '' },
        },
      }),
    ).toBe(true)
    expect(
      isProviderConfigured({
        ...defaults,
        provider: 'custom',
        providers: { ...defaults.providers, custom: { model: 'm', baseUrl: '', apiKey: '' } },
      }),
    ).toBe(false)
  })

  it('redacts both provider keys for renderer reads', () => {
    const redacted = redactAiSettings({
      provider: 'google',
      providers: {
        google: { model: 'gemini-3.8-flash', apiKey: 'secret' },
        custom: { model: 'm', baseUrl: 'http://x/v1', apiKey: 'secret2' },
      },
    })
    expect(redacted.providers.google.apiKey).toBe('')
    expect(redacted.providers.google.hasApiKey).toBe(true)
    expect(redacted.providers.custom.apiKey).toBe('')
    expect(redacted.providers.custom.hasApiKey).toBe(true)
  })

  it('rejects malformed, credentialed, query, and hash custom base URLs', () => {
    expect(sanitizeCustomBaseUrl('https://api.openai.com/v1/')).toBe('https://api.openai.com/v1')
    expect(sanitizeCustomBaseUrl('http://localhost:11434/v1')).toBe('http://localhost:11434/v1')
    expect(sanitizeCustomBaseUrl('http://[::1')).toBe('')
    expect(sanitizeCustomBaseUrl('https://user:pass@api.example.com/v1')).toBe('')
    expect(sanitizeCustomBaseUrl('https://api.example.com/v1?x=1')).toBe('')
    expect(sanitizeCustomBaseUrl('https://api.example.com/v1#frag')).toBe('')
    expect(sanitizeCustomBaseUrl('file:///etc/passwd')).toBe('')
    expect(sameUrlOrigin('https://api.example.com/v1', 'https://api.example.com/v2')).toBe(true)
    expect(sameUrlOrigin('https://api.example.com/v1', 'https://evil.example.com/v1')).toBe(false)
  })

  it('clears stored custom apiKey when baseUrl origin changes and supports clearApiKey', () => {
    const stored = resolveAiSettings(
      {
        provider: 'custom',
        providers: {
          google: { model: 'gemini-3.8-flash', apiKey: 'g-secret' },
          custom: {
            model: 'gpt-4o-mini',
            baseUrl: 'https://api.openai.com/v1',
            apiKey: 'c-secret',
          },
        },
      },
      defaultAiSettings(),
    )

    // Changing custom baseUrl to a different origin without a new key drops the stored key.
    const switched = mergeAiSettings(stored, {
      provider: 'custom',
      providers: {
        google: { model: 'gemini-3.8-flash', apiKey: '' },
        custom: { model: 'llama3', baseUrl: 'http://localhost:11434/v1', apiKey: '' },
      },
    })
    expect(switched.providers.custom.apiKey).toBe('')
    expect(switched.providers.google.apiKey).toBe('g-secret')

    // Partial update preserves sibling provider settings.
    const partial = mergeAiSettings(stored, { provider: 'google' })
    expect(partial.providers.custom.baseUrl).toBe('https://api.openai.com/v1')
    expect(partial.providers.custom.apiKey).toBe('c-secret')

    // Explicit clearApiKey clears only that provider's key.
    const cleared = mergeAiSettings(stored, {
      providers: {
        google: { model: 'gemini-3.8-flash', apiKey: '', clearApiKey: true },
        custom: {
          model: 'gpt-4o-mini',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: '',
        },
      },
    })
    expect(cleared.providers.google.apiKey).toBe('')
    expect(cleared.providers.custom.apiKey).toBe('c-secret')
  })

  it('resolves, redacts, merges ocrModel and detects likely vision models', () => {
    const stored = resolveAiSettings(
      {
        provider: 'custom',
        providers: {
          google: { model: 'gemini-3.8-flash', ocrModel: 'gemini-3.5-flash-lite', apiKey: 'g' },
          custom: {
            model: 'llama3',
            ocrModel: 'qwen2.5vl:7b',
            baseUrl: 'http://localhost:11434/v1',
            apiKey: '',
          },
        },
      },
      defaultAiSettings(),
    )
    expect(redactAiSettings(stored).providers.google.ocrModel).toBe('gemini-3.5-flash-lite')
    expect(redactAiSettings(stored).providers.custom.ocrModel).toBe('qwen2.5vl:7b')
    expect(effectiveOcrModel(stored.providers.custom)).toBe('qwen2.5vl:7b')
    expect(effectiveOcrModel({ model: 'gpt-4o-mini', ocrModel: '' })).toBe('gpt-4o-mini')

    const partial = mergeAiSettings(stored, { provider: 'google' })
    expect(partial.providers.custom.ocrModel).toBe('qwen2.5vl:7b')

    expect(isLikelyVisionModel('google', 'anything')).toBe(true)
    expect(isLikelyVisionModel('custom', 'qwen2.5vl:7b')).toBe(true)
    expect(isLikelyVisionModel('custom', 'gpt-4o-mini')).toBe(true)
    expect(isLikelyVisionModel('custom', 'gpt-6-luna-free')).toBe(true)
    expect(isLikelyVisionModel('custom', 'claude-sonnet-5.6')).toBe(true)
    expect(isLikelyVisionModel('custom', 'llava:13b')).toBe(true)
    expect(isLikelyVisionModel('custom', 'llama3:8b')).toBe(false)
    expect(isLikelyVisionModel('custom', 'deepseek-r1:14b')).toBe(false)
  })
})
