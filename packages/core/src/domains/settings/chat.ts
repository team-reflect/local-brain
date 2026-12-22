import { z } from 'zod'
import { aiProviderIdSchema } from '../../ai/provider-catalog'
import type { DatabaseIdentity } from '../../db/identity'
import { safeSlice } from '../../text/safe-slice'
import { getSettingRaw } from './getters'
import { setSetting } from './setters'

/**
 * Persisted Chat preferences stored in the `settings` table: the last-selected
 * chat CLI provider/model override and the user's custom chat system instructions.
 */

export const CHAT_MODEL_SELECTION_KEY = 'chat.modelSelection'
export const CHAT_SYSTEM_PROMPT_KEY = 'chat.systemPrompt'

/** Maximum user-configured chat system prompt size (~5,000 prose tokens). */
export const CHAT_SYSTEM_PROMPT_MAX_LENGTH = 20_000

/** Canonicalize a user-configured chat system prompt before storing or sending it. */
export function normalizeChatSystemPrompt(prompt: string): string {
  return safeSlice(prompt.trim(), CHAT_SYSTEM_PROMPT_MAX_LENGTH)
}

const nullableTrimmedModelSchema = z
  .union([z.string(), z.null()])
  .transform((value) => {
    if (value === null) return null
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
  })

/**
 * The model Chat last used: a CLI provider (`claude` | `codex`) plus an optional
 * explicit model id (`null` means the CLI's default subscription model). Null at
 * the top level means follow the active app default; invalid persisted values
 * degrade to null.
 */
export const chatModelSelectionSchema = z
  .object({
    provider: aiProviderIdSchema,
    model: nullableTrimmedModelSchema,
  })
  .nullable()
  .catch(null)

/** A persisted Chat model choice — a CLI provider + optional model override. */
export type ChatModelSelection = NonNullable<z.infer<typeof chatModelSelectionSchema>>

/**
 * Additional instructions appended below Local Brain's built-in grounding,
 * citation, and write-approval rules. Empty (the default) adds nothing.
 */
export const chatSystemPromptSchema = z.string().catch('').transform(normalizeChatSystemPrompt)

export interface ChatSettings {
  /** Persisted provider/model selection for Chat, or null to follow the default provider. */
  modelSelection: ChatModelSelection | null
  /** Normalized custom instructions appended to the Chat system prompt. */
  systemPrompt: string
}

/** Load the persisted Chat model selection and custom system prompt. */
export async function getChatSettings(): Promise<ChatSettings> {
  const [rawModelSelection, rawSystemPrompt] = await Promise.all([
    getSettingRaw(CHAT_MODEL_SELECTION_KEY),
    getSettingRaw(CHAT_SYSTEM_PROMPT_KEY),
  ])
  return {
    modelSelection: chatModelSelectionSchema.parse(rawModelSelection),
    systemPrompt: chatSystemPromptSchema.parse(rawSystemPrompt),
  }
}

/** Persist the Chat provider/model selection (`null` resets to the app default). */
export async function setChatModelSelection(
  selection: ChatModelSelection | null,
  identity?: DatabaseIdentity,
): Promise<void> {
  const normalized = chatModelSelectionSchema.parse(selection)
  await setSetting(CHAT_MODEL_SELECTION_KEY, normalized, identity)
}

/** Persist normalized custom Chat system instructions (`''` clears them). */
export async function setChatSystemPrompt(
  systemPrompt: string,
  identity?: DatabaseIdentity,
): Promise<void> {
  const normalized = normalizeChatSystemPrompt(systemPrompt)
  await setSetting(CHAT_SYSTEM_PROMPT_KEY, normalized, identity)
}
