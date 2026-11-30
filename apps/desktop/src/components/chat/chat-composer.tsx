import {
  useEffect,
  useRef,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import { ArrowUp, Check, ChevronDown } from 'lucide-react'
import {
  AI_PROVIDERS,
  resolveActiveCliProvider,
  type AiProviderId,
  type CliAiDetection,
  type ModelSettings,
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
import type { LanguageModelSelection } from '../../lib/ai/provider'

export const CHAT_COMPOSER_PLACEHOLDER =
  'Ask anything across your emails, notes, calendar, tasks, and people…'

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

export function modelSelectionForValue(
  options: readonly ChatModelOption[],
  value: string | null,
): LanguageModelSelection | null {
  const option = options.find((candidate) => candidate.value === value) ?? options[0] ?? null
  return option ? { provider: option.provider, model: option.model } : null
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
    if (last?.[0]?.provider === option.provider) {
      last.push(option)
      return groups
    }
    return [...groups, [option]]
  }, [])

  const selectedOption =
    modelOptions.find((option) => option.value === selectedModelValue) ?? modelOptions[0] ?? null

  const empty = draft.trim().length === 0
  return (
    <form onSubmit={onSubmit} className="flex-none pt-3 pb-2">
      <div className="lb-glass-input mx-auto w-full max-w-3xl rounded-2xl shadow-[inset_0_1px_0_rgba(255,255,255,0.14),0_4px_20px_rgba(0,0,0,0.06)] backdrop-blur-md transition-[border-color,box-shadow,background-color] focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/20">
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
          {selectedOption ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label="Model"
                  disabled={pending}
                  className="inline-flex h-8 max-w-56 cursor-default select-none items-center gap-1.5 rounded-lg border border-border/75 bg-card/60 px-2.5 text-xs font-medium text-muted-foreground shadow-[inset_0_1px_0_rgba(255,255,255,0.08)] transition-[color,background-color,border-color,transform] duration-100 hover:bg-foreground/[0.06] hover:text-foreground active:scale-[0.985] disabled:pointer-events-none disabled:opacity-50"
                >
                  <span className="truncate">{selectedOption.triggerLabel}</span>
                  <ChevronDown aria-hidden className="size-3.5 shrink-0 opacity-75" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" side="top" className="w-56">
                {optionGroups.map((group, groupIndex) => (
                  <div key={group[0]?.provider ?? groupIndex}>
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
            ↵ Send · ⇧↵ New line
          </span>
          <Button
            type="submit"
            variant="primary"
            disabled={empty || pending}
            aria-label="Send"
            className="size-8 shrink-0 rounded-xl px-0"
          >
            <ArrowUp aria-hidden className="size-4" />
          </Button>
        </div>
      </div>
    </form>
  )
}
