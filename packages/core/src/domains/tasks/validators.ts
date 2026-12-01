import type { Tasks } from '@local-brain/db'
import type { NewRecord, RecordPatch } from '../../db/records'
import { squish, trimToNull } from '../../text/normalize'
import { requireText, ValidationError } from '../../validation'
import { isTaskStatus, TASK_STATUSES, type TaskStatus } from './lifecycle'

export type NewTask = NewRecord<Tasks>
export type TaskPatch = RecordPatch<Tasks>

function validateStatus(value: string): TaskStatus {
  const status = value.trim().toLowerCase()
  if (!isTaskStatus(status)) {
    throw new ValidationError(`status must be one of: ${TASK_STATUSES.join(', ')}`)
  }
  return status
}

function normalizeTaskFields<T extends NewTask | TaskPatch>(input: T): T {
  const out = { ...input }
  if (input.title !== undefined) out.title = squish(requireText('title', input.title))
  if (input.description !== undefined) out.description = trimToNull(input.description)
  if (input.status !== undefined) out.status = validateStatus(input.status)
  return out
}

/** Normalize and validate a task write: `title` is required (non-blank). */
export function validateNewTask(input: NewTask): NewTask {
  const clean = normalizeTaskFields(input)
  return { ...clean, title: requireText('title', clean.title) }
}

export function validateTaskPatch(patch: TaskPatch): TaskPatch {
  return normalizeTaskFields(patch)
}
