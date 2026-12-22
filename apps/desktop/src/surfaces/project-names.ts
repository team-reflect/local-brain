import { useMemo } from 'react'
import type { Task } from '@local-brain/core'
import { useProjects } from '../lib/queries'

/** Names of the unarchived projects, keyed by project id. */
export function useProjectNamesById(): ReadonlyMap<string, string> {
  const projects = useProjects()
  return useMemo(
    () => new Map((projects.data ?? []).map((project) => [project.id, project.name])),
    [projects.data],
  )
}

/** A task's project name: the one read with the task, else the loaded project's. */
export function taskProjectName(
  task: Task,
  projectNames: ReadonlyMap<string, string>,
): string | null {
  return task.projectName ?? (task.projectId ? (projectNames.get(task.projectId) ?? null) : null)
}
