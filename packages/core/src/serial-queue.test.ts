import { describe, expect, it } from 'vitest'
import { createSerialQueue } from './serial-queue'

describe('createSerialQueue', () => {
  it('starts each task only after the previous one settles', async () => {
    const enqueue = createSerialQueue()
    const events: string[] = []
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    const first = enqueue(async () => {
      events.push('first:start')
      await gate
      events.push('first:end')
      return 1
    })
    const second = enqueue(async () => {
      events.push('second:start')
      return 2
    })
    await Promise.resolve()
    expect(events).toEqual(['first:start'])

    release()
    await expect(Promise.all([first, second])).resolves.toEqual([1, 2])
    expect(events).toEqual(['first:start', 'first:end', 'second:start'])
  })

  it('reports a failure to its caller and keeps running later tasks', async () => {
    const enqueue = createSerialQueue()
    const failed = enqueue(() => Promise.reject(new Error('boom')))
    const next = enqueue(() => Promise.resolve('ok'))

    await expect(failed).rejects.toThrow('boom')
    await expect(next).resolves.toBe('ok')
  })

  it('keeps separate queues independent', async () => {
    const blocked = createSerialQueue()
    void blocked(() => new Promise<never>(() => undefined))

    await expect(createSerialQueue()(() => Promise.resolve('free'))).resolves.toBe('free')
  })
})
