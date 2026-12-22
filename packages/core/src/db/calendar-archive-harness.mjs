// EventKit + SQLite bridge and event fixtures for the calendar archival tests.

import { setBridge } from '../index'

function toSqlParam(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'object') return JSON.stringify(value)
  return value
}

export function installCalendarSqliteBridge(sqlite, state) {
  const activeIdentity = state.identity ?? { databasePath: '/test/brain.sqlite', generation: 1 }

  function checkIdentity(args) {
    if (
      args.expectedDatabasePath !== undefined &&
      (args.expectedDatabasePath !== activeIdentity.databasePath ||
        args.expectedGeneration !== activeIdentity.generation)
    ) {
      throw { kind: 'stale', message: 'The active brain changed while this operation was in flight.' }
    }
  }

  setBridge({
    invoke(command, args) {
      if (command === 'active_database_identity' || command === 'embed_database_identity') {
        return Promise.resolve({ ...activeIdentity })
      }
      if (command === 'db_query') {
        checkIdentity(args)
        return Promise.resolve(sqlite.prepare(args.sql).all(...args.params.map(toSqlParam)))
      }
      if (command === 'db_execute') {
        checkIdentity(args)
        return Promise.resolve(Number(sqlite.prepare(args.sql).run(...args.params.map(toSqlParam)).changes))
      }
      if (command === 'db_batch') {
        checkIdentity(args)
        sqlite.exec('BEGIN')
        try {
          const affected = args.statements.map((stmt) =>
            Number(sqlite.prepare(stmt.sql).run(...stmt.params.map(toSqlParam)).changes),
          )
          sqlite.exec('COMMIT')
          return Promise.resolve(affected)
        } catch (error) {
          sqlite.exec('ROLLBACK')
          return Promise.reject(error)
        }
      }
      if (command === 'calendar_authorization_status') return Promise.resolve(state.authStatus ?? 'fullAccess')
      if (command === 'calendar_list_calendars') return Promise.resolve(state.calendars ?? [])
      if (command === 'calendar_list_events') return Promise.resolve(state.events ?? [])
      return Promise.reject(new Error(`unexpected command: ${command}`))
    },
  })
}

export function makeAttendee(name, email, overrides = {}) {
  return { name, email, isCurrentUser: false, isPerson: true, status: 'accepted', ...overrides }
}

export function makeEvent(overrides = {}) {
  return {
    id: 'evt-1',
    calendarId: 'cal-work',
    calendarTitle: 'alex@picardo.health',
    calendarSource: 'alex@picardo.health',
    calendarColor: '#0b8043',
    title: 'Product Sync',
    startsAt: Date.parse('2026-11-28T16:00:00.000Z'),
    endsAt: Date.parse('2026-11-28T17:00:00.000Z'),
    allDay: false,
    recurring: false,
    availability: 'busy',
    canceled: false,
    location: null,
    url: null,
    notes: null,
    organizer: null,
    attendees: [],
    ...overrides,
  }
}
