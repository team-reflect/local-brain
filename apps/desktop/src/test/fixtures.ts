import type { BrainInfo, CalendarEvent, CliAiDetection } from '@local-brain/core'

/**
 * Typed payload builders for DOM tests. Each returns a complete default and
 * takes the values a test cares about. Import only types from core here, so
 * test files can still hoist `vi.mock('@local-brain/core', ...)`.
 */

type InstallState = 'missing' | 'current' | 'stale' | 'conflict'
type SkillId = 'brain' | 'brain-backfill' | 'brain-sync' | 'brain-task-review'

/** Overrides that turn a detected CLI into an installed, signed-in one. */
export const SIGNED_IN_CLI = {
  installed: true,
  authenticated: true,
  available: true,
  detail: null,
} as const

/** A `cli_ai_detect` answer with neither CLI installed unless overridden. */
export function cliAiDetection(
  overrides: {
    claude?: Partial<CliAiDetection['claude']> | undefined
    codex?: Partial<CliAiDetection['codex']> | undefined
  } = {},
): CliAiDetection {
  return {
    claude: {
      id: 'claude',
      installed: false,
      authenticated: false,
      available: false,
      binaryPath: null,
      version: null,
      authSummary: null,
      detail: 'Install Claude Code CLI and run `claude auth login`.',
      ...overrides.claude,
    },
    codex: {
      id: 'codex',
      installed: false,
      authenticated: false,
      available: false,
      binaryPath: null,
      version: null,
      authSummary: null,
      detail: 'Install Codex CLI and run `codex login`.',
      ...overrides.codex,
    },
  }
}

interface CliStatusPayload {
  supported: boolean
  bundledPath: string
  bundledVersion: string | null
  installTargetPath: string
  installTargetDir: string
  targetDirOnPath: boolean
  installedPath: string | null
  installedVersion: string | null
  installState: InstallState
}

/** A `cli_status` answer for a bundled `brain` command that is not installed yet. */
export function cliStatus(overrides: Partial<CliStatusPayload> = {}): CliStatusPayload {
  return {
    supported: true,
    bundledPath: '/Applications/Local Brain.app/Contents/MacOS/brain',
    bundledVersion: 'brain 0.1.0',
    installTargetPath: '/mock-home/.local/bin/brain',
    installTargetDir: '/mock-home/.local/bin',
    targetDirOnPath: true,
    installedPath: null,
    installedVersion: null,
    installState: 'missing',
    ...overrides,
  }
}

const SKILLS_DIR = '/mock-home/.agents/skills'

const BUNDLED_SKILL_HASHES: Record<SkillId, string> = {
  brain: 'abc123abc123abc123',
  'brain-backfill': 'def456def456def456',
  'brain-sync': '321fed321fed321fed',
  'brain-task-review': '789abc789abc789abc',
}

interface SkillPayload {
  id: SkillId
  installTargetDir: string
  bundledHash: string
  installedHash: string | null
  installState: InstallState
}

/** One bundled skill. Only a current skill has an installed hash unless one is given. */
export function skillPayload(
  id: SkillId,
  installState: InstallState,
  installedHash: string | null = installState === 'current' ? BUNDLED_SKILL_HASHES[id] : null,
): SkillPayload {
  return {
    id,
    installTargetDir: `${SKILLS_DIR}/${id}`,
    bundledHash: BUNDLED_SKILL_HASHES[id],
    installedHash,
    installState,
  }
}

/** A `skill_status` answer reporting `installState` for the given skills. */
export function skillStatus(
  installState: InstallState,
  skills: readonly SkillPayload[],
): {
  supported: boolean
  installTargetDir: string
  installState: InstallState
  skills: readonly SkillPayload[]
} {
  return { supported: true, installTargetDir: SKILLS_DIR, installState, skills }
}

/** A raw `projects` row as SQLite returns it. */
export interface RawProjectRow {
  id: string
  name: string
  summary: string | null
  status: string
  kind: string | null
  notes: string | null
  started_on: string | null
  target_date: string | null
  completed_on: string | null
  created_at: string
  updated_at: string
  archived_at: string | null
}

/** An active project with no optional details unless overridden. */
export function rawProjectRow(overrides: Partial<RawProjectRow> = {}): RawProjectRow {
  return {
    id: 'project-1',
    name: 'Launch',
    summary: null,
    status: 'active',
    kind: null,
    notes: null,
    started_on: null,
    target_date: null,
    completed_on: null,
    created_at: '2026-07-01T08:00:00.000Z',
    updated_at: '2026-07-01T08:00:00.000Z',
    archived_at: null,
    ...overrides,
  }
}

/** The active brain stored at `databasePath`. */
export function activeBrainAt(databasePath: string): BrainInfo {
  return {
    rootPath: databasePath.replace(/\/brain\.sqlite$/, ''),
    databasePath,
    assetsPath: `${databasePath}.assets`,
    name: 'Test brain',
    color: 'blue',
    createdMs: 0,
    lastOpenedMs: 0,
    isActive: true,
    schemaVersion: 1,
  }
}

/** A 45-minute macOS calendar event at `start`, without place, link or notes unless overridden. */
export function nativeCalendarEvent(
  start: number,
  overrides: Partial<CalendarEvent> = {},
): CalendarEvent {
  return {
    id: 'evt-1',
    calendarId: 'cal-work',
    calendarTitle: 'Picardo',
    calendarSource: 'alex@picardo.health',
    calendarColor: '#4f46e5',
    title: 'Product Sync',
    startsAt: start,
    endsAt: start + 45 * 60 * 1000,
    allDay: false,
    recurring: false,
    availability: 'busy',
    canceled: false,
    location: null,
    url: null,
    notes: null,
    organizer: null,
    attendees: [],
    ...overrides,
  }
}
