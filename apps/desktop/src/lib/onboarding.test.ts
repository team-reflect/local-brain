import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CliAiDetection } from '@local-brain/core'
import {
  computeOnboardingReadiness,
  copyToClipboard,
  countSyncedSources,
  detectDefaultAgentTarget,
  nextOptionIndex,
  readSetupStripDismissed,
  writeSetupStripDismissed,
} from './onboarding'

function makeDetection(
  claude: { installed: boolean; available: boolean },
  codex: { installed: boolean; available: boolean },
): CliAiDetection {
  return {
    claude: {
      id: 'claude',
      installed: claude.installed,
      authenticated: claude.available,
      available: claude.available,
      binaryPath: claude.installed ? '/opt/homebrew/bin/claude' : null,
      version: claude.installed ? 'claude 2.1.0' : null,
      authSummary: claude.available ? 'Claude Max' : null,
      detail: null,
    },
    codex: {
      id: 'codex',
      installed: codex.installed,
      authenticated: codex.available,
      available: codex.available,
      binaryPath: codex.installed ? '/opt/homebrew/bin/codex' : null,
      version: codex.installed ? 'codex 0.50.0' : null,
      authSummary: codex.available ? 'ChatGPT Plus' : null,
      detail: null,
    },
  }
}

describe('computeOnboardingReadiness', () => {
  it('marks a fresh install as incomplete and starting at step 1', () => {
    const result = computeOnboardingReadiness({
      selfName: '   ',
      cliState: 'missing',
      skillState: 'missing',
      installedSkillsCount: 0,
      totalSkillsCount: 4,
      calendarConnected: false,
      syncedSourceCount: 0,
    })

    expect(result.completedCount).toBe(0)
    expect(result.totalCount).toBe(4)
    expect(result.allReady).toBe(false)
    expect(result.needsSetup).toBe(true)
    expect(result.nextIncompleteStep).toBe(1)
    expect(result.checks.map((c) => [c.key, c.done, c.step])).toEqual([
      ['identity', false, 1],
      ['skills', false, 2],
      ['calendar', false, 3],
      ['sync', false, 4],
    ])
  })

  it('requires both CLI and skills to be current for the skills check', () => {
    const cliOnly = computeOnboardingReadiness({
      selfName: 'Alex MacCaw',
      cliState: 'current',
      skillState: 'missing',
      calendarConnected: true,
      syncedSourceCount: 2,
    })
    expect(cliOnly.checks[1]?.done).toBe(false)
    expect(cliOnly.checks[1]?.detail).toBe('Install agent skills')
    expect(cliOnly.needsSetup).toBe(true)
    expect(cliOnly.nextIncompleteStep).toBe(2)

    const skillsOnly = computeOnboardingReadiness({
      selfName: 'Alex MacCaw',
      cliState: 'stale',
      skillState: 'current',
      calendarConnected: true,
      syncedSourceCount: 2,
    })
    expect(skillsOnly.checks[1]?.done).toBe(false)
    expect(skillsOnly.checks[1]?.detail).toBe('Install brain CLI')
    expect(skillsOnly.needsSetup).toBe(true)
  })

  it('clears needsSetup once CLI & skills are current and either calendar or sync is active', () => {
    const withCalendarOnly = computeOnboardingReadiness({
      selfName: 'Alex MacCaw',
      cliState: 'current',
      skillState: 'current',
      installedSkillsCount: 4,
      totalSkillsCount: 4,
      calendarConnected: true,
      calendarCount: 3,
      syncedSourceCount: 0,
    })
    expect(withCalendarOnly.needsSetup).toBe(false)
    expect(withCalendarOnly.allReady).toBe(false)
    expect(withCalendarOnly.completedCount).toBe(3)
    expect(withCalendarOnly.nextIncompleteStep).toBe(4)
    expect(withCalendarOnly.checks[1]?.detail).toBe('4/4 skills & CLI installed')
    expect(withCalendarOnly.checks[2]?.detail).toBe('Connected · 3 calendars')

    const withSyncOnly = computeOnboardingReadiness({
      selfName: 'Alex MacCaw',
      cliState: 'current',
      skillState: 'current',
      calendarConnected: false,
      syncedSourceCount: 1,
      syncedItemCount: 42,
    })
    expect(withSyncOnly.needsSetup).toBe(false)
    expect(withSyncOnly.allReady).toBe(false)
    expect(withSyncOnly.nextIncompleteStep).toBe(3)
    expect(withSyncOnly.checks[3]?.detail).toBe('1 source · 42 items')

    const neitherSourceNorCal = computeOnboardingReadiness({
      selfName: 'Alex MacCaw',
      cliState: 'current',
      skillState: 'current',
      calendarConnected: false,
      syncedSourceCount: 0,
    })
    expect(neitherSourceNorCal.needsSetup).toBe(true)
    expect(neitherSourceNorCal.nextIncompleteStep).toBe(3)
  })

  it('reports allReady when all 4 checks pass', () => {
    const ready = computeOnboardingReadiness({
      selfName: 'Alex MacCaw',
      cliState: 'current',
      skillState: 'current',
      installedSkillsCount: 4,
      totalSkillsCount: 4,
      calendarConnected: true,
      calendarCount: 1,
      syncedSourceCount: 2,
      syncedItemCount: 120,
    })

    expect(ready.completedCount).toBe(4)
    expect(ready.allReady).toBe(true)
    expect(ready.needsSetup).toBe(false)
    expect(ready.nextIncompleteStep).toBe(4)
    expect(ready.checks[2]?.detail).toBe('Connected · 1 calendar')
    expect(ready.checks[3]?.detail).toBe('2 sources · 120 items')
  })
})

describe('setup strip dismissal storage', () => {
  const store = new Map<string, string>()

  beforeEach(() => {
    store.clear()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, String(value)),
      removeItem: (key: string) => void store.delete(key),
      clear: () => store.clear(),
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    store.clear()
  })

  it('scopes dismissal per brain root path', () => {
    expect(readSetupStripDismissed('/Users/alex/BrainA')).toBe(false)
    writeSetupStripDismissed('/Users/alex/BrainA', true)

    expect(readSetupStripDismissed('/Users/alex/BrainA')).toBe(true)
    expect(readSetupStripDismissed('/Users/alex/BrainB')).toBe(false)

    writeSetupStripDismissed('/Users/alex/BrainA', false)
    expect(readSetupStripDismissed('/Users/alex/BrainA')).toBe(false)
  })

  it('handles empty brain roots and throwing localStorage gracefully', () => {
    expect(readSetupStripDismissed(null)).toBe(false)
    expect(readSetupStripDismissed(undefined)).toBe(false)
    expect(readSetupStripDismissed('   ')).toBe(false)
    writeSetupStripDismissed(null, true)
    expect(store.size).toBe(0)

    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('blocked')
      },
      removeItem: () => {
        throw new Error('blocked')
      },
    })
    expect(readSetupStripDismissed('/Users/alex/BrainA')).toBe(false)
    expect(() => writeSetupStripDismissed('/Users/alex/BrainA', true)).not.toThrow()
  })
})

describe('detectDefaultAgentTarget', () => {
  it('selects available Claude first, then available Codex, then installed fallback', () => {
    expect(detectDefaultAgentTarget(undefined)).toBe('claude')
    expect(
      detectDefaultAgentTarget(
        makeDetection({ installed: true, available: true }, { installed: true, available: true }),
      ),
    ).toBe('claude')
    expect(
      detectDefaultAgentTarget(
        makeDetection({ installed: false, available: false }, { installed: true, available: true }),
      ),
    ).toBe('codex')
    expect(
      detectDefaultAgentTarget(
        makeDetection({ installed: false, available: false }, { installed: true, available: false }),
      ),
    ).toBe('codex')
  })
})

describe('countSyncedSources', () => {
  it('counts only sources with ingested records (count > 0)', () => {
    expect(countSyncedSources(undefined)).toEqual({ syncedSourceCount: 0, syncedItemCount: 0 })
    expect(
      countSyncedSources([
        { slug: 'gmail', name: 'Gmail', count: 0, latestAt: null, daysStale: null, isRecurring: true },
        { slug: 'granola', name: 'Granola', count: 0, latestAt: null, daysStale: null, isRecurring: true },
      ]),
    ).toEqual({ syncedSourceCount: 0, syncedItemCount: 0 })
    expect(
      countSyncedSources([
        { slug: 'gmail', name: 'Gmail', count: 0, latestAt: null, daysStale: null, isRecurring: true },
        { slug: 'file', name: 'Files', count: 5, latestAt: null, daysStale: null, isRecurring: false },
        { slug: 'granola', name: 'Granola', count: 14, latestAt: '2026-12-01T10:00:00Z', daysStale: 0.1, isRecurring: true },
        { slug: 'reflect', name: 'Reflect', count: 3, latestAt: '2026-12-01T09:00:00Z', daysStale: 0.2, isRecurring: true },
      ]),
    ).toEqual({ syncedSourceCount: 2, syncedItemCount: 17 })
  })
})

describe('copyToClipboard', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('returns true only when clipboard write succeeds and false on unavailable or rejected writes', async () => {
    vi.stubGlobal('navigator', {})
    expect(await copyToClipboard('hello')).toBe(false)

    vi.stubGlobal('navigator', {
      clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
    })
    expect(await copyToClipboard('hello')).toBe(false)

    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    expect(await copyToClipboard('hello')).toBe(true)
    expect(writeText).toHaveBeenCalledWith('hello')
  })
})

describe('nextOptionIndex', () => {
  it('handles arrow wrapping, Home, End, and ignores unrelated keys', () => {
    expect(nextOptionIndex(0, 3, 'ArrowRight')).toBe(1)
    expect(nextOptionIndex(2, 3, 'ArrowRight')).toBe(0)
    expect(nextOptionIndex(0, 3, 'ArrowLeft')).toBe(2)
    expect(nextOptionIndex(1, 3, 'ArrowUp')).toBe(0)
    expect(nextOptionIndex(1, 3, 'ArrowDown')).toBe(2)
    expect(nextOptionIndex(2, 3, 'Home')).toBe(0)
    expect(nextOptionIndex(0, 3, 'End')).toBe(2)
    expect(nextOptionIndex(0, 3, 'Enter')).toBeNull()
  })
})
