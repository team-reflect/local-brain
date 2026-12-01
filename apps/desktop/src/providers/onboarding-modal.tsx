import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import type { OnboardingStep } from '../lib/onboarding'
import { useCompleteFirstRun, useFirstRun } from '../lib/queries'

export interface OnboardingModalContextValue {
  open: boolean
  step: OnboardingStep
  openOnboarding: (step?: OnboardingStep) => void
  closeOnboarding: () => void
  setStep: (step: OnboardingStep) => void
}

const DEFAULT_CONTEXT: OnboardingModalContextValue = {
  open: false,
  step: 1,
  openOnboarding: () => undefined,
  closeOnboarding: () => undefined,
  setStep: () => undefined,
}

const OnboardingModalContext = createContext<OnboardingModalContextValue>(DEFAULT_CONTEXT)
const OnboardingModalPresenceContext = createContext<boolean>(false)

/**
 * Workspace-scoped controller for the guided onboarding modal.
 * Auto-opens at Step 1 on a fresh install (`firstRun.data === false`) without
 * flashing while loading, and allows any surface (Today strip, Settings,
 * SyncHealthPill, Command Palette) to reopen the modal at a specific step.
 */
export function OnboardingModalProvider({ children }: { children: ReactNode }): ReactNode {
  const firstRun = useFirstRun()
  const completeFirstRun = useCompleteFirstRun()
  const [overrideOpen, setOverrideOpen] = useState<boolean | null>(null)
  const [step, setStep] = useState<OnboardingStep>(1)

  const open = overrideOpen ?? firstRun.data === false

  const openOnboarding = useCallback((targetStep?: OnboardingStep): void => {
    setStep(targetStep ?? 1)
    setOverrideOpen(true)
  }, [])

  const closeOnboarding = useCallback((): void => {
    setOverrideOpen(false)
    completeFirstRun.mutate()
  }, [completeFirstRun])

  const value = useMemo<OnboardingModalContextValue>(
    () => ({
      open,
      step,
      openOnboarding,
      closeOnboarding,
      setStep,
    }),
    [closeOnboarding, open, openOnboarding, step],
  )

  return (
    <OnboardingModalPresenceContext.Provider value={true}>
      <OnboardingModalContext.Provider value={value}>{children}</OnboardingModalContext.Provider>
    </OnboardingModalPresenceContext.Provider>
  )
}

/** Read and control the guided onboarding modal; safe no-op outside a provider. */
export function useOnboardingModal(): OnboardingModalContextValue {
  return useContext(OnboardingModalContext)
}

/** True when rendered inside an {@link OnboardingModalProvider}. */
export function useHasOnboardingModalProvider(): boolean {
  return useContext(OnboardingModalPresenceContext)
}
