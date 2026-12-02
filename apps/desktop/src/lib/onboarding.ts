import type { BrainHealthSource, CliAiDetection, OnboardingAgentTarget } from '@local-brain/core'

export type OnboardingStep = 1 | 2 | 3 | 4

export interface OnboardingCheckItem {
  key: 'identity' | 'skills' | 'calendar' | 'sync'
  label: string
  done: boolean
  step: OnboardingStep
  detail: string
}

export interface OnboardingReadiness {
  checks: readonly OnboardingCheckItem[]
  completedCount: number
  totalCount: number
  allReady: boolean
  /** True when CLI or skills aren't current, OR neither synced sources nor Apple Calendar is active. */
  needsSetup: boolean
  nextIncompleteStep: OnboardingStep
}

export interface OnboardingReadinessInputs {
  selfName?: string | null
  cliState?: string | null
  skillState?: string | null
  installedSkillsCount?: number
  totalSkillsCount?: number
  calendarConnected: boolean
  calendarCount?: number
  syncedSourceCount: number
  syncedItemCount?: number
}

const SETUP_STRIP_DISMISSED_PREFIX = 'onboarding.setupStripDismissed:'

function setupStripKey(brainRoot: string | null | undefined): string | null {
  const trimmed = brainRoot?.trim()
  if (!trimmed) return null
  return `${SETUP_STRIP_DISMISSED_PREFIX}${trimmed}`
}

function skillsDetail(
  cliCurrent: boolean,
  skillCurrent: boolean,
  installedSkillsCount?: number,
  totalSkillsCount?: number,
): string {
  if (cliCurrent && skillCurrent) {
    if (totalSkillsCount !== undefined && totalSkillsCount > 0) {
      const installed = installedSkillsCount ?? totalSkillsCount
      return `${installed}/${totalSkillsCount} skills & CLI installed`
    }
    return 'CLI & skills installed'
  }
  if (cliCurrent && !skillCurrent) return 'Install agent skills'
  if (!cliCurrent && skillCurrent) return 'Install brain CLI'
  return 'Install CLI & agent skills'
}

function calendarDetail(connected: boolean, calendarCount?: number): string {
  if (!connected) return 'Connect Apple Calendar'
  if (calendarCount !== undefined && calendarCount > 0) {
    return `Connected · ${calendarCount} ${calendarCount === 1 ? 'calendar' : 'calendars'}`
  }
  return 'Connected'
}

function syncDetail(syncedSourceCount: number, syncedItemCount?: number): string {
  if (syncedSourceCount <= 0) return 'Run first agent sync'
  const sourceText = `${syncedSourceCount} ${syncedSourceCount === 1 ? 'source' : 'sources'}`
  if (syncedItemCount !== undefined && syncedItemCount > 0) {
    const itemText = `${syncedItemCount} ${syncedItemCount === 1 ? 'item' : 'items'}`
    return `${sourceText} · ${itemText}`
  }
  return `${sourceText} synced`
}

/**
 * Derive the 4-item onboarding readiness checklist and overall setup state
 * shared by the onboarding modal, Today setup strip, and Settings re-entry.
 */
export function computeOnboardingReadiness(
  inputs: OnboardingReadinessInputs,
): OnboardingReadiness {
  const trimmedName = inputs.selfName?.trim() ?? ''
  const identityDone = trimmedName.length > 0
  const cliCurrent = inputs.cliState === 'current'
  const skillCurrent = inputs.skillState === 'current'
  const skillsDone = cliCurrent && skillCurrent
  const calendarDone = inputs.calendarConnected
  const syncDone = inputs.syncedSourceCount > 0

  const checks: readonly OnboardingCheckItem[] = [
    {
      key: 'identity',
      label: 'Identity',
      done: identityDone,
      step: 1,
      detail: identityDone ? trimmedName : 'Add your name & email',
    },
    {
      key: 'skills',
      label: 'CLI & Skills',
      done: skillsDone,
      step: 2,
      detail: skillsDetail(
        cliCurrent,
        skillCurrent,
        inputs.installedSkillsCount,
        inputs.totalSkillsCount,
      ),
    },
    {
      key: 'calendar',
      label: 'Calendar',
      done: calendarDone,
      step: 3,
      detail: calendarDetail(calendarDone, inputs.calendarCount),
    },
    {
      key: 'sync',
      label: 'First sync',
      done: syncDone,
      step: 4,
      detail: syncDetail(inputs.syncedSourceCount, inputs.syncedItemCount),
    },
  ]

  const completedCount = checks.filter((item) => item.done).length
  const totalCount = checks.length
  const allReady = completedCount === totalCount
  const needsSetup = !skillsDone || (!syncDone && !calendarDone)
  const firstIncomplete = checks.find((item) => !item.done)
  const nextIncompleteStep: OnboardingStep = firstIncomplete ? firstIncomplete.step : 4

  return {
    checks,
    completedCount,
    totalCount,
    allReady,
    needsSetup,
    nextIncompleteStep,
  }
}

/** Read whether the Today setup strip has been dismissed for `brainRoot`. */
export function readSetupStripDismissed(brainRoot: string | null | undefined): boolean {
  const key = setupStripKey(brainRoot)
  if (!key) return false
  try {
    return globalThis.localStorage?.getItem(key) === 'true'
  } catch {
    return false
  }
}

/** Persist or clear Today setup strip dismissal for `brainRoot`. */
export function writeSetupStripDismissed(
  brainRoot: string | null | undefined,
  dismissed: boolean,
): void {
  const key = setupStripKey(brainRoot)
  if (!key) return
  try {
    if (dismissed) {
      globalThis.localStorage?.setItem(key, 'true')
    } else {
      globalThis.localStorage?.removeItem(key)
    }
  } catch {
    // Best effort: ignore locked-down storage environments.
  }
}

/** Choose the best default agent tab from local CLI AI detection. */
export function detectDefaultAgentTarget(
  detection: CliAiDetection | undefined,
): OnboardingAgentTarget {
  if (detection?.claude.available) return 'claude'
  if (detection?.codex.available) return 'codex'
  if (detection?.claude.installed) return 'claude'
  if (detection?.codex.installed) return 'codex'
  return 'claude'
}

/**
 * Count sources that actually contain synced records (`count > 0`) rather than
 * counting seeded/registered empty source rows.
 */
export function countSyncedSources(
  sources: readonly BrainHealthSource[] | undefined,
): { syncedSourceCount: number; syncedItemCount: number } {
  if (!sources || sources.length === 0) {
    return { syncedSourceCount: 0, syncedItemCount: 0 }
  }
  let syncedSourceCount = 0
  let syncedItemCount = 0
  for (const source of sources) {
    if (source.count > 0) {
      syncedSourceCount += 1
      syncedItemCount += source.count
    }
  }
  return { syncedSourceCount, syncedItemCount }
}

/**
 * Write `text` to the system clipboard. Returns `true` only when the Clipboard
 * API is available and the write succeeds.
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  const clipboard = globalThis.navigator?.clipboard
  if (!clipboard || typeof clipboard.writeText !== 'function') {
    return false
  }
  try {
    await clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

/**
 * Compute the next option index for WAI-ARIA horizontal/vertical roving-tabindex
 * controls (`role="tablist"` and `role="radiogroup"`). Returns `null` for keys
 * that do not change selection.
 */
export function nextOptionIndex(currentIndex: number, length: number, key: string): number | null {
  if (length <= 0) return null
  switch (key) {
    case 'ArrowRight':
    case 'ArrowDown':
      return (currentIndex + 1) % length
    case 'ArrowLeft':
    case 'ArrowUp':
      return (currentIndex - 1 + length) % length
    case 'Home':
      return 0
    case 'End':
      return length - 1
    default:
      return null
  }
}
