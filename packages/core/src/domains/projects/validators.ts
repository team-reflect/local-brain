import type { Projects } from '@local-brain/db'
import type { NewRecord, RecordPatch } from '../../db/records'
import { squish, trimToNull } from '../../text/normalize'
import { requireText } from '../../validation'

export type NewProject = NewRecord<Projects>
export type ProjectPatch = RecordPatch<Projects>

function normalizeProjectFields<T extends NewProject | ProjectPatch>(input: T): T {
  const out = { ...input }
  if (input.name !== undefined) out.name = squish(requireText('name', input.name))
  if (input.kind !== undefined) out.kind = trimToNull(input.kind)
  if (input.summary !== undefined) out.summary = trimToNull(input.summary)
  if (input.notes !== undefined) out.notes = trimToNull(input.notes)
  return out
}

/** Normalize and validate a project write: `name` is required (non-blank). */
export function validateNewProject(input: NewProject): NewProject {
  const clean = normalizeProjectFields(input)
  return { ...clean, name: requireText('name', clean.name) }
}

export function validateProjectPatch(patch: ProjectPatch): ProjectPatch {
  return normalizeProjectFields(patch)
}
