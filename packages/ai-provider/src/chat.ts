import { chatCustom } from './custom'
import { chatGoogle } from './google'
import type { AiChatResponse, AiImageInput, AiProviderConfig, AiProviderId } from './types'

export function chatForProvider(
  provider: AiProviderId,
  config: AiProviderConfig,
  system: string,
  user: string,
  signal?: AbortSignal,
  images?: AiImageInput[],
): Promise<AiChatResponse> {
  if (provider === 'google') return chatGoogle(config, system, user, signal, images)
  if (provider === 'custom') return chatCustom(config, system, user, signal, images)
  return Promise.resolve({ ok: false, error: `Unknown provider: ${provider}` })
}
