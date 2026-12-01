import { useMemo, useState } from 'react'
import type { ModelSettings } from '@local-brain/core'
import {
  buildChatModelOptions,
  defaultModelValue,
  modelSelectionForValue,
  type ChatModelOption,
} from '../../components/chat/chat-composer'
import type { LanguageModelSelection } from '../../lib/ai/provider'

export interface ChatModelSelectionState {
  chatModelOptions: ChatModelOption[]
  effectiveModelValue: string | null
  modelSelection: LanguageModelSelection | null
  setSelectedModelValue: (value: string) => void
}

/**
 * Derive the active Chat model option and transport selection from saved
 * provider settings without cascading fallback effects.
 */
export function useChatModelSelection(
  settings: ModelSettings | undefined,
): ChatModelSelectionState {
  const [selectedModelValue, setSelectedModelValue] = useState<string | null>(null)

  const chatModelOptions = useMemo(() => buildChatModelOptions(settings), [settings])

  const effectiveModelValue = useMemo(() => {
    const stillAvailable = selectedModelValue
      ? chatModelOptions.some((option) => option.value === selectedModelValue)
      : false
    return stillAvailable ? selectedModelValue : defaultModelValue(settings, chatModelOptions)
  }, [chatModelOptions, settings, selectedModelValue])

  const modelSelection = useMemo(
    () => modelSelectionForValue(chatModelOptions, effectiveModelValue),
    [chatModelOptions, effectiveModelValue],
  )

  return {
    chatModelOptions,
    effectiveModelValue,
    modelSelection,
    setSelectedModelValue,
  }
}
