// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import type { CalendarAuthorizationStatus, CliAiDetection } from '@local-brain/core'
import { OnboardingModalProvider, useOnboardingModal } from '../providers/onboarding-modal'
import { useRouter } from '../routing/router'
import { installFakeBridge, renderWithProviders } from '../test/utils'
import { FirstRun } from './first-run'

interface TestBridgeConfig {
  claudeReady?: boolean
  codexReady?: boolean
  cliState?: 'missing' | 'current' | 'stale' | 'conflict'
  skillState?: 'missing' | 'current' | 'stale' | 'conflict'
  cliInstallFailCount?: number
  failDbWrite?: boolean
  targetDirOnPath?: boolean
  embeddingsUnsupported?: boolean
  calendarStatus?: CalendarAuthorizationStatus
  calendarGrantOnRequest?: boolean
  syncedSources?: Array<{ id: string; slug: string; name: string; count: number }>
  onCommand?: (command: string, args: Record<string, unknown>) => void
}

function makeDetection(claudeReady = false, codexReady = false): CliAiDetection {
  return {
    claude: {
      id: 'claude',
      installed: claudeReady,
      authenticated: claudeReady,
      available: claudeReady,
      binaryPath: claudeReady ? '/opt/homebrew/bin/claude' : null,
      version: claudeReady ? 'claude 2.1.0' : null,
      authSummary: claudeReady ? 'Claude Max (claude.ai)' : null,
      detail: claudeReady ? null : 'Install Claude Code CLI and run `claude auth login`.',
    },
    codex: {
      id: 'codex',
      installed: codexReady,
      authenticated: codexReady,
      available: codexReady,
      binaryPath: codexReady ? '/opt/homebrew/bin/codex' : null,
      version: codexReady ? 'codex 0.50.0' : null,
      authSummary: codexReady ? 'ChatGPT Plus' : null,
      detail: codexReady ? null : 'Install Codex CLI and run `codex login`.',
    },
  }
}

function makeSkills(installState: 'missing' | 'current' | 'stale' | 'conflict') {
  const hashFor = (base: string): string | null =>
    installState === 'current' ? base : installState === 'stale' ? 'oldhash000000' : null
  return {
    supported: true,
    installTargetDir: '/mock-home/.agents/skills',
    installState,
    skills: [
      {
        id: 'brain',
        installTargetDir: '/mock-home/.agents/skills/brain',
        bundledHash: 'abc123abc123abc123',
        installedHash: hashFor('abc123abc123abc123'),
        installState,
      },
      {
        id: 'brain-backfill',
        installTargetDir: '/mock-home/.agents/skills/brain-backfill',
        bundledHash: 'def456def456def456',
        installedHash: hashFor('def456def456def456'),
        installState,
      },
      {
        id: 'brain-sync',
        installTargetDir: '/mock-home/.agents/skills/brain-sync',
        bundledHash: '321fed321fed321fed',
        installedHash: hashFor('321fed321fed321fed'),
        installState,
      },
      {
        id: 'brain-task-review',
        installTargetDir: '/mock-home/.agents/skills/brain-task-review',
        bundledHash: '789abc789abc789abc',
        installedHash: hashFor('789abc789abc789abc'),
        installState,
      },
    ],
  }
}

function installOnboardingBridge(config: TestBridgeConfig = {}): {
  commands: Array<{ command: string; args: Record<string, unknown> }>
} {
  const commands: Array<{ command: string; args: Record<string, unknown> }> = []
  let cliState = config.cliState ?? 'missing'
  let skillState = config.skillState ?? 'missing'
  let calendarStatus: CalendarAuthorizationStatus = config.calendarStatus ?? 'notDetermined'
  let calendarEnabled = false
  let embeddingsEnabled = false
  let remainingCliInstallFailures = config.cliInstallFailCount ?? 0
  const targetDirOnPath = config.targetDirOnPath ?? true

  installFakeBridge({
    query: (sql) => {
      if (sql.includes('from "settings"') && sql.includes('calendar.v1')) {
        return calendarEnabled
          ? [{ value: JSON.stringify({ enabled: true, selectedCalendarIds: ['cal-1'] }) }]
          : []
      }
      if (sql.includes('from "settings"') && sql.includes('embeddings')) {
        return embeddingsEnabled ? [{ key: 'embeddings.enabled', value: 'true' }] : []
      }
      if (sql.includes('from "sources"')) {
        return (config.syncedSources ?? []).map((s) => ({
          id: s.id,
          slug: s.slug,
          name: s.name,
        }))
      }
      if (sql.includes('from "external_identities" as "ei"') && sql.includes('"interactions"')) {
        return (config.syncedSources ?? []).map((s) => ({
          source_id: s.id,
          count: s.count,
          latest_at: '2026-12-01T10:00:00.000Z',
        }))
      }
      if (sql.includes('count(*)')) {
        return [{ count: 0 }]
      }
      return []
    },
    respond: (command, args) => {
      commands.push({ command, args })
      config.onCommand?.(command, args)

      switch (command) {
        case 'active_brain':
          return {
            name: 'Personal',
            rootPath: '/Users/alex/PersonalBrain',
            databasePath: '/Users/alex/PersonalBrain/brain.sqlite',
            assetsPath: '/Users/alex/PersonalBrain/assets',
            color: 'indigo',
            isActive: true,
            createdMs: 1_700_000_000_000,
            lastOpenedMs: 1_700_000_000_000,
            schemaVersion: 20,
          }
        case 'database_path':
          return '/Users/alex/PersonalBrain/brain.sqlite'
        case 'cli_ai_detect':
          return makeDetection(config.claudeReady ?? false, config.codexReady ?? false)
        case 'cli_status':
          return {
            supported: true,
            bundledPath: '/Applications/Local Brain.app/Contents/MacOS/brain',
            bundledVersion: 'v0.1.33',
            installTargetPath: '/mock-home/.local/bin/brain',
            installTargetDir: '/mock-home/.local/bin',
            targetDirOnPath,
            installedPath:
              cliState === 'current'
                ? '/Applications/Local Brain.app/Contents/MacOS/brain'
                : null,
            installedVersion: cliState === 'current' ? 'v0.1.33' : null,
            installState: cliState,
          }
        case 'cli_install':
          if (remainingCliInstallFailures > 0) {
            remainingCliInstallFailures -= 1
            return Promise.reject(new Error('Permission denied writing ~/.local/bin/brain'))
          }
          cliState = 'current'
          return {
            supported: true,
            bundledPath: '/Applications/Local Brain.app/Contents/MacOS/brain',
            bundledVersion: 'v0.1.33',
            installTargetPath: '/mock-home/.local/bin/brain',
            installTargetDir: '/mock-home/.local/bin',
            targetDirOnPath,
            installedPath: '/Applications/Local Brain.app/Contents/MacOS/brain',
            installedVersion: 'v0.1.33',
            installState: 'current',
          }
        case 'skill_status':
          return makeSkills(skillState)
        case 'skill_install':
          skillState = 'current'
          return makeSkills('current')
        case 'embed_status':
          return config.embeddingsUnsupported
            ? { status: 'unsupported' }
            : { status: 'uninitialized' }
        case 'embed_ensure':
          embeddingsEnabled = true
          return { status: 'ready', model: 'embeddinggemma-300m-q8_0-d256' }
        case 'calendar_authorization_status':
          return calendarStatus
        case 'calendar_request_access':
          if (config.calendarGrantOnRequest ?? true) {
            calendarStatus = 'fullAccess'
            calendarEnabled = true
            return true
          }
          calendarStatus = 'denied'
          return false
        case 'calendar_list_calendars':
          return [
            {
              id: 'cal-1',
              title: 'Work',
              source: 'Google',
              color: '#4f46e5',
              allowsContentModifications: true,
              isSubscribed: false,
              calendarType: 'calDav',
            },
            {
              id: 'cal-2',
              title: 'Personal',
              source: 'iCloud',
              color: '#10b981',
              allowsContentModifications: true,
              isSubscribed: false,
              calendarType: 'calDav',
            },
          ]
        case 'db_batch': {
          if (config.failDbWrite) {
            return Promise.reject(new Error('SQLite database is read-only'))
          }
          return undefined
        }
        case 'db_execute': {
          if (config.failDbWrite) {
            return Promise.reject(new Error('SQLite database is read-only'))
          }
          const sql = String(args['sql'] ?? '')
          if (sql.includes('calendar.v1')) {
            calendarEnabled = true
          }
          if (sql.includes('embeddings.enabled')) {
            embeddingsEnabled = true
          }
          return 1
        }
        default:
          return undefined
      }
    },
  })

  return { commands }
}

const store = new Map<string, string>()

describe('FirstRun guided onboarding', () => {
  let writeTextMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    store.clear()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, String(value)),
      removeItem: (key: string) => void store.delete(key),
      clear: () => store.clear(),
    })
    writeTextMock = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    store.clear()
  })

  it('auto-opens at Step 1 on a fresh install with accessible dialog semantics', async () => {
    installOnboardingBridge()
    renderWithProviders(<FirstRun />)

    const dialog = await screen.findByRole('dialog')
    expect(dialog.getAttribute('aria-labelledby')).toBeTruthy()
    const descId = dialog.getAttribute('aria-describedby')
    expect(descId).toBeTruthy()
    expect(document.getElementById(descId!)).not.toBeNull()

    expect(screen.getByRole('heading', { name: 'Set up Local Brain' })).toBeDefined()
    expect(screen.getByText('Who does this brain belong to?')).toBeDefined()
    expect(await screen.findByText('Personal')).toBeDefined()
    expect(screen.getByText('Local only')).toBeDefined()
    expect(screen.getByText('Step 1 of 4')).toBeDefined()
  })

  it('saves self identity when filled on Step 1 and remains non-blocking when blank', async () => {
    const { commands } = installOnboardingBridge()
    renderWithProviders(<FirstRun />)

    await screen.findByText('Who does this brain belong to?')
    fireEvent.change(screen.getByLabelText('Your full name'), {
      target: { value: 'Alex MacCaw' },
    })
    fireEvent.change(screen.getByLabelText('Your email address(es)'), {
      target: { value: 'alex@maccaw.org, alex@work.com' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))

    await screen.findByText('Install CLI & agent skills')
    const wrotePerson = commands.some((entry) => {
      if (entry.command === 'db_execute') {
        return String(entry.args['sql'] ?? '').includes('people')
      }
      if (entry.command === 'db_batch') {
        const statements = (entry.args['statements'] as Array<{ sql?: string }> | undefined) ?? []
        return statements.some(
          (statement) =>
            String(statement.sql ?? '').includes('people') ||
            String(statement.sql ?? '').includes('person_emails'),
        )
      }
      return false
    })
    expect(wrotePerson).toBe(true)
  })

  it('stays on Step 1 and surfaces the error when saving self identity fails', async () => {
    installOnboardingBridge({ failDbWrite: true })
    renderWithProviders(<FirstRun />)

    await screen.findByText('Who does this brain belong to?')
    fireEvent.change(screen.getByLabelText('Your full name'), {
      target: { value: 'Ada Lovelace' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))

    expect(await screen.findByText('SQLite database is read-only')).toBeDefined()
    expect(screen.getByText('Who does this brain belong to?')).toBeDefined()
    expect(screen.getByText('Step 1 of 4')).toBeDefined()
  })

  it('allows advancing from Step 1 without entering a name and hides semantic toggle if unsupported', async () => {
    installOnboardingBridge({ embeddingsUnsupported: true })
    renderWithProviders(<FirstRun />)

    await screen.findByText('Who does this brain belong to?')
    await waitFor(() =>
      expect(screen.queryByRole('switch', { name: 'Enable on-device semantic search' })).toBeNull(),
    )

    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(await screen.findByText('Install CLI & agent skills')).toBeDefined()
  })

  it('installs CLI and all 4 bundled skills together on Step 2, shows PATH warning, and copies MCP snippets', async () => {
    const { commands } = installOnboardingBridge({
      claudeReady: true,
      targetDirOnPath: false,
    })
    renderWithProviders(<FirstRun />)

    await screen.findByText('Who does this brain belong to?')
    fireEvent.click(screen.getByRole('button', { name: /CLI & Skills/ }))

    expect(await screen.findByText('Install CLI & agent skills')).toBeDefined()
    expect(await screen.findByText(/brain-sync/)).toBeDefined()
    expect(await screen.findByText(/Claude Code · Ready/)).toBeDefined()
    expect(await screen.findByText(/Not on PATH:/)).toBeDefined()

    // Click unified Install CLI & skills button
    fireEvent.click(screen.getByRole('button', { name: 'Install CLI & skills' }))

    await waitFor(() => {
      expect(commands.some((c) => c.command === 'cli_install')).toBe(true)
      expect(commands.some((c) => c.command === 'skill_install')).toBe(true)
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Installed' }).hasAttribute('disabled')).toBe(true)
    })

    // Switch MCP tab to Codex and copy
    fireEvent.click(screen.getByRole('tab', { name: 'Codex' }))
    expect(screen.getByText('codex mcp add local-brain -- brain mcp')).toBeDefined()

    const copyButtons = screen.getAllByRole('button', { name: 'Copy' })
    fireEvent.click(copyButtons[copyButtons.length - 1]!)
    await waitFor(() =>
      expect(writeTextMock).toHaveBeenCalledWith('codex mcp add local-brain -- brain mcp'),
    )
    expect(await screen.findByText('Copied')).toBeDefined()
  })

  it('still installs skills when CLI install fails and clears stale error on retry', async () => {
    const { commands } = installOnboardingBridge({ cliInstallFailCount: 1 })
    renderWithProviders(<FirstRun />)

    await screen.findByText('Who does this brain belong to?')
    fireEvent.click(screen.getByRole('button', { name: /CLI & Skills/ }))
    await screen.findByText('Install CLI & agent skills')

    // First attempt: CLI fails, skills still get installed, CLI error is surfaced
    const installBtn = screen.getByRole('button', { name: 'Install CLI & skills' })
    await waitFor(() => expect(installBtn.hasAttribute('disabled')).toBe(false))
    fireEvent.click(installBtn)
    expect(await screen.findByText('Permission denied writing ~/.local/bin/brain')).toBeDefined()
    expect(commands.some((c) => c.command === 'skill_install')).toBe(true)

    // Retry: CLI now succeeds and stale error clears completely
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Install CLI & skills' }).hasAttribute('disabled'),
      ).toBe(false),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Install CLI & skills' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Installed' }).hasAttribute('disabled')).toBe(true),
    )
    expect(screen.queryByText('Permission denied writing ~/.local/bin/brain')).toBeNull()
  })

  it('shows Repair CTA when CLI or skills are stale', async () => {
    installOnboardingBridge({ cliState: 'stale', skillState: 'current' })
    renderWithProviders(<FirstRun />)

    await screen.findByText('Who does this brain belong to?')
    fireEvent.click(screen.getByRole('button', { name: /CLI & Skills/ }))

    expect(await screen.findByRole('button', { name: 'Repair' })).toBeDefined()
  })

  it('connects Apple Calendar and generates a tailored Step 4 prompt from Step 3 selections', async () => {
    const { commands } = installOnboardingBridge({
      codexReady: true,
      calendarStatus: 'notDetermined',
      calendarGrantOnRequest: true,
    })
    renderWithProviders(<FirstRun />)

    await screen.findByText('Who does this brain belong to?')
    fireEvent.click(screen.getByRole('button', { name: /Sources/ }))

    expect(await screen.findByText('Choose what to sync')).toBeDefined()

    // Wait for calendar authorization query to settle so Connect is enabled
    const connectBtn = screen.getByRole('button', { name: 'Connect' })
    await waitFor(() => expect(connectBtn.hasAttribute('disabled')).toBe(false))

    // Connect Apple Calendar
    fireEvent.click(connectBtn)
    await waitFor(() => expect(commands.some((c) => c.command === 'calendar_request_access')).toBe(true))
    expect(await screen.findByText(/Connected · 2 calendars/)).toBeDefined()

    // Toggle Reflect on, change lookback to 1 year and cadence to Manual
    fireEvent.click(screen.getByRole('button', { name: /Reflect \/ Notes/ }))
    fireEvent.click(screen.getByRole('radio', { name: '1 year' }))
    fireEvent.click(screen.getByRole('radio', { name: 'Manual' }))

    // Advance to Step 4
    fireEvent.click(screen.getByRole('button', { name: /Generate prompt/ }))

    expect(await screen.findByText('Run your first sync')).toBeDefined()
    expect(screen.getByText('Gmail, Granola, Reflect · 1y backfill · Manual sync')).toBeDefined()
    // Auto-selected Codex from cli_ai_detect -> prompt uses $brain and $brain-backfill
    expect(screen.getByText(/\$brain and \$brain-backfill/)).toBeDefined()
    expect(screen.getByText('Listening for first sync…')).toBeDefined()

    // Copy prompt button works
    fireEvent.click(screen.getByRole('button', { name: 'Copy prompt' }))
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledTimes(1))
    expect(await screen.findByText('Copied')).toBeDefined()

    // Edit jumps back to Step 3
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(await screen.findByText('Choose what to sync')).toBeDefined()
  })

  it('surfaces Open System Settings when Apple Calendar permission is denied', async () => {
    const { commands } = installOnboardingBridge({ calendarStatus: 'denied' })
    renderWithProviders(<FirstRun />)

    await screen.findByText('Who does this brain belong to?')
    fireEvent.click(screen.getByRole('button', { name: /Sources/ }))

    const openBtn = await screen.findByRole('button', { name: 'Open System Settings' })
    fireEvent.click(openBtn)
    await waitFor(() =>
      expect(commands.some((c) => c.command === 'calendar_open_system_settings')).toBe(true),
    )
  })

  it('blocks advancing from Step 1 with a validation error when emails are edited with a blank name', async () => {
    installOnboardingBridge()
    renderWithProviders(<FirstRun />)

    await screen.findByText('Who does this brain belong to?')
    fireEvent.change(screen.getByLabelText('Your email address(es)'), {
      target: { value: 'maya@example.org' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))

    expect(
      await screen.findByText('Enter your full name to save your identity details.'),
    ).toBeDefined()
    expect(screen.getByText('Who does this brain belong to?')).toBeDefined()
  })

  it('rejects non-empty invalid email text instead of clearing saved emails', async () => {
    const { commands } = installOnboardingBridge()
    renderWithProviders(<FirstRun />)

    await screen.findByText('Who does this brain belong to?')
    fireEvent.change(screen.getByLabelText('Your full name'), {
      target: { value: 'Maya Chen' },
    })
    fireEvent.change(screen.getByLabelText('Your email address(es)'), {
      target: { value: 'not-an-email' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))

    expect(
      await screen.findByText(
        'Enter at least one valid email address, or clear the field to remove your emails.',
      ),
    ).toBeDefined()
    const emailInput = screen.getByLabelText('Your email address(es)')
    expect(emailInput.getAttribute('aria-invalid')).toBe('true')
    expect(emailInput.getAttribute('aria-describedby')).toBe('onboarding-identity-error')
    expect(screen.getByLabelText('Your full name').getAttribute('aria-invalid')).toBeNull()
    expect(screen.getByText('Who does this brain belong to?')).toBeDefined()
    expect(commands.filter((c) => c.command === 'db_batch')).toHaveLength(0)
  })

  it('does not report First sync detected when only empty seeded sources (count 0) exist', async () => {
    installOnboardingBridge({
      cliState: 'current',
      skillState: 'current',
      syncedSources: [
        { id: 'src-1', slug: 'gmail', name: 'Gmail', count: 0 },
        { id: 'src-2', slug: 'granola', name: 'Granola', count: 0 },
      ],
    })
    renderWithProviders(<FirstRun />)

    await screen.findByText('Who does this brain belong to?')
    fireEvent.click(screen.getByRole('button', { name: /Run Sync/ }))

    expect(await screen.findByText('Listening for first sync…')).toBeDefined()
    expect(screen.queryByText('First sync detected')).toBeNull()
  })

  it('reports clipboard copy failure instead of showing Copied', async () => {
    writeTextMock.mockRejectedValueOnce(new Error('clipboard blocked'))
    installOnboardingBridge()
    renderWithProviders(<FirstRun />)

    await screen.findByText('Who does this brain belong to?')
    fireEvent.click(screen.getByRole('button', { name: /Run Sync/ }))

    fireEvent.click(await screen.findByRole('button', { name: 'Copy prompt' }))
    expect(await screen.findByRole('alert')).toBeDefined()
    expect(screen.queryByText('Copied')).toBeNull()
  })

  it('supports arrow-key navigation with roving tabIndex on tabs and radio groups', async () => {
    installOnboardingBridge()
    renderWithProviders(<FirstRun />)

    await screen.findByText('Who does this brain belong to?')
    fireEvent.click(screen.getByRole('button', { name: /CLI & Skills/ }))

    const claudeMcpTab = await screen.findByRole('tab', { name: 'Claude Code' })
    const codexMcpTab = screen.getByRole('tab', { name: 'Codex' })
    expect(claudeMcpTab.getAttribute('tabindex')).toBe('0')
    expect(codexMcpTab.getAttribute('tabindex')).toBe('-1')
    fireEvent.keyDown(claudeMcpTab, { key: 'ArrowRight' })
    expect(codexMcpTab.getAttribute('aria-selected')).toBe('true')
    expect(codexMcpTab.getAttribute('tabindex')).toBe('0')

    fireEvent.click(screen.getByRole('button', { name: /Sources/ }))
    const radio90d = await screen.findByRole('radio', { name: '90d' })
    const radio1y = screen.getByRole('radio', { name: '1 year' })
    expect(radio90d.getAttribute('tabindex')).toBe('0')
    expect(radio1y.getAttribute('tabindex')).toBe('-1')
    fireEvent.keyDown(radio90d, { key: 'ArrowRight' })
    expect(radio1y.getAttribute('aria-checked')).toBe('true')
    expect(radio1y.getAttribute('tabindex')).toBe('0')

    fireEvent.click(screen.getByRole('button', { name: /Generate prompt/ }))
    const agentClaudeTab = await screen.findByRole('tab', { name: 'Claude Code' })
    const agentCodexTab = screen.getByRole('tab', { name: 'Codex' })
    fireEvent.keyDown(agentClaudeTab, { key: 'ArrowRight' })
    expect(agentCodexTab.getAttribute('aria-selected')).toBe('true')
    expect(screen.getByText(/\$brain, \$brain-backfill, and \$brain-sync/)).toBeDefined()
  })

  it('navigates to Today when Open Today is clicked from Settings while Skip for now stays on Settings', async () => {
    store.set('firstRun.completed', 'true')
    installOnboardingBridge()

    function RouteObserver() {
      const { route, navigate } = useRouter()
      const { openOnboarding } = useOnboardingModal()
      return (
        <div>
          <span data-testid="current-route">{route.kind}</span>
          <button type="button" onClick={() => navigate({ kind: 'settings' })}>
            Go Settings
          </button>
          <button type="button" onClick={() => openOnboarding(4)}>
            Open Step 4
          </button>
        </div>
      )
    }

    renderWithProviders(
      <OnboardingModalProvider>
        <RouteObserver />
        <FirstRun />
      </OnboardingModalProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Go Settings' }))
    expect(screen.getByTestId('current-route').textContent).toBe('settings')

    // Skip for now leaves Settings active
    fireEvent.click(screen.getByRole('button', { name: 'Open Step 4' }))
    await screen.findByText('Run your first sync')
    fireEvent.click(screen.getByRole('button', { name: 'Skip for now' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByTestId('current-route').textContent).toBe('settings')

    // Open Today closes onboarding AND navigates to Today
    fireEvent.click(screen.getByRole('button', { name: 'Open Step 4' }))
    await screen.findByText('Run your first sync')
    fireEvent.click(screen.getByRole('button', { name: 'Open Today' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByTestId('current-route').textContent).toBe('today')
  })

  it('shows First sync detected on Step 4 when synced sources exist in the brain', async () => {
    installOnboardingBridge({
      cliState: 'current',
      skillState: 'current',
      syncedSources: [
        { id: 'src-1', slug: 'gmail', name: 'Gmail', count: 10 },
        { id: 'src-2', slug: 'granola', name: 'Granola', count: 5 },
      ],
    })
    renderWithProviders(<FirstRun />)

    await screen.findByText('Who does this brain belong to?')
    fireEvent.click(screen.getByRole('button', { name: /Run Sync/ }))

    expect(await screen.findByText('First sync detected')).toBeDefined()
    expect(screen.getByText('2 sources · 15 items')).toBeDefined()
  })

  it('dismisses via Skip for now and Escape, persisting install-scoped completion across remounts', async () => {
    installOnboardingBridge()
    const first = renderWithProviders(<FirstRun />)

    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: 'Skip for now' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(store.get('firstRun.completed')).toBe('true')
    first.unmount()

    // Remounting against a different brain stays hidden
    installOnboardingBridge()
    renderWithProviders(<FirstRun />)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('dismisses on Escape key and marks first run complete', async () => {
    installOnboardingBridge()
    renderWithProviders(<FirstRun />)

    const dialog = await screen.findByRole('dialog')
    fireEvent.keyDown(dialog, { key: 'Escape', code: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(store.get('firstRun.completed')).toBe('true')
  })

  it('can be reopened at a specific step via OnboardingModalProvider after completion', async () => {
    store.set('firstRun.completed', 'true')
    installOnboardingBridge()

    function ReopenTrigger() {
      const { openOnboarding } = useOnboardingModal()
      return (
        <button type="button" onClick={() => openOnboarding(3)}>
          Open sync setup
        </button>
      )
    }

    renderWithProviders(
      <OnboardingModalProvider>
        <ReopenTrigger />
        <FirstRun />
      </OnboardingModalProvider>,
    )

    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Open sync setup' }))

    expect(await screen.findByText('Choose what to sync')).toBeDefined()
    expect(screen.getByText('Step 3 of 4')).toBeDefined()
  })
})
