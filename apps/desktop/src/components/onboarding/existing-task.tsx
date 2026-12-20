import { ArrowLeft, ArrowRight, Folder, ShieldCheck, Info, Clock3 } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { useOnboardingModal } from '../../providers/onboarding-modal'
import { useRouter } from '../../routing/router'
import { SetupIcon } from './setup-icon'
import { Button } from '../button'

/** A manual destination check. Never load or modify a user's existing schedule. */
export function ExistingTask({ root }: { root: string }): ReactNode {
  const { step, setStep, updateDraft, closeOnboarding } = useOnboardingModal()
  const { navigate } = useRouter()
  const [mismatch, setMismatch] = useState(false)
  const review = step === 4
  return (
    <>
      <div className="lb-setup-content space-y-5">
        <p>
          {review
            ? 'Antigravity will continue to manage updates. Local Brain won’t create a second schedule.'
            : 'Open the scheduled task in Antigravity and compare the full destination with this brain.'}
        </p>
        <div className="divide-y divide-border rounded-2xl border border-border">
          {review && (
            <div className="flex items-center gap-3 p-3">
              <SetupIcon id="antigravity" size={34} />
              <div>
                <strong>Antigravity</strong>
                <p className="text-xs">Existing scheduled task</p>
              </div>
            </div>
          )}
          <div className="flex items-center gap-3 p-3">
            <Folder className="shrink-0 text-muted-foreground" size={20} />
            <div className="min-w-0 flex-1">
              <strong className="select-text">{root}</strong>
              <p className="text-xs">
                {review ? 'You confirmed the folder' : 'This brain on your Mac'}
              </p>
            </div>
            {review && (
              <Button variant="ghost" className="text-primary" onClick={() => setStep(3)}>
                Review
              </Button>
            )}
          </div>
          {review && (
            <div className="flex items-center gap-3 p-3">
              <Clock3 size={20} className="shrink-0 text-muted-foreground" />
              <div>
                <strong>Schedule and sources</strong>
                <p className="text-xs">Managed in Antigravity</p>
              </div>
            </div>
          )}
        </div>
        {review ? (
          <div className="flex items-start gap-3 rounded-xl bg-primary/5 p-4 text-sm">
            <Info className="mt-0.5 shrink-0 text-primary" size={17} />
            <p>
              Confirming the folder doesn’t verify a run. Check the next task report in Antigravity
              for coverage and errors.
            </p>
          </div>
        ) : (
          <>
            <ol className="lb-handoff-steps space-y-4 font-medium">
              <li>
                Find the Local Brain task
                <p className="mt-0.5 text-xs font-normal">
                  Look for the destination folder in the task instructions.
                </p>
              </li>
              <li>
                Compare the full paths
                <p className="mt-0.5 text-xs font-normal">
                  Check the workspace and each import command. If any use another folder or follow
                  the active brain, leave the task unchanged.
                </p>
              </li>
            </ol>
            <div className="flex items-center gap-3 rounded-xl bg-primary/5 p-4 text-sm">
              <ShieldCheck className="shrink-0 text-primary" size={18} /> This check won’t change
              the task, schedule or sources.
            </div>
            <Button
              variant="ghost"
              className="text-primary"
              onClick={() => {
                setMismatch(true)
                updateDraft({ matched: false })
              }}
            >
              The folders don’t match
            </Button>
            {mismatch && (
              <p role="alert">
                The task is unchanged. Finish later or go back and choose another assistant.
              </p>
            )}
          </>
        )}
      </div>
      <div className="lb-setup-footer">
        <Button variant="ghost" onClick={() => setStep(review ? 3 : 2)}>
          <ArrowLeft size={15} /> Back
        </Button>
        {review ? (
          <Button
            variant="primary"
            onClick={() => {
              closeOnboarding()
              navigate({ kind: 'today' })
            }}
          >
            Open Today <ArrowRight size={15} />
          </Button>
        ) : mismatch ? (
          <Button variant="primary" onClick={() => setMismatch(false)}>
            Check again
          </Button>
        ) : (
          <Button variant="primary" onClick={() => updateDraft({ step: 4, matched: true })}>
            The folders match
          </Button>
        )}
      </div>
    </>
  )
}
