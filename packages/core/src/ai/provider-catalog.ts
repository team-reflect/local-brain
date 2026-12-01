import { z } from 'zod'
import type { ModelSettings } from '../domains/settings/model'
import type { CliAgentStatus, CliAiDetection } from '../ipc/cli-ai'

/** Supported local CLI AI providers. */
export const aiProviderIdSchema = z.enum(['claude', 'codex'])

export type AiProviderId = z.infer<typeof aiProviderIdSchema>

/** User preference for choosing between auto-detected CLI providers. */
export const cliAiPreferenceSchema = z.enum(['auto', 'claude', 'codex'])

export type CliAiPreference = z.infer<typeof cliAiPreferenceSchema>

type NonEmptyArray<T> = [T, ...T[]]

/** One selectable model in a CLI provider's curated list. */
export interface AiModelOption {
  id: string
  label: string
  contextWindow: number
}

/** Static provider catalog used by Settings, Chat, and model resolution. */
export interface AiProviderInfo {
  id: AiProviderId
  label: string
  command: string
  loginCommand: string
  defaultContextWindow: number
  models: NonEmptyArray<AiModelOption>
}

export const AI_PROVIDERS: NonEmptyArray<AiProviderInfo> = [
  {
    id: 'claude',
    label: 'Claude CLI',
    command: 'claude',
    loginCommand: 'claude auth login',
    defaultContextWindow: 200_000,
    models: [
      { id: 'sonnet', label: 'Sonnet', contextWindow: 1_000_000 },
      { id: 'opus', label: 'Opus', contextWindow: 1_000_000 },
      { id: 'haiku', label: 'Haiku', contextWindow: 200_000 },
    ],
  },
  {
    id: 'codex',
    label: 'Codex CLI',
    command: 'codex',
    loginCommand: 'codex login',
    defaultContextWindow: 400_000,
    models: [
      { id: 'gpt-5.4', label: 'GPT-5.4', contextWindow: 1_000_000 },
      { id: 'gpt-5.4-mini', label: 'GPT-5.4 mini', contextWindow: 400_000 },
      { id: 'o3', label: 'o3', contextWindow: 200_000 },
    ],
  },
]

export const DEFAULT_CONTEXT_WINDOW = 128_000

/** Optional per-request CLI provider and model override. */
export interface CliProviderOverride {
  provider: AiProviderId
  /** Explicit `null` forces the CLI default; `undefined` falls back to settings. */
  model?: string | null
}

/** Outcome of resolving the active CLI provider from settings and host detection. */
export type ResolvedCliProvider =
  | {
      ok: true
      provider: AiProviderId
      model: string | null
      binaryPath: string | null
      label: string
    }
  | {
      ok: false
      reason: string
    }

function normalizeOptional(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function formatCliProviderLabel(provider: AiProviderId, model: string | null): string {
  return model ? `${provider}/${model}` : `${provider}/default`
}

function fallbackUnavailableReason(status: CliAgentStatus, info: AiProviderInfo): string {
  if (status.installed && !status.authenticated) {
    return `${info.label} is installed but not signed in. Run \`${info.loginCommand}\` in your terminal.`
  }
  return `${info.label} is not available. Install \`${info.command}\` and run \`${info.loginCommand}\`.`
}

/** Look up static metadata for a supported CLI AI provider. */
export function aiProvider(id: AiProviderId): AiProviderInfo {
  const provider = AI_PROVIDERS.find((candidate) => candidate.id === id)
  if (!provider) throw new Error(`unknown AI provider: ${id}`)
  return provider
}

/** Human-friendly label for a provider model id, or `'CLI default'` when unset. */
export function aiModelLabel(provider: AiProviderId, modelId?: string | null): string {
  const normalized = normalizeOptional(modelId)
  if (!normalized) return 'CLI default'
  return aiProvider(provider).models.find((model) => model.id === normalized)?.label ?? normalized
}

/** Context window used for token budgeting (`defaultContextWindow` when unset). */
export function modelContextWindow(provider: AiProviderId, modelId?: string | null): number {
  const info = aiProvider(provider)
  const normalized = normalizeOptional(modelId)
  if (!normalized) return info.defaultContextWindow
  return info.models.find((model) => model.id === normalized)?.contextWindow ?? DEFAULT_CONTEXT_WINDOW
}

/**
 * Resolve which local CLI provider should serve an AI request given user
 * settings, host CLI detection, and an optional explicit override.
 */
export function resolveActiveCliProvider(
  settings: ModelSettings,
  detection: CliAiDetection,
  override?: CliProviderOverride | null,
): ResolvedCliProvider {
  if (override) {
    const status = detection[override.provider]
    const info = aiProvider(override.provider)
    if (!status.available) {
      return {
        ok: false,
        reason: normalizeOptional(status.detail) ?? fallbackUnavailableReason(status, info),
      }
    }
    const rawModel =
      override.model === undefined ? settings.models[override.provider] : override.model
    const model = normalizeOptional(rawModel)
    const binaryPath =
      normalizeOptional(status.binaryPath) ?? normalizeOptional(settings.binaryPaths[override.provider])
    return {
      ok: true,
      provider: override.provider,
      model,
      binaryPath,
      label: formatCliProviderLabel(override.provider, model),
    }
  }

  const priorityOrder: readonly AiProviderId[] =
    settings.preferredProvider === 'codex' ? ['codex', 'claude'] : ['claude', 'codex']

  for (const id of priorityOrder) {
    const status = detection[id]
    if (!status.available) continue
    const model = normalizeOptional(settings.models[id])
    const binaryPath =
      normalizeOptional(status.binaryPath) ?? normalizeOptional(settings.binaryPaths[id])
    return {
      ok: true,
      provider: id,
      model,
      binaryPath,
      label: formatCliProviderLabel(id, model),
    }
  }

  const installedUnauthed = priorityOrder.filter(
    (id) => detection[id].installed && !detection[id].authenticated,
  )
  if (installedUnauthed.length === 1) {
    const id = installedUnauthed[0]!
    const info = aiProvider(id)
    return {
      ok: false,
      reason: `${info.label} is installed but not signed in. Run \`${info.loginCommand}\` in your terminal, then refresh in Settings → AI.`,
    }
  }
  if (installedUnauthed.length === 2) {
    return {
      ok: false,
      reason:
        'Claude CLI and Codex CLI are installed, but neither is signed in. Run `claude auth login` or `codex login` in your terminal, then refresh in Settings → AI.',
    }
  }

  return {
    ok: false,
    reason:
      'No signed-in AI CLI detected. Install Claude CLI (`claude auth login`) or Codex CLI (`codex login`), or set a custom binary path in Settings → AI.',
  }
}
