import { z } from 'zod'
import type { AiProviderId } from '../../ai/provider-catalog'
import {
  aiProviderConfigSchema,
  defaultAiProvider,
  type AiProviderConfig,
  type AiProvidersState,
} from '../../ai/provider-config'
import { batch } from '../../db/commands'
import { activeDatabaseIdentity, type DatabaseIdentity } from '../../db/identity'
import { nowIso } from '../../db/time'
import { getSetting } from './getters'
import { setSettingQuery } from './setters'

export { aiProviderConfigSchema, type AiProviderConfig } from '../../ai/provider-config'

/**
 * Typed model-boundary configuration stored in the `settings` table. This is the
 * non-secret config (selected provider/model); the provider *key* lives only in
 * the OS keychain (see `ipc/storage.ts`).
 */

export const MODEL_AI_PROVIDERS_KEY = 'model.aiProviders'
export const MODEL_DEFAULT_AI_PROVIDER_KEY = 'model.defaultAiProviderId'

export const aiProvidersSchema = z
  .array(z.unknown())
  .catch([])
  .transform((entries) =>
    entries.flatMap((entry) => {
      const parsed = aiProviderConfigSchema.safeParse(entry)
      return parsed.success ? [parsed.data] : []
    }),
  )

export const defaultAiProviderIdSchema = z.string().nullable().catch(null)

export interface ModelSettings {
  /** Configured providers. API keys live in the OS keychain, not here. */
  providers: AiProviderConfig[]
  /** The configured provider id AI features use by default. */
  defaultProviderId: string | null
  /** Resolved default provider id, kept for older call sites and diagnostics. */
  provider: AiProviderId | null
  /** Resolved default model id, kept for older call sites and diagnostics. */
  model: string | null
}

async function readModelSettings(identity?: DatabaseIdentity): Promise<ModelSettings> {
  const [rawProviders, defaultProviderId] = await Promise.all([
    getSetting<unknown[]>(MODEL_AI_PROVIDERS_KEY, [], identity),
    getSetting<string | null>(MODEL_DEFAULT_AI_PROVIDER_KEY, null, identity),
  ])
  const providers = aiProvidersSchema.parse(rawProviders)
  const defaultId = defaultAiProviderIdSchema.parse(defaultProviderId)
  const resolved = defaultAiProvider({ providers, defaultProviderId: defaultId })
  return {
    providers,
    defaultProviderId: defaultId,
    provider: resolved?.provider ?? null,
    model: resolved?.model ?? null,
  }
}

export function getModelSettings(): Promise<ModelSettings> {
  return readModelSettings()
}

function normalizeAiProvidersState(state: AiProvidersState): AiProvidersState {
  return {
    providers: state.providers,
    defaultProviderId: defaultAiProvider(state)?.id ?? null,
  }
}

export async function setAiProvidersState(
  providers: AiProviderConfig[],
  defaultProviderId: string | null,
  expectedIdentity?: DatabaseIdentity,
): Promise<void> {
  const next = normalizeAiProvidersState({ providers, defaultProviderId })
  const updatedAt = nowIso()
  await batch(
    [
      setSettingQuery(MODEL_AI_PROVIDERS_KEY, next.providers, updatedAt),
      setSettingQuery(MODEL_DEFAULT_AI_PROVIDER_KEY, next.defaultProviderId, updatedAt),
    ],
    expectedIdentity,
  )
}

type AiProvidersUpdater = (
  state: AiProvidersState,
) => AiProvidersState | Promise<AiProvidersState>

let aiProvidersUpdateQueue: Promise<void> = Promise.resolve()

export function updateAiProvidersState(
  updater: AiProvidersUpdater,
  expectedIdentity?: DatabaseIdentity,
): Promise<AiProvidersState> {
  const run = aiProvidersUpdateQueue
    .catch(() => undefined)
    .then(async () => {
      const identity = expectedIdentity ?? (await activeDatabaseIdentity())
      const settings = await readModelSettings(identity)
      const next = normalizeAiProvidersState(
        await updater({
          providers: settings.providers,
          defaultProviderId: settings.defaultProviderId,
        }),
      )
      await setAiProvidersState(next.providers, next.defaultProviderId, identity)
      return next
    })
  aiProvidersUpdateQueue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}
