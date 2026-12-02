import type { ReactNode } from 'react'
import {
  Layers,
  Monitor,
  Moon,
  Square,
  Sun,
  Volume2,
  VolumeX,
  type LucideIcon,
} from 'lucide-react'
import { SettingsField } from '../../components/settings/field'
import { SettingsOptionCard } from '../../components/settings/option-card'
import { SettingsSection } from '../../components/settings/section'
import {
  playCompletionSoundPreview,
  useCompletionSoundPreference,
} from '../../lib/completion-sound'
import { cn } from '../../lib/utils'
import { useTheme, type ThemePreference } from '../../providers/theme-provider'

interface ThemeOption {
  value: ThemePreference
  label: string
  icon: LucideIcon
}

const THEME_OPTIONS: ThemeOption[] = [
  { value: 'system', label: 'System', icon: Monitor },
  { value: 'light', label: 'Light', icon: Sun },
  { value: 'dark', label: 'Dark', icon: Moon },
]

interface WindowSurfaceOption {
  value: boolean
  id: 'translucent' | 'solid'
  label: string
  description: string
  icon: LucideIcon
}

const WINDOW_SURFACE_OPTIONS: WindowSurfaceOption[] = [
  {
    value: true,
    id: 'translucent',
    label: 'Translucent',
    description: 'Frosted glass vibrancy over your desktop.',
    icon: Layers,
  },
  {
    value: false,
    id: 'solid',
    label: 'Solid',
    description: 'Opaque surfaces with no desktop bleed-through.',
    icon: Square,
  },
]

interface CompletionSoundOption {
  value: boolean
  id: 'on' | 'off'
  label: string
  description: string
  icon: LucideIcon
}

const COMPLETION_SOUND_OPTIONS: CompletionSoundOption[] = [
  {
    value: true,
    id: 'on',
    label: 'On',
    description: 'Play a soft marimba chime on task completion.',
    icon: Volume2,
  },
  {
    value: false,
    id: 'off',
    label: 'Off',
    description: 'Keep task completion completely silent.',
    icon: VolumeX,
  },
]

/**
 * Appearance pickers as radio cards (theme, window translucency, and task
 * completion sound). Theme and translucency write straight to
 * {@link ThemeProvider}, and completion sound writes to device-local storage —
 * there is no save button.
 */
export function AppearanceSettings(): ReactNode {
  const { theme, setTheme, translucent, setTranslucent } = useTheme()
  const { enabled: completionSound, setEnabled: setCompletionSound } =
    useCompletionSoundPreference()

  return (
    <SettingsSection id="appearance">
      <SettingsField
        legend="Theme"
        description="System follows your OS appearance. Saved on this device."
      >
        <div className="mt-3 grid grid-cols-3 gap-2">
          {THEME_OPTIONS.map(({ value, label, icon: Icon }) => {
            const selected = theme === value
            return (
              <SettingsOptionCard
                key={value}
                selected={selected}
                className={cn(
                  'cursor-default select-none flex-col items-center gap-1.5 px-3 py-3',
                  selected ? 'text-accent-foreground' : 'text-muted-foreground',
                )}
              >
                <input
                  type="radio"
                  name="theme"
                  value={value}
                  checked={selected}
                  onChange={() => setTheme(value)}
                  className="sr-only"
                />
                <Icon aria-hidden strokeWidth={1.75} className="size-4" />
                <span className="text-xs font-medium">{label}</span>
              </SettingsOptionCard>
            )
          })}
        </div>
      </SettingsField>

      <SettingsField
        legend="Window appearance"
        description="Use native frosted translucency or solid opaque surfaces. Saved on this device."
      >
        <div className="mt-3 grid grid-cols-2 gap-2">
          {WINDOW_SURFACE_OPTIONS.map(({ value, id, label, description, icon: Icon }) => {
            const selected = translucent === value
            return (
              <SettingsOptionCard
                key={id}
                selected={selected}
                className={cn(
                  'cursor-default select-none items-start gap-2.5 px-3 py-2.5',
                  selected ? 'text-accent-foreground' : 'text-muted-foreground',
                )}
              >
                <input
                  type="radio"
                  name="window-appearance"
                  value={id}
                  checked={selected}
                  onChange={() => setTranslucent(value)}
                  className="sr-only"
                />
                <Icon aria-hidden strokeWidth={1.75} className="mt-0.5 size-4 shrink-0" />
                <span className="min-w-0">
                  <span className="block text-xs font-medium text-foreground">{label}</span>
                  <span className="mt-0.5 block text-[11px] leading-snug text-muted-foreground">
                    {description}
                  </span>
                </span>
              </SettingsOptionCard>
            )
          })}
        </div>
      </SettingsField>

      <SettingsField
        legend="Completion sound"
        description="Play a subtle chime when checking off tasks. Saved on this device."
      >
        <div className="mt-3 grid grid-cols-2 gap-2">
          {COMPLETION_SOUND_OPTIONS.map(({ value, id, label, description, icon: Icon }) => {
            const selected = completionSound === value
            return (
              <SettingsOptionCard
                key={id}
                selected={selected}
                className={cn(
                  'cursor-default select-none items-start gap-2.5 px-3 py-2.5',
                  selected ? 'text-accent-foreground' : 'text-muted-foreground',
                )}
              >
                <input
                  type="radio"
                  name="completion-sound"
                  value={id}
                  checked={selected}
                  onChange={() => {
                    setCompletionSound(value)
                    if (value) {
                      playCompletionSoundPreview()
                    }
                  }}
                  className="sr-only"
                />
                <Icon aria-hidden strokeWidth={1.75} className="mt-0.5 size-4 shrink-0" />
                <span className="min-w-0">
                  <span className="block text-xs font-medium text-foreground">{label}</span>
                  <span className="mt-0.5 block text-[11px] leading-snug text-muted-foreground">
                    {description}
                  </span>
                </span>
              </SettingsOptionCard>
            )
          })}
        </div>
      </SettingsField>
    </SettingsSection>
  )
}
