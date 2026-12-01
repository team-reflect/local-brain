import type { Route } from '../../routing/route'
import type { OnboardingStep } from '../onboarding'

/** What a command can do to the app when it runs. */
export interface CommandContext {
  navigate: (route: Route) => void
  back: () => void
  forward: () => void
  openPalette: () => void
  openTaskCreate: () => void
  openOnboarding?: (step?: OnboardingStep) => void
  toggleSidebar?: () => void
}

/**
 * A globally addressable action. `id` is stable (used by the palette and, later,
 * the CLI/skills); `keybinding` is an optional `Mod-…` accelerator.
 */
export interface AppCommand {
  id: string
  title: string
  keywords?: string[]
  keybinding?: string
  run: (context: CommandContext) => void | Promise<void>
}
