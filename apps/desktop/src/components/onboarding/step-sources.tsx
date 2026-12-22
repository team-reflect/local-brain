import { useState, type ReactNode } from 'react'
import { ArrowLeft } from 'lucide-react'
import { SetupIcon } from './setup-icon'
import {
  ONBOARDING_SOURCES,
  type OnboardingLookback,
  type OnboardingSourceId,
} from '@local-brain/core'
import { isCalendarAccessBlocked, isCalendarConnected } from '../../lib/calendar-access'
import { pickBrainDirectory } from '../../lib/native-dialog'
import { agentNames, scheduleLabel } from '../../lib/setup-draft'
import {
  useCalendarAuthorization,
  useCalendars,
  useCalendarSettings,
  useConnectCalendar,
  useOpenCalendarSystemSettings,
} from '../../lib/queries'
import { cn, errorMessage } from '../../lib/utils'
import { useOnboardingModal } from '../../providers/onboarding-modal'
import { useRouter } from '../../routing/router'
import { Alert } from '../alert'
import { Button } from '../button'
import { SegmentedTrack } from '../segmented-track'
import { Checkbox } from '../ui/checkbox'
import { Switch } from '../ui/switch'

const history: [OnboardingLookback, string][] = [
  ['30d', '30 days'],
  ['90d', '90 days'],
  ['1y', '1 year'],
]
/** Choose explicit sources. Live Apple Calendar stays separate from the agent's scope. */
export function StepSources(): ReactNode {
  const { draft, updateDraft, setStep, closeOnboarding } = useOnboardingModal()
  const { navigate } = useRouter()
  const auth = useCalendarAuthorization()
  const settings = useCalendarSettings()
  const connect = useConnectCalendar()
  const openSettings = useOpenCalendarSystemSettings()
  const connected = isCalendarConnected(auth.data, settings.data)
  const calendars = useCalendars(connected)
  const blocked = isCalendarAccessBlocked(auth.data)
  const calendarError = connect.error ?? openSettings.error ?? auth.error ?? settings.error
  const [pickerError, setPickerError] = useState(false)
  const { sources, lookback, cadence } = draft
  const daily = cadence === 'daily'
  const chosen = sources.length > 0

  async function toggle(id: OnboardingSourceId, on: boolean): Promise<void> {
    setPickerError(false)
    let fileFolder = draft.fileFolder
    if (id === 'files') {
      try {
        fileFolder = on ? await pickBrainDirectory('Choose files to import') : null
        if (on && !fileFolder) return
      } catch {
        setPickerError(true)
        return
      }
    }
    const next = sources.filter((source) => source !== id)
    updateDraft({ sources: on ? [...next, id] : next, fileFolder, copiedAt: null, skipped: false })
  }

  return (
    <>
      <div className="lb-setup-content space-y-3">
        <p>
          Choose what to ask {draft.agent ? agentNames[draft.agent] : 'your assistant'} to read. It
          will check access before importing anything.
        </p>
        <div className="divide-y divide-border overflow-hidden rounded-2xl border border-border">
          {ONBOARDING_SOURCES.map(({ id, shortLabel, description }) => {
            const on = sources.includes(id)
            return (
              <div key={id} className="flex items-center gap-2 pr-3 hover:bg-secondary/60">
                <label className="flex min-w-0 flex-1 items-center gap-3 py-1.5 pl-3">
                  <SetupIcon id={id} />
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium">{shortLabel}</span>
                    <span className="block text-xs text-muted-foreground">
                      {on && id === 'files' ? draft.fileFolder : description}
                    </span>
                  </span>
                  <Checkbox
                    aria-label={shortLabel}
                    checked={on}
                    onCheckedChange={(value) => void toggle(id, value === true)}
                  />
                </label>
                {id === 'files' && on && (
                  <Button size="sm" variant="ghost" onClick={() => void toggle(id, true)}>
                    Change folder
                  </Button>
                )}
              </div>
            )
          })}
        </div>
        {pickerError && <Alert variant="error">Couldn’t open the folder picker. Try again.</Alert>}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium">Import history</span>
          <SegmentedTrack label="Import history">
            {history.map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={lookback === value}
                className={cn(
                  'lb-segmented-item px-3 py-1 text-xs',
                  lookback === value && 'lb-segmented-item-active',
                )}
                onClick={() => updateDraft({ lookback: value, copiedAt: null })}
              >
                {label}
              </button>
            ))}
          </SegmentedTrack>
        </div>
        <label className="flex items-center justify-between gap-3">
          <span>
            <span className="block font-medium">Sync daily</span>
            <span className="text-xs text-muted-foreground">
              {!chosen
                ? 'No schedule until you choose a source.'
                : daily
                  ? `At ${scheduleLabel(draft)} · Edit at review`
                  : 'Import once. You can enable updates later.'}
            </span>
          </span>
          <Switch
            aria-label="Sync daily"
            checked={daily}
            onCheckedChange={(on) =>
              updateDraft({ cadence: on ? 'daily' : 'manual', copiedAt: null })
            }
          />
        </label>
        <div className="flex items-center gap-3 border-t border-border pt-2">
          <SetupIcon id="calendar" />
          <div className="flex-1">
            <span className="font-medium">Apple Calendar</span>
            <p className="text-xs">Optional · Show live events on Today</p>
          </div>
          {auth.data === 'unsupported' ? (
            'macOS only'
          ) : connected ? (
            `Connected · ${calendars.data?.length ?? 0} calendars`
          ) : blocked ? (
            <Button variant="ghost" onClick={() => openSettings.mutate()}>
              Open System Settings
            </Button>
          ) : (
            <Button
              variant="ghost"
              className="text-primary"
              disabled={connect.isPending || auth.isPending}
              onClick={() => connect.mutate()}
            >
              {connect.isPending ? 'Connecting…' : 'Connect'}
            </Button>
          )}
        </div>
        {calendarError && <Alert variant="error">{errorMessage(calendarError)}</Alert>}
      </div>
      <div className="lb-setup-footer">
        <Button variant="ghost" onClick={() => setStep(2)}>
          <ArrowLeft size={15} /> Back
        </Button>
        <Button
          variant="primary"
          onClick={() => {
            if (chosen) updateDraft({ step: 4, skipped: false, agent: draft.agent ?? 'other' })
            else {
              updateDraft({ step: 3, skipped: true, copiedAt: null })
              closeOnboarding()
              navigate({ kind: 'today' })
            }
          }}
        >
          {chosen ? 'Review import' : 'Continue without importing'}
        </Button>
      </div>
    </>
  )
}
