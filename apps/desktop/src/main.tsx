import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClientProvider } from '@tanstack/react-query'
import { App } from './App'
import { registerAppCommands } from './lib/commands/app-commands'
import { installModel } from './lib/ai/install-model'
import { installTauriBridge } from './lib/ipc/tauri-bridge'
import { installNativeMenu } from './lib/native-menu/menu'
import { installNativeChromeBehaviors } from './lib/window-chrome'
import { queryKeys } from './lib/queries/keys'
import { queryClient } from './lib/query-client'
import { ThemeProvider } from './providers/theme-provider'
import { UpdateProvider } from './providers/update-provider'
import './app/globals.css'

installTauriBridge()
installNativeChromeBehaviors()
registerAppCommands()
installNativeMenu().catch((cause: unknown) => {
  console.error('failed to install native menu', cause)
})
void installModel().finally(() => {
  void queryClient.invalidateQueries({ queryKey: queryKeys.modelStatus() })
})

const rootElement = document.getElementById('root')
if (!rootElement) {
  throw new Error('Root element #root was not found')
}

createRoot(rootElement).render(
  <StrictMode>
    <ThemeProvider>
      <QueryClientProvider client={queryClient}>
        <UpdateProvider>
          <App />
        </UpdateProvider>
      </QueryClientProvider>
    </ThemeProvider>
  </StrictMode>,
)
