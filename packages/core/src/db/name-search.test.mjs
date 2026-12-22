// Real-SQLite tests for palette name search: ranking, identifiers, accents, scope.

import { beforeEach, describe, expect, it } from 'vitest'
import {
  createInteraction,
  createOrganization,
  createPerson,
  createTask,
  globalSearch,
  paletteSearch,
} from '@local-brain/core'
import { freshDatabase, installSqliteBridge } from './sqlite-harness.mjs'

describe('name search (real SQLite)', () => {
  beforeEach(() => {
    installSqliteBridge(freshDatabase())
  })

  it('ranks the name being typed ahead of incidental substring matches', async () => {
    for (const fullName of [
      'Aidan Fox', 'Bogdan Ilic', 'Brendan Hale', 'Brendan Yu', 'Caden Dancer', 'Cordana Fae',
    ]) {
      await createPerson({ fullName })
    }
    const danId = await createPerson({ fullName: 'Dan Montgomery-Smith', primaryEmail: 'dan@x.com' })

    expect((await globalSearch('dan'))[0]?.id).toBe(danId)
    expect((await globalSearch('Dan Montgomery-Smith'))[0]?.id).toBe(danId)
  })

  it('finds people by email or preferred name and organizations by domain', async () => {
    const personId = await createPerson({
      fullName: 'Robert Smith',
      preferredName: 'Bobby',
      primaryEmail: 'rsmith@example.com',
    })
    const organizationId = await createOrganization({ name: 'Globex', domain: 'gbx.io' })

    expect((await globalSearch('rsmith@example.com')).map((h) => h.id)).toEqual([personId])
    expect((await globalSearch('bobby')).map((h) => h.id)).toEqual([personId])
    expect((await globalSearch('gbx.io')).map((h) => h.id)).toEqual([organizationId])
  })

  it('matches names regardless of accents and non-ASCII case', async () => {
    const elodie = await createPerson({ fullName: 'Élodie Martin' })
    const jose = await createPerson({ fullName: 'José García' })
    const plain = await createPerson({ fullName: 'Zoe Hart' })

    for (const query of ['élodie', 'ÉLODIE', 'elodie']) {
      expect((await globalSearch(query)).map((h) => h.id)).toEqual([elodie])
    }
    expect((await globalSearch('jose garcia')).map((h) => h.id)).toEqual([jose])
    expect((await globalSearch('zoë')).map((h) => h.id)).toEqual([plain])
    expect(await globalSearch('%')).toEqual([])
    expect(await globalSearch('*')).toEqual([])
  })

  it('applies a palette type scope before the result limit', async () => {
    for (let index = 0; index < 8; index += 1) {
      await createInteraction({ kind: 'meeting', title: `Budget sync ${index}` })
    }
    const emailId = await createInteraction({
      kind: 'Email',
      title: 'Contractor thread',
      bodyText: 'We can stretch the budget a little.',
    })
    for (let index = 0; index < 9; index += 1) {
      await createTask({ title: `Budget task ${index}` })
    }

    const emails = await paletteSearch('budget', {
      kinds: ['interaction'],
      interactionKinds: ['email'],
    })
    expect(emails.map((hit) => hit.id)).toEqual([emailId])
    expect(await paletteSearch('budget', { kinds: ['task'] })).toHaveLength(9)
  })
})
