import type { Project } from '@local-brain/core'

const CLOSED_STATUSES = new Set(['archived', 'completed', 'cancelled'])

/** The Archived filter also includes projects explicitly marked completed or cancelled. */
export function isArchivedProject(project: Project): boolean {
  return project.archivedAt !== null || CLOSED_STATUSES.has(project.status.toLowerCase())
}

/** Keep closed projects and their labels consistent between the overview and toolbar. */
export function projectStatus(project: Project): string {
  const status = project.status.toLowerCase()
  if (project.archivedAt && !CLOSED_STATUSES.has(status)) return 'Archived'
  return status.charAt(0).toUpperCase() + status.slice(1).replaceAll('_', ' ')
}
