import type { ReactNode } from 'react'
import { MessageSquare } from 'lucide-react'
import { Alert } from '../../components/alert'
import { Button } from '../../components/button'

/** Error state shown when AI provider settings cannot be read from the active brain. */
export function ProviderSettingsError({ onConfigure }: { onConfigure: () => void }): ReactNode {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center px-6">
      <div className="flex max-w-sm flex-col items-center text-center">
        <Alert variant="error">Could not load AI provider settings.</Alert>
        <Button className="mt-5" variant="outline" onClick={onConfigure}>
          Open AI providers
        </Button>
      </div>
    </div>
  )
}

/** Empty-setup gate prompting the user to add an AI provider key in Settings. */
export function ConfigureProviderPrompt({ onConfigure }: { onConfigure: () => void }): ReactNode {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center px-6">
      <div className="flex max-w-sm flex-col items-center text-center">
        <MessageSquare aria-hidden strokeWidth={1.5} className="size-8 text-muted-foreground" />
        <h2 className="mt-4 text-lg font-semibold text-foreground">Chat with your local brain</h2>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          Add an AI provider to start chatting. Local Brain calls the provider directly with your
          own key, stored in the OS keychain.
        </p>
        <Button className="mt-5" variant="primary" onClick={onConfigure}>
          Add an AI provider
        </Button>
      </div>
    </div>
  )
}
