import { useState, type ReactNode } from 'react'
import { Terminal, X } from 'lucide-react'
import { SetupProgress } from './setup-progress'
import { Badge } from '../../components/badge'
import { Button } from '../../components/button'
import { isCalendarConnected } from '../../lib/calendar-access'
import {
  computeOnboardingReadiness,
  countSyncedSources,
  readSetupStripDismissed,
  writeSetupStripDismissed,
} from '../../lib/onboarding'
import {
  useActiveBrain,
  useBrainHealth,
  useCalendarAuthorization,
  useCalendarSettings,
  useCliStatus,
  useSelf,
  useSkillStatus,
} from '../../lib/queries'
import { cn } from '../../lib/utils'
import { useOnboardingModal } from '../../providers/onboarding-modal'

const DEFAULT_BRAIN_KEY = '__default__'

function isQuerySettled(query: {
  data: unknown
  isPending?: boolean
  isError?: boolean
}): boolean {
  if (query.isPending === true) return false
  return query.data !== undefined || query.isError === true
}

/**
 * Calm, dismissible onboarding checklist strip rendered at the top of Today
 * until CLI/skills are installed and at least one synced source or live Apple
 * Calendar is active.
 */
export function SetupChecklistCard(): ReactNode {
  const activeBrain = useActiveBrain()
  const self = useSelf()
  const cliStatus = useCliStatus()
  const skillStatus = useSkillStatus()
  const calendarAuth = useCalendarAuthorization()
  const calendarSettings = useCalendarSettings()
  const health = useBrainHealth()
  const { openOnboarding, draft, hasDraft } = useOnboardingModal()
  const [dismissedRoots, setDismissedRoots] = useState<ReadonlySet<string>>(() => new Set())

  const allSettled =
    isQuerySettled(activeBrain) &&
    isQuerySettled(self) &&
    isQuerySettled(cliStatus) &&
    isQuerySettled(skillStatus) &&
    isQuerySettled(calendarAuth) &&
    isQuerySettled(calendarSettings) &&
    isQuerySettled(health)
  if (!allSettled) return null

  const brainRoot = activeBrain.data?.rootPath ?? null
  const rootKey = brainRoot ?? DEFAULT_BRAIN_KEY
  if (dismissedRoots.has(rootKey) || readSetupStripDismissed(brainRoot)) {
    return null
  }

  const installedSkillsCount =
    skillStatus.data?.skills.filter((skill) => skill.installState === 'current').length ?? 0
  const totalSkillsCount = skillStatus.data?.skills.length ?? 0
  const calendarConnected = isCalendarConnected(calendarAuth.data, calendarSettings.data)
  const { syncedSourceCount, syncedItemCount } = countSyncedSources(health.data?.sources)

  const readiness = computeOnboardingReadiness({
    selfName: self.data?.fullName ?? self.data?.preferredName ?? null,
    cliState: cliStatus.data?.installState ?? null,
    skillState: skillStatus.data?.installState ?? null,
    installedSkillsCount,
    totalSkillsCount,
    calendarConnected,
    syncedSourceCount,
    syncedItemCount,
  })

  if (hasDraft && brainRoot) return <SetupProgress root={brainRoot} draft={draft} dismiss={handleDismiss} />
  if (!readiness.needsSetup) return null

  function handleDismiss(): void {
    writeSetupStripDismissed(brainRoot, true)
    setDismissedRoots((prev) => {
      const next = new Set(prev)
      next.add(rootKey)
      return next
    })
  }

  return (
    <section aria-label="Setup checklist" className="lb-card-elevated rounded-xl p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-accent text-accent-foreground">
            <Terminal aria-hidden className="size-3.5" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-[13px] font-semibold text-foreground">
                Finish setting up Local Brain
              </h2>
              <Badge tone="accent" className="font-mono text-[10px] tabular-nums">
                {readiness.completedCount} of {readiness.totalCount} ready
              </Badge>
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {readiness.checks.find((item) => !item.done && item.key !== 'calendar')?.detail ?? 'Choose sources to import.'}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            variant="primary"
            size="sm"
            onClick={() => openOnboarding(readiness.nextIncompleteStep === 4 ? 3 : readiness.nextIncompleteStep)}
          >
            Continue setup
          </Button>
          <Button
            variant="ghost"
            size="sm"
            aria-label="Dismiss setup checklist"
            title="Dismiss setup checklist"
            className="size-7 px-0"
            onClick={handleDismiss}
          >
            <X aria-hidden className="size-3.5" />
          </Button>
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border/60 pt-2.5">
        {readiness.checks.map((item) => (
          <button
            key={item.key}
            type="button"
            title={item.detail}
            onClick={() => openOnboarding(item.step)}
            className={cn(
              'inline-flex h-6 cursor-default select-none items-center gap-1.5 rounded-full border px-2 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
              item.done
                ? 'border-emerald-500/25 bg-emerald-500/12 text-emerald-700 hover:bg-emerald-500/20 dark:border-emerald-400/25 dark:bg-emerald-500/15 dark:text-emerald-300'
                : 'border-border/75 bg-secondary/75 text-foreground hover:bg-secondary',
            )}
          >
            <span aria-hidden className="text-[10px] leading-none">
              {item.done ? '✓' : '○'}
            </span>
            <span>{item.label}</span>
          </button>
        ))}
      </div>
    </section>
  )
}
