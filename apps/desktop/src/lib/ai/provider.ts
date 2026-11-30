import type { LanguageModel } from 'ai'
import {
  cliAiDetect,
  getModelSettings,
  resolveActiveCliProvider,
  type AiProviderId,
} from '@local-brain/core'
import { createCliLanguageModel } from './cli-language-model'

export interface LanguageModelSelection {
  provider: AiProviderId
  /** Explicit `null` uses the CLI's default subscription model. */
  model: string | null
}

/**
 * Resolve the active local CLI language model from saved settings, live CLI
 * detection, and an optional per-chat provider/model override.
 */
export async function resolveLanguageModel(
  selection?: LanguageModelSelection | null,
): Promise<{ model: LanguageModel; label: string }> {
  const settings = await getModelSettings()
  const detection = await cliAiDetect({
    claudePath: settings.binaryPaths.claude,
    codexPath: settings.binaryPaths.codex,
  })
  const resolved = resolveActiveCliProvider(settings, detection, selection)
  if (!resolved.ok) throw new Error(resolved.reason)

  return {
    model: createCliLanguageModel({
      provider: resolved.provider,
      model: resolved.model,
      binaryPath: resolved.binaryPath,
    }),
    label: resolved.label,
  }
}
