import { z } from 'zod'
import { validSchedule, type OnboardingAgentTarget } from '@local-brain/core'

export const agentNames: Record<OnboardingAgentTarget, string> = {
  antigravity: 'Antigravity',
  codex: 'Codex',
  claude: 'Claude Code',
  other: 'Other assistant',
}

const draftSchema = z
  .object({
    step: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
    nameDraft: z.string().optional(),
    addresses: z
      .object({ before: z.array(z.string()), values: z.array(z.string()).min(1) })
      .optional(),
    agent: z.enum(['antigravity', 'codex', 'claude', 'other']).nullable(),
    existing: z.boolean(),
    matched: z.boolean(),
    sources: z.array(z.enum(['gmail', 'granola', 'reflect', 'messages', 'files'])).max(5),
    fileFolder: z.string().startsWith('/').nullable(),
    lookback: z.enum(['30d', '90d', '1y']),
    cadence: z.enum(['daily', 'manual']),
    time: z.string(),
    timeZone: z.string(),
    copiedAt: z.iso.datetime().nullable(),
    skipped: z.boolean(),
  })
  .refine(
    (v) =>
      validSchedule(v.time, v.timeZone) &&
      (!v.existing || v.agent === 'antigravity') &&
      (!v.matched || v.existing) &&
      (!v.sources.includes('files') || v.fileFolder !== null),
  )

/** Per-brain setup choices and unsaved edits. Continue clears the identity fields. */
export type SetupDraft = z.infer<typeof draftSchema>

/** Default to daily updates, but only for sources the user actually selects. */
export function newDraft(): SetupDraft {
  return {
    step: 1,
    agent: null,
    existing: false,
    matched: false,
    sources: [],
    fileFolder: null,
    lookback: '30d',
    cadence: 'daily',
    time: '07:45',
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    copiedAt: null,
    skipped: false,
  }
}

const draftKey = (root: string): string => `onboarding.draft.v1:${root}`

/** Restore a validated draft for this folder only. */
export function readDraft(root: string): SetupDraft | null {
  if (!root) return null
  try {
    const result = draftSchema.safeParse(JSON.parse(localStorage.getItem(draftKey(root)) ?? 'null'))
    return result.success ? result.data : null
  } catch {
    return null
  }
}

/** Forget setup choices when creating a new brain at a previously used location. */
export function clearDraft(root: string): void {
  try {
    localStorage.removeItem(draftKey(root))
  } catch {
    // Nothing can be restored when local storage is unavailable.
  }
}

/** A blocked webview store must not prevent setup. */
export function saveDraft(root: string, draft: SetupDraft): void {
  if (!root) return
  try {
    localStorage.setItem(draftKey(root), JSON.stringify(draft))
  } catch {
    // The in-memory draft is still available while the workspace is open.
  }
}

/** Display a fixed wall time without applying the computer's current UTC offset. */
export function scheduleLabel(draft: SetupDraft): string {
  const hour = Number(draft.time.slice(0, 2))
  return `${hour % 12 || 12}:${draft.time.slice(3)} ${hour >= 12 ? 'pm' : 'am'} · ${draft.timeZone.replaceAll('_', ' ')}`
}
