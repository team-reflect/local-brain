// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { setModelProvider } from '@local-brain/core'
import { SettingsSurface } from '.'
import { installFakeBridge, renderWithProviders } from '../../test/utils'

describe('SettingsSurface (Plan 08)', () => {
  beforeEach(() => {
    setModelProvider(null)
    installFakeBridge({ queryRows: [] })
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

  it('renders AI providers as a Reflect-style row card with an add dialog', async () => {
    renderWithProviders(<SettingsSurface section="ai-providers" />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add provider' })).toBeDefined())
    expect(screen.getByText(/No AI providers configured/)).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: 'Add provider' }))

    expect(await screen.findByRole('dialog', { name: 'Add AI provider' })).toBeDefined()
    expect(screen.getByText('Provider')).toBeDefined()
    expect(screen.getByText('Default model')).toBeDefined()
    expect(screen.getByText('API key')).toBeDefined()
  })

  it('selects Astra for an existing provider without replacing its key', async () => {
    const batches: Array<Array<{ params: unknown[] }>> = []
    const keychainWrites: string[] = []
    installFakeBridge({
      respond: (command, args) => {
        if (command === 'keychain_set' || command === 'keychain_delete') {
          keychainWrites.push(command)
        }
        if (command === 'db_batch') {
          const statements = args['statements'] as Array<{ params: unknown[] }>
          batches.push(statements)
          return statements.map(() => 1)
        }
        return undefined
      },
      query: (_sql, params) => {
        const key = params[0]
        if (key === 'model.aiProviders') {
          return [
            {
              valueJson: JSON.stringify([
                {
                  id: 'provider-1',
                  provider: 'openai',
                  model: 'gpt-5.4',
                  keyHint: '12345',
                },
                {
                  id: 'provider-2',
                  provider: 'openai',
                  model: 'gpt-5.5',
                  keyHint: '67890',
                },
              ]),
            },
          ]
        }
        if (key === 'model.defaultAiProviderId') {
          return [{ valueJson: JSON.stringify('provider-1') }]
        }
        return []
      },
    })

    renderWithProviders(<SettingsSurface section="ai-providers" />)

    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Edit model for OpenAI — GPT-5.4, API key ending 12345',
      }),
    )

    expect(await screen.findByRole('dialog', { name: 'Edit OpenAI' })).toBeDefined()
    const model = screen.getByLabelText('Default model')
    expect(model.getAttribute('value')).toBe('gpt-5.4')

    expect(screen.getByText('GPT-6 Astra').getAttribute('value')).toBe('gpt-6-astra')
    fireEvent.change(model, { target: { value: 'gpt-6-astra' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save model' }))

    await waitFor(() => expect(batches).toHaveLength(1))
    const providerStatement = batches[0]?.find((statement) =>
      statement.params.includes('model.aiProviders'),
    )
    expect(providerStatement?.params).toContain(
      JSON.stringify([
        {
          id: 'provider-1',
          provider: 'openai',
          model: 'gpt-6-astra',
          keyHint: '12345',
        },
        {
          id: 'provider-2',
          provider: 'openai',
          model: 'gpt-5.5',
          keyHint: '67890',
        },
      ]),
    )
    const defaultStatement = batches[0]?.find((statement) =>
      statement.params.includes('model.defaultAiProviderId'),
    )
    expect(defaultStatement?.params).toContain(JSON.stringify('provider-1'))
    expect(keychainWrites).toEqual([])
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Edit OpenAI' })).toBeNull(),
    )
  })

  it('shows manual semantic backfill as the primary action and keeps rebuild available', async () => {
    const commands: string[] = []
    installFakeBridge({
      respond: (command) => {
        commands.push(command)
        if (command === 'embed_status') {
          return { status: 'ready', model: 'all-MiniLM-L6-v2' }
        }
        if (command === 'embed_ensure') {
          return { status: 'ready', model: 'all-MiniLM-L6-v2' }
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

  it('shows orphaned vectors as semantic index maintenance', async () => {
    installFakeBridge({
      respond: (command) => {
        if (command === 'embed_status') {
          return { status: 'ready', model: 'all-MiniLM-L6-v2' }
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
            installTargetPath: '/Users/alex/.local/bin/brain',
            installTargetDir: '/Users/alex/.local/bin',
            targetDirOnPath: true,
            installedPath: '/Users/alex/Downloads/Local Brain.app/Contents/MacOS/brain',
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
            installTargetPath: '/Users/alex/.local/bin/brain',
            installTargetDir: '/Users/alex/.local/bin',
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
            installTargetPath: '/Users/alex/.local/bin/brain',
            installTargetDir: '/Users/alex/.local/bin',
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

    expect(await screen.findByText('/Users/alex/.local/bin is not on PATH')).toBeDefined()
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
    expect(screen.getByText('/Users/alex/.agents/skills/brain')).toBeDefined()
    expect(screen.getByText('/Users/alex/.agents/skills/brain-backfill')).toBeDefined()
    expect(screen.getByText('/Users/alex/.agents/skills/brain-task-review')).toBeDefined()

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
            installTargetDir: '/Users/alex/.agents/skills',
            installState: 'stale',
            skills: [
              {
                id: 'brain',
                installTargetDir: '/Users/alex/.agents/skills/brain',
                bundledHash: 'abc123abc123abc123',
                installedHash: 'old123old123',
                installState: 'stale',
              },
              {
                id: 'brain-backfill',
                installTargetDir: '/Users/alex/.agents/skills/brain-backfill',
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
            installTargetDir: '/Users/alex/.agents/skills',
            installState: 'missing',
            skills: [
              {
                id: 'brain',
                installTargetDir: '/Users/alex/.agents/skills/brain',
                bundledHash: 'abc123abc123abc123',
                installedHash: 'abc123abc123abc123',
                installState: 'current',
              },
              {
                id: 'brain-backfill',
                installTargetDir: '/Users/alex/.agents/skills/brain-backfill',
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
            installTargetDir: '/Users/alex/.agents/skills',
            installState: 'conflict',
            skills: [
              {
                id: 'brain',
                installTargetDir: '/Users/alex/.agents/skills/brain',
                bundledHash: 'abc123abc123abc123',
                installedHash: null,
                installState: 'conflict',
              },
              {
                id: 'brain-backfill',
                installTargetDir: '/Users/alex/.agents/skills/brain-backfill',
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
            installTargetDir: '/Users/alex/.agents/skills',
            installState: 'conflict',
            skills: [
              {
                id: 'brain',
                installTargetDir: '/Users/alex/.agents/skills/brain',
                bundledHash: 'abc123abc123abc123',
                installedHash: 'abc123abc123abc123',
                installState: 'current',
              },
              {
                id: 'brain-backfill',
                installTargetDir: '/Users/alex/.agents/skills/brain-backfill',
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
            installTargetDir: '/Users/alex/.agents/skills',
            installState: 'current',
            skills: [
              {
                id: 'brain',
                installTargetDir: '/Users/alex/.agents/skills/brain',
                bundledHash: 'abc123abc123abc123',
                installedHash: 'abc123abc123abc123',
                installState: 'current',
              },
              {
                id: 'brain-backfill',
                installTargetDir: '/Users/alex/.agents/skills/brain-backfill',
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

  it('shows byte-level semantic model download progress', async () => {
    installFakeBridge({
      respond: (command) => {
        if (command === 'embed_status') {
          return { status: 'loading', progress: { downloaded: 45_000_000, total: 90_000_000 } }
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
    expect(bar.getAttribute('aria-valuetext')).toBe('Downloading model, 50%, 45 MB of 90 MB')
    expect(screen.getByText('Downloading model')).toBeDefined()
    expect(screen.getByText('50%')).toBeDefined()
    expect(screen.getByText('45 MB of 90 MB')).toBeDefined()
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
          return { status: 'loading', progress: { downloaded: 90_000_000, total: 90_000_000 } }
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
    expect(bar.getAttribute('aria-valuetext')).toBe('Loading model, 100%, 90 MB downloaded')
    expect(screen.getByText('Loading model...')).toBeDefined()
    expect(screen.getByText('100%')).toBeDefined()
    expect(screen.getByText('90 MB downloaded')).toBeDefined()
  })

  it('does not show loading-model state before the final model bytes arrive', async () => {
    installFakeBridge({
      respond: (command) => {
        if (command === 'embed_status') {
          return { status: 'loading', progress: { downloaded: 89_600_000, total: 90_000_000 } }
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
          return { status: 'ready', model: 'all-MiniLM-L6-v2' }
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
          return { status: 'ready', model: 'all-MiniLM-L6-v2' }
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
            installTargetPath: '/Users/alex/.local/bin/brain',
            installTargetDir: '/Users/alex/.local/bin',
            targetDirOnPath: true,
            installedPath: '/Applications/Local Brain.app/Contents/MacOS/brain',
            installedVersion: 'brain 0.1.0',
            installState: 'current',
          }
        }
        return undefined
      },
      query: (sql) => {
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

    expect(await screen.findByText('WhatsApp')).toBeDefined()
    expect(screen.getByText('Gmail')).toBeDefined()
    expect(screen.getByText('Calendar')).toBeDefined()
    expect(screen.getByText('Stale')).toBeDefined()
    expect(screen.getAllByText('Fresh').length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText('96% indexed')).toBeDefined()
    expect(screen.getByText('96 / 100 chunks')).toBeDefined()
    expect(screen.getByText(/5d behind/)).toBeDefined()
    expect(screen.getByText(/4 stale open tasks/)).toBeDefined()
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
})
