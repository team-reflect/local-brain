import { normalizeEmail, squish, trimToNull } from '../text/normalize'

/** Supported data sources offered during guided onboarding sync setup. */
export type OnboardingSourceId = 'gmail' | 'granola' | 'reflect' | 'messages' | 'files'

/** Display metadata for one selectable onboarding data source. */
export interface OnboardingSourceOption {
  id: OnboardingSourceId
  label: string
  shortLabel: string
  description: string
}

/** Ordered catalog of onboarding data sources shown in sync setup. */
export const ONBOARDING_SOURCES: readonly OnboardingSourceOption[] = [
  {
    id: 'gmail',
    label: 'Gmail / Workspace',
    shortLabel: 'Gmail',
    description: 'Email threads, calendar context, and contacts via Google Workspace.',
  },
  {
    id: 'granola',
    label: 'Granola',
    shortLabel: 'Granola',
    description: 'Meeting notes and transcripts from your local Granola cache.',
  },
  {
    id: 'reflect',
    label: 'Reflect / Notes',
    shortLabel: 'Reflect',
    description: 'Daily notes, backlinks, and personal markdown knowledge bases.',
  },
  {
    id: 'messages',
    label: 'WhatsApp / iMessage',
    shortLabel: 'Messages',
    description: 'Direct messages and group chats from local message databases.',
  },
  {
    id: 'files',
    label: 'Local Files / Docs',
    shortLabel: 'Files',
    description: 'PDFs, markdown folders, briefs, and local reference documents.',
  },
] as const

/** Historical backfill window selected during onboarding. */
export type OnboardingLookback = '30d' | '90d' | '1y'

/** Sync cadence selected during onboarding. */
export type OnboardingCadence = 'daily' | 'manual'

/** Target agent runtime used to format skill references and MCP setup commands. */
export type OnboardingAgentTarget = 'claude' | 'codex' | 'other'

/** Parameters used to generate a ready-to-paste onboarding sync prompt. */
export interface SyncPromptInput {
  brainRoot: string
  sources: readonly OnboardingSourceId[]
  lookback: OnboardingLookback
  cadence: OnboardingCadence
  agent: OnboardingAgentTarget
  selfName?: string | null | undefined
  selfEmails?: readonly string[] | undefined
}

/** Agent-specific MCP registration snippet for connecting to `brain mcp`. */
export interface McpSetupSnippet {
  label: string
  command: string
  isJson: boolean
}

const SOURCE_BY_ID: Readonly<Record<OnboardingSourceId, OnboardingSourceOption>> = {
  gmail: ONBOARDING_SOURCES[0]!,
  granola: ONBOARDING_SOURCES[1]!,
  reflect: ONBOARDING_SOURCES[2]!,
  messages: ONBOARDING_SOURCES[3]!,
  files: ONBOARDING_SOURCES[4]!,
}

const LOOKBACK_PROSE: Readonly<Record<OnboardingLookback, string>> = {
  '30d': 'last 30 days',
  '90d': 'last 90 days',
  '1y': 'last 1 year',
}

const CADENCE_SUMMARY: Readonly<Record<OnboardingCadence, string>> = {
  daily: 'Daily auto',
  manual: 'Manual sync',
}

function isBasicEmail(value: string): boolean {
  const atIndex = value.indexOf('@')
  if (atIndex <= 0 || atIndex === value.length - 1) return false
  return value.indexOf('@', atIndex + 1) === -1
}

function uniqueSources(sources: readonly OnboardingSourceId[]): OnboardingSourceOption[] {
  const seen = new Set<OnboardingSourceId>()
  const result: OnboardingSourceOption[] = []
  for (const id of sources) {
    if (seen.has(id)) continue
    const option = SOURCE_BY_ID[id]
    if (!option) continue
    seen.add(id)
    result.push(option)
  }
  return result
}

function escapeDoubleQuotedShell(value: string): string {
  return value.replace(/([\\"`$])/g, '\\$1')
}

function formatSkillName(agent: OnboardingAgentTarget, skill: string): string {
  switch (agent) {
    case 'codex':
      return `$${skill}`
    case 'claude':
      return `/${skill}`
    case 'other':
      return skill
  }
}

function formatList(items: readonly string[]): string {
  if (items.length === 0) return ''
  if (items.length === 1) return items[0]!
  if (items.length === 2) return `${items[0]} and ${items[1]}`
  return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`
}

function schedulerPhrase(agent: OnboardingAgentTarget): string {
  switch (agent) {
    case 'claude':
      return 'a Claude Code scheduled task (or a local macOS `launchd` job)'
    case 'codex':
      return 'a Codex Automation (or a local macOS `launchd` job)'
    case 'other':
      return 'your agent scheduler (or a local macOS `launchd` job)'
  }
}

/**
 * Split a free-form string of comma-, semicolon-, or whitespace-separated email
 * addresses into unique, normalized emails, dropping blank or invalid entries.
 */
export function parseEmailList(raw: string): string[] {
  const seen = new Set<string>()
  const emails: string[] = []
  for (const token of raw.split(/[\s,;]+/)) {
    const normalized = normalizeEmail(token)
    if (!normalized || !isBasicEmail(normalized) || seen.has(normalized)) continue
    seen.add(normalized)
    emails.push(normalized)
  }
  return emails
}

/** Return the CLI command or JSON config needed to register Local Brain's MCP server. */
export function buildMcpSetupSnippet(agent: OnboardingAgentTarget): McpSetupSnippet {
  switch (agent) {
    case 'claude':
      return {
        label: 'Claude Code',
        command: 'claude mcp add local-brain -- brain mcp',
        isJson: false,
      }
    case 'codex':
      return {
        label: 'Codex CLI',
        command: 'codex mcp add local-brain -- brain mcp',
        isJson: false,
      }
    case 'other':
      return {
        label: 'MCP JSON config',
        command: JSON.stringify(
          {
            mcpServers: {
              'local-brain': {
                command: 'brain',
                args: ['mcp'],
              },
            },
          },
          null,
          2,
        ),
        isJson: true,
      }
  }
}

/** Build a compact one-line summary of the chosen onboarding sync scope. */
export function formatSyncScopeSummary(
  sources: readonly OnboardingSourceId[],
  lookback: OnboardingLookback,
  cadence: OnboardingCadence,
): string {
  const selected = uniqueSources(sources)
  const sourceLabel =
    selected.length > 0 ? selected.map((source) => source.shortLabel).join(', ') : 'Auto-detect sources'
  return `${sourceLabel} · ${lookback} backfill · ${CADENCE_SUMMARY[cadence]}`
}

/**
 * Build a concise, ready-to-paste prompt that guides an external coding agent
 * through first-run backfill and optional recurring daily sync for a brain.
 */
export function buildSyncPrompt(input: SyncPromptInput): string {
  const rawRoot = input.brainRoot.trim()
  const escapedRoot = escapeDoubleQuotedShell(rawRoot.length > 0 ? rawRoot : '<path-to-brain>')
  const brainFlag = `--brain "${escapedRoot}"`

  const skillIds =
    input.cadence === 'daily'
      ? ['brain', 'brain-backfill', 'brain-sync']
      : ['brain', 'brain-backfill']
  const formattedSkills = formatList(skillIds.map((skill) => formatSkillName(input.agent, skill)))

  const selectedSources = uniqueSources(input.sources)
  const sourceDescription =
    selectedSources.length > 0
      ? selectedSources.map((source) => source.label).join(', ')
      : 'whatever connected or local sources I have available (email, meetings, notes, messages, or local files)'
  const lookbackText = LOOKBACK_PROSE[input.lookback]

  const cleanedName = trimToNull(input.selfName)
  const selfName = cleanedName ? squish(cleanedName) : null
  const selfEmails = parseEmailList((input.selfEmails ?? []).join(' '))

  const intro =
    input.cadence === 'daily'
      ? `Use the ${formattedSkills} skills to backfill my Local Brain and configure a recurring daily sync.`
      : `Use the ${formattedSkills} skills to backfill my Local Brain.`

  const contextLines = [
    `- Verify the target brain first with \`brain ${brainFlag} --json doctor\`, and pass \`${brainFlag}\` to every \`brain\` CLI write (never mutate SQLite directly).`,
    `- Scope: ${sourceDescription} (${lookbackText}).`,
  ]

  if (selfName || selfEmails.length > 0) {
    const identityLabel =
      selfName && selfEmails.length > 0
        ? `${selfName} (${selfEmails.join(', ')})`
        : (selfName ?? selfEmails.join(', '))
    contextLines.push(
      `- Self identity: ${identityLabel}. Check \`brain ${brainFlag} --json self show\` and update if missing.`,
    )
  }

  const steps = [
    '1. Check source connector access first. If any tool or auth is missing, walk me through setting it up before importing.',
    '2. Inspect high-signal metadata first and propose my core project boundaries for sign-off before writing durable records.',
    `3. Backfill the ${lookbackText} through the \`brain\` CLI. Preserve full readable text and transcripts for high-signal records, and skip whole records that are OTPs, promos, alerts, receipts, or sensitive boilerplate (do not redact partial bodies).`,
    `4. Run participant normalization (\`brain ${brainFlag} --json import participants audit\` and \`promote\`) and finish with \`brain ${brainFlag} --json embed\`.`,
  ]

  if (input.cadence === 'daily') {
    const syncSkill = formatSkillName(input.agent, 'brain-sync')
    steps.push(
      `5. Configure a recurring daily sync via ${schedulerPhrase(input.agent)} that runs ${syncSkill} to import new deltas, reconcile open tasks, run \`brain embed\`, and update today's daily brief.`,
    )
  }

  return [intro, '', 'Context:', ...contextLines, '', 'Steps:', ...steps].join('\n')
}
