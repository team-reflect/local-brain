import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import type { OnboardingStep } from '../lib/onboarding'
import { newDraft, readDraft, saveDraft, type SetupDraft } from '../lib/setup-draft'
import {
  useActiveBrain,
  useCompleteFirstRun,
  useFirstRun,
  useUpsertSelfProfile,
} from '../lib/queries'

export interface OnboardingModalContextValue {
  open: boolean
  step: OnboardingStep
  draft: SetupDraft
  hasDraft: boolean
  saveIdentity: (fullName: string, emails: string[]) => void
  savingIdentity: boolean
  identityError: Error | null
  updateDraft: (changes: Partial<SetupDraft>) => void
  openOnboarding: (step?: OnboardingStep) => void
  closeOnboarding: () => void
  setStep: (step: OnboardingStep) => void
}

const DEFAULT_CONTEXT: OnboardingModalContextValue = {
  open: false,
  step: 1,
  draft: newDraft(),
  hasDraft: false,
  saveIdentity: () => undefined,
  savingIdentity: false,
  identityError: null,
  updateDraft: () => undefined,
  openOnboarding: () => undefined,
  closeOnboarding: () => undefined,
  setStep: () => undefined,
}

const OnboardingModalContext = createContext<OnboardingModalContextValue | null>(null)

/** Keep the draft alive when the dialog closes. App rekeys the workspace on a brain switch. */
export function OnboardingModalProvider({ children }: { children: ReactNode }): ReactNode {
  const root = useActiveBrain().data?.rootPath ?? ''
  const firstRun = useFirstRun()
  const completeFirstRun = useCompleteFirstRun()
  const profile = useUpsertSelfProfile()
  const [overrideOpen, setOverrideOpen] = useState<boolean | null>(null)
  const [stored, setStored] = useState(() => ({ root, draft: readDraft(root) }))
  if (stored.root !== root) setStored({ root, draft: readDraft(root) })
  const draft = useMemo(() => stored.draft ?? newDraft(), [stored])
  const open = overrideOpen ?? firstRun.data === false
  useEffect(() => {
    if (stored.draft) saveDraft(stored.root, stored.draft)
  }, [stored])

  const updateDraft = useCallback(
    (changes: Partial<SetupDraft>) => {
      setStored((prev) => {
        if (prev.root !== root) return prev
        return { root, draft: { ...(prev.draft ?? newDraft()), ...changes } }
      })
    },
    [root],
  )

  // Keep the write alive across Finish later, but only advance the form that submitted it.
  function saveIdentity(fullName: string, emails: string[]): void {
    const removeEmails = (draft.addresses?.before ?? []).filter(
      (email) => !emails.includes(email.toLowerCase()),
    )
    profile.mutate(
      { fullName, emails, removeEmails },
      {
        onSuccess: () => {
          setStored((prev) => {
            if (prev.root !== root) return prev
            const latest = prev.draft ?? draft
            const edited = latest.addresses
            return {
              root,
              draft: {
                ...latest,
                step: prev === stored ? 2 : latest.step,
                nameDraft: latest.nameDraft === draft.nameDraft ? undefined : latest.nameDraft,
                // Only the submitted addresses are known to have been written by this form.
                addresses:
                  edited && edited !== draft.addresses
                    ? { before: emails, values: edited.values }
                    : undefined,
                copiedAt: latest.copiedAt === draft.copiedAt ? null : latest.copiedAt,
              },
            }
          })
        },
      },
    )
  }

  function setStep(step: OnboardingStep): void {
    updateDraft({ step })
  }
  const openOnboarding = useCallback(
    (target?: OnboardingStep) => {
      let step = target ?? draft.step
      if (step >= 3 && !draft.agent) step = 2
      if (step === 4 && (draft.existing ? !draft.matched : !draft.sources.length)) step = 3
      updateDraft({ step })
      setOverrideOpen(true)
    },
    [draft, updateDraft],
  )
  function closeOnboarding(): void {
    setOverrideOpen(false)
    completeFirstRun.mutate()
  }

  return (
    <OnboardingModalContext.Provider
      value={{
        open,
        step: draft.step,
        draft,
        hasDraft: stored.draft !== null,
        saveIdentity,
        savingIdentity: profile.isPending,
        identityError: profile.error,
        updateDraft,
        openOnboarding,
        closeOnboarding,
        setStep,
      }}
    >
      {children}
    </OnboardingModalContext.Provider>
  )
}

/** Read and control guided onboarding. Safe outside a workspace provider. */
export function useOnboardingModal(): OnboardingModalContextValue {
  return useContext(OnboardingModalContext) ?? DEFAULT_CONTEXT
}

/** True when rendered inside an OnboardingModalProvider. */
export function useHasOnboardingModalProvider(): boolean {
  return useContext(OnboardingModalContext) !== null
}
