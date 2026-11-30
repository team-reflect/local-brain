import { invoke, isTauri } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { setBridge } from '@local-brain/core'

/**
 * Wire the Tauri `invoke` and `listen` channels into the core IPC bridge. This
 * is the only place in the app that imports `@tauri-apps/api`; everything else
 * goes through the typed `call()` / event boundary in `@local-brain/core`.
 */
export function installTauriBridge(): void {
  if (isTauri()) {
    setBridge({
      invoke: (command, args) => invoke(command, args),
      listen: async (event, handler) => {
        const unlisten = await listen(event, (e) => handler(e.payload))
        return () => {
          unlisten()
        }
      },
    })
  }
}
