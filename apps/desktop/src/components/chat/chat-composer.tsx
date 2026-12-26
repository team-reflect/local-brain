import { useRef, type ClipboardEvent, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import { ArrowUp, Check, ChevronDown, Paperclip, Square, X } from 'lucide-react'
import { Alert } from '../alert'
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
import type { ChatModelOption } from '../../lib/ai/chat-model-options'

export const CHAT_COMPOSER_PLACEHOLDER = 'Ask about a person, project, or meeting…'

export interface ChatComposerProps {
  draft: string
  followUp?: boolean
  modelOptions: readonly ChatModelOption[]
  pending: boolean
  selectedModelValue: string | null
  setDraft: (draft: string) => void
  setSelectedModelValue: (value: string) => void
  onSubmit: (event: FormEvent) => void | Promise<void>
  streaming?: boolean
  onStop?: () => void
  attachments?: readonly ChatAttachment[]
  /** One sentence per file that could not be attached. */
  attachmentProblems?: readonly string[]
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
  followUp = false,
  modelOptions,
  pending,
  selectedModelValue,
  setDraft,
  setSelectedModelValue,
  onSubmit,
  streaming = false,
  onStop,
  attachments = [],
  attachmentProblems = [],
  onAttachImages,
  onRemoveAttachment,
}: ChatComposerProps): ReactNode {
  const filePicker = useRef<HTMLInputElement>(null)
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
    if (last?.[0]?.provider === option.provider) {
      last.push(option)
      return groups
    }
    return [...groups, [option]]
  }, [])

  const selectedOption =
    modelOptions.find((option) => option.value === selectedModelValue) ?? modelOptions[0] ?? null

  return (
    <form onSubmit={onSubmit} className="lb-compose-field mx-auto w-full max-w-[736px] shrink-0 rounded-[20px] px-2.5 pt-3 pb-2">
      {attachments.length > 0 ? (
        <div
          aria-label="Attached images"
          className="flex flex-wrap items-center gap-2 px-2 pb-3"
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
      {attachmentProblems.length > 0 ? (
        <Alert variant="warning" className="mx-2 mb-3 break-words">
          {attachmentProblems.map((problem, index) => (
            <p key={index}>{problem}</p>
          ))}
        </Alert>
      ) : null}
      <textarea
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        rows={1}
        // eslint-disable-next-line jsx-a11y/no-autofocus
        autoFocus
        aria-label="Chat message"
        placeholder={followUp ? 'Ask a follow-up…' : CHAT_COMPOSER_PLACEHOLDER}
        data-slot="textarea"
        className="field-sizing-content block max-h-[min(9rem,25vh)] min-h-6 w-full resize-none overflow-y-auto bg-transparent px-2 pb-1 text-base leading-normal text-foreground outline-none placeholder:text-muted-foreground"
      />
      <div className="mt-2 flex items-center gap-1">
        {onAttachImages ? (
          <>
            <input
              hidden
              type="file"
              ref={filePicker}
              accept="image/*"
              multiple
              onChange={(event) => {
                const files = Array.from(event.currentTarget.files ?? [])
                event.currentTarget.value = ''
                if (files.length) void onAttachImages(files)
              }}
            />
            <button
              type="button"
              aria-label="Attach images"
              title="Attach images"
              disabled={pending}
              onClick={() => filePicker.current?.click()}
              className="grid size-8 shrink-0 place-items-center rounded-full bg-secondary hover:bg-foreground/10 disabled:opacity-50"
            >
              <Paperclip aria-hidden size={18} />
            </button>
          </>
        ) : null}
        {selectedOption ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label="Model"
                disabled={pending}
                className="inline-flex h-8 max-w-[60%] items-center gap-1 rounded-full px-2 text-xs font-medium text-muted-foreground hover:bg-secondary disabled:opacity-50"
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
        {canStop ? <span className="mr-2 text-xs text-muted-foreground">Esc Stop</span> : null}
        {canStop ? (
          <Button
            type="button"
            variant="primary"
            aria-label="Stop"
            onClick={onStop}
            className="size-8 shrink-0 rounded-full px-0 disabled:bg-foreground/[0.06] disabled:text-muted-foreground disabled:opacity-100"
          >
            <Square aria-hidden className="size-3 fill-current" />
          </Button>
        ) : (
          <Button
            type="submit"
            variant="primary"
            disabled={empty || pending}
            aria-label="Send"
            className="size-8 shrink-0 rounded-full px-0 disabled:bg-foreground/[0.06] disabled:text-muted-foreground disabled:opacity-100"
          >
            <ArrowUp aria-hidden className="size-4" />
          </Button>
        )}
      </div>
    </form>
  )
}
