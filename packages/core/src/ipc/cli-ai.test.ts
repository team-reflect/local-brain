import { describe, expect, it, vi } from 'vitest'
import { setBridge } from './bridge'
import {
  cliAiCancel,
  cliAiDetect,
  cliAiStart,
  onCliAiEvent,
  type CliAiDetection,
  type CliAiEvent,
} from './cli-ai'
import { bridgeReturning, captureBridge } from '../test/bridge'

const SAMPLE_DETECTION: CliAiDetection = {
  claude: {
    id: 'claude',
    installed: true,
    authenticated: true,
    available: true,
    binaryPath: '/opt/homebrew/bin/claude',
    version: '2.1.0',
    authSummary: 'Claude Max (claude.ai)',
    detail: null,
  },
  codex: {
    id: 'codex',
    installed: true,
    authenticated: false,
    available: false,
    binaryPath: '/opt/homebrew/bin/codex',
    version: '0.1.0',
    authSummary: null,
    detail: 'Not signed in. Run `codex login` in your terminal.',
  },
}

describe('CLI AI IPC bindings', () => {
  it('cliAiDetect defaults custom paths to null and validates detection response', async () => {
    const calls = captureBridge(SAMPLE_DETECTION)

    await expect(cliAiDetect()).resolves.toEqual(SAMPLE_DETECTION)
    expect(calls).toEqual([
      {
        command: 'cli_ai_detect',
        args: { claudePath: null, codexPath: null },
      },
    ])
  })

  it('cliAiDetect forwards custom binary path overrides', async () => {
    const calls = captureBridge(SAMPLE_DETECTION)

    await cliAiDetect({
      claudePath: '/custom/claude',
      codexPath: '/custom/codex',
    })

    expect(calls[0]).toEqual({
      command: 'cli_ai_detect',
      args: { claudePath: '/custom/claude', codexPath: '/custom/codex' },
    })
  })

  it('cliAiDetect rejects malformed detection payloads with a parse error', async () => {
    setBridge(
      bridgeReturning({
        claude: { ...SAMPLE_DETECTION.claude, id: 'openai' },
        codex: SAMPLE_DETECTION.codex,
      }),
    )

    await expect(cliAiDetect()).rejects.toMatchObject({ kind: 'parse' })
  })

  it('cliAiStart normalizes omitted optional request fields to null', async () => {
    const calls = captureBridge(null)

    await cliAiStart({
      runId: 'run-1',
      provider: 'claude',
      prompt: 'Hello world',
    })

    expect(calls).toEqual([
      {
        command: 'cli_ai_start',
        args: {
          request: {
            runId: 'run-1',
            provider: 'claude',
            binaryPath: null,
            model: null,
            system: null,
            prompt: 'Hello world',
            jsonSchema: null,
            images: [],
          },
        },
      },
    ])
  })

  it('cliAiStart forwards all optional request fields when provided', async () => {
    const calls = captureBridge(null)

    await cliAiStart({
      runId: 'run-2',
      provider: 'codex',
      binaryPath: '/usr/local/bin/codex',
      model: 'gpt-5.4',
      system: 'Be concise.',
      prompt: 'Summarize.',
      jsonSchema: '{"type":"object"}',
      images: ['iVBORw0KGgo='],
    })

    expect(calls[0]).toEqual({
      command: 'cli_ai_start',
      args: {
        request: {
          runId: 'run-2',
          provider: 'codex',
          binaryPath: '/usr/local/bin/codex',
          model: 'gpt-5.4',
          system: 'Be concise.',
          prompt: 'Summarize.',
          jsonSchema: '{"type":"object"}',
          images: ['iVBORw0KGgo='],
        },
      },
    })
  })

  it('cliAiCancel sends the runId', async () => {
    const calls = captureBridge(null)

    await cliAiCancel('run-42')

    expect(calls).toEqual([
      {
        command: 'cli_ai_cancel',
        args: { runId: 'run-42' },
      },
    ])
  })

  it('onCliAiEvent subscribes to cli-ai:<runId>, validates events, and ignores malformed payloads', async () => {
    const unlisten = vi.fn()
    let capturedEvent = ''
    let capturedHandler: ((payload: unknown) => void) | null = null

    setBridge({
      invoke: () => Promise.resolve(null),
      listen: (event, handler) => {
        capturedEvent = event
        capturedHandler = handler
        return Promise.resolve(unlisten)
      },
    })

    const received: CliAiEvent[] = []
    const stop = await onCliAiEvent('run-99', (event) => {
      received.push(event)
    })

    expect(capturedEvent).toBe('cli-ai:run-99')
    expect(capturedHandler).not.toBeNull()

    capturedHandler!({ type: 'text-delta', text: 'Hello ' })
    capturedHandler!({ type: 'unknown-event', junk: true })
    capturedHandler!({
      type: 'done',
      text: 'Hello world',
      model: 'sonnet',
      inputTokens: 120,
      outputTokens: 45,
    })
    capturedHandler!({ type: 'error', message: 'CLI failed' })

    expect(received).toEqual([
      { type: 'text-delta', text: 'Hello ' },
      {
        type: 'done',
        text: 'Hello world',
        model: 'sonnet',
        inputTokens: 120,
        outputTokens: 45,
      },
      { type: 'error', message: 'CLI failed' },
    ])

    stop()
    expect(unlisten).toHaveBeenCalledTimes(1)
  })

  it('onCliAiEvent throws an AppError when the IPC bridge has no listen support', async () => {
    setBridge(bridgeReturning(null))

    await expect(onCliAiEvent('run-1', () => undefined)).rejects.toMatchObject({
      kind: 'unknown',
      message: expect.stringContaining('event listeners'),
    })
  })

  it('onCliAiEvent coerces listen rejections into AppError', async () => {
    setBridge({
      invoke: () => Promise.resolve(null),
      listen: () => Promise.reject(new Error('listener failed')),
    })

    await expect(onCliAiEvent('run-1', () => undefined)).rejects.toEqual({
      kind: 'unknown',
      message: 'listener failed',
    })
  })
})
