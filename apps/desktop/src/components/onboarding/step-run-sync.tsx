import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Check, Copy } from 'lucide-react'
import {
  buildSyncPrompt,
  formatSyncScopeSummary,
  type OnboardingAgentTarget,
  type OnboardingCadence,
  type OnboardingLookback,
  type OnboardingSourceId,
} from '@local-brain/core'
import {
  computeOnboardingReadiness,
  copyToClipboard,
  countSyncedSources,
  detectDefaultAgentTarget,
  nextOptionIndex,
  type OnboardingStep,
} from '../../lib/onboarding'
import {
  useActiveBrain,
  useBrainHealth,
  useCalendarAuthorization,
  useCalendarSettings,
  useCliAiDetection,
  useCliStatus,
  useDatabasePath,
  useSkillStatus,
} from '../../lib/queries'
import { cn } from '../../lib/utils'
import { Button } from '../button'

export interface StepRunSyncProps {
  selectedSources: readonly OnboardingSourceId[]
  lookback: OnboardingLookback
  cadence: OnboardingCadence
  agentOverride: OnboardingAgentTarget | null
  selfName?: string | null
  selfEmails?: readonly string[]
  onAgentChange: (agent: OnboardingAgentTarget) => void
  onJumpToStep: (step: OnboardingStep) => void
}

const AGENT_TABS: ReadonlyArray<{ id: OnboardingAgentTarget; label: string; displayName: string }> =
  [
    { id: 'claude', label: 'Claude Code', displayName: 'Claude Code' },
    { id: 'codex', label: 'Codex', displayName: 'Codex' },
    { id: 'other', label: 'Other', displayName: 'your agent' },
  ]

function deriveBrainRoot(rootPath: string | undefined, dbPath: string | undefined): string {
  if (rootPath && rootPath.trim().length > 0) return rootPath.trim()
  if (dbPath && dbPath.trim().length > 0) {
    return dbPath.replace(/[/\\][^/\\]+$/, '')
  }
  return ''
}

/**
 * Onboarding Step 4: ready-to-paste tailored sync prompt at top, live database
 * sync detector polling every 4 seconds underneath, and compact clickable
 * readiness pills at the bottom.
 */
export function StepRunSync({
  selectedSources,
  lookback,
  cadence,
  agentOverride,
  selfName,
  selfEmails,
  onAgentChange,
  onJumpToStep,
}: StepRunSyncProps): ReactNode {
  const activeBrain = useActiveBrain()
  const dbPath = useDatabasePath()
  const cliDetection = useCliAiDetection()
  const cliStatus = useCliStatus()
  const skillStatus = useSkillStatus()
  const calendarAuth = useCalendarAuthorization()
  const calendarSettings = useCalendarSettings()
  const health = useBrainHealth({ refetchInterval: 4000 })

  const [copied, setCopied] = useState(false)
  const [copyError, setCopyError] = useState<string | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const agentTabRefs = useRef<Array<HTMLButtonElement | null>>([])

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const activeAgent: OnboardingAgentTarget =
    agentOverride ?? detectDefaultAgentTarget(cliDetection.data)
  const activeAgentMeta = AGENT_TABS.find((tab) => tab.id === activeAgent) ?? AGENT_TABS[0]!

  const brainRoot = deriveBrainRoot(activeBrain.data?.rootPath, dbPath.data)
  const scopeSummary = formatSyncScopeSummary(selectedSources, lookback, cadence)
  const promptText = buildSyncPrompt({
    brainRoot,
    sources: selectedSources,
    lookback,
    cadence,
    agent: activeAgent,
    selfName,
    selfEmails,
  })

  const { syncedSourceCount, syncedItemCount } = countSyncedSources(health.data?.sources)
  const firstSyncDetected = syncedSourceCount > 0

  const calendarConnected =
    calendarAuth.data === 'fullAccess' && Boolean(calendarSettings.data?.enabled)

  const installedSkillsCount =
    skillStatus.data?.skills.filter((skill) => skill.installState === 'current').length ?? 0
  const totalSkillsCount = skillStatus.data?.skills.length ?? 0

  const readiness = computeOnboardingReadiness({
    selfName: selfName ?? null,
    cliState: cliStatus.data?.installState ?? null,
    skillState: skillStatus.data?.installState ?? null,
    installedSkillsCount,
    totalSkillsCount,
    calendarConnected,
    syncedSourceCount,
    syncedItemCount,
  })

  function selectAgentTab(agent: OnboardingAgentTarget): void {
    onAgentChange(agent)
    setCopied(false)
    setCopyError(null)
  }

  function handleAgentTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number): void {
    const nextIdx = nextOptionIndex(index, AGENT_TABS.length, event.key)
    if (nextIdx === null) return
    event.preventDefault()
    const nextTab = AGENT_TABS[nextIdx]
    if (!nextTab) return
    selectAgentTab(nextTab.id)
    agentTabRefs.current[nextIdx]?.focus()
  }

  async function handleCopyPrompt(): Promise<void> {
    setCopyError(null)
    const ok = await copyToClipboard(promptText)
    if (!ok) {
      setCopied(false)
      setCopyError('Could not copy automatically — select and copy the prompt above.')
      return
    }
    setCopied(true)
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => setCopied(false), 1500)
  }

  return (
    <div className="space-y-3">
      {/* Compact Header + Scope Recap */}
      <div>
        <h3 className="text-[15px] font-semibold tracking-[-0.015em] text-foreground">
          Run your first sync
        </h3>
        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <span>{scopeSummary}</span>
          <span aria-hidden>·</span>
          <button
            type="button"
            onClick={() => onJumpToStep(3)}
            className="text-primary underline-offset-2 hover:underline"
          >
            Edit
          </button>
        </div>
      </div>

      {/* Hero: Above-the-fold Tailored Prompt Card */}
      <div className="overflow-hidden rounded-lg border border-border bg-muted/45">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-background/85 px-3 py-2">
          <div role="tablist" aria-label="Target agent" className="lb-segmented-track text-[11px]">
            {AGENT_TABS.map((tab, index) => {
              const active = tab.id === activeAgent
              return (
                <button
                  key={tab.id}
                  ref={(el) => {
                    agentTabRefs.current[index] = el
                  }}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  tabIndex={active ? 0 : -1}
                  onClick={() => selectAgentTab(tab.id)}
                  onKeyDown={(event) => handleAgentTabKeyDown(event, index)}
                  className={cn(
                    'lb-segmented-item px-2.5 py-0.5 text-[11px]',
                    active && 'lb-segmented-item-active font-medium',
                  )}
                >
                  {tab.label}
                </button>
              )
            })}
          </div>

          <Button
            variant="primary"
            size="sm"
            onClick={() => void handleCopyPrompt()}
            className="shrink-0"
          >
            {copied ? (
              <>
                <Check className="size-3" aria-hidden />
                <span>Copied</span>
              </>
            ) : (
              <>
                <Copy className="size-3" aria-hidden />
                <span>Copy prompt</span>
              </>
            )}
          </Button>
        </div>

        <pre
          data-selectable="true"
          className="m-0 max-h-[180px] overflow-y-auto whitespace-pre-wrap px-3.5 py-3 font-mono text-[11px] leading-[1.55] text-foreground select-text"
        >
          {promptText}
        </pre>

        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 border-t border-border bg-background/85 px-3.5 py-2 text-[11px] text-muted-foreground">
          <span>
            <strong className="font-semibold text-foreground">1.</strong> Copy prompt
          </span>
          <span aria-hidden className="opacity-45">
            →
          </span>
          <span>
            <strong className="font-semibold text-foreground">2.</strong> Paste in{' '}
            {activeAgentMeta.displayName}
          </span>
          <span aria-hidden className="opacity-45">
            →
          </span>
          <span>
            <strong className="font-semibold text-foreground">3.</strong> Approve projects when
            asked
          </span>
        </div>
      </div>

      {copyError ? (
        <p role="alert" className="text-[11px] text-destructive">
          {copyError}
        </p>
      ) : null}

      {/* Live Sync Watcher Bar */}
      <div
        role="status"
        aria-live="polite"
        className={cn(
          'flex items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5',
          firstSyncDetected
            ? 'border-emerald-500/40 bg-emerald-500/10'
            : 'border-border bg-background/70',
        )}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            aria-hidden
            className={cn(
              'size-2 shrink-0 rounded-full',
              firstSyncDetected ? 'bg-emerald-500' : 'animate-pulse bg-primary',
            )}
          />
          {firstSyncDetected ? (
            <div className="min-w-0 text-xs">
              <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                First sync detected
              </span>
              <span className="lb-tabular ml-2 font-mono text-[11px] text-muted-foreground">
                {syncedSourceCount} {syncedSourceCount === 1 ? 'source' : 'sources'} ·{' '}
                {syncedItemCount} {syncedItemCount === 1 ? 'item' : 'items'}
              </span>
            </div>
          ) : (
            <div className="min-w-0 text-xs">
              <span className="font-medium text-foreground">Listening for first sync…</span>
              <span className="ml-1.5 text-[11px] text-muted-foreground">
                You can open Today now; records appear live.
              </span>
            </div>
          )}
        </div>
      </div>

      {/* Compact 1-Line Clickable Readiness Pills */}
      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
        {readiness.checks.map((check) => (
          <button
            key={check.key}
            type="button"
            title={check.detail}
            onClick={() => onJumpToStep(check.step)}
            className={cn(
              'inline-flex h-6 items-center gap-1 rounded-full border px-2 text-[11px] font-medium transition-colors',
              check.done
                ? 'border-emerald-500/25 bg-emerald-500/12 text-emerald-700 hover:bg-emerald-500/18 dark:border-emerald-400/25 dark:bg-emerald-500/15 dark:text-emerald-300'
                : 'border-border/80 bg-secondary/75 text-muted-foreground hover:bg-secondary hover:text-foreground',
            )}
          >
            <span aria-hidden>{check.done ? '✓' : '○'}</span>
            <span>{check.label}</span>
          </button>
        ))}
      </div>
    </div>
  )
}
