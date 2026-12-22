import {
  AI_PROVIDERS,
  resolveActiveCliProvider,
  type AiProviderId,
  type CliAiDetection,
  type ModelSettings,
} from '@local-brain/core'
import type { LanguageModelSelection } from './provider'

/** One selectable CLI and model pair in the chat model picker. */
export interface ChatModelOption {
  provider: AiProviderId
  model: string | null
  groupLabel: string
  label: string
  triggerLabel: string
  value: string
}

function modelValue(provider: AiProviderId, model: string | null): string {
  return model === null ? `${provider}:` : `${provider}:${encodeURIComponent(model)}`
}

function shortProviderLabel(provider: AiProviderId): string {
  return provider === 'claude' ? 'Claude' : 'Codex'
}

/**
 * Build selectable chat model options from detected available CLIs, including
 * each CLI's subscription default, its curated models, and any custom saved
 * model override.
 */
export function buildChatModelOptions(
  detection: CliAiDetection | undefined,
  settings?: ModelSettings,
): ChatModelOption[] {
  if (!detection) return []

  return AI_PROVIDERS.flatMap((provider) => {
    if (!detection[provider.id].available) return []

    const shortLabel = shortProviderLabel(provider.id)
    const options: ChatModelOption[] = [
      {
        provider: provider.id,
        model: null,
        groupLabel: provider.label,
        label: 'Default',
        triggerLabel: provider.label,
        value: modelValue(provider.id, null),
      },
      ...provider.models.map((model) => ({
        provider: provider.id,
        model: model.id,
        groupLabel: provider.label,
        label: model.label,
        triggerLabel: `${shortLabel} · ${model.label}`,
        value: modelValue(provider.id, model.id),
      })),
    ]

    const configuredModel = settings?.models[provider.id]?.trim() ?? ''
    if (
      configuredModel.length > 0 &&
      !provider.models.some((model) => model.id === configuredModel)
    ) {
      options.push({
        provider: provider.id,
        model: configuredModel,
        groupLabel: provider.label,
        label: configuredModel,
        triggerLabel: `${shortLabel} · ${configuredModel}`,
        value: modelValue(provider.id, configuredModel),
      })
    }

    return options
  })
}

/**
 * Pick the active default model value matching the resolved CLI provider and
 * configured model override, falling back to that provider's default option.
 */
export function defaultModelValue(
  settings: ModelSettings | undefined,
  detection: CliAiDetection | undefined,
  options: readonly ChatModelOption[],
): string | null {
  if (options.length === 0) return null

  if (settings && detection) {
    const resolved = resolveActiveCliProvider(settings, detection)
    if (resolved.ok) {
      const exactMatch = options.find(
        (option) =>
          option.provider === resolved.provider && option.model === resolved.model,
      )
      if (exactMatch) return exactMatch.value

      const providerDefault = options.find(
        (option) => option.provider === resolved.provider && option.model === null,
      )
      if (providerDefault) return providerDefault.value
    }
  }

  return options[0]?.value ?? null
}

/** Resolve a picker value to its CLI and model, falling back to the first option. */
export function modelSelectionForValue(
  options: readonly ChatModelOption[],
  value: string | null,
): LanguageModelSelection | null {
  const option = options.find((candidate) => candidate.value === value) ?? options[0] ?? null
  return option ? { provider: option.provider, model: option.model } : null
}
