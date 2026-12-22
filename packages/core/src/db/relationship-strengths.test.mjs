// The 0010 rewrite of `relationship_strengths` must score exactly like the 0008
// definition it replaced, for the view itself and for the people getters.

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { getPerson, getSelf, listPeople } from '@local-brain/core'
import { freshDatabase, installSqliteBridge } from './sqlite-harness.mjs'

const PEOPLE = 120
const INTERACTIONS = 700
const NOW = Date.now()
const HOUR = 3_600_000

const migration0008 = readFileSync(
  new URL('../../../../crates/brain-schema/migrations/0008_person_relationships.sql', import.meta.url),
  'utf8',
)
const PREVIOUS_VIEW = migration0008.slice(migration0008.indexOf('CREATE VIEW relationship_strengths'))

/** Repeatable pseudo-random numbers in [0, 1). */
function randomSource(seed) {
  let state = seed
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

function seedNetwork(database, { selfArchived }) {
  const random = randomSource(7)
  const pick = (values) => values[Math.floor(random() * values.length)]
  // Low ids are busy and high ids quiet. The half-hour offset keeps every date
  // away from a day boundary, so scores cannot change while the test runs.
  const personId = () => `p${Math.floor(PEOPLE * random() ** 3)}`
  const daysAgo = (days) => new Date(NOW - (Math.floor(days) * 24 - 0.5) * HOUR).toISOString()
  const date = () => {
    const iso = daysAgo(random() * 900 - 60)
    return pick([iso, iso, iso, iso.replace('Z', '+09:00'), iso.slice(0, 4), 'unknown', null])
  }
  const archived = () => (random() < 0.1 ? daysAgo(1) : null)
  const insert = (table, row) =>
    database
      .prepare(`INSERT OR IGNORE INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`)
      .run(...Object.values(row))

  for (let index = 0; index < PEOPLE; index += 1) {
    insert('people', {
      id: `p${index}`,
      full_name: `Person ${index}`,
      is_self: index === 0 ? 1 : 0,
      last_interaction_at: date(),
      archived_at: index === 0 ? (selfArchived ? daysAgo(1) : null) : archived(),
    })
  }
  for (let index = 0; index < INTERACTIONS; index += 1) {
    insert('interactions', { id: `i${index}`, title: 'Sync', occurred_at: date(), archived_at: archived() })
    for (let slot = 0; slot < 3; slot += 1) {
      insert('interaction_participants', {
        id: `ip${index}-${slot}`,
        interaction_id: `i${index}`,
        person_id: random() < 0.1 ? null : personId(),
        display_name: 'Guest',
      })
    }
  }
  for (let index = 0; index < 200; index += 1) {
    const status = pick(['open', 'in_progress', 'done', 'cancelled'])
    insert('tasks', { id: `t${index}`, title: 'Follow up', status, archived_at: archived() })
    insert('task_people', { id: `tp${index}`, task_id: `t${index}`, person_id: personId() })
  }
  for (let index = 0; index < 200; index += 1) {
    const other = `p${1 + Math.floor((PEOPLE - 1) * random())}`
    const [from, to] = pick([['p0', other], [other, 'p0'], [personId(), other]])
    if (from === to) continue
    insert('person_relationships', {
      id: `r${index}`,
      from_person_id: from,
      to_person_id: to,
      kind: pick(['spouse', 'cofounder', 'colleague', 'knows', 'something_else']),
      direction: pick(['directed', 'undirected']),
      strength: random() < 0.4 ? 1 + Math.floor(random() * 5) : null,
      ended_on: random() < 0.2 ? '2024-01-01' : null,
    })
  }
}

describe.each([{ selfArchived: false }, { selfArchived: true }])(
  'relationship_strengths after 0010 (self archived: $selfArchived)',
  ({ selfArchived }) => {
    async function readEverything(database) {
      const asOf = new Date(NOW).toISOString()
      const everyone = await listPeople({ asOf, includeArchived: true })
      return {
        view: database.prepare('SELECT * FROM relationship_strengths ORDER BY person_id').all(),
        name: await listPeople({ asOf }),
        strength: await listPeople({ asOf, sort: 'strength', limit: 40 }),
        recent: await listPeople({ asOf, sort: 'recent', limit: 40 }),
        single: await Promise.all(everyone.map((person) => getPerson(person.id, { asOf }))),
        self: await getSelf({ asOf }),
      }
    }

    it('returns the same scores and people as the previous definition', async () => {
      const database = freshDatabase()
      seedNetwork(database, { selfArchived })
      installSqliteBridge(database)
      const current = await readEverything(database)
      database.exec('DROP VIEW relationship_strengths')
      database.exec(PREVIOUS_VIEW)
      const previous = await readEverything(database)

      expect(current).toEqual(previous)
      // The fixture must reach every score, or equality would prove little.
      expect(new Set(current.view.map((row) => row.relationship_strength))).toEqual(
        new Set([null, 1, 2, 3, 4, 5]),
      )
      database.close()
    })
  },
)
