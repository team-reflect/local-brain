// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import type { CalendarAuthorizationStatus, CliAiDetection } from '@local-brain/core'
import { OnboardingModalProvider, useOnboardingModal } from '../providers/onboarding-modal'
import { useRouter } from '../routing/router'
import { installFakeBridge, renderWithProviders } from '../test/utils'
import { newDraft, readDraft, saveDraft } from '../lib/setup-draft'
import { pickBrainDirectory } from '../lib/native-dialog'
import { FirstRun } from './first-run'

vi.mock('../lib/native-dialog', () => ({ pickBrainDirectory: vi.fn() }))

interface TestBridgeConfig {
  antigravity?: boolean
  claudeReady?: boolean
  codexReady?: boolean
  cliState?: 'missing' | 'current' | 'stale' | 'conflict'
  skillState?: 'missing' | 'current' | 'stale' | 'conflict'
  cliInstallFailCount?: number
  failDbWrite?: boolean
  pendingWrite?: Promise<number[]>
  savedEmails?: string[]
  targetDirOnPath?: boolean
  embeddingsUnsupported?: boolean
  brainReady?: Promise<void>
  calendarStatus?: CalendarAuthorizationStatus | Promise<CalendarAuthorizationStatus>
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
  let calendarStatus = config.calendarStatus ?? 'notDetermined'
  let calendarEnabled = false
  let embeddingsEnabled = false
  let remainingCliInstallFailures = config.cliInstallFailCount ?? 0
  const targetDirOnPath = config.targetDirOnPath ?? true

  installFakeBridge({
    query: (sql, params) => {
      if (config.savedEmails?.length) {
        if (sql.includes('from "people"')) {
          return [{ id: 'me', full_name: 'Maya', primary_email: config.savedEmails[0] }]
        }
        if (sql.includes('from "person_emails"')) {
          return config.savedEmails.map((email, i) => ({
            id: `email-${i}`,
            email,
            normalized_email: email,
            is_primary: Number(i === 0),
          }))
        }
      }
      if (sql.includes('from "settings"') && params.includes('calendar.v1')) {
        return calendarEnabled
          ? [{ value_json: JSON.stringify({ enabled: true, selectedCalendarIds: ['cal-1'] }) }]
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
          kind: 'interaction',
          id: 'example',
          n: s.count,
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
        case 'setup_environment':
          return { home: '/test', antigravityInstalled: config.antigravity === true }
        case 'active_brain':
          return Promise.resolve(config.brainReady).then(() => ({
            name: 'Personal',
            rootPath: '/Users/example/Brains/Personal',
            databasePath: '/Users/example/Brains/Personal/brain.sqlite',
            assetsPath: '/Users/example/Brains/Personal/assets',
            color: 'indigo',
            isActive: true,
            createdMs: 1_700_000_000_000,
            lastOpenedMs: 1_700_000_000_000,
            schemaVersion: 20,
          }))
        case 'active_database_identity':
          return { databasePath: '/Users/example/Brains/Personal/brain.sqlite', generation: 1 }
        case 'database_path':
          return '/Users/example/Brains/Personal/brain.sqlite'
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
              cliState === 'current' ? '/Applications/Local Brain.app/Contents/MacOS/brain' : null,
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
          if (config.pendingWrite) return config.pendingWrite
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
    vi.useRealTimers()
    vi.unstubAllGlobals()
    store.clear()
  })

  const root = '/Users/example/Brains/Personal'
  const click = async (name: string | RegExp): Promise<void> => {
    const button = await screen.findByRole('button', { name })
    await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false))
    fireEvent.click(button)
  }

  function Resume(): React.ReactNode {
    const modal = useOnboardingModal()
    const router = useRouter()
    return (
      <>
        <button onClick={() => modal.openOnboarding()}>Resume</button>
        <button onClick={() => modal.openOnboarding(4)}>First sync</button>
        <button onClick={() => router.navigate({ kind: 'settings' })}>Settings</button>
        <span data-testid="route">{router.route.kind}</span>
      </>
    )
  }

  function renderGuide() {
    return renderWithProviders(
      <OnboardingModalProvider>
        <Resume />
        <FirstRun />
      </OnboardingModalProvider>,
    )
  }

  async function openSources(config: TestBridgeConfig = {}): Promise<void> {
    installOnboardingBridge({
      cliState: 'current',
      skillState: 'current',
      antigravity: true,
      ...config,
    })
    renderGuide()
    await click('Continue')
    await screen.findByText('Connect your assistant')
    await click('Continue')
    await screen.findByText('What would you like to import?')
  }

  it('opens a labelled, dismissible wizard once per installation', async () => {
    installOnboardingBridge()
    const first = renderGuide()
    const dialog = await screen.findByRole('dialog', { name: 'Tell us about yourself' })
    expect(dialog.getAttribute('aria-describedby')).toBeTruthy()
    expect(screen.getByText('Step 1 of 4')).toBeDefined()
    expect(screen.queryByText('Semantic search')).toBeNull()
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(store.get('firstRun.completed')).toBe('true'))
    first.unmount()
    renderGuide()
    await click('Resume')
    await screen.findByText('Tell us about yourself')
  })

  it('focuses the heading when the brain becomes available after the dialog opens', async () => {
    let ready!: () => void
    const brainReady = new Promise<void>((resolve) => {
      ready = resolve
    })
    installOnboardingBridge({ brainReady })
    renderGuide()
    await screen.findByText('Checking the active brain folder…')
    ready()
    const heading = await screen.findByRole('heading', { name: 'Tell us about yourself' })
    await waitFor(() => expect(document.activeElement).toBe(heading))
  })

  it('resumes unsubmitted identity edits for this brain and clears them after saving', async () => {
    const { commands } = installOnboardingBridge()
    const mounted = renderGuide()
    const field = await screen.findByLabelText('Your name')
    await waitFor(() => expect(field.matches(':disabled')).toBe(false))
    fireEvent.change(field, { target: { value: 'Maya' } })
    fireEvent.change(screen.getByLabelText('Email address (optional)'), {
      target: { value: 'maya@example' },
    })
    await click('Finish later')
    expect(commands.some((c) => c.command === 'db_batch')).toBe(false)
    expect(readDraft('/other')).toBeNull()
    mounted.unmount()
    renderGuide()
    await click('Resume')
    await screen.findByDisplayValue('Maya')
    const email = screen.getByDisplayValue('maya@example')
    await click('Continue')
    await screen.findByText('Enter a complete email address.')
    fireEvent.change(email, { target: { value: 'maya@example.org' } })
    await click('Continue')
    await screen.findByText('Connect your assistant')
    expect(commands.some((c) => c.command === 'db_batch')).toBe(true)
    expect(readDraft(root)?.nameDraft).toBeUndefined()
    expect(readDraft(root)?.addresses).toBeUndefined()
  })

  it('leaves a reopened identity form alone when the previous save finishes', async () => {
    let finish!: (affected: number[]) => void
    const pendingWrite = new Promise<number[]>((resolve) => {
      finish = resolve
    })
    const { commands } = installOnboardingBridge({ pendingWrite })
    renderGuide()
    const field = await screen.findByLabelText('Your name')
    await waitFor(() => expect(field.matches(':disabled')).toBe(false))
    fireEvent.change(field, { target: { value: 'Maya' } })
    await click('Continue')
    await waitFor(() => expect(commands.some((c) => c.command === 'db_batch')).toBe(true))
    await click('Finish later')
    await click('Resume')
    const resumed = await screen.findByDisplayValue('Maya')
    fireEvent.change(resumed, { target: { value: 'Maya Chen' } })
    fireEvent.change(screen.getByLabelText('Email address (optional)'), {
      target: { value: 'new@example.org' },
    })
    await act(async () => {
      finish([1])
      await pendingWrite
    })
    expect(screen.getByDisplayValue('Maya Chen')).toBeDefined()
    expect(readDraft(root)).toMatchObject({
      step: 1,
      nameDraft: 'Maya Chen',
      addresses: { values: ['new@example.org'] },
    })
  })

  it.each(['before', 'after'])(
    'removes only the replaced address when a paused save completes %s reopening',
    async (timing) => {
      let finish!: (affected: number[]) => void
      const savedEmails: string[] = []
      const pendingWrite = new Promise<number[]>((resolve) => {
        finish = resolve
      })
      const { commands } = installOnboardingBridge({ pendingWrite, savedEmails })
      renderGuide()
      const field = await screen.findByLabelText('Your name')
      await waitFor(() => expect(field.matches(':disabled')).toBe(false))
      fireEvent.change(field, { target: { value: 'Maya' } })
      fireEvent.change(screen.getByLabelText('Email address (optional)'), {
        target: { value: 'old@example.org' },
      })
      await click('Continue')
      const writes = () => commands.filter((c) => c.command === 'db_batch')
      await waitFor(() => expect(writes()).toHaveLength(1))
      await click('Finish later')
      if (timing === 'before') {
        savedEmails.push('old@example.org', 'extra@example.org')
        finish([1])
        await waitFor(() => expect(readDraft(root)?.addresses).toBeUndefined())
      }
      await click('Resume')
      const original = await screen.findByDisplayValue('old@example.org')
      await waitFor(() => expect(original.matches(':disabled')).toBe(false))
      fireEvent.change(original, {
        target: { value: 'new@example.org' },
      })
      if (timing === 'after') {
        expect(screen.getByRole('button', { name: 'Saving…' }).matches(':disabled')).toBe(true)
        savedEmails.push('old@example.org', 'extra@example.org')
        finish([1])
        await waitFor(() => expect(readDraft(root)?.addresses?.before).toEqual(['old@example.org']))
      }
      await click('Continue')
      await screen.findByText('Connect your assistant')
      expect(writes()).toHaveLength(2)
      const statements = writes()[1]?.args['statements']
      const deleteEmail = expect.stringContaining('delete from "person_emails"')
      expect(statements).toContainEqual(
        expect.objectContaining({ sql: deleteEmail, params: ['me', 'old@example.org'] }),
      )
      expect(statements).not.toContainEqual(
        expect.objectContaining({
          sql: deleteEmail,
          params: expect.arrayContaining(['extra@example.org']),
        }),
      )
      expect(JSON.stringify(statements)).toContain('new@example.org')
    },
  )

  it('validates every address, removes a typo and writes only reviewed addresses', async () => {
    const { commands } = installOnboardingBridge()
    renderGuide()
    const field = await screen.findByLabelText('Email address (optional)')
    await waitFor(() => expect(field.matches(':disabled')).toBe(false))
    fireEvent.change(field, { target: { value: 'typo@example' } })
    await click('Add another address')
    fireEvent.change(screen.getByLabelText('Email address 2'), {
      target: { value: 'maya@example.com' },
    })
    await click('Continue')
    expect(await screen.findByText('Enter a complete email address.')).toBeDefined()
    expect(screen.getByText(/Enter your full name/)).toBeDefined()
    await click('Remove address 1')
    fireEvent.change(screen.getByLabelText('Your name'), { target: { value: 'Maya Chen' } })
    await click('Continue')
    await screen.findByText('Connect your assistant')
    const batch = JSON.stringify(commands.filter((c) => c.command === 'db_batch'))
    expect(batch).toContain('maya@example.com')
    expect(batch).not.toContain('typo@example')
  })

  it('keeps invalid or unsaved identity changes on screen', async () => {
    installOnboardingBridge({ failDbWrite: true })
    renderGuide()
    const field = await screen.findByLabelText('Your name')
    fireEvent.change(field, { target: { value: 'Maya' } })
    await click('Continue')
    await screen.findByText(/read-only/)
    expect(screen.queryByText('Connect your assistant')).toBeNull()
  })

  it('repairs a failed CLI install independently and keeps PATH and MCP help available', async () => {
    const { commands } = installOnboardingBridge({
      cliInstallFailCount: 1,
      targetDirOnPath: false,
      codexReady: true,
    })
    renderGuide()
    await click('Continue')
    await click('Set up Codex')
    await screen.findByText(/Permission denied/)
    await click('Set up Codex')
    await screen.findByText(/can’t find brain on PATH/)
    expect(commands.filter((c) => c.command === 'skill_install')).toHaveLength(1)
    fireEvent.click(screen.getByText('Advanced settings'))
    expect(screen.getByText('codex mcp add local-brain -- brain mcp')).toBeDefined()
    await click('Copy PATH command')
    await screen.findByText('Copied')
    expect(writeTextMock).toHaveBeenCalledWith('export PATH="$HOME/.local/bin:$PATH"')
  })

  it('offers repair for outdated bundled skills', async () => {
    installOnboardingBridge({ skillState: 'stale' })
    renderGuide()
    await click('Continue')
    await click('Repair')
    await screen.findByText(/bundled skills are installed/)
  })

  it('preserves an existing task, including after a folder mismatch, without installing, copying or creating anything', async () => {
    const { commands } = installOnboardingBridge({ antigravity: true })
    renderGuide()
    await click('Continue')
    fireEvent.click(await screen.findByRole('checkbox', { name: /already have an Antigravity/ }))
    await click('Continue')
    expect(screen.getByText(root)).toBeDefined()
    await click('The folders don’t match')
    expect(screen.queryByRole('button', { name: 'The folders match' })).toBeNull()
    await click('Finish later')
    await click('Resume')
    await click('The folders match')
    await screen.findByText('Keep your existing task')
    await click('Open Today')
    expect(readDraft(root)).toMatchObject({ matched: true, existing: true, copiedAt: null })
    expect(commands.some((c) => /install|schedule/.test(c.command))).toBe(false)
    expect(writeTextMock).not.toHaveBeenCalled()
  })

  it('requests daily Antigravity updates by default and saves the reviewed clock and zone', async () => {
    await openSources()
    expect(screen.getByRole('switch', { name: 'Sync daily' }).getAttribute('aria-checked')).toBe(
      'true',
    )
    fireEvent.click(screen.getByRole('checkbox', { name: 'Granola' }))
    await click('Connect')
    await screen.findByText(/Connected ·/)
    await click('Review import')
    expect(screen.getByText(/Daily at 7:45 am/)).toBeDefined()
    expect(screen.getByRole('button', { name: /Edit sources, Granola/ })).toBeDefined()
    await click(/Change schedule/)
    fireEvent.change(screen.getByLabelText('Start time'), { target: { value: '08:15' } })
    fireEvent.change(screen.getByLabelText('Time zone'), { target: { value: 'America/Chicago' } })
    await click('Save time')
    await click('Copy instructions for Antigravity')
    await screen.findByText('Waiting for selected sources')
    const prompt = String(writeTextMock.mock.calls[0]?.[0])
    expect(prompt).toContain('08:15 (America/Chicago)')
    expect(prompt).toContain('Granola (last 30 days)')
    expect(prompt).toContain('Read authorized calendar events live')
    expect(prompt).not.toContain('Gmail')
    expect(prompt).not.toContain('--json embed')
    expect(readDraft(root)?.copiedAt).toBeTruthy()
  })

  it('asks for an assistant before a new sync and keeps a cancelled folder out of scope', async () => {
    store.set('firstRun.completed', 'true')
    installOnboardingBridge({ antigravity: true, cliState: 'current', skillState: 'current' })
    renderGuide()
    await click('First sync')
    await screen.findByText('Connect your assistant')
    await click('Continue')
    const files = await screen.findByRole('checkbox', { name: 'Local files' })
    vi.mocked(pickBrainDirectory).mockResolvedValueOnce(null).mockResolvedValueOnce('/test/Archive')
    fireEvent.click(files)
    await waitFor(() => expect(pickBrainDirectory).toHaveBeenCalledOnce())
    expect(files.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(files)
    await screen.findByText('/test/Archive')
    await click('Review import')
    await click('Copy instructions for Antigravity')
    await screen.findByText('Waiting for selected sources')
    expect(writeTextMock).toHaveBeenCalledWith(
      expect.stringContaining('Local files only under "/test/Archive"'),
    )
  })

  it('supports denied Calendar access and an empty start without a prompt or schedule', async () => {
    await openSources({ calendarStatus: 'denied' })
    expect(await screen.findByText('Open System Settings')).toBeDefined()
    const gmail = screen.getByRole('checkbox', { name: 'Gmail' })
    fireEvent.click(gmail)
    fireEvent.click(gmail)
    await click('Continue without importing')
    expect(readDraft(root)).toMatchObject({ sources: [], skipped: true, copiedAt: null })
    expect(writeTextMock).not.toHaveBeenCalled()
    await click('First sync')
    await screen.findByText('Continue without importing')
    expect(screen.queryByText('Preview instructions')).toBeNull()
  })

  it('resumes a one-time Codex import after closing and remounting, without switching accounts', async () => {
    installOnboardingBridge({ cliState: 'current', skillState: 'current', codexReady: true })
    const mounted = renderGuide()
    await click('Continue')
    await click('Continue')
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Reflect' }))
    fireEvent.click(screen.getByRole('switch'))
    await click('90 days')
    await click('Review import')
    await click('Finish later')
    mounted.unmount()
    renderGuide()
    await click('Resume')
    await click('Copy instructions for Codex')
    await screen.findByText('Waiting for selected sources')
    const prompt = String(writeTextMock.mock.calls[0]?.[0])
    expect(prompt).toContain('Reflect / Notes (last 90 days)')
    expect(prompt).toContain('one-time import')
    expect(prompt).not.toMatch(/Gmail|Granola|Automation/)
    expect(readDraft('/other')).toBeNull()
  })

  it('does not count old or unrelated data, and falls back to manual copying', async () => {
    writeTextMock.mockRejectedValueOnce(new Error('blocked'))
    await openSources({ syncedSources: [{ id: 'file', slug: 'file', name: 'Files', count: 8 }] })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Gmail' }))
    await click('Review import')
    vi.useFakeTimers({ toFake: ['Date'] })
    const started = '2026-01-01T00:00:00.000Z'
    vi.setSystemTime(new Date(started))
    await click('Copy instructions for Antigravity')
    await screen.findByText(/Couldn’t copy automatically/)
    vi.setSystemTime(new Date('2026-01-01T00:05:00.000Z'))
    expect(readDraft(root)?.copiedAt).toBeNull()
    await click('I copied the instructions')
    await screen.findByText(/No new records yet/)
    expect(readDraft(root)?.copiedAt).toBe(started)
    expect(screen.queryByText(/New records from every/)).toBeNull()
  })

  it('waits for settings before copying again and preserves the original handoff', async () => {
    const copiedAt = '2026-01-01T00:00:00.000Z'
    saveDraft(root, { ...newDraft(), agent: 'codex', step: 4, sources: ['gmail'], copiedAt })
    let ready!: (value: CalendarAuthorizationStatus) => void
    const calendarStatus = new Promise<CalendarAuthorizationStatus>((resolve) => {
      ready = resolve
    })
    installOnboardingBridge({ calendarStatus })
    renderGuide()
    await click('Preview instructions')
    expect(screen.getByRole('button', { name: 'Copy again' }).matches(':disabled')).toBe(true)
    expect(screen.getByLabelText('Import instructions').matches(':disabled')).toBe(true)
    ready('denied')
    await click('Copy again')
    expect(writeTextMock).toHaveBeenCalledOnce()
    expect(readDraft(root)?.copiedAt).toBe(copiedAt)
  })

  it('leaves Settings on Finish later and opens Today after handoff', async () => {
    store.set('firstRun.completed', 'true')
    saveDraft(root, { ...newDraft(), agent: 'claude', step: 4, sources: ['gmail'] })
    installOnboardingBridge({ claudeReady: true })
    renderGuide()
    await click('Settings')
    await click('First sync')
    await click('Finish later')
    expect(screen.getByTestId('route').textContent).toBe('settings')
    await click('First sync')
    await click('Copy instructions for Claude Code')
    await click('Open Today')
    expect(screen.getByTestId('route').textContent).toBe('today')
  })
})
