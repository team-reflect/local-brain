import { sql, type Expression, type RawBuilder } from 'kysely'

/**
 * A stored date as a comparable instant. Dates are kept as given, so text order
 * is not time order (offsets), and some do not parse in full: those fall back to
 * their day rather than vanishing. A bare year needs its own case, because SQLite
 * reads "2026" as a day number. Twin of `julian_day_sql` in apps/cli/src/commands/mod.rs.
 */
export function julianDaySql(date: Expression<unknown>): RawBuilder<number> {
  return sql<number>`(CASE length(${date})
    WHEN 4 THEN julianday(${date} || '-01-01')
    ELSE COALESCE(julianday(${date}), julianday(substr(${date} || '-01', 1, 10)))
  END)`
}
