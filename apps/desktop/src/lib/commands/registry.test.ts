import { beforeEach, describe, expect, it, vi } from 'vitest'
import { setBridge } from '@local-brain/core'
import { APP_COMMANDS, registerAppCommands } from './app-commands'
import { eventMatchesBinding, parseBinding } from './keys'
import { getCommand, listCommands, registerCommands, resetCommands, runCommand } from './registry'
import type { CommandContext } from './types'

function context(): CommandContext {
  return {
    navigate: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    openPalette: vi.fn(),
    openTaskCreate: vi.fn(),
  }
}

describe('command registry', () => {
  beforeEach(() => resetCommands())

  it('rejects duplicate command ids', () => {
    registerCommands([{ id: 'a', title: 'A', run: () => {} }])
    expect(() => registerCommands([{ id: 'a', title: 'A again', run: () => {} }])).toThrow(
      /duplicate command id/,
    )
  })

  it('requires id and title', () => {
    expect(() => registerCommands([{ id: '', title: 'x', run: () => {} }])).toThrow()
    expect(() => registerCommands([{ id: 'x', title: '', run: () => {} }])).toThrow()
  })

  it('dispatches a command by id', async () => {
    const ctx = context()
    registerCommands([{ id: 'go', title: 'Go', run: (c) => c.openPalette() }])
    await runCommand('go', ctx)
    expect(ctx.openPalette).toHaveBeenCalledOnce()
  })

  it('registers the launch command set without collisions', () => {
    expect(() => registerAppCommands()).not.toThrow()
    expect(listCommands().length).toBe(APP_COMMANDS.length)
    expect(getCommand('go.today')).toBeDefined()
  })

  it('opens task creation through the task.create command', async () => {
    const ctx = context()
    registerAppCommands()

    await runCommand('task.create', ctx)

    expect(ctx.openTaskCreate).toHaveBeenCalledOnce()
  })

  it('toggles the sidebar through view.toggleSidebar when supported', async () => {
    const toggleSidebar = vi.fn()
    const ctx = { ...context(), toggleSidebar }
    registerAppCommands()

    await runCommand('view.toggleSidebar', ctx)
    expect(toggleSidebar).toHaveBeenCalledOnce()

    // Safe no-op when a caller omits optional toggleSidebar.
    await expect(runCommand('view.toggleSidebar', context())).resolves.toBeUndefined()
  })
})

describe('keybindings', () => {
  it('every app command has a unique keybinding (no duplicate accelerators)', () => {
    const bindings = APP_COMMANDS.flatMap((command) =>
      command.keybinding ? [command.keybinding] : [],
    )
    expect(new Set(bindings).size).toBe(bindings.length)
  })

  it('binds Developer tools to the Web Inspector shortcut', () => {
    const command = APP_COMMANDS.find((candidate) => candidate.id === 'dev.toggleDevtools')
    expect(command?.keybinding).toBe('Mod-Shift-i')
  })

  it('runs the Developer tools command through native IPC when available', async () => {
    const calls: string[] = []
    setBridge({
      invoke: (command) => {
        calls.push(command)
        return Promise.resolve(null)
      },
    })

    const command = APP_COMMANDS.find((candidate) => candidate.id === 'dev.toggleDevtools')
    await command?.run(context())
    expect(calls).toEqual(['toggle_devtools'])
  })

  it('matches a Mod accelerator against a keyboard event', () => {
    const parsed = parseBinding('Mod-Shift-T')
    expect(parsed).toEqual({ mod: true, shift: true, alt: false, key: 't' })
    expect(
      eventMatchesBinding({ key: 'T', metaKey: true, ctrlKey: false, shiftKey: true, altKey: false }, 'Mod-Shift-T'),
    ).toBe(true)
    expect(
      eventMatchesBinding({ key: 'k', metaKey: true, ctrlKey: false, shiftKey: false, altKey: false }, 'Mod-k'),
    ).toBe(true)
    expect(
      eventMatchesBinding({ key: 'k', metaKey: false, ctrlKey: false, shiftKey: false, altKey: false }, 'Mod-k'),
    ).toBe(false)
    expect(parseBinding('Mod-\\')).toEqual({ mod: true, shift: false, alt: false, key: '\\' })
    expect(
      eventMatchesBinding({ key: '\\', metaKey: true, ctrlKey: false, shiftKey: false, altKey: false }, 'Mod-\\'),
    ).toBe(true)
  })
})
