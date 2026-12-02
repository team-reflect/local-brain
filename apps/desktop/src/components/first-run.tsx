import type { ReactNode } from 'react'
import {
  OnboardingModalProvider,
  useHasOnboardingModalProvider,
} from '../providers/onboarding-modal'
import { OnboardingDialog } from './onboarding'

/**
 * First-run guided onboarding modal mount point.
 *
 * Inside {@link OnboardingModalProvider} (the normal app shell), this simply
 * renders {@link OnboardingDialog} bound to the shared workspace modal state so
 * Today, Settings, SyncHealthPill, and Command Palette can reopen it at any
 * step. When mounted standalone (for example in isolated component tests), it
 * provides its own {@link OnboardingModalProvider} automatically.
 */
export function FirstRun(): ReactNode {
  const hasProvider = useHasOnboardingModalProvider()
  if (hasProvider) {
    return <OnboardingDialog />
  }
  return (
    <OnboardingModalProvider>
      <OnboardingDialog />
    </OnboardingModalProvider>
  )
}
