import { z } from 'zod'
import { ValidationError } from '../validation'
import { call } from './invoke'

const windowThemePreferenceSchema = z.enum(['system', 'light', 'dark'])

const windowAppearanceInputSchema = z.object({
  theme: windowThemePreferenceSchema,
  translucent: z.boolean(),
})

/** Native window theme preference mirrored to the desktop shell. */
export type WindowThemePreference = z.infer<typeof windowThemePreferenceSchema>

/** Input payload for synchronizing native window theme and translucency. */
export interface WindowAppearanceInput {
  theme: WindowThemePreference
  translucent: boolean
}

/**
 * Synchronize the native desktop window's OS theme and backdrop translucency.
 *
 * Hosts without a native shell should gate this with `hasBridge()` before
 * calling. Passing `theme: 'system'` clears any explicit OS theme override so
 * the native window follows the system appearance.
 */
export async function setWindowAppearance(input: WindowAppearanceInput): Promise<void> {
  const parsed = windowAppearanceInputSchema.safeParse(input)
  if (!parsed.success) {
    throw new ValidationError(`invalid window appearance input: ${parsed.error.message}`)
  }

  await call(
    'set_window_appearance',
    {
      theme: parsed.data.theme === 'system' ? null : parsed.data.theme,
      translucent: parsed.data.translucent,
    },
    z.null(),
  )
}
