import type { ReactNode } from 'react'
import { SettingsSection } from '../../components/settings/section'
import { SettingsSegments } from '../../components/settings/segments'
import {
  playCompletionSoundPreview,
  useCompletionSoundPreference,
} from '../../lib/completion-sound'
import { useTheme, type ThemePreference } from '../../providers/theme-provider'

/** Device-local appearance and sound controls apply immediately. */
export function AppearanceSettings(): ReactNode {
  const { theme, setTheme, translucent, setTranslucent } = useTheme()
  const { enabled, setEnabled } = useCompletionSoundPreference()
  return (
    <SettingsSection id="appearance">
      <SettingsSegments<ThemePreference>
        label="Theme"
        name="theme"
        options={[
          { value: 'system', label: 'System' },
          { value: 'light', label: 'Light' },
          { value: 'dark', label: 'Dark' },
        ]}
        value={theme}
        onChange={setTheme}
      />
      <SettingsSegments
        label="Window appearance"
        name="window-appearance"
        options={[
          { value: true, label: 'Translucent' },
          { value: false, label: 'Solid' },
        ]}
        value={translucent}
        onChange={setTranslucent}
      />
      <SettingsSegments
        label="Completion sound"
        name="completion-sound"
        options={[
          { value: true, label: 'On' },
          { value: false, label: 'Off' },
        ]}
        value={enabled}
        onChange={(next) => {
          setEnabled(next)
          if (next) playCompletionSoundPreview()
        }}
      />
    </SettingsSection>
  )
}
