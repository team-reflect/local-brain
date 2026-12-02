import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, ArrowRight } from 'lucide-react'
import {
  parseEmailList,
  type OnboardingAgentTarget,
  type OnboardingCadence,
  type OnboardingLookback,
  type OnboardingSourceId,
} from '@local-brain/core'
import type { OnboardingStep } from '../../lib/onboarding'
import { usePersonEmails, useSelf, useUpsertSelfProfile } from '../../lib/queries'
import { cn } from '../../lib/utils'
import { useOnboardingModal } from '../../providers/onboarding-modal'
import { useRouter } from '../../routing/router'
import { Button } from '../button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog'
import { StepCliSkills } from './step-cli-skills'
import { StepIdentity, type IdentityInvalidField } from './step-identity'
import { StepRunSync } from './step-run-sync'
import { StepSources } from './step-sources'

const STEPS: ReadonlyArray<{ step: OnboardingStep; label: string }> = [
  { step: 1, label: 'Identity' },
  { step: 2, label: 'CLI & Skills' },
  { step: 3, label: 'Sources' },
  { step: 4, label: 'Run Sync' },
]

const DEFAULT_SOURCES: readonly OnboardingSourceId[] = ['gmail', 'granola']

function SelfEmailsSync({
  personId,
  onLoaded,
}: {
  personId: string
  onLoaded: (emails: readonly string[]) => void
}): null {
  const emailsQuery = usePersonEmails(personId)
  useEffect(() => {
    if (!emailsQuery.data) return
    onLoaded(emailsQuery.data.map((row) => row.email))
  }, [emailsQuery.data, onLoaded])
  return null
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  return a.every((value, index) => value === b[index])
}

/**
 * 4-step guided onboarding and sync setup modal.
 * Covers identity & brain confirmation, unified CLI + skills installation and
 * MCP setup, native Apple Calendar + agent-synced source selection, and a
 * ready-to-paste sync prompt with live database detection.
 */
export function OnboardingDialog(): ReactNode {
  const { open, step, closeOnboarding, setStep } = useOnboardingModal()
  if (!open) return null
  return <OnboardingDialogContent step={step} setStep={setStep} closeOnboarding={closeOnboarding} />
}

function OnboardingDialogContent({
  step,
  setStep,
  closeOnboarding,
}: {
  step: OnboardingStep
  setStep: (step: OnboardingStep) => void
  closeOnboarding: () => void
}): ReactNode {
  const { navigate } = useRouter()
  const selfQuery = useSelf()
  const upsertSelf = useUpsertSelfProfile()
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const [loadedEmails, setLoadedEmails] = useState<readonly string[]>([])
  const [nameDraft, setNameDraft] = useState<string | null>(null)
  const [emailsDraft, setEmailsDraft] = useState<string | null>(null)
  const [identityValidation, setIdentityValidation] = useState<{
    field: IdentityInvalidField
    error: Error
  } | null>(null)

  const [selectedSources, setSelectedSources] = useState<OnboardingSourceId[]>([...DEFAULT_SOURCES])
  const [lookback, setLookback] = useState<OnboardingLookback>('90d')
  const [cadence, setCadence] = useState<OnboardingCadence>('daily')
  const [agentOverride, setAgentOverride] = useState<OnboardingAgentTarget | null>(null)

  const handleLoadedEmails = useCallback((emails: readonly string[]): void => {
    setLoadedEmails(emails)
  }, [])

  const persistedName = selfQuery.data?.fullName ?? ''
  const persistedEmails = useMemo(() => {
    if (loadedEmails.length > 0) return parseEmailList(loadedEmails.join(', '))
    if (selfQuery.data?.primaryEmail) return parseEmailList(selfQuery.data.primaryEmail)
    return []
  }, [loadedEmails, selfQuery.data?.primaryEmail])

  const effectiveName = nameDraft ?? persistedName
  const effectiveEmailsText = emailsDraft ?? persistedEmails.join(', ')
  const parsedEmails = useMemo(() => parseEmailList(effectiveEmailsText), [effectiveEmailsText])

  async function saveIdentityIfChanged(): Promise<boolean> {
    const trimmedName = effectiveName.trim()
    const hasInvalidEmailInput = effectiveEmailsText.trim().length > 0 && parsedEmails.length === 0
    const nameChanged = trimmedName !== persistedName.trim()
    const emailsChanged = !sameStringList(parsedEmails, persistedEmails)

    if (hasInvalidEmailInput) {
      upsertSelf.reset()
      setIdentityValidation({
        field: 'emails',
        error: new Error(
          'Enter at least one valid email address, or clear the field to remove your emails.',
        ),
      })
      return false
    }

    if (!nameChanged && !emailsChanged) {
      setIdentityValidation(null)
      upsertSelf.reset()
      return true
    }

    if (trimmedName.length === 0) {
      upsertSelf.reset()
      setIdentityValidation({
        field: 'fullName',
        error: new Error('Enter your full name to save your identity details.'),
      })
      return false
    }

    setIdentityValidation(null)
    upsertSelf.reset()
    try {
      await upsertSelf.mutateAsync({
        fullName: trimmedName,
        emails: parsedEmails,
      })
      return true
    } catch {
      return false
    }
  }

  async function handleSelectStep(target: OnboardingStep): Promise<void> {
    if (step === 1 && target !== 1) {
      const saved = await saveIdentityIfChanged()
      if (!saved || !mountedRef.current) return
    }
    setStep(target)
  }

  async function handlePrimaryAction(): Promise<void> {
    if (step === 1) {
      const saved = await saveIdentityIfChanged()
      if (!saved || !mountedRef.current) return
      setStep(2)
      return
    }
    if (step === 2) {
      setStep(3)
      return
    }
    if (step === 3) {
      setStep(4)
      return
    }
    closeOnboarding()
    navigate({ kind: 'today' })
  }

  function handleBack(): void {
    if (step === 2) setStep(1)
    else if (step === 3) setStep(2)
    else if (step === 4) setStep(3)
  }

  function handleToggleSource(sourceId: OnboardingSourceId): void {
    setSelectedSources((current) =>
      current.includes(sourceId)
        ? current.filter((id) => id !== sourceId)
        : [...current, sourceId],
    )
  }

  const primaryLabel =
    step === 3 ? 'Generate prompt' : step === 4 ? 'Open Today' : 'Continue'

  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) closeOnboarding()
      }}
    >
      {selfQuery.data?.id ? (
        <SelfEmailsSync personId={selfQuery.data.id} onLoaded={handleLoadedEmails} />
      ) : null}

      <DialogContent placement="center" className="w-[40rem] p-0">
        {/* Header + 4-step clickable stepper */}
        <div className="border-b border-border px-5 pt-4 pb-3">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span
                aria-hidden
                className="flex size-5 shrink-0 items-center justify-center rounded-[5px] bg-primary text-[11px] font-bold text-primary-foreground"
              >
                B
              </span>
              <DialogTitle className="text-sm font-semibold tracking-[-0.015em] text-foreground">
                Set up Local Brain
              </DialogTitle>
            </div>
            <Button variant="ghost" size="sm" onClick={closeOnboarding}>
              Skip for now
            </Button>
          </div>

          <DialogDescription className="sr-only">
            Guided setup for your identity, local CLI and agent skills, calendar, and first sync.
          </DialogDescription>

          <nav aria-label="Setup steps" className="mt-3 grid grid-cols-4 gap-2">
            {STEPS.map((item) => {
              const reached = item.step <= step
              const current = item.step === step
              return (
                <button
                  key={item.step}
                  type="button"
                  disabled={upsertSelf.isPending}
                  aria-current={current ? 'step' : undefined}
                  onClick={() => void handleSelectStep(item.step)}
                  className="text-left focus-visible:rounded-sm disabled:opacity-60"
                >
                  <div
                    className={cn(
                      'mb-1.5 h-1 rounded-full transition-colors',
                      reached ? 'bg-primary' : 'bg-border',
                    )}
                  />
                  <div
                    className={cn(
                      'flex items-center gap-1 text-[11px] font-medium transition-colors',
                      current ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    <span className="lb-tabular font-mono text-[10px]">{item.step}</span>
                    <span className="truncate">{item.label}</span>
                  </div>
                </button>
              )
            })}
          </nav>
        </div>

        {/* Body */}
        <div className="px-5 py-4">
          {step === 1 ? (
            <StepIdentity
              fullName={effectiveName}
              emails={effectiveEmailsText}
              onFullNameChange={(next) => {
                setIdentityValidation(null)
                setNameDraft(next)
              }}
              onEmailsChange={(next) => {
                setIdentityValidation(null)
                setEmailsDraft(next)
              }}
              saving={upsertSelf.isPending}
              invalidField={identityValidation?.field ?? null}
              saveError={identityValidation?.error ?? upsertSelf.error}
              onSubmit={() => void handlePrimaryAction()}
            />
          ) : null}

          {step === 2 ? <StepCliSkills /> : null}

          {step === 3 ? (
            <StepSources
              selectedSources={selectedSources}
              lookback={lookback}
              cadence={cadence}
              onToggleSource={handleToggleSource}
              onLookbackChange={setLookback}
              onCadenceChange={setCadence}
            />
          ) : null}

          {step === 4 ? (
            <StepRunSync
              selectedSources={selectedSources}
              lookback={lookback}
              cadence={cadence}
              agentOverride={agentOverride}
              selfName={effectiveName.trim() || null}
              selfEmails={parsedEmails}
              onAgentChange={setAgentOverride}
              onJumpToStep={(target) => setStep(target)}
            />
          ) : null}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 border-t border-border bg-background/60 px-5 py-3">
          <Button
            variant="ghost"
            size="md"
            onClick={handleBack}
            className={cn('text-xs', step === 1 && 'invisible')}
            tabIndex={step === 1 ? -1 : undefined}
            aria-hidden={step === 1}
          >
            <ArrowLeft className="size-3.5" aria-hidden />
            <span>Back</span>
          </Button>

          <div className="flex items-center gap-2.5">
            <span className="lb-tabular font-mono text-[11px] text-muted-foreground">
              Step {step} of 4
            </span>
            <Button
              variant="primary"
              size="md"
              disabled={upsertSelf.isPending}
              onClick={() => void handlePrimaryAction()}
              className="text-xs"
            >
              <span>{primaryLabel}</span>
              {step === 3 ? <ArrowRight className="size-3.5" aria-hidden /> : null}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
