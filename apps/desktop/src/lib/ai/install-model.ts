import {
  aiProvider,
  cliAiDetect,
  createModelExtractor,
  getModelSettings,
  installExtractionPipeline,
  resolveActiveCliProvider,
  setModelProvider,
  type CliAiDetection,
  type ModelCompletion,
  type ModelProvider,
  type ModelRequest,
  type ModelSettings,
  type ModelUsage,
  type ResolvedCliProvider,
} from '@local-brain/core'
import { runCliAiOnce } from './cli-language-model'

/**
 * Wire the local CLI model boundary for the desktop (Plans 06 + 08).
 *
 * Local Brain auto-detects locally installed and signed-in Claude (`claude`)
 * and Codex (`codex`) CLIs and routes background extraction through the active
 * CLI with no API keys or keychain secrets. When no CLI is available, the
 * model-backed extractor remains registered as a safe no-op.
 */

function serializeModelRequest(request: ModelRequest): { system: string | null; prompt: string } {
  const systemParts: string[] = []
  if (request.system.trim()) systemParts.push(request.system.trim())

  const conversation = request.messages.filter((message) => {
    if (message.role === 'system') {
      const trimmed = message.content.trim()
      if (trimmed) systemParts.push(trimmed)
      return false
    }
    return true
  })

  const system = systemParts.length > 0 ? systemParts.join('\n\n') : null
  if (conversation.length === 1 && conversation[0]?.role === 'user') {
    return { system, prompt: conversation[0].content }
  }

  const prompt = conversation
    .map((message) => `${message.role === 'assistant' ? 'Assistant' : 'User'}:\n${message.content}`)
    .join('\n\n')

  return { system, prompt }
}

function createCliExtractionProvider(
  resolved: Extract<ResolvedCliProvider, { ok: true }>,
): ModelProvider {
  const info = aiProvider(resolved.provider)
  return {
    id: resolved.provider,
    label: info.label,
    model: resolved.model ?? 'default',
    isAvailable: () => true,
    async generate(request: ModelRequest): Promise<ModelCompletion> {
      const { system, prompt } = serializeModelRequest(request)
      const result = await runCliAiOnce({
        provider: resolved.provider,
        binaryPath: resolved.binaryPath,
        model: resolved.model,
        system,
        prompt,
      })
      const usage: ModelUsage = {}
      if (typeof result.inputTokens === 'number') usage.inputTokens = result.inputTokens
      if (typeof result.outputTokens === 'number') usage.outputTokens = result.outputTokens

      return {
        text: result.text,
        model: result.model ?? resolved.label,
        ...(usage.inputTokens !== undefined || usage.outputTokens !== undefined ? { usage } : {}),
      }
    },
  }
}

async function resolveCliProvider(precomputed?: {
  settings: ModelSettings
  detection: CliAiDetection
}): Promise<ModelProvider | null> {
  try {
    const settings = precomputed?.settings ?? (await getModelSettings())
    const detection =
      precomputed?.detection ??
      (await cliAiDetect({
        claudePath: settings.binaryPaths.claude,
        codexPath: settings.binaryPaths.codex,
      }))
    const resolved = resolveActiveCliProvider(settings, detection)
    return resolved.ok ? createCliExtractionProvider(resolved) : null
  } catch {
    return null
  }
}

let providerGeneration = 0

async function applyResolvedProvider(precomputed?: {
  settings: ModelSettings
  detection: CliAiDetection
}): Promise<void> {
  const generation = ++providerGeneration
  const nextProvider = await resolveCliProvider(precomputed)
  if (generation !== providerGeneration) return
  setModelProvider(nextProvider)
}

/** Register the extraction pipeline and detect an active local CLI provider. */
export async function installModel(): Promise<void> {
  installExtractionPipeline(createModelExtractor())
  await applyResolvedProvider()
}

/** Re-detect local CLIs and (de)register the extraction model provider live. */
export async function refreshModelProvider(precomputed?: {
  settings: ModelSettings
  detection: CliAiDetection
}): Promise<void> {
  await applyResolvedProvider(precomputed)
}
