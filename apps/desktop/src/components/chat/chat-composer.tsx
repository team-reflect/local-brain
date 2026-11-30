import type { ClipboardEvent, FormEvent, KeyboardEvent, ReactNode } from 'react'
import { ArrowUp, Check, ChevronDown, Square, X } from 'lucide-react'
import {
  AI_PROVIDERS,
  defaultAiProvider,
  type AiProviderConfig,
  type AiProviderInfo,
  type AiProvidersState,
} from '@local-brain/core'
import { Button } from '../button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu'
import { imageFilesFrom, type ChatAttachment } from '../../lib/ai/chat-attachments'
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

export interface ChatComposerProps {
  draft: string
  modelOptions: readonly ChatModelOption[]
  pending: boolean
  selectedModelValue: string | null
  setDraft: (draft: string) => void
  setSelectedModelValue: (value: string) => void
  onSubmit: (event: FormEvent) => void | Promise<void>
  streaming?: boolean
  onStop?: () => void
  attachments?: readonly ChatAttachment[]
  onAttachImages?: (files: File[]) => void | Promise<void>
  onRemoveAttachment?: (id: string) => void
}

/**
 * Chat message composer supporting CSS-autosized multiline input, IME-safe
 * Enter submission, image paste previews, model selection, and Escape/button
 * streaming stop controls.
 */
export function ChatComposer({
  draft,
  modelOptions,
  pending,
  selectedModelValue,
  setDraft,
  setSelectedModelValue,
  onSubmit,
  streaming = false,
  onStop,
  attachments = [],
  onAttachImages,
  onRemoveAttachment,
}: ChatComposerProps): ReactNode {
  const canStop = streaming && Boolean(onStop)
  const empty = draft.trim().length === 0 && attachments.length === 0

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      return
    }
    if (event.key === 'Escape' && streaming && onStop) {
      event.preventDefault()
      onStop()
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      if (!empty && !pending && !streaming) {
        event.currentTarget.form?.requestSubmit()
      }
    }
  }

  function onPaste(event: ClipboardEvent<HTMLTextAreaElement>): void {
    if (!onAttachImages) return
    const files = imageFilesFrom(event.clipboardData)
    if (files.length === 0) return
    event.preventDefault()
    void onAttachImages(files)
  }

  const optionGroups = modelOptions.reduce<ChatModelOption[][]>((groups, option) => {
    const last = groups[groups.length - 1]
    if (last?.[0]?.configId === option.configId) {
      last.push(option)
      return groups
    }
    return [...groups, [option]]
  }, [])

  const selectedOption =
    modelOptions.find((option) => option.value === selectedModelValue) ?? modelOptions[0] ?? null

  return (
    <form onSubmit={onSubmit} className="flex-none pt-3 pb-2">
      <div className="mx-auto w-full max-w-3xl rounded-xl border border-border bg-card shadow-2xs transition-colors focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/15">
        {attachments.length > 0 ? (
          <div
            aria-label="Attached images"
            className="flex flex-wrap items-center gap-2 px-3.5 pt-3"
          >
            {attachments.map((attachment) => (
              <div
                key={attachment.id}
                className="relative size-14 shrink-0 rounded-lg border border-border bg-secondary/40"
              >
                <img
                  src={attachment.dataUrl}
                  alt={attachment.name}
                  className="size-full rounded-lg object-cover"
                />
                {onRemoveAttachment ? (
                  <button
                    type="button"
                    aria-label={`Remove ${attachment.name}`}
                    onClick={() => onRemoveAttachment(attachment.id)}
                    className="absolute -top-1.5 -right-1.5 inline-flex size-5 items-center justify-center rounded-full border border-border bg-card text-muted-foreground shadow-2xs transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <X aria-hidden className="size-3" />
                  </button>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}
        <textarea
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          rows={2}
          // eslint-disable-next-line jsx-a11y/no-autofocus
          autoFocus
          aria-label="Chat message"
          placeholder={CHAT_COMPOSER_PLACEHOLDER}
          data-slot="textarea"
          className="field-sizing-content max-h-48 min-h-[60px] w-full resize-none overflow-y-auto bg-transparent px-4 pt-3.5 text-sm leading-6 text-foreground outline-none placeholder:text-muted-foreground"
        />
        <div className="flex items-center gap-2 px-3 pb-2.5">
          {selectedOption ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label="Model"
                  disabled={pending}
                  className="inline-flex h-8 max-w-56 items-center gap-1.5 rounded-md border border-border/60 bg-secondary/50 px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
                >
                  <span className="truncate">{selectedOption.label}</span>
                  <ChevronDown aria-hidden className="size-3.5 shrink-0 opacity-75" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" side="top" className="w-56">
                {optionGroups.map((group, groupIndex) => (
                  <div key={group[0]?.configId ?? groupIndex}>
                    {groupIndex > 0 ? <DropdownMenuSeparator /> : null}
                    <DropdownMenuLabel className="text-[11px] font-medium text-muted-foreground">
                      {group[0]?.groupLabel}
                    </DropdownMenuLabel>
                    {group.map((option) => {
                      const active = option.value === selectedOption.value
                      return (
                        <DropdownMenuItem
                          key={option.value}
                          onSelect={() => setSelectedModelValue(option.value)}
                          className="flex items-center justify-between gap-2 text-xs"
                        >
                          <span className="truncate">{option.label}</span>
                          {active ? <Check aria-hidden className="size-3.5 shrink-0 text-primary" /> : null}
                        </DropdownMenuItem>
                      )
                    })}
                  </div>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          <div className="flex-1" />
          <span className="hidden text-[11px] text-muted-foreground/80 select-none sm:inline">
            {canStop ? 'Esc Stop' : '↵ Send · ⇧↵ New line'}
          </span>
          {canStop ? (
            <Button
              type="button"
              variant="primary"
              aria-label="Stop"
              onClick={onStop}
              className="size-8 shrink-0 rounded-lg px-0"
            >
              <Square aria-hidden className="size-3 fill-current" />
            </Button>
          ) : (
            <Button
              type="submit"
              variant="primary"
              disabled={empty || pending}
              aria-label="Send"
              className="size-8 shrink-0 rounded-lg px-0"
            >
              <ArrowUp aria-hidden className="size-4" />
            </Button>
          )}
        </div>
      </div>
    </form>
  )
}
