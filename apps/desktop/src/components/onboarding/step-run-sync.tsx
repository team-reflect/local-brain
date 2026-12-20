import { useState, type ReactNode } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  Clock3,
  Copy,
  ChevronRight,
  Check,
  Folder,
  FileText,
  CalendarCheck,
} from 'lucide-react'
import { buildSyncPrompt, ONBOARDING_SOURCES, validSchedule } from '@local-brain/core'
import { copyToClipboard } from '../../lib/onboarding'
import { agentNames, scheduleLabel } from '../../lib/setup-draft'
import {
  useCalendarAuthorization,
  useCalendarSettings,
  useEmbeddingsStatus,
  useImportProgress,
  usePersonEmails,
  useSetupEnvironment,
  useSelf,
} from '../../lib/queries'
import { useOnboardingModal } from '../../providers/onboarding-modal'
import { useRouter } from '../../routing/router'
import { SetupIcon } from './setup-icon'
import { Alert } from '../alert'
import { Button } from '../button'
import { Input } from '../ui/input'
import { NativeSelect } from '../ui/native-select'
import { Textarea } from '../ui/textarea'

const ranges = { '30d': 'Last 30 days', '90d': 'Last 90 days', '1y': 'Last year' }

/** Copy an explicit, reviewable handoff. A clipboard write is never proof of a run. */
export function StepRunSync({ root }: { root: string }): ReactNode {
  const { draft, setStep, updateDraft, closeOnboarding } = useOnboardingModal()
  const { navigate } = useRouter()
  const self = useSelf()
  const home = useSetupEnvironment().data?.home
  const destination = home && root.startsWith(home + '/') ? '~' + root.slice(home.length) : root
  const emails = usePersonEmails(self.data?.id ?? '', Boolean(self.data))
  const embeddings = useEmbeddingsStatus()
  const calendar = useCalendarSettings()
  const auth = useCalendarAuthorization()
  const progress = useImportProgress(root, draft)
  const [preview, setPreview] = useState(false)
  const [manualCopyStart, setManualCopyStart] = useState<string | null>(null)
  const [copying, setCopying] = useState(false)
  const [editing, setEditing] = useState(false)
  const [time, setTime] = useState(draft.time)
  const [zone, setZone] = useState(draft.timeZone)
  const daily = draft.cadence === 'daily'
  const agent = draft.agent ?? 'other'
  const name = agentNames[agent]
  const sources = ONBOARDING_SOURCES.filter((source) => draft.sources.includes(source.id))
  const waiting = Boolean(draft.copiedAt)
  const sourceNames = sources.map((s) => s.shortLabel)
  const sourceText = sourceNames.join(sourceNames.length === 2 ? ' and ' : ', ')
  const [clock, timeZone] = scheduleLabel(draft).split(' · ')
  const complete = Boolean(progress.data?.length && progress.data.every((row) => row.count > 0))
  const selfEmails = [
    ...new Set(
      [self.data?.primaryEmail, ...(emails.data ?? []).map((e) => e.email)].filter(
        (value): value is string => Boolean(value),
      ),
    ),
  ]
  const prompt = buildSyncPrompt({
    ...draft,
    brainRoot: root,
    agent,
    selfName: self.data?.fullName,
    selfEmails,
    semanticEnabled: embeddings.data?.enabled === true,
    calendarEnabled: calendar.data?.enabled === true && auth.data === 'fullAccess',
  })
  const loading =
    calendar.isPending ||
    auth.isPending ||
    self.isPending ||
    Boolean(self.data && emails.isPending) ||
    embeddings.isPending

  async function copy(): Promise<void> {
    if (!prompt || loading || copying || editing) return
    setCopying(true)
    const started = manualCopyStart ?? new Date().toISOString()
    const ok = await copyToClipboard(prompt)
    setCopying(false)
    setManualCopyStart(ok ? null : started)
    if (ok) {
      updateDraft({ copiedAt: draft.copiedAt ?? started })
      setPreview(false)
    } else setPreview(true)
  }

  return (
    <>
      <div className="lb-setup-content space-y-4">
        <p>
          {waiting
            ? complete
              ? `Check ${name} for full coverage${daily ? ' and schedule confirmation' : ''}.`
              : `Paste into a new ${name} conversation to approve the import.`
            : `Paste the instructions into ${name} to approve access.`}
        </p>
        {!waiting && (
          <div className="lb-review divide-y divide-border overflow-hidden rounded-2xl border border-border">
            <button
              type="button"
              aria-label={`Change assistant, ${name}`}
              onClick={() => setStep(2)}
            >
              <SetupIcon id={agent} size={32} />
              <span>{name}</span>
              <ChevronRight size={16} aria-hidden />
            </button>
            <button
              type="button"
              className="lb-review-sources"
              aria-label={`Edit sources, ${sourceText}, ${ranges[draft.lookback]}`}
              onClick={() => setStep(3)}
            >
              <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-6 gap-y-2">
                {sources.map(({ id, shortLabel }) => (
                  <span key={id} className="inline-flex items-center gap-3.5">
                    <SetupIcon id={id} size={32} /> {shortLabel}
                  </span>
                ))}
                {draft.fileFolder && <small className="w-full text-left">{draft.fileFolder}</small>}
              </span>
              <small>{ranges[draft.lookback]}</small>
              <ChevronRight size={16} aria-hidden />
            </button>
            {!editing && (
              <button
                type="button"
                aria-label={
                  daily
                    ? `Change schedule, daily at ${clock} in ${timeZone}`
                    : 'Change one-time import'
                }
                onClick={() => {
                  if (!daily) {
                    setStep(3)
                    return
                  }
                  setEditing(true)
                  setPreview(false)
                }}
              >
                <span className="lb-review-glyph">
                  <Clock3 size={20} aria-hidden />
                </span>
                <span>{daily ? `Daily at ${clock}` : 'One-time import'}</span>
                {daily && <small>{timeZone}</small>}
                <ChevronRight size={16} aria-hidden />
              </button>
            )}
            {editing && (
              <div className="space-y-2 p-3">
                <div className="flex flex-wrap gap-2">
                  <label>
                    Start time
                    <Input type="time" value={time} onChange={(e) => setTime(e.target.value)} />
                  </label>
                  <label className="min-w-0 flex-1">
                    Time zone
                    <NativeSelect
                      aria-label="Time zone"
                      value={zone}
                      onChange={(e) => setZone(e.target.value)}
                    >
                      {[
                        ...new Set([
                          draft.timeZone,
                          'UTC',
                          ...(Intl.supportedValuesOf?.('timeZone') ?? []),
                        ]),
                      ].map((z) => (
                        <option key={z} value={z}>
                          {z.replaceAll('_', ' ')}
                        </option>
                      ))}
                    </NativeSelect>
                  </label>
                </div>
                <div className="flex justify-end gap-2">
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setTime(draft.time)
                      setZone(draft.timeZone)
                      setEditing(false)
                    }}
                  >
                    Cancel
                  </Button>
                  <Button
                    size="sm"
                    disabled={!validSchedule(time, zone)}
                    onClick={() => {
                      setManualCopyStart(null)
                      updateDraft({ time, timeZone: zone, copiedAt: null })
                      setEditing(false)
                    }}
                  >
                    Save time
                  </Button>
                </div>
              </div>
            )}
            <div className="lb-review-path" title={root}>
              <span className="lb-review-glyph">
                <Folder size={20} aria-hidden />
              </span>
              <span className="select-text">{destination}</span>
            </div>
          </div>
        )}
        {waiting && (
          <section aria-live="polite" className="space-y-2 rounded-2xl border border-border p-4">
            <strong className="flex items-center gap-2">
              {complete ? (
                <CalendarCheck size={17} className="text-emerald-600" />
              ) : (
                <Clock3 size={17} className="text-primary" />
              )}
              {complete ? 'New records from every selected source' : 'Waiting for selected sources'}
            </strong>
            {progress.data?.map(({ source, example, count }) => (
              <div key={source} className="flex items-center gap-3 border-t border-border pt-3">
                <SetupIcon id={source} size={28} />
                <span className="flex-1">{sources.find((s) => s.id === source)?.shortLabel}</span>
                {example ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-primary"
                    onClick={() => {
                      closeOnboarding()
                      navigate(example)
                    }}
                  >
                    <Check size={14} /> {count} new · Open record
                  </Button>
                ) : (
                  <span>No new records yet</span>
                )}
              </div>
            ))}
            {progress.isError && <p role="alert">Couldn’t check for new records.</p>}
            {!complete && <p className="text-xs">You can open Today while you wait.</p>}
          </section>
        )}
        {!editing && prompt && (
          <>
            <Button
              variant="ghost"
              className="px-0"
              aria-expanded={preview}
              onClick={() => setPreview(!preview)}
            >
              <FileText size={16} aria-hidden />
              {preview ? 'Hide instructions' : 'Preview instructions'}
              <ChevronRight size={13} className={preview ? 'rotate-90' : ''} aria-hidden />
            </Button>
            {preview && (
              <>
                <p className="text-xs">
                  Selected records may be processed through your assistant account.{' '}
                  {daily && 'Existing schedules are preserved.'}
                </p>
                <Textarea
                  disabled={loading}
                  className="min-h-48 text-xs"
                  readOnly
                  aria-label="Import instructions"
                  value={loading ? 'Loading settings…' : prompt}
                  onFocus={(e) => e.currentTarget.select()}
                />
                {waiting && (
                  <Button disabled={copying || loading} onClick={() => void copy()}>
                    Copy again
                  </Button>
                )}
              </>
            )}
          </>
        )}
        {manualCopyStart && (
          <Alert variant="error">
            Couldn’t copy automatically. Select the instructions and copy them manually.
            <Button
              size="sm"
              disabled={copying || loading || editing}
              onClick={() => {
                updateDraft({ copiedAt: draft.copiedAt ?? manualCopyStart })
                setManualCopyStart(null)
              }}
            >
              I copied the instructions
            </Button>
          </Alert>
        )}
        {!prompt && <Alert variant="error">Review your sources and folder before copying.</Alert>}
      </div>
      <div className="lb-setup-footer">
        <Button variant="ghost" disabled={copying} onClick={() => setStep(3)}>
          <ArrowLeft size={15} /> Back
        </Button>
        {waiting ? (
          <Button
            variant="primary"
            onClick={() => {
              closeOnboarding()
              navigate({ kind: 'today' })
            }}
          >
            Open Today <ArrowRight size={15} />
          </Button>
        ) : (
          <Button
            variant="primary"
            aria-label={`Copy instructions for ${name}`}
            disabled={!prompt || copying || editing || loading}
            onClick={() => void copy()}
          >
            <Copy size={15} /> {copying ? 'Copying…' : 'Copy instructions'}
          </Button>
        )}
      </div>
    </>
  )
}
