import type { ReactNode } from 'react'
import { MessageSquare } from 'lucide-react'
import type { CliAiDetection } from '@local-brain/core'
import { Alert } from '../../components/alert'
import { Button } from '../../components/button'

/** Error state shown when local AI CLI settings cannot be checked for the active brain. */
export function ProviderSettingsError({ onConfigure }: { onConfigure: () => void }): ReactNode {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center px-6">
      <div className="flex max-w-sm flex-col items-center text-center">
        <Alert variant="error">Could not check local AI CLI settings.</Alert>
        <Button className="mt-5" variant="outline" onClick={onConfigure}>
          Open AI settings
        </Button>
      </div>
    </div>
  )
}

function unauthenticatedCliHint(detection: CliAiDetection | undefined): string | null {
  if (!detection) return null
  const claude = detection.claude.installed && !detection.claude.authenticated
  const codex = detection.codex.installed && !detection.codex.authenticated
  if (claude && codex) return 'Run `claude auth login` or `codex login` in your terminal to sign in.'
  if (claude) return 'Claude CLI is installed — run `claude auth login` in your terminal.'
  if (codex) return 'Codex CLI is installed — run `codex login` in your terminal.'
  return null
}

/** Empty-setup gate prompting the user to install or sign in to Claude CLI or Codex CLI. */
export function ConfigureProviderPrompt({
  detection,
  onConfigure,
}: {
  detection: CliAiDetection | undefined
  onConfigure: () => void
}): ReactNode {
  const loginHint = unauthenticatedCliHint(detection)
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center px-6">
      <div className="flex max-w-sm flex-col items-center text-center">
        <MessageSquare aria-hidden strokeWidth={1.5} className="size-8 text-muted-foreground" />
        <h2 className="mt-4 text-lg font-semibold text-foreground">Chat with your local brain</h2>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          Install and sign in to Claude CLI or Codex CLI to start chatting. Local Brain
          auto-detects your CLI subscription with no API keys required.
        </p>
        {loginHint ? (
          <p className="mt-3 rounded-md border border-border bg-secondary/50 px-3 py-1.5 font-mono text-[11px] text-foreground">
            {loginHint}
          </p>
        ) : null}
        <Button className="mt-5" variant="primary" onClick={onConfigure}>
          Open AI settings
        </Button>
      </div>
    </div>
  )
}
