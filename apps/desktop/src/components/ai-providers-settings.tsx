import { useId, useMemo, useState, type ReactNode } from 'react'
import { Plus } from 'lucide-react'
import {
  CHAT_SYSTEM_PROMPT_MAX_LENGTH,
  normalizeChatSystemPrompt,
  type AiProviderConfig,
} from '@local-brain/core'
import {
  useAddAiProvider,
  useChatSettings,
  useMakeDefaultAiProvider,
  useModelSettings,
  useRemoveAiProvider,
  useSetChatSystemPrompt,
  useUpdateAiProviderModel,
} from '../lib/queries'
import { AddAiProviderDialog } from './add-ai-provider-dialog'
import { AiProviderRow } from './ai-provider-row'
import { Button } from './button'
import { EditAiProviderDialog } from './edit-ai-provider-dialog'
import { SettingsField } from './settings/field'
import { SettingsSection } from './settings/section'
import { Textarea } from './ui/textarea'

/**
 * Reflect-style Settings → AI providers: configured BYOK providers as simple
 * rows, a modal add flow, and custom Chat system instructions. Provider/model
 * config lives in settings; API keys live only in the OS keychain.
 */
export function AiProvidersSettings(): ReactNode {
  const settings = useModelSettings()
  const chatSettings = useChatSettings()
  const addProvider = useAddAiProvider()
  const removeProvider = useRemoveAiProvider()
  const makeDefault = useMakeDefaultAiProvider()
  const updateProviderModel = useUpdateAiProviderModel()
  const setChatSystemPrompt = useSetChatSystemPrompt()
  const [adding, setAdding] = useState(false)
  const [editing, setEditing] = useState<AiProviderConfig | null>(null)
  const [promptDraft, setPromptDraft] = useState('')
  const [promptDirty, setPromptDirty] = useState(false)
  const warningId = useId()
  const configured = settings.data?.providers ?? []
  const defaultProvider = useMemo(
    () => configured.find((entry) => entry.id === settings.data?.defaultProviderId) ?? configured[0],
    [configured, settings.data?.defaultProviderId],
  )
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
    <>
      <SettingsSection id="ai-providers">
        {configured.length === 0 ? (
          <p className="px-4 py-3.5 text-xs text-muted-foreground">
            No AI providers configured. Add a provider API key to use AI features — keys are stored
            in your OS keychain and calls go directly to the provider.
          </p>
        ) : (
          configured.map((config) => (
            <AiProviderRow
              key={config.id}
              config={config}
              isDefault={config.id === defaultProvider?.id}
              onEdit={setEditing}
              onMakeDefault={(id) => makeDefault.mutate(id)}
              onRemove={(id) => removeProvider.mutateAsync(id)}
            />
          ))
        )}

        <div className="px-4 py-2.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setAdding(true)}
            className="text-primary hover:bg-secondary"
          >
            <Plus aria-hidden className="size-4" strokeWidth={1.75} />
            Add provider
          </Button>
        </div>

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
      </SettingsSection>

      {adding ? (
        <AddAiProviderDialog
          onAdd={(draft) => addProvider.mutateAsync(draft)}
          onClose={() => setAdding(false)}
        />
      ) : null}
      {editing ? (
        <EditAiProviderDialog
          config={editing}
          onSave={(model) => updateProviderModel.mutateAsync({ id: editing.id, model })}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </>
  )
}
