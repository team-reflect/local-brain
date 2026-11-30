import {
  useEffect,
  useRef,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import { ArrowUp } from 'lucide-react'
import {
  AI_PROVIDERS,
  defaultAiProvider,
  type AiProviderConfig,
  type AiProviderInfo,
  type AiProvidersState,
} from '@local-brain/core'
import { Button } from '../button'
import { NativeSelect } from '../ui/native-select'
import type { LanguageModelSelection } from '../../lib/ai/provider'

export const CHAT_COMPOSER_PLACEHOLDER =
  'Ask anything across your emails, notes, calendar, tasks, and people…'

export interface ChatModelOption {
  configId: string
  groupLabel: string
  label: string
  modelId: string
  value: string
  catalog: boolean
}

function modelValue(configId: string, modelId: string): string {
  return `${encodeURIComponent(configId)}:${encodeURIComponent(modelId)}`
}

function lookupProviderInfo(providerId: string): AiProviderInfo | null {
  return AI_PROVIDERS.find((candidate) => candidate.id === providerId) ?? null
}

function providerGroupLabel(
  config: AiProviderConfig,
  providerLabel: string,
  providers: readonly AiProviderConfig[],
): string {
  const duplicated = providers.filter((entry) => entry.provider === config.provider).length > 1
  return duplicated && config.keyHint ? `${providerLabel} (${config.keyHint})` : providerLabel
}

/**
 * Build selectable chat model options from configured providers, gracefully
 * skipping unrecognized provider IDs or empty/missing saved model names.
 */
export function buildChatModelOptions(settings: AiProvidersState | undefined): ChatModelOption[] {
  if (!settings) return []

  return settings.providers.flatMap((config) => {
    const provider = lookupProviderInfo(config.provider)
    if (!provider) return []
    const groupLabel = providerGroupLabel(config, provider.label, settings.providers)
    return provider.models.map((model) => ({
      configId: config.id,
      groupLabel,
      label: model.label,
      modelId: model.id,
      value: modelValue(config.id, model.id),
      catalog: true,
    }))
  })
}

/**
 * Pick the active default model value, falling back cleanly to the configured
 * provider's first curated model whenever the saved model is missing,
 * deprecated, or invalid.
 */
export function defaultModelValue(
  settings: AiProvidersState | undefined,
  options: readonly ChatModelOption[],
): string | null {
  if (!settings || options.length === 0) return null
  const configured = defaultAiProvider(settings)
  if (!configured) return options[0]?.value ?? null
  const trimmedModel = configured.model.trim()
  if (trimmedModel.length > 0) {
    const exactMatch = options.find(
      (option) => option.configId === configured.id && option.modelId === trimmedModel,
    )
    if (exactMatch) return exactMatch.value
  }
  return (
    options.find((option) => option.configId === configured.id)?.value ??
    options[0]?.value ??
    null
  )
}

export function modelSelectionForValue(
  options: readonly ChatModelOption[],
  value: string | null,
): LanguageModelSelection | null {
  const option = options.find((candidate) => candidate.value === value) ?? options[0] ?? null
  return option ? { configId: option.configId, modelId: option.modelId } : null
}

export function ChatComposer({
  draft,
  modelOptions,
  pending,
  selectedModelValue,
  setDraft,
  setSelectedModelValue,
  onSubmit,
}: {
  draft: string
  modelOptions: readonly ChatModelOption[]
  pending: boolean
  selectedModelValue: string | null
  setDraft: (draft: string) => void
  setSelectedModelValue: (value: string) => void
  onSubmit: (event: FormEvent) => Promise<void>
}): ReactNode {
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    const textarea = textareaRef.current
    if (!textarea) return

    textarea.style.height = 'auto'
    textarea.style.height = `${textarea.scrollHeight}px`
  }, [draft])

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      event.currentTarget.form?.requestSubmit()
    }
  }

  const optionGroups = modelOptions.reduce<ChatModelOption[][]>((groups, option) => {
    const last = groups[groups.length - 1]
    if (last?.[0]?.configId === option.configId) {
      last.push(option)
      return groups
    }
    return [...groups, [option]]
  }, [])

  const effectiveSelectedValue = modelOptions.some((option) => option.value === selectedModelValue)
    ? (selectedModelValue ?? '')
    : (modelOptions[0]?.value ?? '')

  const empty = draft.trim().length === 0
  return (
    <form onSubmit={onSubmit} className="flex-none pt-3 pb-2">
      <div className="mx-auto w-full max-w-3xl rounded-xl border border-border bg-card shadow-2xs transition-colors focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/15">
        <textarea
          ref={textareaRef}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={onKeyDown}
          rows={2}
          // eslint-disable-next-line jsx-a11y/no-autofocus
          autoFocus
          aria-label="Chat message"
          placeholder={CHAT_COMPOSER_PLACEHOLDER}
          data-slot="textarea"
          className="field-sizing-content max-h-48 min-h-[60px] w-full resize-none overflow-y-auto bg-transparent px-4 pt-3.5 text-sm leading-6 text-foreground outline-none placeholder:text-muted-foreground"
        />
        <div className="flex items-center gap-2 px-3 pb-2.5">
          {modelOptions.length > 0 ? (
            <NativeSelect
              aria-label="Model"
              value={effectiveSelectedValue}
              disabled={pending}
              onChange={(event) => setSelectedModelValue(event.target.value)}
              className="h-8 w-auto max-w-56 rounded-md border-border/60 bg-secondary/50 py-1 pl-2.5 text-xs font-medium text-muted-foreground shadow-none hover:bg-secondary hover:text-foreground"
            >
              {optionGroups.map((group) => (
                <optgroup key={group[0]?.configId} label={group[0]?.groupLabel}>
                  {group.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </NativeSelect>
          ) : null}
          <div className="flex-1" />
          <span className="hidden text-[11px] text-muted-foreground/80 select-none sm:inline">
            ↵ Send · ⇧↵ New line
          </span>
          <Button
            type="submit"
            variant="primary"
            disabled={empty || pending}
            aria-label="Send"
            className="size-8 shrink-0 rounded-lg px-0"
          >
            <ArrowUp aria-hidden className="size-4" />
          </Button>
        </div>
      </div>
    </form>
  )
}
