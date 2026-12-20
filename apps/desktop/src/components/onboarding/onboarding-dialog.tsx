import { useEffect, useRef, type ReactNode } from 'react'
import { Check } from 'lucide-react'
import grove from '../../../assets/app-icon-grove.svg'
import type { OnboardingStep } from '../../lib/onboarding'
import { useActiveBrain, useFirstRun } from '../../lib/queries'
import { cn } from '../../lib/utils'
import { useOnboardingModal } from '../../providers/onboarding-modal'
import { Button } from '../button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog'
import { StepCliSkills } from './step-cli-skills'
import { StepIdentity } from './step-identity'
import { StepRunSync } from './step-run-sync'
import { StepSources } from './step-sources'
import { ExistingTask } from './existing-task'

/** Guided setup. The review step never installs software or starts a schedule. */
export function OnboardingDialog(): ReactNode {
  const { open, step, draft, setStep, closeOnboarding, updateDraft } = useOnboardingModal()
  const firstRun = useFirstRun().data === false
  const root = useActiveBrain().data?.rootPath
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    if (open) heading.current?.focus()
  }, [step, open, root])
  if (!open) return null

  const steps: [OnboardingStep, string][] = [
    [1, 'About you'],
    [2, 'Your assistant'],
    [3, draft.existing ? 'Brain folder' : 'Sources'],
    [4, draft.existing ? 'Scheduled task' : 'First import'],
  ]
  const labels = [
    'Tell us about yourself',
    'Connect your assistant',
    draft.existing ? 'Check the brain folder' : 'What would you like to import?',
    draft.existing
      ? 'Keep your existing task'
      : draft.copiedAt
        ? 'Import progress'
        : 'Review your import',
  ]
  function pause(): void {
    updateDraft({ step })
    closeOnboarding()
  }
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) pause()
      }}
    >
      <DialogContent
        placement="center"
        overlayClassName={firstRun ? 'p-0' : 'px-3 py-4'}
        className={cn(
          'flex-row',
          firstRun
            ? 'lb-setup-window h-full w-full max-w-none rounded-none'
            : 'h-[650px] w-[950px] max-w-[96vw] rounded-[22px]',
        )}
        onOpenAutoFocus={(event) => {
          if (!heading.current) return
          event.preventDefault()
          heading.current.focus()
        }}
      >
        <aside
          className="lb-setup-rail hidden shrink-0 px-8 pt-[68px] md:block"
          data-tauri-drag-region
        >
          <div className="mb-10 flex items-center gap-3 text-[21px] font-semibold tracking-tight">
            <img src={grove} alt="" className="lb-grove-icon size-[43px]" /> Local Brain
          </div>
          <nav aria-label="Setup steps">
            {steps.map(([n, label]) => (
              <button
                key={n}
                type="button"
                disabled={n >= step}
                onClick={() => setStep(n)}
                aria-current={n === step ? 'step' : undefined}
                className={cn(
                  'relative flex w-full items-center gap-3 rounded-xl px-1.5 py-3 text-left text-[14px] font-medium enabled:hover:bg-foreground/5',
                  n === step && 'font-semibold text-primary',
                  n > step && 'text-muted-foreground',
                )}
              >
                {n !== 4 && (
                  <span className="absolute top-[calc(50%+16px)] left-[18px] h-5 border-l border-foreground/20" />
                )}
                <span
                  className={cn(
                    'flex size-[26px] shrink-0 items-center justify-center rounded-full text-xs',
                    n === step
                      ? 'bg-primary text-primary-foreground ring-4 ring-primary/10'
                      : n < step
                        ? 'bg-accent text-primary'
                        : 'border border-foreground/20',
                  )}
                >
                  {n < step ? <Check size={15} aria-hidden /> : n}
                </span>
                {label}
              </button>
            ))}
          </nav>
        </aside>
        <div className="lb-setup" data-step={step}>
          <div
            className="flex h-14 shrink-0 items-center justify-between text-xs text-muted-foreground"
            data-tauri-drag-region
          >
            <span>Step {step} of 4</span>
            <Button variant="ghost" onClick={pause}>
              Finish later
            </Button>
          </div>
          <DialogDescription className="sr-only">
            Set up Local Brain for {root ?? 'this brain'}.
          </DialogDescription>
          {!root ? (
            <p role="status">Checking the active brain folder…</p>
          ) : (
            <>
              <div className="lb-setup-title">
                <DialogTitle ref={heading} tabIndex={-1} className="outline-none">
                  {labels[step - 1]}
                </DialogTitle>
              </div>
              {step === 1 ? (
                <StepIdentity />
              ) : step === 2 ? (
                <StepCliSkills />
              ) : draft.existing ? (
                <ExistingTask root={root} />
              ) : step === 3 ? (
                <StepSources />
              ) : (
                <StepRunSync root={root} />
              )}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
