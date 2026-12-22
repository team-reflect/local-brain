// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import type { CliAiDetection } from '@local-brain/core'
import { EMBEDDING_MODEL_ID, setModelProvider } from '@local-brain/core'
import { SettingsSurface } from '.'
import { installFakeBridge, renderWithProviders } from '../../test/utils'

function makeDetection(overrides?: {
  claude?: Partial<CliAiDetection['claude']>
  codex?: Partial<CliAiDetection['codex']>
}): CliAiDetection {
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
      ...overrides?.claude,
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
      ...overrides?.codex,
    },
  }
}

describe('SettingsSurface (Plan 08)', () => {
  beforeEach(() => {
    setModelProvider(null)
    installFakeBridge({
      queryRows: [],
      respond: (command) => {
        if (command === 'cli_ai_detect') return makeDetection()
        return undefined
      },
    })
  })

  it('does not expose backup & export settings', () => {
    renderWithProviders(<SettingsSurface section="backup" />)
    expect(screen.queryByText('Backup & export')).toBeNull()
    expect(screen.queryByText('Create backup')).toBeNull()
    expect(screen.queryByText('Export JSON')).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Settings' })).toBeNull()
    expect(screen.getByRole('heading', { name: 'About' })).toBeDefined()
  })

  it('does not expose local database, skills, or diagnostics sections', () => {
    renderWithProviders(<SettingsSurface section={undefined} />)

    expect(screen.queryByRole('button', { name: 'Local database' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Skills' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Diagnostics' })).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Local database' })).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Skills' })).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Diagnostics' })).toBeNull()
  })

  it('renders the about section with the app version', async () => {
    renderWithProviders(<SettingsSurface section="about" />)

    expect(screen.getByRole('heading', { name: 'About' })).toBeDefined()
    expect(
      screen.getByText('Local Brain is a private, local-first, personal knowledge graph.'),
    ).toBeDefined()
    await waitFor(() => expect(screen.getByText('v0.1.0')).toBeDefined())
  })

  it('shows update controls when the native bridge is available', () => {
    renderWithProviders(<SettingsSurface section="about" />)

    expect(screen.getByRole('button', { name: 'Check for updates' })).toBeDefined()
  })

  it('renders detected AI CLIs with status, active badge, re-check, and no API key or keychain UI', async () => {
    let detectCalls = 0
    installFakeBridge({
      respond: (command) => {
        if (command === 'cli_ai_detect') {
          detectCalls += 1
          return makeDetection({
            claude: {
              installed: true,
              authenticated: true,
              available: true,
              binaryPath: '/opt/homebrew/bin/claude',
              version: 'claude 2.1.0',
              authSummary: 'Claude Max (claude.ai)',
              detail: null,
            },
            codex: {
              installed: true,
              authenticated: false,
              available: false,
              binaryPath: '/usr/local/bin/codex',
              version: 'codex 0.42.0',
              authSummary: null,
              detail: 'Not signed in. Run `codex login` in your terminal.',
            },
          })
        }
        return undefined
      },
      queryRows: [],
    })

    renderWithProviders(<SettingsSurface section="ai-providers" />)

    expect(screen.getByRole('heading', { name: 'AI' })).toBeDefined()
    expect(await screen.findByText('Ready')).toBeDefined()
    expect(screen.getByText('Active')).toBeDefined()
    expect(screen.getByText('Not signed in')).toBeDefined()
    expect(screen.getByText('Claude Max (claude.ai) · claude 2.1.0')).toBeDefined()
    expect(screen.getByText('/opt/homebrew/bin/claude')).toBeDefined()
    expect(screen.getByText(/Run `codex login` in your terminal/)).toBeDefined()

    expect(screen.queryByRole('button', { name: 'Add provider' })).toBeNull()
    expect(screen.queryByLabelText(/API key/i)).toBeNull()
    expect(screen.queryByText(/keychain/i)).toBeNull()

    const callsBeforeRecheck = detectCalls
    fireEvent.click(screen.getByRole('button', { name: 'Re-check' }))
    await waitFor(() => expect(detectCalls).toBeGreaterThan(callsBeforeRecheck))
  })

  it('updates preferred CLI, model overrides, and custom binary paths without keychain writes', async () => {
    const batches: Array<Array<{ params: unknown[] }>> = []
    const commands: string[] = []
    const storedSettings = new Map<string, string>()

    installFakeBridge({
      respond: (command, args) => {
        commands.push(command)
        if (command === 'cli_ai_detect') {
          return makeDetection({
            claude: {
              installed: true,
              authenticated: true,
              available: true,
              binaryPath: '/opt/homebrew/bin/claude',
              version: 'claude 2.1.0',
              authSummary: 'Claude Max (claude.ai)',
              detail: null,
            },
            codex: {
              installed: true,
              authenticated: true,
              available: true,
              binaryPath: '/opt/homebrew/bin/codex',
              version: 'codex 0.42.0',
              authSummary: 'Logged in using ChatGPT',
              detail: null,
            },
          })
        }
        if (command === 'db_batch') {
          const statements = args['statements'] as Array<{ params: unknown[] }>
          batches.push(statements)
          for (const statement of statements) {
            const [key, valueJson] = statement.params
            if (typeof key === 'string' && typeof valueJson === 'string') {
              storedSettings.set(key, valueJson)
            }
          }
          return statements.map(() => 1)
        }
        return undefined
      },
      query: (_sql, params) => {
        const key = params[0]
        if (typeof key === 'string' && storedSettings.has(key)) {
          return [{ valueJson: storedSettings.get(key) }]
        }
        return []
      },
    })

    renderWithProviders(<SettingsSurface section="ai-providers" />)

    const preferredSelect = await screen.findByLabelText('Preferred CLI')
    fireEvent.change(preferredSelect, { target: { value: 'codex' } })

    await waitFor(() => expect(batches).toHaveLength(1))
    expect(storedSettings.get('model.preferredCliProvider')).toBe(JSON.stringify('codex'))

    const claudeModel = screen.getByLabelText('Claude CLI model')
    fireEvent.change(claudeModel, { target: { value: 'opus' } })
    // Typing alone must not fire a save mutation on every keystroke.
    expect(batches).toHaveLength(1)

    fireEvent.blur(claudeModel)
    await waitFor(() => expect(batches).toHaveLength(2))
    expect(storedSettings.get('model.cliModels')).toBe(
      JSON.stringify({ claude: 'opus', codex: null }),
    )

    fireEvent.click(screen.getByRole('button', { name: /Advanced: custom binary paths/ }))
    const codexPath = await screen.findByLabelText('Codex CLI binary path')
    fireEvent.change(codexPath, { target: { value: '/custom/bin/codex' } })
    fireEvent.keyDown(codexPath, { key: 'Enter' })

    await waitFor(() => expect(batches).toHaveLength(3))
    expect(storedSettings.get('model.cliBinaryPaths')).toBe(
      JSON.stringify({ claude: null, codex: '/custom/bin/codex' }),
    )
    expect(commands.filter((cmd) => cmd.startsWith('keychain_'))).toEqual([])
  })

  it('shows manual semantic backfill as the primary action and keeps rebuild available', async () => {
    const commands: string[] = []
    installFakeBridge({
      respond: (command) => {
        commands.push(command)
        if (command === 'embed_status') {
          return { status: 'ready', model: EMBEDDING_MODEL_ID }
        }
        if (command === 'embed_ensure') {
          return { status: 'ready', model: EMBEDDING_MODEL_ID }
        }
        return undefined
      },
      query: (sql, params) => {
        if (sql.includes('settings')) {
          const key = params[0]
          if (key === 'embeddings.enabled') return [{ valueJson: 'true' }]
          return []
        }
        if (sql.includes('chunk_embeddings')) return [{ count: 0 }]
        if (/count/i.test(sql)) return [{ count: 3 }]
        return []
      },
    })

    renderWithProviders(<SettingsSurface section="search" />)

    const update = await screen.findByRole('button', { name: 'Update index' })
    expect(screen.getByRole('button', { name: 'Rebuild index' })).toBeDefined()
    expect(screen.getByText('Disabling stops semantic results without deleting the local index.')).toBeDefined()

    const ensureCountBefore = commands.filter((command) => command === 'embed_ensure').length

    fireEvent.click(update)

    await waitFor(() =>
      expect(commands.filter((command) => command === 'embed_ensure')).toHaveLength(
        ensureCountBefore + 1,
      ),
    )
  })

  describe('while enabling semantic search downloads the model', () => {
    function installDownloadBridge() {
      let enabled = false
      let runtime: Record<string, unknown> = { status: 'uninitialized' }
      let rejectEnsure: (error: unknown) => void = () => {}
      installFakeBridge({
        respond: (command, args) => {
          if (command === 'embed_status') return runtime
          if (command === 'db_execute') {
            const [key, valueJson] = args['params'] as unknown[]
            if (key === 'embeddings.enabled') enabled = JSON.parse(String(valueJson)) as boolean
            return 1
          }
          if (command === 'embed_ensure') {
            // Like Rust: resolves only after the whole download and load.
            runtime = { status: 'loading', progress: { downloaded: 100_000_000, total: 330_000_000 } }
            return new Promise((_resolve, reject) => {
              rejectEnsure = reject
            })
          }
          return undefined
        },
        query: (sql, params) => {
          if (params[0] === 'embeddings.enabled') return [{ valueJson: JSON.stringify(enabled) }]
          return /count/i.test(sql) ? [{ count: 0 }] : []
        },
      })
      return {
        enabled: () => enabled,
        fail: () => {
          runtime = { status: 'uninitialized' }
          rejectEnsure({ kind: 'io', message: 'no app data dir' })
        },
      }
    }

    it('shows progress and can be disabled before the download finishes', async () => {
      const bridge = installDownloadBridge()
      renderWithProviders(<SettingsSurface section="search" />)
      fireEvent.click(await screen.findByRole('button', { name: 'Enable semantic search' }))

      expect(await screen.findByRole('progressbar', { name: 'Semantic search model download' })).toBeDefined()
      expect(await screen.findByText('100 MB of 330 MB', undefined, { timeout: 3_000 })).toBeDefined()
      expect((screen.getByRole('button', { name: 'Update index' }) as HTMLButtonElement).disabled).toBe(true)

      fireEvent.click(screen.getByRole('button', { name: 'Disable' }))
      expect(await screen.findByRole('button', { name: 'Enable semantic search' })).toBeDefined()
      expect(bridge.enabled()).toBe(false)
    })

    it('surfaces a rejected download', async () => {
      const bridge = installDownloadBridge()
      renderWithProviders(<SettingsSurface section="search" />)
      fireEvent.click(await screen.findByRole('button', { name: 'Enable semantic search' }))
      await screen.findByRole('progressbar', { name: 'Semantic search model download' })

      bridge.fail()
      expect((await screen.findByRole('alert')).textContent).toBe('no app data dir')
      await waitFor(() =>
        expect(screen.queryByRole('progressbar', { name: 'Semantic search model download' })).toBeNull(),
      )
    })
  })

  it('shows orphaned vectors as semantic index maintenance', async () => {
    installFakeBridge({
      respond: (command) => {
        if (command === 'embed_status') {
          return { status: 'ready', model: EMBEDDING_MODEL_ID }
        }
        return undefined
      },
      query: (sql, params) => {
        if (sql.includes('settings')) {
          const key = params[0]
          if (key === 'embeddings.enabled') return [{ valueJson: 'true' }]
          return []
        }
        if (/select count\(\*\)/i.test(sql) && sql.includes('from "chunk_embeddings" as "ce"')) {
          return [{ count: 1 }]
        }
        if (/select count\(\*\)/i.test(sql) && sql.includes('from "content_chunks" as "cc"')) {
          return [{ count: 0 }]
        }
        if (/select count\(\*\)/i.test(sql)) return [{ count: 3 }]
        return []
      },
    })

    renderWithProviders(<SettingsSurface section="search" />)

    expect(await screen.findByText('maintaining')).toBeDefined()
    expect(screen.getByText('Orphaned')).toBeDefined()
    expect(screen.getByText('1 to prune')).toBeDefined()
  })

  it('shows CLI install status and installs the command', async () => {
    const commands: string[] = []
    installFakeBridge({
      respond: (command) => {
        commands.push(command)
        return undefined
      },
    })

    renderWithProviders(<SettingsSurface section="cli-agents" />)

    expect(await screen.findByRole('heading', { name: 'CLI & agents' })).toBeDefined()
    expect(await screen.findByText('brain command is not installed')).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: 'Install command' }))

    await waitFor(() => expect(screen.getByText('brain command is installed')).toBeDefined())
    expect(commands).toContain('cli_install')
  })

  it('shows CLI repair for a stale Local Brain symlink', async () => {
    installFakeBridge({
      respond: (command) => {
        if (command === 'cli_status') {
          return {
            supported: true,
            bundledPath: '/Applications/Local Brain.app/Contents/MacOS/brain',
            bundledVersion: 'brain 0.1.0',
            installTargetPath: '/mock-home/.local/bin/brain',
            installTargetDir: '/mock-home/.local/bin',
            targetDirOnPath: true,
            installedPath: '/mock-home/Downloads/Local Brain.app/Contents/MacOS/brain',
            installedVersion: 'brain 0.0.9',
            installState: 'stale',
          }
        }
        return undefined
      },
    })

    renderWithProviders(<SettingsSurface section="cli-agents" />)

    expect(await screen.findByText('brain command needs repair')).toBeDefined()
    expect(screen.getByRole('button', { name: 'Repair command' })).toBeDefined()
  })

  it('shows CLI conflicts without offering destructive install', async () => {
    installFakeBridge({
      respond: (command) => {
        if (command === 'cli_status') {
          return {
            supported: true,
            bundledPath: '/Applications/Local Brain.app/Contents/MacOS/brain',
            bundledVersion: 'brain 0.1.0',
            installTargetPath: '/mock-home/.local/bin/brain',
            installTargetDir: '/mock-home/.local/bin',
            targetDirOnPath: true,
            installedPath: null,
            installedVersion: null,
            installState: 'conflict',
          }
        }
        return undefined
      },
    })

    renderWithProviders(<SettingsSurface section="cli-agents" />)

    expect(await screen.findByText('brain command has a conflict')).toBeDefined()
    expect(screen.getByText(/Another file already exists/)).toBeDefined()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Install command' }).disabled).toBe(
      true,
    )
  })

  it('shows the PATH export when the CLI install dir is absent from PATH', async () => {
    installFakeBridge({
      respond: (command) => {
        if (command === 'cli_status') {
          return {
            supported: true,
            bundledPath: '/Applications/Local Brain.app/Contents/MacOS/brain',
            bundledVersion: 'brain 0.1.0',
            installTargetPath: '/mock-home/.local/bin/brain',
            installTargetDir: '/mock-home/.local/bin',
            targetDirOnPath: false,
            installedPath: null,
            installedVersion: null,
            installState: 'missing',
          }
        }
        return undefined
      },
    })

    renderWithProviders(<SettingsSurface section="cli-agents" />)

    expect(await screen.findByText('/mock-home/.local/bin is not on PATH')).toBeDefined()
    expect(screen.getByText('export PATH="$HOME/.local/bin:$PATH"')).toBeDefined()
  })

  it('shows agent skill install status and installs the skill', async () => {
    const commands: string[] = []
    installFakeBridge({
      respond: (command) => {
        commands.push(command)
        return undefined
      },
    })

    renderWithProviders(<SettingsSurface section="cli-agents" />)

    expect(await screen.findByText('Agent skills are not installed')).toBeDefined()
    expect(screen.getByText('/mock-home/.agents/skills/brain')).toBeDefined()
    expect(screen.getByText('/mock-home/.agents/skills/brain-backfill')).toBeDefined()
    expect(screen.getByText('/mock-home/.agents/skills/brain-sync')).toBeDefined()
    expect(screen.getByText('/mock-home/.agents/skills/brain-task-review')).toBeDefined()
    expect(screen.getByText('Connect MCP')).toBeDefined()
    expect(screen.getByRole('button', { name: 'Open setup guide' })).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: 'Install skills' }))

    await waitFor(() => expect(screen.getByText('Agent skills are installed')).toBeDefined())
    expect(commands).toContain('skill_install')
  })

  it('shows agent skill repair for a stale managed install', async () => {
    installFakeBridge({
      respond: (command) => {
        if (command === 'skill_status') {
          return {
            supported: true,
            installTargetDir: '/mock-home/.agents/skills',
            installState: 'stale',
            skills: [
              {
                id: 'brain',
                installTargetDir: '/mock-home/.agents/skills/brain',
                bundledHash: 'abc123abc123abc123',
                installedHash: 'old123old123',
                installState: 'stale',
              },
              {
                id: 'brain-backfill',
                installTargetDir: '/mock-home/.agents/skills/brain-backfill',
                bundledHash: 'def456def456def456',
                installedHash: 'def456def456def456',
                installState: 'current',
              },
            ],
          }
        }
        return undefined
      },
    })

    renderWithProviders(<SettingsSurface section="cli-agents" />)

    expect(await screen.findByText('Agent skills need repair')).toBeDefined()
    expect(screen.getByRole('button', { name: 'Repair skills' })).toBeDefined()
  })

  it('offers install and remove actions for a partial managed skill install', async () => {
    installFakeBridge({
      respond: (command) => {
        if (command === 'skill_status') {
          return {
            supported: true,
            installTargetDir: '/mock-home/.agents/skills',
            installState: 'missing',
            skills: [
              {
                id: 'brain',
                installTargetDir: '/mock-home/.agents/skills/brain',
                bundledHash: 'abc123abc123abc123',
                installedHash: 'abc123abc123abc123',
                installState: 'current',
              },
              {
                id: 'brain-backfill',
                installTargetDir: '/mock-home/.agents/skills/brain-backfill',
                bundledHash: 'def456def456def456',
                installedHash: null,
                installState: 'missing',
              },
            ],
          }
        }
        return undefined
      },
    })

    renderWithProviders(<SettingsSurface section="cli-agents" />)

    expect(await screen.findByText('Agent skills are not installed')).toBeDefined()
    expect(screen.getByRole('button', { name: 'Install skills' })).toBeDefined()
    expect(screen.getByRole('button', { name: 'Remove skills' })).toBeDefined()
  })

  it('shows agent skill conflicts without offering destructive install', async () => {
    installFakeBridge({
      respond: (command) => {
        if (command === 'skill_status') {
          return {
            supported: true,
            installTargetDir: '/mock-home/.agents/skills',
            installState: 'conflict',
            skills: [
              {
                id: 'brain',
                installTargetDir: '/mock-home/.agents/skills/brain',
                bundledHash: 'abc123abc123abc123',
                installedHash: null,
                installState: 'conflict',
              },
              {
                id: 'brain-backfill',
                installTargetDir: '/mock-home/.agents/skills/brain-backfill',
                bundledHash: 'def456def456def456',
                installedHash: null,
                installState: 'missing',
              },
            ],
          }
        }
        return undefined
      },
    })

    renderWithProviders(<SettingsSurface section="cli-agents" />)

    expect(await screen.findByText('Agent skills have a conflict')).toBeDefined()
    expect(screen.getByText(/Another skill already exists/)).toBeDefined()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Install skills' }).disabled).toBe(
      true,
    )
  })

  it('offers removal when a managed skill exists beside a conflicting sibling', async () => {
    installFakeBridge({
      respond: (command) => {
        if (command === 'skill_status') {
          return {
            supported: true,
            installTargetDir: '/mock-home/.agents/skills',
            installState: 'conflict',
            skills: [
              {
                id: 'brain',
                installTargetDir: '/mock-home/.agents/skills/brain',
                bundledHash: 'abc123abc123abc123',
                installedHash: 'abc123abc123abc123',
                installState: 'current',
              },
              {
                id: 'brain-backfill',
                installTargetDir: '/mock-home/.agents/skills/brain-backfill',
                bundledHash: 'def456def456def456',
                installedHash: null,
                installState: 'conflict',
              },
            ],
          }
        }
        return undefined
      },
    })

    renderWithProviders(<SettingsSurface section="cli-agents" />)

    expect(await screen.findByText('Agent skills have a conflict')).toBeDefined()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Install skills' }).disabled).toBe(
      true,
    )
    expect(screen.getByRole('button', { name: 'Remove skills' })).toBeDefined()
  })

  it('removes a current managed agent skill', async () => {
    const commands: string[] = []
    installFakeBridge({
      respond: (command) => {
        commands.push(command)
        if (command === 'skill_status') {
          return {
            supported: true,
            installTargetDir: '/mock-home/.agents/skills',
            installState: 'current',
            skills: [
              {
                id: 'brain',
                installTargetDir: '/mock-home/.agents/skills/brain',
                bundledHash: 'abc123abc123abc123',
                installedHash: 'abc123abc123abc123',
                installState: 'current',
              },
              {
                id: 'brain-backfill',
                installTargetDir: '/mock-home/.agents/skills/brain-backfill',
                bundledHash: 'def456def456def456',
                installedHash: 'def456def456def456',
                installState: 'current',
              },
            ],
          }
        }
        return undefined
      },
    })

    renderWithProviders(<SettingsSurface section="cli-agents" />)

    expect(await screen.findByText('Agent skills are installed')).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: 'Remove skills' }))

    await waitFor(() => expect(screen.getByText('Agent skills are not installed')).toBeDefined())
    expect(commands).toContain('skill_uninstall')
  })

  it('shows the ~330 MB download note before semantic search is enabled', async () => {
    installFakeBridge({
      respond: (command) => {
        if (command === 'embed_status') return { status: 'uninitialized' }
        return undefined
      },
      query: () => [],
    })

    renderWithProviders(<SettingsSurface section="search" />)

    expect(await screen.findByRole('button', { name: 'Enable semantic search' })).toBeDefined()
    expect(screen.getByText(/downloads the model \(~330 MB\) once/)).toBeDefined()
  })

  it('shows an unsupported notice and hides controls on unsupported devices', async () => {
    installFakeBridge({
      respond: (command) => {
        if (command === 'embed_status') return { status: 'unsupported' }
        return undefined
      },
      query: (sql, params) => {
        if (sql.includes('settings') && params[0] === 'embeddings.enabled') {
          return [{ valueJson: 'true' }]
        }
        return []
      },
    })

    renderWithProviders(<SettingsSurface section="search" />)

    expect(await screen.findByText('Semantic search is not supported on this device.')).toBeDefined()
    expect(screen.queryByRole('button', { name: 'Enable semantic search' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Update index' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Rebuild index' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Disable' })).toBeNull()
  })

  it('shows byte-level semantic model download progress', async () => {
    installFakeBridge({
      respond: (command) => {
        if (command === 'embed_status') {
          return { status: 'loading', progress: { downloaded: 165_000_000, total: 330_000_000 } }
        }
        return undefined
      },
      query: (sql, params) => {
        if (sql.includes('settings')) {
          const key = params[0]
          if (key === 'embeddings.enabled') return [{ valueJson: 'true' }]
          return []
        }
        if (sql.includes('chunk_embeddings')) return [{ count: 0 }]
        if (/count/i.test(sql)) return [{ count: 3 }]
        return []
      },
    })

    renderWithProviders(<SettingsSurface section="search" />)

    const bar = await screen.findByRole('progressbar', {
      name: 'Semantic search model download',
    })
    expect(bar.getAttribute('aria-valuenow')).toBe('50')
    expect(bar.getAttribute('aria-valuetext')).toBe('Downloading model, 50%, 165 MB of 330 MB')
    expect(screen.getByText('Downloading model')).toBeDefined()
    expect(screen.getByText('50%')).toBeDefined()
    expect(screen.getByText('165 MB of 330 MB')).toBeDefined()
  })

  it('shows an indeterminate semantic model preparation state before byte counts arrive', async () => {
    installFakeBridge({
      respond: (command) => {
        if (command === 'embed_status') {
          return { status: 'loading' }
        }
        return undefined
      },
      query: (sql, params) => {
        if (sql.includes('settings')) {
          const key = params[0]
          if (key === 'embeddings.enabled') return [{ valueJson: 'true' }]
          return []
        }
        if (sql.includes('chunk_embeddings')) return [{ count: 0 }]
        if (/count/i.test(sql)) return [{ count: 3 }]
        return []
      },
    })

    renderWithProviders(<SettingsSurface section="search" />)

    const bar = await screen.findByRole('progressbar', {
      name: 'Semantic search model download',
    })
    expect(bar.getAttribute('aria-valuenow')).toBeNull()
    expect(bar.getAttribute('aria-valuetext')).toBe('Preparing download')
    expect(screen.getByText('Preparing download...')).toBeDefined()
    expect(screen.getByText('Waiting for model download details')).toBeDefined()
  })

  it('shows semantic model loading after the download completes', async () => {
    installFakeBridge({
      respond: (command) => {
        if (command === 'embed_status') {
          return { status: 'loading', progress: { downloaded: 330_000_000, total: 330_000_000 } }
        }
        return undefined
      },
      query: (sql, params) => {
        if (sql.includes('settings')) {
          const key = params[0]
          if (key === 'embeddings.enabled') return [{ valueJson: 'true' }]
          return []
        }
        if (sql.includes('chunk_embeddings')) return [{ count: 0 }]
        if (/count/i.test(sql)) return [{ count: 3 }]
        return []
      },
    })

    renderWithProviders(<SettingsSurface section="search" />)

    const bar = await screen.findByRole('progressbar', {
      name: 'Semantic search model download',
    })
    expect(bar.getAttribute('aria-valuenow')).toBe('100')
    expect(bar.getAttribute('aria-valuetext')).toBe('Loading model, 100%, 330 MB downloaded')
    expect(screen.getByText('Loading model...')).toBeDefined()
    expect(screen.getByText('100%')).toBeDefined()
    expect(screen.getByText('330 MB downloaded')).toBeDefined()
  })

  it('does not show loading-model state before the final model bytes arrive', async () => {
    installFakeBridge({
      respond: (command) => {
        if (command === 'embed_status') {
          return { status: 'loading', progress: { downloaded: 329_000_000, total: 330_000_000 } }
        }
        return undefined
      },
      query: (sql, params) => {
        if (sql.includes('settings')) {
          const key = params[0]
          if (key === 'embeddings.enabled') return [{ valueJson: 'true' }]
          return []
        }
        if (sql.includes('chunk_embeddings')) return [{ count: 0 }]
        if (/count/i.test(sql)) return [{ count: 3 }]
        return []
      },
    })

    renderWithProviders(<SettingsSurface section="search" />)

    const bar = await screen.findByRole('progressbar', {
      name: 'Semantic search model download',
    })
    expect(bar.getAttribute('aria-valuenow')).toBe('99')
    expect(screen.getByText('Downloading model')).toBeDefined()
    expect(screen.queryByText('Loading model...')).toBeNull()
  })

  it('offers a retry action when the semantic model fails to load', async () => {
    const commands: string[] = []
    installFakeBridge({
      respond: (command) => {
        commands.push(command)
        if (command === 'embed_status') {
          return { status: 'failed', message: 'download failed' }
        }
        if (command === 'embed_ensure') {
          return { status: 'ready', model: EMBEDDING_MODEL_ID }
        }
        return undefined
      },
      query: (sql, params) => {
        if (sql.includes('settings')) {
          const key = params[0]
          if (key === 'embeddings.enabled') return [{ valueJson: 'true' }]
          return []
        }
        if (sql.includes('chunk_embeddings')) return [{ count: 0 }]
        if (/count/i.test(sql)) return [{ count: 3 }]
        return []
      },
    })

    renderWithProviders(<SettingsSurface section="search" />)

    expect(await screen.findByText(/Couldn’t load the embedding model/)).toBeDefined()
    const ensureCountBefore = commands.filter((command) => command === 'embed_ensure').length

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))

    await waitFor(() =>
      expect(commands.filter((command) => command === 'embed_ensure')).toHaveLength(
        ensureCountBefore + 1,
      ),
    )
  })

  it('displays exact embedding coverage, pending count, and allows manual backfill on the same day', async () => {
    const commands: string[] = []
    const today = new Date()
    const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
    installFakeBridge({
      respond: (command) => {
        commands.push(command)
        if (command === 'embed_status' || command === 'embed_ensure') {
          return { status: 'ready', model: EMBEDDING_MODEL_ID }
        }
        return undefined
      },
      query: (sql, params) => {
        if (sql.includes('settings')) {
          const key = params[0]
          if (key === 'embeddings.enabled') return [{ valueJson: 'true' }]
          if (key === 'embeddings.lastBackfillAttemptDay') {
            return [{ valueJson: JSON.stringify(todayKey) }]
          }
          return []
        }
        if (/select count\(\*\)/i.test(sql) && sql.includes('from "chunk_embeddings" as "ce"')) {
          return [{ count: 0 }]
        }
        if (/select count\(\*\)/i.test(sql) && sql.includes('from "content_chunks" as "cc"')) {
          return [{ count: 25 }]
        }
        if (/select count\(\*\)/i.test(sql)) {
          return [{ count: 100 }]
        }
        return []
      },
    })

    renderWithProviders(<SettingsSurface section="search" />)

    expect(await screen.findByText('75 / 100 chunks embedded (75%)')).toBeDefined()
    expect(screen.getByText('25 to embed')).toBeDefined()
    expect(screen.getByText('today')).toBeDefined()

    const bar = screen.getByRole('progressbar', { name: 'Semantic index coverage' })
    expect(bar.getAttribute('aria-valuenow')).toBe('75')

    const ensureCountBefore = commands.filter((command) => command === 'embed_ensure').length
    fireEvent.click(screen.getByRole('button', { name: 'Update index' }))

    await waitFor(() =>
      expect(commands.filter((command) => command === 'embed_ensure')).toHaveLength(
        ensureCountBefore + 1,
      ),
    )
    expect(commands).not.toContain('embed_clear')
  })

  it('shows keyword search without an indexing warning when semantic search is off', async () => {
    installFakeBridge()
    renderWithProviders(<SettingsSurface section="sync" />)
    expect(await screen.findByText('Keyword search is ready.')).toBeDefined()
    expect(screen.queryByText(/% indexed/)).toBeNull()
  })

  it('renders Sync & automation with source lanes, Fresh/Stale pills, and local agent OS readiness', async () => {
    const now = Date.now()
    const recentIso = new Date(now - 2 * 60 * 60 * 1000).toISOString()
    const staleIso = new Date(now - 5 * 24 * 60 * 60 * 1000).toISOString()

    installFakeBridge({
      respond: (command) => {
        if (command === 'cli_status') {
          return {
            supported: true,
            bundledPath: '/Applications/Local Brain.app/Contents/MacOS/brain',
            bundledVersion: 'brain 0.1.0',
            installTargetPath: '/mock-home/.local/bin/brain',
            installTargetDir: '/mock-home/.local/bin',
            targetDirOnPath: true,
            installedPath: '/Applications/Local Brain.app/Contents/MacOS/brain',
            installedVersion: 'brain 0.1.0',
            installState: 'current',
          }
        }
        return undefined
      },
      query: (sql, params) => {
        if (sql.includes('settings') && params[0] === 'embeddings.enabled') return [{ valueJson: 'true' }]
        if (sql.includes('from "sources"')) {
          return [
            { id: 's-gmail', slug: 'gmail_gws', name: 'Gmail' },
            { id: 's-cal', slug: 'google_calendar', name: 'Calendar' },
            { id: 's-wa', slug: 'whatsapp', name: 'WhatsApp' },
          ]
        }
        if (sql.includes('from "external_identities"') && sql.includes('inner join "interactions"')) {
          return [
            { source_id: 's-gmail', count: 120, latest_at: recentIso },
            { source_id: 's-cal', count: 45, latest_at: recentIso },
            { source_id: 's-wa', count: 310, latest_at: staleIso },
          ]
        }
        if (sql.includes('from "content_chunks" as "cc"') && sql.includes('inner join "chunk_embeddings"')) {
          return [{ count: 96 }]
        }
        if (sql.includes('from "content_chunks"')) {
          return [{ count: 100 }]
        }
        if (sql.includes('from "tasks"')) {
          return [{ count: 4 }]
        }
        if (sql.includes('from "ai_notes"')) {
          return [{ latest_brief_at: recentIso }]
        }
        return []
      },
    })

    renderWithProviders(<SettingsSurface section="sync" />)

    expect(screen.getByRole('button', { name: 'Sync & automation' })).toBeDefined()
    expect(screen.getByRole('heading', { name: 'Sync & automation' })).toBeDefined()

    const sourceList = await screen.findByRole('list', { name: 'Synced source lanes' })
    expect(within(sourceList).getByText('WhatsApp')).toBeDefined()
    expect(within(sourceList).getByText('Gmail')).toBeDefined()
    expect(within(sourceList).getByText('Calendar')).toBeDefined()
    expect(screen.getByText('Stale')).toBeDefined()
    expect(screen.getAllByText('Fresh').length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText('96% indexed')).toBeDefined()
    expect(screen.getByText('96 / 100 chunks')).toBeDefined()
    expect(screen.getByText(/5d behind/)).toBeDefined()
    expect(screen.getByText(/4 stale open tasks/)).toBeDefined()
    expect(screen.getByRole('button', { name: 'Setup guide' })).toBeDefined()
    expect(screen.getByRole('button', { name: 'Set up sync…' })).toBeDefined()
  })

  it('offers Configure sync action in Sync & automation when no source lanes exist', async () => {
    renderWithProviders(<SettingsSurface section="sync" />)

    expect(await screen.findByRole('button', { name: 'Configure sync' })).toBeDefined()
    expect(screen.getByRole('button', { name: 'Setup guide' })).toBeDefined()
    expect(screen.getByRole('button', { name: 'Set up sync…' })).toBeDefined()
  })

  it('shows Apple Calendar live lane when live calendar is enabled', async () => {
    const recentIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()

    installFakeBridge({
      query: (sql) => {
        if (sql.includes('from "sources"')) {
          return [{ id: 's-gmail', slug: 'gmail_gws', name: 'Gmail (gws)' }]
        }
        if (sql.includes('from "external_identities"') && sql.includes('inner join "interactions"')) {
          return [{ source_id: 's-gmail', count: 120, latest_at: recentIso }]
        }
        if (sql.includes('from "settings"')) {
          return [{ value_json: JSON.stringify({ enabled: true, selectedCalendarIds: ['cal-1'] }) }]
        }
        if (sql.includes('from "content_chunks" as "cc"') && sql.includes('inner join "chunk_embeddings"')) {
          return [{ count: 100 }]
        }
        if (sql.includes('from "content_chunks"')) {
          return [{ count: 100 }]
        }
        if (sql.includes('from "tasks"')) {
          return [{ count: 0 }]
        }
        if (sql.includes('from "ai_notes"')) {
          return [{ latest_brief_at: recentIso }]
        }
        return []
      },
    })

    renderWithProviders(<SettingsSurface section="sync" />)

    const sourceList = await screen.findByRole('list', { name: 'Synced source lanes' })
    expect(within(sourceList).getByText('Apple Calendar')).toBeDefined()
    expect(within(sourceList).getByText('Read live via macOS EventKit')).toBeDefined()
    expect(within(sourceList).queryByText('Stale')).toBeNull()
  })

  it('merges SQLite apple_calendar archived counts into the single live Apple Calendar lane', async () => {
    const recentIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()

    installFakeBridge({
      query: (sql) => {
        if (sql.includes('from "sources"')) {
          return [
            { id: 's-gmail', slug: 'gmail_gws', name: 'Gmail (gws)' },
            { id: 's-acal', slug: 'apple_calendar', name: 'Apple Calendar' },
          ]
        }
        if (sql.includes('from "external_identities"') && sql.includes('inner join "interactions"')) {
          return [
            { source_id: 's-gmail', count: 120, latest_at: recentIso },
            { source_id: 's-acal', count: 14, latest_at: recentIso },
          ]
        }
        if (sql.includes('from "settings"')) {
          return [
            {
              value_json: JSON.stringify({
                enabled: true,
                selectedCalendarIds: ['cal-1'],
                archivePastEvents: true,
              }),
            },
          ]
        }
        if (sql.includes('from "content_chunks" as "cc"') && sql.includes('inner join "chunk_embeddings"')) {
          return [{ count: 100 }]
        }
        if (sql.includes('from "content_chunks"')) {
          return [{ count: 100 }]
        }
        if (sql.includes('from "tasks"')) {
          return [{ count: 0 }]
        }
        if (sql.includes('from "ai_notes"')) {
          return [{ latest_brief_at: recentIso }]
        }
        return []
      },
    })

    renderWithProviders(<SettingsSurface section="sync" />)

    const sourceList = await screen.findByRole('list', { name: 'Synced source lanes' })
    expect(within(sourceList).getAllByText('Apple Calendar')).toHaveLength(1)
    expect(
      within(sourceList).getByText('Read live via macOS EventKit · 14 past events archived'),
    ).toBeDefined()
    expect(screen.getByText('2 sources')).toBeDefined()
  })

  it('uses singular archived event copy on the live Apple Calendar lane when 1 event is archived', async () => {
    const recentIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()

    installFakeBridge({
      query: (sql) => {
        if (sql.includes('from "sources"')) {
          return [{ id: 's-acal', slug: 'apple_calendar', name: 'Apple Calendar' }]
        }
        if (sql.includes('from "external_identities"') && sql.includes('inner join "interactions"')) {
          return [{ source_id: 's-acal', count: 1, latest_at: recentIso }]
        }
        if (sql.includes('from "settings"')) {
          return [
            {
              value_json: JSON.stringify({
                enabled: true,
                selectedCalendarIds: ['cal-1'],
                archivePastEvents: true,
              }),
            },
          ]
        }
        if (sql.includes('from "content_chunks" as "cc"') && sql.includes('inner join "chunk_embeddings"')) {
          return [{ count: 10 }]
        }
        if (sql.includes('from "content_chunks"')) {
          return [{ count: 10 }]
        }
        if (sql.includes('from "tasks"')) {
          return [{ count: 0 }]
        }
        return []
      },
    })

    renderWithProviders(<SettingsSurface section="sync" />)

    const sourceList = await screen.findByRole('list', { name: 'Synced source lanes' })
    expect(within(sourceList).getAllByText('Apple Calendar')).toHaveLength(1)
    expect(
      within(sourceList).getByText('Read live via macOS EventKit · 1 past event archived'),
    ).toBeDefined()
    expect(screen.getByText('1 source')).toBeDefined()
  })

  it('renders SQLite apple_calendar as an idle non-recurring source when live calendar is disabled', async () => {
    const recentIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()

    installFakeBridge({
      query: (sql) => {
        if (sql.includes('from "sources"')) {
          return [{ id: 's-acal', slug: 'apple_calendar', name: 'Apple Calendar' }]
        }
        if (sql.includes('from "external_identities"') && sql.includes('inner join "interactions"')) {
          return [{ source_id: 's-acal', count: 14, latest_at: recentIso }]
        }
        if (sql.includes('from "settings"')) {
          return [
            {
              value_json: JSON.stringify({
                enabled: false,
                selectedCalendarIds: ['cal-1'],
                archivePastEvents: true,
              }),
            },
          ]
        }
        if (sql.includes('from "content_chunks" as "cc"') && sql.includes('inner join "chunk_embeddings"')) {
          return [{ count: 10 }]
        }
        if (sql.includes('from "content_chunks"')) {
          return [{ count: 10 }]
        }
        if (sql.includes('from "tasks"')) {
          return [{ count: 0 }]
        }
        return []
      },
    })

    renderWithProviders(<SettingsSurface section="sync" />)

    const sourceList = await screen.findByRole('list', { name: 'Synced source lanes' })
    expect(within(sourceList).getAllByText('Apple Calendar')).toHaveLength(1)
    expect(within(sourceList).getByText('Idle')).toBeDefined()
    expect(within(sourceList).getByText('14 items · One-off / manual source')).toBeDefined()
    expect(within(sourceList).queryByText('Live')).toBeNull()
  })

  it('renders the Calendar section in the navigator and settings column', async () => {
    installFakeBridge({
      respond: (command) => {
        if (command === 'calendar_authorization_status') return 'notDetermined'
        return undefined
      },
    })

    renderWithProviders(<SettingsSurface section="calendar" />)

    expect(screen.getByRole('button', { name: 'Calendar' })).toBeDefined()
    expect(screen.getByRole('heading', { name: 'Calendar' })).toBeDefined()
    expect(await screen.findByText('Apple Calendar')).toBeDefined()
    expect(await screen.findByRole('button', { name: 'Connect Apple Calendar' })).toBeDefined()
  })

  it('lets the user toggle theme and window translucency in Appearance settings', () => {
    localStorage.clear()
    delete document.documentElement.dataset['translucent']

    renderWithProviders(<SettingsSurface section="appearance" />)

    expect(screen.getByText('Theme')).toBeDefined()
    expect(screen.getByText('Window appearance')).toBeDefined()

    const translucentRadio = screen.getByRole<HTMLInputElement>('radio', { name: /Translucent/ })
    const solidRadio = screen.getByRole<HTMLInputElement>('radio', { name: /Solid/ })

    expect(solidRadio.checked).toBe(true)
    expect(translucentRadio.checked).toBe(false)
    expect(document.documentElement.dataset['translucent']).toBe('false')

    fireEvent.click(translucentRadio)

    expect(translucentRadio.checked).toBe(true)
    expect(solidRadio.checked).toBe(false)
    expect(document.documentElement.dataset['translucent']).toBe('true')
    expect(localStorage.getItem('appearance.translucent')).toBe('true')

    fireEvent.click(solidRadio)

    expect(solidRadio.checked).toBe(true)
    expect(document.documentElement.dataset['translucent']).toBe('false')
    expect(localStorage.getItem('appearance.translucent')).toBe('false')
  })

  it('lets the user toggle completion sound in Appearance settings and previews when enabled', () => {
    localStorage.clear()

    let previewOscillators = 0
    class MockAudioParam {
      value = 0
      setValueAtTime(): this {
        return this
      }
      linearRampToValueAtTime(): this {
        return this
      }
      exponentialRampToValueAtTime(): this {
        return this
      }
    }
    class MockAudioNode {
      connect(): this {
        return this
      }
      disconnect(): void {}
    }
    class MockAudioContext {
      state: AudioContextState = 'running'
      currentTime = 0
      sampleRate = 48000
      destination = new MockAudioNode()
      createGain(): MockAudioNode & { gain: MockAudioParam } {
        return Object.assign(new MockAudioNode(), { gain: new MockAudioParam() })
      }
      createBiquadFilter(): MockAudioNode & {
        type: BiquadFilterType
        frequency: MockAudioParam
        Q: MockAudioParam
      } {
        return Object.assign(new MockAudioNode(), {
          type: 'lowpass' as BiquadFilterType,
          frequency: new MockAudioParam(),
          Q: new MockAudioParam(),
        })
      }
      createDynamicsCompressor(): MockAudioNode & {
        threshold: MockAudioParam
        knee: MockAudioParam
        ratio: MockAudioParam
        attack: MockAudioParam
        release: MockAudioParam
      } {
        return Object.assign(new MockAudioNode(), {
          threshold: new MockAudioParam(),
          knee: new MockAudioParam(),
          ratio: new MockAudioParam(),
          attack: new MockAudioParam(),
          release: new MockAudioParam(),
        })
      }
      createOscillator(): MockAudioNode & {
        type: OscillatorType
        frequency: MockAudioParam
        onended: (() => void) | null
        start: () => void
        stop: () => void
      } {
        previewOscillators += 1
        return Object.assign(new MockAudioNode(), {
          type: 'sine' as OscillatorType,
          frequency: new MockAudioParam(),
          onended: null,
          start: () => {},
          stop: () => {},
        })
      }
      createBuffer(_channels: number, length: number): { getChannelData: () => Float32Array } {
        return { getChannelData: () => new Float32Array(length) }
      }
      createBufferSource(): MockAudioNode & {
        buffer: unknown
        start: () => void
        stop: () => void
      } {
        return Object.assign(new MockAudioNode(), {
          buffer: null,
          start: () => {},
          stop: () => {},
        })
      }
      resume(): Promise<void> {
        return Promise.resolve()
      }
      close(): Promise<void> {
        return Promise.resolve()
      }
    }

    const globalAudio = globalThis as { AudioContext?: unknown }
    const previousAudioContext = globalAudio.AudioContext
    globalAudio.AudioContext = MockAudioContext

    try {
      renderWithProviders(<SettingsSurface section="appearance" />)

      expect(screen.getByText('Completion sound')).toBeDefined()

      const onRadio = screen.getByRole<HTMLInputElement>('radio', { name: /^On\b/ })
      const offRadio = screen.getByRole<HTMLInputElement>('radio', { name: /^Off\b/ })

      expect(onRadio.checked).toBe(true)
      expect(offRadio.checked).toBe(false)

      fireEvent.click(offRadio)

      expect(offRadio.checked).toBe(true)
      expect(onRadio.checked).toBe(false)
      expect(localStorage.getItem('appearance.completionSound')).toBe('false')
      expect(previewOscillators).toBe(0)

      fireEvent.click(onRadio)

      expect(onRadio.checked).toBe(true)
      expect(offRadio.checked).toBe(false)
      expect(localStorage.getItem('appearance.completionSound')).toBe('true')
      expect(previewOscillators).toBeGreaterThan(0)
    } finally {
      if (previousAudioContext === undefined) {
        delete globalAudio.AudioContext
      } else {
        globalAudio.AudioContext = previousAudioContext
      }
    }
  })
})
