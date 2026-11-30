import { describe, expect, it } from 'vitest'
import { databasePath } from './storage'
import { captureBridge } from '../test/bridge'

describe('storage IPC bindings', () => {
  it('databasePath invokes database_path and validates a string response', async () => {
    const calls = captureBridge('/data/local-brain/brain.sqlite')

    expect(await databasePath()).toBe('/data/local-brain/brain.sqlite')
    expect(calls).toEqual([{ command: 'database_path', args: {} }])
  })
})
