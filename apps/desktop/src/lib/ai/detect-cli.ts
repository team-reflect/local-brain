import { cliAiDetect, type CliAiDetection, type ModelSettings } from '@local-brain/core'

/** Detect the Claude and Codex CLIs, honoring any custom binary paths in `settings`. */
export function detectConfiguredCliAi(settings: ModelSettings): Promise<CliAiDetection> {
  return cliAiDetect({
    claudePath: settings.binaryPaths.claude,
    codexPath: settings.binaryPaths.codex,
  })
}
