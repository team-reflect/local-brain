import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MODEL_SETTINGS,
  type ModelSettings,
  type ModelSettingsPatch,
} from '../domains/settings/model'
import type { CliAgentStatus, CliAiDetection } from '../ipc/cli-ai'
import {
  AI_PROVIDERS,
  DEFAULT_CONTEXT_WINDOW,
  aiModelLabel,
  aiProvider,
  modelContextWindow,
  resolveActiveCliProvider,
} from './provider-catalog'

function makeStatus(
  id: 'claude' | 'codex',
  overrides: Partial<CliAgentStatus> = {},
): CliAgentStatus {
  return {
    id,
    installed: false,
    authenticated: false,
    available: false,
    binaryPath: null,
    version: null,
    authSummary: null,
    detail: null,
    ...overrides,
  }
}

function makeDetection(
  claude: Partial<CliAgentStatus> = {},
  codex: Partial<CliAgentStatus> = {},
): CliAiDetection {
  return {
    claude: makeStatus('claude', claude),
    codex: makeStatus('codex', codex),
  }
}

function makeSettings(overrides: ModelSettingsPatch = {}): ModelSettings {
  return {
    preferredProvider: overrides.preferredProvider ?? DEFAULT_MODEL_SETTINGS.preferredProvider,
    models: { ...DEFAULT_MODEL_SETTINGS.models, ...overrides.models },
    binaryPaths: { ...DEFAULT_MODEL_SETTINGS.binaryPaths, ...overrides.binaryPaths },
  }
}

describe('AI CLI provider catalog', () => {
  it('exposes Claude CLI and Codex CLI metadata and curated models', () => {
    expect(AI_PROVIDERS.map((provider) => provider.id)).toEqual(['claude', 'codex'])
    expect(aiProvider('claude')).toMatchObject({
      label: 'Claude CLI',
      command: 'claude',
      loginCommand: 'claude auth login',
      defaultContextWindow: 200_000,
    })
    expect(aiProvider('codex')).toMatchObject({
      label: 'Codex CLI',
      command: 'codex',
      loginCommand: 'codex login',
      defaultContextWindow: 400_000,
    })
  })

  it('formats model labels and returns CLI default when unset', () => {
    expect(aiModelLabel('claude', null)).toBe('CLI default')
    expect(aiModelLabel('claude', undefined)).toBe('CLI default')
    expect(aiModelLabel('claude', '   ')).toBe('CLI default')
    expect(aiModelLabel('claude', 'sonnet')).toBe('Sonnet')
    expect(aiModelLabel('codex', 'gpt-5.4-mini')).toBe('GPT-5.4 mini')
    expect(aiModelLabel('codex', 'custom-model')).toBe('custom-model')
  })

  it('resolves model context windows using defaultContextWindow when unset', () => {
    expect(modelContextWindow('claude', null)).toBe(200_000)
    expect(modelContextWindow('codex', undefined)).toBe(400_000)
    expect(modelContextWindow('claude', 'opus')).toBe(1_000_000)
    expect(modelContextWindow('claude', 'haiku')).toBe(200_000)
    expect(modelContextWindow('codex', 'gpt-5.4')).toBe(1_000_000)
    expect(modelContextWindow('codex', 'o3')).toBe(200_000)
    expect(modelContextWindow('codex', 'unknown-custom')).toBe(DEFAULT_CONTEXT_WINDOW)
  })
})

describe('resolveActiveCliProvider', () => {
  const bothAvailable = makeDetection(
    {
      installed: true,
      authenticated: true,
      available: true,
      binaryPath: '/opt/homebrew/bin/claude',
    },
    {
      installed: true,
      authenticated: true,
      available: true,
      binaryPath: '/opt/homebrew/bin/codex',
    },
  )

  it('prefers claude under auto when both CLIs are available', () => {
    const resolved = resolveActiveCliProvider(
      makeSettings({ preferredProvider: 'auto', models: { claude: 'sonnet', codex: 'gpt-5.4' } }),
      bothAvailable,
    )

    expect(resolved).toEqual({
      ok: true,
      provider: 'claude',
      model: 'sonnet',
      binaryPath: '/opt/homebrew/bin/claude',
      label: 'claude/sonnet',
    })
  })

  it('prefers codex when preferredProvider is codex and both are available', () => {
    const resolved = resolveActiveCliProvider(
      makeSettings({ preferredProvider: 'codex' }),
      bothAvailable,
    )

    expect(resolved).toEqual({
      ok: true,
      provider: 'codex',
      model: null,
      binaryPath: '/opt/homebrew/bin/codex',
      label: 'codex/default',
    })
  })

  it('falls back to codex when claude is preferred or auto but unavailable', () => {
    const onlyCodex = makeDetection(
      { installed: true, authenticated: false, available: false },
      { installed: true, authenticated: true, available: true, binaryPath: '/usr/local/bin/codex' },
    )

    expect(
      resolveActiveCliProvider(
        makeSettings({ preferredProvider: 'claude', models: { codex: 'gpt-5.4-mini' } }),
        onlyCodex,
      ),
    ).toEqual({
      ok: true,
      provider: 'codex',
      model: 'gpt-5.4-mini',
      binaryPath: '/usr/local/bin/codex',
      label: 'codex/gpt-5.4-mini',
    })
  })

  it('falls back to claude when codex is preferred but unavailable', () => {
    const onlyClaude = makeDetection(
      { installed: true, authenticated: true, available: true, binaryPath: null },
      { installed: false, authenticated: false, available: false },
    )

    expect(
      resolveActiveCliProvider(
        makeSettings({
          preferredProvider: 'codex',
          binaryPaths: { claude: '/custom/bin/claude' },
        }),
        onlyClaude,
      ),
    ).toEqual({
      ok: true,
      provider: 'claude',
      model: null,
      binaryPath: '/custom/bin/claude',
      label: 'claude/default',
    })
  })

  it('respects explicit overrides, distinguishing undefined model from explicit null', () => {
    const settings = makeSettings({
      preferredProvider: 'claude',
      models: { claude: 'sonnet', codex: 'gpt-5.4' },
    })

    expect(resolveActiveCliProvider(settings, bothAvailable, { provider: 'codex' })).toEqual({
      ok: true,
      provider: 'codex',
      model: 'gpt-5.4',
      binaryPath: '/opt/homebrew/bin/codex',
      label: 'codex/gpt-5.4',
    })

    expect(
      resolveActiveCliProvider(settings, bothAvailable, { provider: 'codex', model: null }),
    ).toEqual({
      ok: true,
      provider: 'codex',
      model: null,
      binaryPath: '/opt/homebrew/bin/codex',
      label: 'codex/default',
    })

    expect(
      resolveActiveCliProvider(settings, bothAvailable, { provider: 'codex', model: ' o3 ' }),
    ).toEqual({
      ok: true,
      provider: 'codex',
      model: 'o3',
      binaryPath: '/opt/homebrew/bin/codex',
      label: 'codex/o3',
    })
  })

  it('returns an actionable error when an overridden provider is unavailable', () => {
    const detection = makeDetection(
      {
        installed: true,
        authenticated: true,
        available: true,
        binaryPath: '/opt/homebrew/bin/claude',
      },
      {
        installed: true,
        authenticated: false,
        available: false,
        detail: 'Not signed in. Run `codex login` in your terminal.',
      },
    )

    expect(
      resolveActiveCliProvider(makeSettings(), detection, { provider: 'codex' }),
    ).toEqual({
      ok: false,
      reason: 'Not signed in. Run `codex login` in your terminal.',
    })
  })

  it('reports clear guidance when one CLI is installed but not signed in', () => {
    const detection = makeDetection(
      { installed: true, authenticated: false, available: false },
      { installed: false, authenticated: false, available: false },
    )

    const result = resolveActiveCliProvider(makeSettings(), detection)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toContain('claude auth login')
      expect(result.reason).toContain('Settings → AI')
    }
  })

  it('reports clear guidance when both CLIs are installed but neither is signed in', () => {
    const detection = makeDetection(
      { installed: true, authenticated: false, available: false },
      { installed: true, authenticated: false, available: false },
    )

    const result = resolveActiveCliProvider(makeSettings(), detection)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toContain('claude auth login')
      expect(result.reason).toContain('codex login')
    }
  })

  it('reports clear guidance when neither CLI is installed', () => {
    const result = resolveActiveCliProvider(makeSettings(), makeDetection())
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toContain('Claude CLI')
      expect(result.reason).toContain('Codex CLI')
      expect(result.reason).toContain('Settings → AI')
    }
  })
})
