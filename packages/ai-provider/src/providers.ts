import type {
  AiModelMeta,
  AiProviderConfig,
  AiProviderId,
  AiProviderMeta,
  AiSettings,
} from './types'

/**
 * ARAReader talks straight to the model endpoint the user configured:
 * Google AI Studio (Gemini) or any OpenAI-compatible endpoint (Ollama,
 * LM Studio, OpenAI, ...). No proxy service, no account, no telemetry.
 */

export const GOOGLE_PROVIDER: AiProviderId = 'google'
export const CUSTOM_PROVIDER: AiProviderId = 'custom'

/** Recommended Gemini model: fast reasoning, drafting, and document analysis. */
export const DEFAULT_GOOGLE_MODEL = 'gemini-3.8-flash'
/** Default model for an OpenAI-compatible endpoint; the UI can fetch the real list. */
export const DEFAULT_CUSTOM_MODEL = 'gpt-4o-mini'

export const GOOGLE_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-pro',
] as const

/** One-click base URLs for the well-known OpenAI-compatible servers. */
export const CUSTOM_ENDPOINT_PRESETS = [
  { id: 'ollama', label: 'Ollama', baseUrl: 'http://localhost:11434/v1' },
  { id: 'lmstudio', label: 'LM Studio', baseUrl: 'http://localhost:1234/v1' },
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
] as const

const GOOGLE_MODEL_META: AiModelMeta[] = [
  {
    id: DEFAULT_GOOGLE_MODEL,
    label: 'Gemini 3.8 Flash',
    description: 'Fast, recommended for everyday office work.',
    bestFor: 'Drafting, editing, analysis, and multi-step work',
    capabilities: ['Deep analysis', 'Multi-step reasoning', 'Support vision'],
  },
  {
    id: 'gemini-3.5-flash-lite',
    label: 'Gemini 3.5 Flash Lite',
    description: 'Blazing fast with generous free-tier limits.',
    bestFor: 'Quick edits, summaries, and short answers',
    capabilities: ['Low latency', 'High volume', 'Support vision'],
  },
  {
    id: 'gemini-3.1-pro',
    label: 'Gemini 3.1 Pro',
    description: 'Advanced reasoning for complex synthesis.',
    bestFor: 'Deep research, audits, and complicated documents',
    capabilities: ['Advanced reasoning', 'Long context', 'Support vision'],
  },
]

export const AI_PROVIDERS: AiProviderMeta[] = [
  {
    id: GOOGLE_PROVIDER,
    label: 'Gemini AI',
    models: [...GOOGLE_MODELS],
    modelDetails: GOOGLE_MODEL_META,
    defaultModel: DEFAULT_GOOGLE_MODEL,
  },
  {
    id: CUSTOM_PROVIDER,
    label: 'OpenAI-Compatible',
    models: [DEFAULT_CUSTOM_MODEL],
    defaultModel: DEFAULT_CUSTOM_MODEL,
  },
]

/** Trim to a string or ''. Anything falsy/non-string becomes ''. */
function cleanStr(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** OpenAI-compatible roots must be clean http(s) URLs with no credentials, query, or fragment. */
export function sanitizeCustomBaseUrl(raw: unknown): string {
  const value = cleanStr(raw).replace(/\/+$/, '')
  if (!value) return ''
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return ''
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
  if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return ''
  }
  return value
}

/** True iff both strings parse as URLs with the exact same origin (scheme + host + port). */
export function sameUrlOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin
  } catch {
    return false
  }
}

export function defaultAiSettings(): AiSettings {
  return {
    provider: GOOGLE_PROVIDER,
    providers: {
      google: { model: DEFAULT_GOOGLE_MODEL, ocrModel: '', apiKey: '' },
      custom: { model: DEFAULT_CUSTOM_MODEL, ocrModel: '', baseUrl: '', apiKey: '' },
    },
  }
}

/** Resolve the model ID used for Vision / OCR requests (falls back to the active model). */
export function effectiveOcrModel(config: AiProviderConfig): string {
  return cleanStr(config.ocrModel) || cleanStr(config.model)
}

const VISION_MODEL_RE =
  /gpt-(?:[4-9]|o)|^o[134]\b|gemini|claude-(?:[3-9]|sonnet|opus|haiku)|qwen.*vl|\bvl[-:]|llava|bakllava|minicpm-v|pixtral|mistral-small-[3-9]|gemma-?[3-9]|llama-?3\.2.*vision|llama-?[4-9]|glm-?[4-9]v|glm-?ocr|internvl|molmo|phi-?3\.5-vision|phi-?4-multimodal|deepseek-ocr|olmocr|moondream|omni|vision|ocr/i

/** Best-effort heuristic for whether a configured model accepts image inputs. */
export function isLikelyVisionModel(provider: AiProviderId, model: string): boolean {
  if (provider === GOOGLE_PROVIDER) return true
  const id = cleanStr(model)
  return id.length > 0 && VISION_MODEL_RE.test(id)
}

/**
 * Normalize whatever is on disk into the current schema. Unknown providers
 * (including the retired 'ara' id) fall back to Google; every other field is
 * preserved so a half-configured second provider survives a restart.
 */
export function resolveAiSettings(stored: Partial<AiSettings>, defaults: AiSettings): AiSettings {
  const google = stored.providers?.google
  const custom = stored.providers?.custom
  return {
    provider: stored.provider === CUSTOM_PROVIDER ? CUSTOM_PROVIDER : GOOGLE_PROVIDER,
    providers: {
      google: {
        model: cleanStr(google?.model) || defaults.providers.google.model,
        ocrModel: cleanStr(google?.ocrModel),
        apiKey: cleanStr(google?.apiKey),
      },
      custom: {
        model: cleanStr(custom?.model) || defaults.providers.custom.model,
        ocrModel: cleanStr(custom?.ocrModel),
        baseUrl: sanitizeCustomBaseUrl(custom?.baseUrl),
        apiKey: cleanStr(custom?.apiKey),
      },
    },
  }
}

/** Renderer-facing settings: an apiKey never leaves the main process. */
export function redactAiSettings(settings: AiSettings): AiSettings {
  const google = settings.providers.google
  const custom = settings.providers.custom
  return {
    provider: settings.provider,
    providers: {
      google: {
        model: google.model,
        ocrModel: google.ocrModel ?? '',
        apiKey: '',
        hasApiKey: Boolean(google.apiKey && google.apiKey.length > 0),
      },
      custom: {
        model: custom.model,
        ocrModel: custom.ocrModel ?? '',
        baseUrl: custom.baseUrl ?? '',
        apiKey: '',
        hasApiKey: Boolean(custom.apiKey && custom.apiKey.length > 0),
      },
    },
  }
}

/**
 * Merge a renderer's settings into the stored ones.
 *
 * The renderer only ever sees redacted settings, so a key it did not touch
 * arrives as ''. An empty incoming key therefore means "keep the stored one" —
 * per provider, so clearing the Gemini key never wipes the custom one.
 */
export function mergeAiSettings(stored: AiSettings, incoming: Partial<AiSettings>): AiSettings {
  const merged = resolveAiSettings(incoming, stored)
  const hasGoogle = incoming.providers?.google !== undefined
  const hasCustom = incoming.providers?.custom !== undefined
  const incomingGoogle = incoming.providers?.google
  const incomingCustom = incoming.providers?.custom
  const storedCustomBase = sanitizeCustomBaseUrl(stored.providers.custom.baseUrl)
  const nextCustomBase = hasCustom ? (merged.providers.custom.baseUrl ?? '') : storedCustomBase
  const keepStoredCustomKey =
    nextCustomBase === '' || !storedCustomBase || sameUrlOrigin(nextCustomBase, storedCustomBase)

  return {
    provider: incoming.provider !== undefined ? merged.provider : stored.provider,
    providers: {
      google: {
        model: hasGoogle ? merged.providers.google.model : stored.providers.google.model,
        ocrModel: hasGoogle
          ? cleanStr(incomingGoogle?.ocrModel)
          : cleanStr(stored.providers.google.ocrModel),
        apiKey: incomingGoogle?.clearApiKey
          ? ''
          : merged.providers.google.apiKey || stored.providers.google.apiKey || '',
      },
      custom: {
        model: hasCustom ? merged.providers.custom.model : stored.providers.custom.model,
        ocrModel: hasCustom
          ? cleanStr(incomingCustom?.ocrModel)
          : cleanStr(stored.providers.custom.ocrModel),
        baseUrl: nextCustomBase,
        apiKey: incomingCustom?.clearApiKey
          ? ''
          : merged.providers.custom.apiKey ||
            (keepStoredCustomKey ? (stored.providers.custom.apiKey ?? '') : ''),
      },
    },
  }
}

/** The request handlers resolve provider config from one place so all of them share the same fallback rules. */
export function activeProviderConfig(settings: AiSettings): {
  provider: AiProviderId
  config: AiProviderConfig
} {
  const config =
    settings.provider === CUSTOM_PROVIDER ? settings.providers.custom : settings.providers.google
  return { provider: settings.provider, config: { ...config, apiKey: config.apiKey ?? '' } }
}

/**
 * True when the active provider has everything it needs to call the endpoint:
 * Google needs an API key, an OpenAI-compatible endpoint needs a base URL.
 */
export function isProviderConfigured(settings: AiSettings): boolean {
  const { provider, config } = activeProviderConfig(settings)
  if (!config.model) return false
  return provider === GOOGLE_PROVIDER ? Boolean(config.apiKey) : Boolean(config.baseUrl)
}
