import { useCallback, useMemo, useRef, useState } from 'react'
import type { ChatModelSelection } from '@local-brain/core'
import {
  buildChatModelOptions,
  defaultModelValue,
  modelSelectionForValue,
  type ChatModelOption,
} from '../components/chat/chat-composer'
import type { LanguageModelSelection } from '../lib/ai/provider'
import {
  useChatSettings,
  useCliAiDetection,
  useModelSettings,
  useSetChatModelSelection,
} from '../lib/queries/settings'
import type { ChatModelState, ProviderSetupState } from './chat-session-types'

/** Map a persisted ChatModelSelection to a picker option value if still available. */
function modelValueForSelection(
  options: readonly ChatModelOption[],
  selection: ChatModelSelection | null | undefined,
): string | null {
  if (!selection) return null
  return (
    options.find((o) => o.provider === selection.provider && o.model === selection.model)?.value ??
    null
  )
}

export interface ChatSessionModelController {
  modelState: ChatModelState
  modelSelectionRef: { current: LanguageModelSelection | null }
  setSelectedModelValue: (value: string) => void
}

/** Own Chat's CLI provider readiness, model options, and persisted model selection. */
export function useChatSessionModel(): ChatSessionModelController {
  const [localSelectedModelValue, setLocalSelectedModelValue] = useState<string | null>(null)
  const modelSettings = useModelSettings()
  const cliDetection = useCliAiDetection()
  const chatSettings = useChatSettings()
  const setChatModelSelectionMutation = useSetChatModelSelection()

  const chatModelOptions = useMemo(
    () => buildChatModelOptions(cliDetection.data, modelSettings.data),
    [cliDetection.data, modelSettings.data],
  )
  const chatModelOptionsRef = useRef(chatModelOptions)
  chatModelOptionsRef.current = chatModelOptions

  const persistedModelValue = useMemo(
    () => modelValueForSelection(chatModelOptions, chatSettings.data?.modelSelection),
    [chatModelOptions, chatSettings.data?.modelSelection],
  )
  const effectiveModelValue = useMemo(() => {
    if (localSelectedModelValue && chatModelOptions.some((o) => o.value === localSelectedModelValue)) {
      return localSelectedModelValue
    }
    return (
      persistedModelValue ??
      defaultModelValue(modelSettings.data, cliDetection.data, chatModelOptions)
    )
  }, [
    chatModelOptions,
    cliDetection.data,
    localSelectedModelValue,
    modelSettings.data,
    persistedModelValue,
  ])
  const modelSelection = useMemo(
    () => modelSelectionForValue(chatModelOptions, effectiveModelValue),
    [chatModelOptions, effectiveModelValue],
  )
  const modelSelectionRef = useRef(modelSelection)
  modelSelectionRef.current = modelSelection

  const setChatModelSelectionRef = useRef(setChatModelSelectionMutation.mutate)
  setChatModelSelectionRef.current = setChatModelSelectionMutation.mutate

  const setSelectedModelValue = useCallback((value: string): void => {
    setLocalSelectedModelValue(value)
    const selection = modelSelectionForValue(chatModelOptionsRef.current, value)
    setChatModelSelectionRef.current(selection, {
      onError: () => {
        setLocalSelectedModelValue((current) => (current === value ? null : current))
      },
    })
  }, [])

  const hasAvailableCli = Boolean(
    cliDetection.data && (cliDetection.data.claude.available || cliDetection.data.codex.available),
  )
  const providerSetupState: ProviderSetupState =
    modelSettings.isPending || cliDetection.isPending
      ? 'loading'
      : modelSettings.isError || cliDetection.isError
        ? 'error'
        : hasAvailableCli
          ? 'ready'
          : 'missing'

  const modelState = useMemo<ChatModelState>(
    () => ({
      modelOptions: chatModelOptions,
      selectedModelValue: effectiveModelValue,
      modelSelection,
      providerSetupState,
      cliDetection: cliDetection.data,
    }),
    [chatModelOptions, cliDetection.data, effectiveModelValue, modelSelection, providerSetupState],
  )

  return { modelState, modelSelectionRef, setSelectedModelValue }
}
