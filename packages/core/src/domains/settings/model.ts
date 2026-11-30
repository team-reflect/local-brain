import { z } from 'zod'
import { cliAiPreferenceSchema, type CliAiPreference } from '../../ai/provider-catalog'
import { db } from '../../db/client'
import { batch } from '../../db/commands'
import { nowIso } from '../../db/time'
import { getSetting } from './getters'

/**
 * Typed CLI-AI configuration stored in the `settings` table.
 *
 * Local Brain auto-detects locally installed and signed-in Claude and Codex
 * CLIs; settings only record user preferences (preferred CLI, optional model
 * override per CLI, and optional custom binary path per CLI).
 */

export const MODEL_PREFERRED_CLI_KEY = 'model.preferredCliProvider'
export const MODEL_CLI_MODELS_KEY = 'model.cliModels'
export const MODEL_CLI_BINARY_PATHS_KEY = 'model.cliBinaryPaths'

export interface CliProviderStringMap {
  claude: string | null
  codex: string | null
}

export interface ModelSettings {
  preferredProvider: CliAiPreference
  models: CliProviderStringMap
  binaryPaths: CliProviderStringMap
}

export interface ModelSettingsPatch {
  preferredProvider?: CliAiPreference
  models?: Partial<CliProviderStringMap>
  binaryPaths?: Partial<CliProviderStringMap>
}

export const DEFAULT_MODEL_SETTINGS: ModelSettings = {
  preferredProvider: 'auto',
  models: { claude: null, codex: null },
  binaryPaths: { claude: null, codex: null },
}

function normalizeOptionalString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

const nullableTrimmedStringSchema = z.unknown().transform(normalizeOptionalString)

export const cliProviderStringMapSchema = z
  .object({
    claude: nullableTrimmedStringSchema.optional(),
    codex: nullableTrimmedStringSchema.optional(),
  })
  .transform(
    (map): CliProviderStringMap => ({
      claude: map.claude ?? null,
      codex: map.codex ?? null,
    }),
  )
  .catch({ claude: null, codex: null })

export const preferredCliProviderSchema = cliAiPreferenceSchema.catch('auto')

function normalizeModelSettings(input: ModelSettings): ModelSettings {
  return {
    preferredProvider: preferredCliProviderSchema.parse(input.preferredProvider),
    models: {
      claude: normalizeOptionalString(input.models.claude),
      codex: normalizeOptionalString(input.models.codex),
    },
    binaryPaths: {
      claude: normalizeOptionalString(input.binaryPaths.claude),
      codex: normalizeOptionalString(input.binaryPaths.codex),
    },
  }
}

export async function getModelSettings(): Promise<ModelSettings> {
  const [rawPreferred, rawModels, rawBinaryPaths] = await Promise.all([
    getSetting<unknown>(MODEL_PREFERRED_CLI_KEY, DEFAULT_MODEL_SETTINGS.preferredProvider),
    getSetting<unknown>(MODEL_CLI_MODELS_KEY, DEFAULT_MODEL_SETTINGS.models),
    getSetting<unknown>(MODEL_CLI_BINARY_PATHS_KEY, DEFAULT_MODEL_SETTINGS.binaryPaths),
  ])
  return {
    preferredProvider: preferredCliProviderSchema.parse(rawPreferred),
    models: cliProviderStringMapSchema.parse(rawModels),
    binaryPaths: cliProviderStringMapSchema.parse(rawBinaryPaths),
  }
}

function setSettingQuery(key: string, value: unknown, updatedAt: string) {
  const valueJson = JSON.stringify(value ?? null)
  return db
    .insertInto('settings')
    .values({ key, valueJson, updatedAt })
    .onConflict((oc) => oc.column('key').doUpdateSet({ valueJson, updatedAt }))
}

export async function setModelSettings(next: ModelSettings): Promise<void> {
  const normalized = normalizeModelSettings(next)
  const updatedAt = nowIso()
  await batch([
    setSettingQuery(MODEL_PREFERRED_CLI_KEY, normalized.preferredProvider, updatedAt),
    setSettingQuery(MODEL_CLI_MODELS_KEY, normalized.models, updatedAt),
    setSettingQuery(MODEL_CLI_BINARY_PATHS_KEY, normalized.binaryPaths, updatedAt),
  ])
}

let modelSettingsUpdateQueue: Promise<void> = Promise.resolve()

export function updateModelSettings(patch: ModelSettingsPatch): Promise<ModelSettings> {
  const run = modelSettingsUpdateQueue
    .catch(() => undefined)
    .then(async () => {
      const current = await getModelSettings()
      const next = normalizeModelSettings({
        preferredProvider: patch.preferredProvider ?? current.preferredProvider,
        models: {
          claude:
            patch.models?.claude !== undefined ? patch.models.claude : current.models.claude,
          codex: patch.models?.codex !== undefined ? patch.models.codex : current.models.codex,
        },
        binaryPaths: {
          claude:
            patch.binaryPaths?.claude !== undefined
              ? patch.binaryPaths.claude
              : current.binaryPaths.claude,
          codex:
            patch.binaryPaths?.codex !== undefined
              ? patch.binaryPaths.codex
              : current.binaryPaths.codex,
        },
      })
      await setModelSettings(next)
      return next
    })
  modelSettingsUpdateQueue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}
