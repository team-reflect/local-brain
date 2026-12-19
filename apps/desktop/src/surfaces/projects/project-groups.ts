import { localDateString, type ProjectSummary } from '@local-brain/core'
import { addDaysToIsoDate } from '../../lib/date-format'

/** Group by local calendar boundaries so Sunday activity stays under Yesterday on Monday. */
export function groupProjectsByActivity<T extends Pick<ProjectSummary, 'name' | 'lastActivityAt'>>(
  projects: readonly T[],
  now: Date,
): Map<string, T[]> {
  const today = localDateString(now)
  const yesterday = addDaysToIsoDate(today, -1)
  const monday = addDaysToIsoDate(today, -((now.getDay() + 6) % 7))
  const lastMonday = addDaysToIsoDate(monday, -7)

  function heading(date: Date): string {
    if (Number.isNaN(date.getTime())) return 'No recent activity'
    const day = localDateString(date)
    if (day === today) return 'Updated today'
    if (day === yesterday) return 'Updated yesterday'
    if (day >= monday && day < today) return 'Updated this week'
    if (day >= lastMonday && day < monday) return 'Updated last week'
    const month = date.toLocaleDateString('en-US', {
      month: 'long',
      ...(date.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
    })
    return `Updated in ${month}`
  }

  const sorted = projects.map((project) => ({
    project,
    date: new Date(
      project.lastActivityAt.length === 10
        ? `${project.lastActivityAt}T00:00:00`
        : project.lastActivityAt,
    ),
  }))
  const time = (date: Date): number => (Number.isNaN(date.getTime()) ? -Infinity : date.getTime())
  sorted.sort((a, b) => time(b.date) - time(a.date) || a.project.name.localeCompare(b.project.name))
  const groups = new Map<string, T[]>()
  for (const { project, date } of sorted) {
    const label = heading(date)
    const group = groups.get(label)
    if (group) group.push(project)
    else groups.set(label, [project])
  }
  return groups
}
