import { afterEach, describe, expect, it } from 'vitest'
import { db } from './client'
import { archiveRecord } from './records'
import { archiveConversation } from '../domains/chat/setters'
import { rebuildSearchIndexes } from '../domains/maintenance'
import { updateModelSettings } from '../domains/settings/model'
import { acceptSuggestion } from '../domains/suggestions/setters'
import { isAppError, type AppError } from '../errors'
import { runExtraction, setExtractor } from '../extraction/extractor'
import { setBridge } from '../ipc/bridge'
import { saveDailyBriefNote } from '../reports/daily-brief-note'

const BRAIN_A = { databasePath: '/test/brain-a.sqlite', generation: 1 } as const
const BRAIN_B = { databasePath: '/test/brain-b.sqlite', generation: 2 } as const

function staleError(): AppError {
  return { kind: 'stale', message: 'active brain changed' }
}

function assertIdentityArgs(
  args: Record<string, unknown>,
  active: { databasePath: string; generation: number },
): void {
  if (
    args['expectedDatabasePath'] !== undefined &&
    (args['expectedDatabasePath'] !== active.databasePath ||
      args['expectedGeneration'] !== active.generation)
  ) {
    throw staleError()
  }
}

afterEach(() => {
  setExtractor(null)
  setBridge(null)
})

describe('DatabaseIdentity stale-rejection safety', () => {
  it('runExtraction captures identity before model work and rejects after a mid-extraction switch', async () => {
    let active: { databasePath: string; generation: number } = BRAIN_A
    let batchCalled = false
    setBridge({
      invoke(command, args) {
        if (command === 'active_database_identity') return Promise.resolve(active)
        if (command === 'db_query') {
          assertIdentityArgs(args, active)
          const sql = String(args['sql'])
          if (sql.includes('from "documents"')) {
            return Promise.resolve([{ id: 'doc-1', title: 'Notes', bodyText: 'Hello Ada' }])
          }
          return Promise.resolve([])
        }
        if (command === 'db_batch') {
          batchCalled = true
          assertIdentityArgs(args, active)
          return Promise.resolve([])
        }
        return Promise.reject(new Error(`unexpected command: ${command}`))
      },
    })

    setExtractor(() => {
      // Simulate switching brains while the LLM call is in flight.
      active = BRAIN_B
      return { people: [{ ref: 'p1', fullName: 'Ada Lovelace' }] }
    })

    await expect(runExtraction('document', 'doc-1')).rejects.toMatchObject({ kind: 'stale' })
    expect(batchCalled).toBe(false)
  })

  it('acceptSuggestion pins reads + batch and preserves stale AppError kind', async () => {
    let active: { databasePath: string; generation: number } = BRAIN_A
    let switched = false
    setBridge({
      invoke(command, args) {
        if (command === 'active_database_identity') return Promise.resolve(active)
        if (command === 'db_query') {
          assertIdentityArgs(args, active)
          const sql = String(args['sql'])
          if (sql.includes('from "suggestions"')) {
            return Promise.resolve([
              {
                kind: 'create_project',
                title: 'New Project',
                status: 'open',
                payloadJson: JSON.stringify({ name: 'New Project' }),
              },
            ])
          }
          if (sql.includes('from "projects"') && !switched) {
            switched = true
            active = BRAIN_B
          }
          return Promise.resolve([])
        }
        if (command === 'db_batch') {
          assertIdentityArgs(args, active)
          return Promise.resolve([])
        }
        return Promise.reject(new Error(`unexpected command: ${command}`))
      },
    })

    await expect(acceptSuggestion('s-1')).rejects.toMatchObject({ kind: 'stale' })
  })

  it('saveDailyBriefNote pins reads and batch to the captured brain identity', async () => {
    let active: { databasePath: string; generation: number } = BRAIN_A
    setBridge({
      invoke(command, args) {
        if (command === 'active_database_identity') return Promise.resolve(active)
        if (command === 'db_query') {
          assertIdentityArgs(args, active)
          active = BRAIN_B
          return Promise.resolve([])
        }
        if (command === 'db_batch') {
          assertIdentityArgs(args, active)
          return Promise.resolve([])
        }
        return Promise.reject(new Error(`unexpected command: ${command}`))
      },
    })

    await expect(
      saveDailyBriefNote({ date: '2026-06-20', content: 'Today brief', model: null }),
    ).rejects.toMatchObject({ kind: 'stale' })
  })

  it('rebuildSearchIndexes runs all 6 statements atomically in one identity-pinned batch', async () => {
    let capturedBatch: Record<string, unknown> | undefined
    setBridge({
      invoke(command, args) {
        if (command === 'active_database_identity') return Promise.resolve(BRAIN_A)
        if (command === 'db_batch') {
          capturedBatch = args
          assertIdentityArgs(args, BRAIN_B)
          return Promise.resolve([])
        }
        return Promise.reject(new Error(`unexpected command: ${command}`))
      },
    })

    await expect(rebuildSearchIndexes()).rejects.toMatchObject({ kind: 'stale' })
    expect(capturedBatch?.['expectedDatabasePath']).toBe(BRAIN_A.databasePath)
    expect(capturedBatch?.['expectedGeneration']).toBe(BRAIN_A.generation)
    expect(capturedBatch?.['statements']).toHaveLength(6)
  })

  it('updateModelSettings rejects stale writes when the brain switches mid-update', async () => {
    let active: { databasePath: string; generation: number } = BRAIN_A
    let reads = 0
    setBridge({
      invoke(command, args) {
        if (command === 'active_database_identity') return Promise.resolve(active)
        if (command === 'db_query') {
          assertIdentityArgs(args, active)
          reads += 1
          if (reads === 3) {
            active = BRAIN_B
          }
          return Promise.resolve([])
        }
        if (command === 'db_batch') {
          assertIdentityArgs(args, active)
          return Promise.resolve([1, 1, 1])
        }
        return Promise.reject(new Error(`unexpected command: ${command}`))
      },
    })

    await expect(
      updateModelSettings({ preferredProvider: 'claude' }),
    ).rejects.toMatchObject({ kind: 'stale' })
  })

  it('archiveRecord and archiveConversation forward expectedIdentity and stamp identical timestamps', async () => {
    const calls: Array<{ command: string; args: Record<string, unknown> }> = []
    setBridge({
      invoke(command, args) {
        calls.push({ command, args })
        return Promise.resolve(1)
      },
    })

    await archiveRecord('tasks', 'task-1', BRAIN_A)
    await archiveConversation('conv-1', '2026-06-20T12:00:00.000Z', BRAIN_A)

    expect(calls).toHaveLength(2)
    expect(calls[0]?.args).toMatchObject({
      expectedDatabasePath: BRAIN_A.databasePath,
      expectedGeneration: BRAIN_A.generation,
    })
    const archiveParams = calls[0]?.args['params'] as unknown[]
    expect(archiveParams[0]).toBe(archiveParams[1])
    expect(calls[1]?.args).toMatchObject({
      expectedDatabasePath: BRAIN_A.databasePath,
      expectedGeneration: BRAIN_A.generation,
    })
  })

  it('isAppError validates AppErrorKind membership and db coerces bridge rejections', async () => {
    expect(isAppError({ kind: 'stale', message: 'changed' })).toBe(true)
    expect(isAppError({ kind: 'person', message: 'not an app error' })).toBe(false)

    setBridge({
      invoke() {
        return Promise.reject(new Error('unexpected boom'))
      },
    })
    await expect(db.selectFrom('people').select('id').execute()).rejects.toEqual({
      kind: 'unknown',
      message: 'unexpected boom',
    })
  })
})
