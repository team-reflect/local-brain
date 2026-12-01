import { useId, useState, type ReactNode } from 'react'
import { CHAT_SYSTEM_PROMPT_MAX_LENGTH, normalizeChatSystemPrompt } from '@local-brain/core'
import { useChatSettings, useSetChatSystemPrompt } from '../lib/queries'
import { Button } from './button'
import { SettingsField } from './settings/field'
import { Textarea } from './ui/textarea'

/**
 * Editable custom Chat system instructions field persisted in SQLite `settings`.
 * Appended below Local Brain's built-in grounding, citation, and write-approval rules.
 */
export function ChatInstructionsField(): ReactNode {
  const chatSettings = useChatSettings()
  const setChatSystemPrompt = useSetChatSystemPrompt()
  const [promptDraft, setPromptDraft] = useState('')
  const [promptDirty, setPromptDirty] = useState(false)
  const warningId = useId()

  const savedPrompt = chatSettings.data?.systemPrompt ?? ''
  const currentPrompt = promptDirty ? promptDraft : savedPrompt
  const normalizedPrompt = normalizeChatSystemPrompt(currentPrompt)
  const hasPromptChanges = normalizedPrompt !== savedPrompt
  const hasPromptContent = normalizedPrompt.length > 0 || savedPrompt.length > 0
  const promptOverBy = currentPrompt.trim().length - CHAT_SYSTEM_PROMPT_MAX_LENGTH

  async function handleSavePrompt(): Promise<void> {
    try {
      await setChatSystemPrompt.mutateAsync(normalizedPrompt)
      setPromptDraft(normalizedPrompt)
      setPromptDirty(false)
    } catch {
      // Mutation error state renders inline below.
    }
  }

  async function handleClearPrompt(): Promise<void> {
    try {
      await setChatSystemPrompt.mutateAsync('')
      setPromptDraft('')
      setPromptDirty(false)
    } catch {
      // Mutation error state renders inline below.
    }
  }

  return (
    <SettingsField
      legend="Chat instructions"
      description="Appended below Local Brain's built-in grounding, citation, and write-approval rules in every chat."
    >
      <Textarea
        aria-label="Chat instructions"
        aria-invalid={promptOverBy > 0 || undefined}
        aria-describedby={promptOverBy > 0 ? warningId : undefined}
        value={currentPrompt}
        onChange={(event) => {
          setPromptDraft(event.target.value)
          setPromptDirty(true)
        }}
        rows={4}
        placeholder="Be concise. Highlight open commitments and follow-ups first."
        className="mt-2.5 min-h-24 resize-y text-sm"
      />
      {promptOverBy > 0 ? (
        <p id={warningId} role="alert" className="mt-1.5 text-xs text-destructive">
          {promptOverBy.toLocaleString()} characters over the{' '}
          {CHAT_SYSTEM_PROMPT_MAX_LENGTH.toLocaleString()}-character limit. Extra text will be
          trimmed when saved.
        </p>
      ) : null}
      {setChatSystemPrompt.isError ? (
        <p role="alert" className="mt-1.5 text-xs text-destructive">
          Could not save chat instructions.
        </p>
      ) : null}
      <div className="mt-2 flex items-center justify-end gap-2">
        {hasPromptContent ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={setChatSystemPrompt.isPending}
            onClick={() => void handleClearPrompt()}
          >
            Clear
          </Button>
        ) : null}
        <Button
          type="button"
          variant="primary"
          size="sm"
          disabled={setChatSystemPrompt.isPending || !hasPromptChanges}
          onClick={() => void handleSavePrompt()}
        >
          {setChatSystemPrompt.isPending ? 'Saving…' : 'Save'}
        </Button>
      </div>
    </SettingsField>
  )
}
