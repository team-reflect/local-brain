// Real-SQLite tests for Chat's stored-calendar fallback query.

import { beforeEach, describe, expect, it } from 'vitest'
import { createInteraction, createPerson } from '@local-brain/core'
import { freshDatabase, installSqliteBridge } from '../../db/sqlite-harness.mjs'
import { readChatCalendarEvents } from './calendar-reader'

const localIso = (...parts) => new Date(...parts).toISOString()

async function titles(options) {
  const result = await readChatCalendarEvents(options)
  expect(result.calendarSource).toBe('database')
  return result.events.map((event) => event.title)
}

describe('stored calendar fallback (real SQLite)', () => {
  beforeEach(() => {
    installSqliteBridge(freshDatabase())
  })

  it('matches queries regardless of accents and non-ASCII case', async () => {
    const elodieId = await createPerson({ fullName: 'Élodie Martin' })
    await createInteraction({
      kind: 'meeting',
      title: 'Déjeuner avec Élodie',
      occurredAt: localIso(2026, 10, 29, 12),
    })
    await createInteraction({
      kind: 'meeting',
      title: 'Point projet',
      bodyText: 'Relire la proposition de Élodie.',
      occurredAt: localIso(2026, 10, 29, 14),
    })
    await createInteraction({
      kind: 'meeting',
      title: 'Standup',
      occurredAt: localIso(2026, 10, 29, 9),
    })
    expect(elodieId).toBeTruthy()

    const day = { after: '2026-11-29', before: '2026-11-29' }
    for (const query of ['Élodie', 'élodie']) {
      expect(await titles({ ...day, query })).toEqual(['Déjeuner avec Élodie', 'Point projet'])
    }
    expect(await titles({ ...day, query: 'dejeuner' })).toEqual(['Déjeuner avec Élodie'])
    expect(await titles({ ...day, query: 'STAND' })).toEqual(['Standup'])
    expect(await titles({ ...day, query: '100%' })).toEqual([])
  })

  it('does not list an event that ended at midnight on the following day', async () => {
    await createInteraction({
      kind: 'event',
      title: 'Late dinner',
      occurredAt: localIso(2026, 10, 28, 22),
      endedAt: localIso(2026, 10, 29),
    })
    await createInteraction({
      kind: 'event',
      title: 'Overnight train',
      occurredAt: localIso(2026, 10, 28, 23),
      endedAt: localIso(2026, 10, 29, 7),
    })
    await createInteraction({
      kind: 'event',
      title: 'Midnight launch',
      occurredAt: localIso(2026, 10, 29),
      endedAt: localIso(2026, 10, 29),
    })

    expect(await titles({ after: '2026-11-29', before: '2026-11-29' })).toEqual([
      'Overnight train',
      'Midnight launch',
    ])
    expect(await titles({ after: '2026-11-28', before: '2026-11-28' })).toEqual([
      'Late dinner',
      'Overnight train',
    ])
  })
})
