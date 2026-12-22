import { useEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Check, ChevronDown, ChevronRight, RefreshCw, Terminal } from 'lucide-react'
import {
  AI_PROVIDERS,
  cliAiPreferenceSchema,
  DEFAULT_MODEL_SETTINGS,
  isAppError,
  resolveActiveCliProvider,
  type AiModelOption,
  type AiProviderId,
  type AiProviderInfo,
  type CliAgentStatus,
} from '@local-brain/core'
import {
  useCliAiDetection,
  useModelSettings,
  useRecheckCliAi,
  useUpdateModelSettings,
} from '../lib/queries'
import { cn } from '../lib/utils'
import { Badge } from './badge'
import { Button } from './button'
import { ChatInstructionsField } from './chat-instructions-field'
import { SettingsField } from './settings/field'
import { SettingsSection } from './settings/section'
import { Input } from './ui/input'
import { NativeSelect } from './ui/native-select'

/**
 * Settings → AI: displays auto-detected Claude and Codex CLI status, lets the
 * user choose a preferred CLI, configure optional per-CLI model/binary path
 * overrides, and set custom Chat instructions. No API keys or OS keychain
 * secrets are stored.
 */
export function AiProvidersSettings(): ReactNode {
  const settings = useModelSettings()
  const detection = useCliAiDetection()
  const updateSettings = useUpdateModelSettings()
  const recheck = useRecheckCliAi()
  const [advancedOpen, setAdvancedOpen] = useState(false)

  const currentSettings = settings.data ?? DEFAULT_MODEL_SETTINGS
  const resolved = useMemo(
    () =>
      settings.data && detection.data
        ? resolveActiveCliProvider(settings.data, detection.data)
        : null,
    [detection.data, settings.data],
  )
  const activeProviderId = resolved?.ok ? resolved.provider : null
  const hasCustomBinaryPath = Boolean(
    currentSettings.binaryPaths.claude || currentSettings.binaryPaths.codex,
  )

  const error =
    updateSettings.error ?? recheck.error ?? detection.error ?? settings.error
  // Lock only the control being saved. Disabling its siblings would drop focus
  // from the field the user just tabbed into.
  const saving = updateSettings.isPending ? updateSettings.variables : undefined
  const checking = recheck.isPending || detection.isFetching

  function handlePreferredChange(value: string): void {
    const parsed = cliAiPreferenceSchema.safeParse(value)
    if (!parsed.success || parsed.data === currentSettings.preferredProvider) return
    updateSettings.mutate({ preferredProvider: parsed.data })
  }

  function handleModelSave(provider: AiProviderId, model: string | null): void {
    if (model === currentSettings.models[provider]) return
    updateSettings.mutate({ models: { [provider]: model } })
  }

  function handleBinaryPathSave(provider: AiProviderId, binaryPath: string | null): void {
    if (binaryPath === currentSettings.binaryPaths[provider]) return
    updateSettings.mutate({ binaryPaths: { [provider]: binaryPath } })
  }

  return (
    <SettingsSection id="ai-providers">
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
        <p className="min-w-0 flex-1 text-xs leading-5 text-pretty text-muted-foreground">
          Local Brain automatically detects your signed-in Claude or Codex CLI and uses your
          existing subscription — no API keys required.
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={recheck.isPending}
          onClick={() => recheck.mutate()}
        >
          <RefreshCw
            aria-hidden
            className={cn('size-3.5', checking && 'animate-spin')}
          />
          {recheck.isPending ? 'Checking...' : 'Re-check'}
        </Button>
      </div>

      <div className="divide-y divide-border/70">
        {detection.isPending && !detection.data ? (
          <p className="px-4 py-3.5 text-xs text-muted-foreground">
            Checking installed AI CLIs…
          </p>
        ) : (
          AI_PROVIDERS.map((provider) => (
            <DetectedCliRow
              key={provider.id}
              provider={provider}
              status={detection.data?.[provider.id]}
              active={activeProviderId === provider.id}
            />
          ))
        )}
      </div>

      <SettingsField
        legend="Preferred CLI"
        description="Choose which detected CLI Local Brain uses by default for Chat and Daily Brief."
      >
        <div className="mt-2 max-w-xs">
          <NativeSelect
            id="preferred-cli-provider"
            aria-label="Preferred CLI"
            value={currentSettings.preferredProvider}
            disabled={settings.isPending || saving?.preferredProvider !== undefined}
            onChange={(event) => handlePreferredChange(event.target.value)}
          >
            <option value="auto">Auto (detect available CLI)</option>
            <option value="claude">Claude CLI</option>
            <option value="codex">Codex CLI</option>
          </NativeSelect>
        </div>
      </SettingsField>

      <ChatInstructionsField />

      <SettingsField
        legend="Model overrides"
        description="Optional. Leave blank to use each CLI's subscription default, or choose a curated model or custom ID."
      >
        <div className="mt-2.5 grid grid-cols-1 gap-3 sm:grid-cols-2">
          {AI_PROVIDERS.map((provider) => (
            <ModelOverrideField
              key={provider.id}
              provider={provider}
              savedValue={currentSettings.models[provider.id]}
              disabled={settings.isPending || saving?.models?.[provider.id] !== undefined}
              onSave={(value) => handleModelSave(provider.id, value)}
            />
          ))}
        </div>
      </SettingsField>

      <div className="px-4 py-3">
        <button
          type="button"
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((open) => !open)}
          className="flex w-full items-center gap-1.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          {advancedOpen ? (
            <ChevronDown aria-hidden className="size-3.5 shrink-0" />
          ) : (
            <ChevronRight aria-hidden className="size-3.5 shrink-0" />
          )}
          <span>Advanced: custom binary paths</span>
          {hasCustomBinaryPath ? (
            <Badge tone="neutral" className="ml-1">
              Configured
            </Badge>
          ) : null}
        </button>

        {advancedOpen ? (
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            {AI_PROVIDERS.map((provider) => (
              <BinaryPathField
                key={provider.id}
                provider={provider}
                savedValue={currentSettings.binaryPaths[provider.id]}
                disabled={settings.isPending || saving?.binaryPaths?.[provider.id] !== undefined}
                onSave={(value) => handleBinaryPathSave(provider.id, value)}
              />
            ))}
          </div>
        ) : null}
      </div>

      {error ? (
        <div className="px-4 py-3">
          <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
            {errorMessage(error)}
          </div>
        </div>
      ) : null}
    </SettingsSection>
  )
}

function DetectedCliRow({
  provider,
  status,
  active,
}: {
  provider: AiProviderInfo
  status: CliAgentStatus | undefined
  active: boolean
}): ReactNode {
  const installed = status?.installed ?? false
  const authenticated = status?.authenticated ?? false
  const available = status?.available ?? false

  const metadataParts = [status?.authSummary, status?.version].filter(
    (part): part is string => Boolean(part && part.trim().length > 0),
  )
  const hint =
    !available
      ? status?.detail ??
        (installed
          ? `Run \`${provider.loginCommand}\` in your terminal.`
          : `Install \`${provider.command}\` and run \`${provider.loginCommand}\`.`)
      : null

  return (
    <div className="flex flex-col gap-1.5 px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <Terminal aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="text-sm font-medium text-foreground">{provider.label}</span>
        {available ? (
          <Badge tone="success">
            <Check aria-hidden className="size-3" />
            Ready
          </Badge>
        ) : installed && !authenticated ? (
          <Badge tone="warning">Not signed in</Badge>
        ) : (
          <Badge tone="neutral">Not found</Badge>
        )}
        {active ? <Badge tone="accent">Active</Badge> : null}
      </div>

      {metadataParts.length > 0 ? (
        <p className="pl-5 font-mono text-[11px] text-muted-foreground">
          {metadataParts.join(' · ')}
        </p>
      ) : null}

      {status?.binaryPath ? (
        <p className="pl-5 break-all font-mono text-[11px] text-muted-foreground">
          {status.binaryPath}
        </p>
      ) : null}

      {hint ? (
        <p className="pl-5 text-xs text-muted-foreground">{hint}</p>
      ) : null}
    </div>
  )
}

function ModelOverrideField({
  provider,
  savedValue,
  disabled,
  onSave,
}: {
  provider: AiProviderInfo
  savedValue: string | null
  disabled: boolean
  onSave: (value: string | null) => void
}): ReactNode {
  const [draft, setDraft] = useState(savedValue ?? '')
  const inputId = `cli-model-${provider.id}`
  const listId = `${inputId}-options`

  useEffect(() => {
    setDraft(savedValue ?? '')
  }, [savedValue])

  const normalizedDraft = draft.trim() || null
  const dirty = normalizedDraft !== savedValue

  function commit(): void {
    const next = draft.trim() || null
    if (next === savedValue) {
      setDraft(savedValue ?? '')
      return
    }
    onSave(next)
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === 'Enter') {
      event.preventDefault()
      commit()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      setDraft(savedValue ?? '')
    }
  }

  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={inputId} className="text-xs font-medium text-muted-foreground">
        {provider.label} model
      </label>
      <div className="flex items-center gap-1.5">
        <Input
          id={inputId}
          list={listId}
          value={draft}
          disabled={disabled}
          placeholder="CLI default"
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={onKeyDown}
          className="font-mono text-xs"
        />
        <datalist id={listId}>
          {provider.models.map((model: AiModelOption) => (
            <option key={model.id} value={model.id}>
              {model.label}
            </option>
          ))}
        </datalist>
        {dirty ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={commit}
          >
            Save
          </Button>
        ) : null}
      </div>
    </div>
  )
}

function BinaryPathField({
  provider,
  savedValue,
  disabled,
  onSave,
}: {
  provider: AiProviderInfo
  savedValue: string | null
  disabled: boolean
  onSave: (value: string | null) => void
}): ReactNode {
  const [draft, setDraft] = useState(savedValue ?? '')
  const inputId = `cli-binary-path-${provider.id}`

  useEffect(() => {
    setDraft(savedValue ?? '')
  }, [savedValue])

  const normalizedDraft = draft.trim() || null
  const dirty = normalizedDraft !== savedValue

  function commit(): void {
    const next = draft.trim() || null
    if (next === savedValue) {
      setDraft(savedValue ?? '')
      return
    }
    onSave(next)
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === 'Enter') {
      event.preventDefault()
      commit()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      setDraft(savedValue ?? '')
    }
  }

  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={inputId} className="text-xs font-medium text-muted-foreground">
        {provider.label} binary path
      </label>
      <div className="flex items-center gap-1.5">
        <Input
          id={inputId}
          value={draft}
          disabled={disabled}
          placeholder="Auto-detect from PATH"
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={onKeyDown}
          className="font-mono text-xs"
        />
        {dirty ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={commit}
          >
            Save
          </Button>
        ) : null}
      </div>
    </div>
  )
}

function errorMessage(error: unknown): string {
  if (isAppError(error)) return error.message
  if (error instanceof Error) return error.message
  return 'Could not update AI CLI settings.'
}
