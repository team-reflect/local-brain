import type { DatabaseIdentity } from '../../db/identity'
import { archiveRecord, insertRecord, updateRecord } from '../../db/records'
import {
  validateNewProject,
  validateProjectPatch,
  type NewProject,
  type ProjectPatch,
} from './validators'

export type { NewProject, ProjectPatch } from './validators'

/** Create a project, optionally rejecting the write after a brain switch. */
export function createProject(input: NewProject, expectedIdentity?: DatabaseIdentity): Promise<string> {
  return insertRecord('projects', validateNewProject(input), expectedIdentity)
}

/** Update a project, optionally pinned to a captured brain identity. */
export function updateProject(
  id: string,
  patch: ProjectPatch,
  expectedIdentity?: DatabaseIdentity,
): Promise<number> {
  return updateRecord('projects', id, validateProjectPatch(patch), expectedIdentity)
}

export function archiveProject(
  id: string,
  expectedIdentity?: DatabaseIdentity,
): Promise<number> {
  return archiveRecord('projects', id, expectedIdentity)
}
