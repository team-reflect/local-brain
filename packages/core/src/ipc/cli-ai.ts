import { z } from 'zod'
import { aiProviderIdSchema, type AiProviderId } from '../ai/provider-catalog'
import { type AppError, toAppError } from '../errors'
import { getBridge } from './bridge'
import { call } from './invoke'
import { voidSchema } from './schemas'

/**
 * Typed IPC bindings for the native Claude/Codex CLI runner.
 *
 * Rust detects locally installed and signed-in CLI binaries, spawns isolated
 * runs, streams incremental events over `cli-ai:<runId>`, and cancels active
 * child processes on demand.
 */

export { aiProviderIdSchema as cliAiProviderIdSchema }

export const cliAgentStatusSchema = z.object({
  id: aiProviderIdSchema,
  installed: z.boolean(),
  authenticated: z.boolean(),
  available: z.boolean(),
  binaryPath: z.string().nullable(),
  version: z.string().nullable(),
  authSummary: z.string().nullable(),
  detail: z.string().nullable(),
})

export type CliAgentStatus = z.infer<typeof cliAgentStatusSchema>

export const cliAiDetectionSchema = z.object({
  claude: cliAgentStatusSchema,
  codex: cliAgentStatusSchema,
})

export type CliAiDetection = z.infer<typeof cliAiDetectionSchema>

export const cliAiEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('text-delta'),
    text: z.string(),
  }),
  z.object({
    type: z.literal('done'),
    text: z.string(),
    model: z.string().nullable().optional(),
    inputTokens: z.number().nullable().optional(),
    outputTokens: z.number().nullable().optional(),
  }),
  z.object({
    type: z.literal('error'),
    message: z.string(),
  }),
])

export type CliAiEvent = z.infer<typeof cliAiEventSchema>

export interface CliAiDetectOptions {
  claudePath?: string | null
  codexPath?: string | null
}

/**
 * Most images one run accepts. The native runner refuses a run over these, so
 * keep them in step with `apps/desktop/src-tauri/src/cli_ai/images.rs`.
 */
export const CLI_AI_IMAGE_LIMITS = {
  maxCount: 8,
  maxBytes: 10 * 1024 * 1024,
  maxTotalBytes: 20 * 1024 * 1024,
} as const

export interface CliAiStartRequest {
  runId: string
  provider: AiProviderId
  binaryPath?: string | null
  model?: string | null
  system?: string | null
  prompt: string
  jsonSchema?: string | null
  /** Base64 PNG, JPEG, GIF, or WebP images, in the order the prompt numbers them. */
  images?: readonly string[]
}

/** Detect installed and signed-in Claude and Codex CLIs on the host machine. */
export function cliAiDetect(options?: CliAiDetectOptions): Promise<CliAiDetection> {
  return call(
    'cli_ai_detect',
    {
      claudePath: options?.claudePath ?? null,
      codexPath: options?.codexPath ?? null,
    },
    cliAiDetectionSchema,
  )
}

/** Start a streaming CLI AI run whose events arrive on `cli-ai:<runId>`. */
export async function cliAiStart(request: CliAiStartRequest): Promise<void> {
  await call(
    'cli_ai_start',
    {
      request: {
        runId: request.runId,
        provider: request.provider,
        binaryPath: request.binaryPath ?? null,
        model: request.model ?? null,
        system: request.system ?? null,
        prompt: request.prompt,
        jsonSchema: request.jsonSchema ?? null,
        images: request.images ?? [],
      },
    },
    voidSchema,
  )
}

/** Cancel an active CLI AI run (safe to call if the run already finished). */
export async function cliAiCancel(runId: string): Promise<void> {
  await call('cli_ai_cancel', { runId }, voidSchema)
}

/** Subscribe to validated streaming events emitted for a specific CLI AI run. */
export async function onCliAiEvent(
  runId: string,
  handler: (event: CliAiEvent) => void,
): Promise<() => void> {
  const bridge = getBridge()
  if (!bridge.listen) {
    const error: AppError = {
      kind: 'unknown',
      message: 'IPC bridge does not support event listeners',
    }
    throw error
  }

  try {
    return await bridge.listen(`cli-ai:${runId}`, (payload) => {
      const parsed = cliAiEventSchema.safeParse(payload)
      if (parsed.success) {
        handler(parsed.data)
      }
    })
  } catch (error) {
    throw toAppError(error)
  }
}
