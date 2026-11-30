import { getModelProvider } from './provider'

/**
 * The checked model boundary. Before any external-model call, callers consult
 * {@link getModelStatus} so the UI can show exactly why extraction can or
 * cannot run.
 *
 * A CLI-backed provider must be registered and report itself available.
 */

export interface ModelStatus {
  providerId: string | null
  model: string | null
  /** A CLI provider is registered and reports itself ready to run. */
  configured: boolean
  /** Extraction can call the model. */
  canRun: boolean
  /** Human-readable explanation, primarily when `canRun` is false. */
  reason: string
}

export async function getModelStatus(): Promise<ModelStatus> {
  const provider = getModelProvider()
  const configured = provider ? Boolean(await provider.isAvailable()) : false

  let reason = 'Ready.'
  if (!provider) {
    reason =
      'No signed-in Claude CLI or Codex CLI is available. Sign in to a CLI or check Settings → AI.'
  } else if (!configured) {
    reason = `${provider.label} is not available. Sign in to Claude CLI or Codex CLI and check Settings → AI.`
  }

  return {
    providerId: provider?.id ?? null,
    model: provider?.model ?? null,
    configured,
    canRun: configured,
    reason,
  }
}

/** Throw a typed-ish error when the boundary is closed; callers catch to degrade. */
export class ModelUnavailableError extends Error {
  constructor(public readonly status: ModelStatus) {
    super(status.reason)
    this.name = 'ModelUnavailableError'
  }
}
