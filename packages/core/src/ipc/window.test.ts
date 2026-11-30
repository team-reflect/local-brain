import { describe, expect, it } from 'vitest'
import { captureBridge } from '../test/bridge'
import { ValidationError } from '../validation'
import { setWindowAppearance, type WindowAppearanceInput } from './window'

describe('window IPC bindings', () => {
  it('maps system theme to null and forwards translucent flag', async () => {
    const calls = captureBridge(null)
    await setWindowAppearance({ theme: 'system', translucent: true })
    expect(calls).toEqual([
      {
        command: 'set_window_appearance',
        args: { theme: null, translucent: true },
      },
    ])
  })

  it('forwards explicit light and dark themes with translucency toggle', async () => {
    const calls = captureBridge(null)
    await setWindowAppearance({ theme: 'light', translucent: false })
    await setWindowAppearance({ theme: 'dark', translucent: true })
    expect(calls).toEqual([
      {
        command: 'set_window_appearance',
        args: { theme: 'light', translucent: false },
      },
      {
        command: 'set_window_appearance',
        args: { theme: 'dark', translucent: true },
      },
    ])
  })

  it('rejects invalid input before invoking the native bridge', async () => {
    const calls = captureBridge(null)
    const badInput = {
      theme: 'sepia',
      translucent: true,
    } as unknown as WindowAppearanceInput

    await expect(setWindowAppearance(badInput)).rejects.toBeInstanceOf(ValidationError)
    expect(calls).toEqual([])
  })
})
