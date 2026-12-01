import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  getModelProvider,
  setModelProvider,
  type CliAiDetection,
  type CliAiEvent,
  type CliAiStartRequest,
  type ModelSettings,
} from '@local-brain/core'
import { installModel, refreshModelProvider } from './install-model'
import { resolveLanguageModel } from './provider'

const coreMocks = vi.hoisted(() => ({
  getModelSettings: vi.fn<() => Promise<ModelSettings>>(),
  cliAiDetect: vi.fn<
    (options?: { claudePath?: string | null; codexPath?: string | null }) => Promise<CliAiDetection>
  >(),
  cliAiStart: vi.fn<(request: CliAiStartRequest) => Promise<void>>(),
  cliAiCancel: vi.fn<(runId: string) => Promise<void>>(),
  onCliAiEvent: vi.fn<(runId: string, handler: (event: CliAiEvent) => void) => Promise<() => void>>(),
  installExtractionPipeline: vi.fn(),
}))

vi.mock('@local-brain/core', async (importActual) => {
  const actual = await importActual<typeof import('@local-brain/core')>()
  return {
    ...actual,
    getModelSettings: coreMocks.getModelSettings,
    cliAiDetect: coreMocks.cliAiDetect,
    cliAiStart: coreMocks.cliAiStart,
    cliAiCancel: coreMocks.cliAiCancel,
    onCliAiEvent: coreMocks.onCliAiEvent,
    installExtractionPipeline: coreMocks.installExtractionPipeline,
  }
})

const readyDetection: CliAiDetection = {
  claude: {
    id: 'claude',
    installed: true,
    authenticated: true,
    available: true,
    binaryPath: '/opt/homebrew/bin/claude',
    version: '1.0.0',
    authSummary: 'Claude Max',
    detail: null,
  },
  codex: {
    id: 'codex',
    installed: true,
    authenticated: true,
    available: true,
    binaryPath: '/opt/homebrew/bin/codex',
    version: '0.20.0',
    authSummary: 'Logged in using ChatGPT',
    detail: null,
  },
}

const defaultSettings: ModelSettings = {
  preferredProvider: 'auto',
  models: { claude: null, codex: null },
  binaryPaths: { claude: null, codex: null },
}

describe('resolveLanguageModel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    coreMocks.getModelSettings.mockResolvedValue(defaultSettings)
    coreMocks.cliAiDetect.mockResolvedValue(readyDetection)
  })

  it('resolves the active auto-detected CLI with its default model', async () => {
    const { model, label } = await resolveLanguageModel()

    expect(label).toBe('claude/default')
    expect(model).toMatchObject({
      specificationVersion: 'v3',
      provider: 'claude',
      modelId: 'default',
    })
    expect(coreMocks.cliAiDetect).toHaveBeenCalledWith({
      claudePath: null,
      codexPath: null,
    })
  })

  it('passes custom binary paths from settings to cliAiDetect and honors preferredProvider', async () => {
    coreMocks.getModelSettings.mockResolvedValue({
      preferredProvider: 'codex',
      models: { claude: 'sonnet', codex: 'gpt-5.4' },
      binaryPaths: { claude: '/custom/claude', codex: '/custom/codex' },
    })

    const { model, label } = await resolveLanguageModel()

    expect(coreMocks.cliAiDetect).toHaveBeenCalledWith({
      claudePath: '/custom/claude',
      codexPath: '/custom/codex',
    })
    expect(label).toBe('codex/gpt-5.4')
    expect(model).toMatchObject({
      specificationVersion: 'v3',
      provider: 'codex',
      modelId: 'gpt-5.4',
    })
  })

  it('honors an explicit per-chat selection with model override or explicit null default', async () => {
    coreMocks.getModelSettings.mockResolvedValue({
      preferredProvider: 'claude',
      models: { claude: 'opus', codex: 'gpt-5.4' },
      binaryPaths: { claude: null, codex: null },
    })

    const overridden = await resolveLanguageModel({ provider: 'codex', model: 'gpt-5.4-mini' })
    expect(overridden.label).toBe('codex/gpt-5.4-mini')
    expect(overridden.model).toMatchObject({ provider: 'codex', modelId: 'gpt-5.4-mini' })

    const explicitDefault = await resolveLanguageModel({ provider: 'codex', model: null })
    expect(explicitDefault.label).toBe('codex/default')
    expect(explicitDefault.model).toMatchObject({ provider: 'codex', modelId: 'default' })
  })

  it('throws the actionable reason when no signed-in CLI is available', async () => {
    coreMocks.cliAiDetect.mockResolvedValue({
      claude: {
        id: 'claude',
        installed: true,
        authenticated: false,
        available: false,
        binaryPath: '/opt/homebrew/bin/claude',
        version: '1.0.0',
        authSummary: null,
        detail: 'Not signed in. Run `claude auth login` in your terminal.',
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
      },
    })

    await expect(resolveLanguageModel()).rejects.toThrow('claude auth login')
  })
})

describe('installModel & refreshModelProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setModelProvider(null)
    coreMocks.getModelSettings.mockResolvedValue(defaultSettings)
    coreMocks.cliAiDetect.mockResolvedValue(readyDetection)
    coreMocks.cliAiCancel.mockResolvedValue(undefined)
  })

  it('registers the CLI-backed extraction provider and generates completions over IPC', async () => {
    const handlers = new Map<string, (event: CliAiEvent) => void>()
    coreMocks.onCliAiEvent.mockImplementation(async (runId, handler) => {
      handlers.set(runId, handler)
      return () => handlers.delete(runId)
    })
    coreMocks.cliAiStart.mockImplementation(async (request) => {
      queueMicrotask(() => {
        handlers.get(request.runId)?.({
          type: 'done',
          text: '{"people":[]}',
          model: 'claude-sonnet',
          inputTokens: 50,
          outputTokens: 12,
        })
      })
    })

    await installModel()

    expect(coreMocks.installExtractionPipeline).toHaveBeenCalledTimes(1)
    const provider = getModelProvider()
    expect(provider).not.toBeNull()
    expect(provider?.id).toBe('claude')
    expect(provider?.label).toBe('Claude CLI')
    expect(provider?.isAvailable()).toBe(true)

    const completion = await provider!.generate({
      system: 'Extract JSON.',
      messages: [{ role: 'user', content: 'Note body' }],
    })
    expect(completion).toEqual({
      text: '{"people":[]}',
      model: 'claude-sonnet',
      usage: { inputTokens: 50, outputTokens: 12 },
    })
  })

  it('clears the extraction provider when no signed-in CLI is detected', async () => {
    await installModel()
    expect(getModelProvider()).not.toBeNull()

    coreMocks.cliAiDetect.mockResolvedValue({
      claude: { ...readyDetection.claude, authenticated: false, available: false },
      codex: { ...readyDetection.codex, installed: false, authenticated: false, available: false },
    })

    await refreshModelProvider()
    expect(getModelProvider()).toBeNull()
  })

  it('reuses precomputed detection in refreshModelProvider without re-running cliAiDetect', async () => {
    coreMocks.cliAiDetect.mockClear()

    await refreshModelProvider({ settings: defaultSettings, detection: readyDetection })

    expect(coreMocks.cliAiDetect).not.toHaveBeenCalled()
    expect(getModelProvider()?.id).toBe('claude')
  })
})
