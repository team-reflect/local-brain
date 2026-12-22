import { useCallback, useEffect, useRef, useState } from 'react'
import { localDateString, type Task, type TaskPatch } from '@local-brain/core'
import { localCalendarDay } from '../../lib/date-format'
import { useUpdateTask, type TaskWithIdentity } from '../../lib/queries'
import { errorMessage } from '../../lib/utils'

export interface TaskForm {
  title: string
  description: string
  status: string
  priority: string
  projectId: string
  dueAt: string
  scheduledFor: string
  completedAt: string
}

interface DraftSnapshot {
  form: TaskForm
  error: string | null
  saveState: 'idle' | 'saving' | 'error'
}

export interface TaskDraft extends DraftSnapshot {
  patchForm: (patch: Partial<TaskForm>) => void
  flush: () => Promise<void>
}

/**
 * Autosave for one keyed task editor. A write sends only the fields that differ
 * from the last known stored values; edits made during it become the next write.
 * Refreshed records merge into every field the user has not touched. Blur and
 * unmount flush the same draft.
 */
export function useTaskDraft(task: TaskWithIdentity): TaskDraft {
  const [snapshot, setSnapshot] = useState<DraftSnapshot>(() => ({
    form: stateFromTask(task),
    error: null,
    saveState: 'idle',
  }))
  const state = useRef({
    form: snapshot.form,
    saved: snapshot.form,
    /** Latest record received, with its timestamps untruncated. */
    task: task as Task,
    /** Fields in the pending write, or `null` when none is running. */
    writing: null as ReadonlySet<keyof TaskForm> | null,
    revision: 0,
    failure: null as string | null,
    timer: undefined as ReturnType<typeof setTimeout> | undefined,
    mounted: false,
    databaseIdentity: task.databaseIdentity,
  }).current
  const updateTask = useUpdateTask(task.id, state.databaseIdentity)
  const mutateAsync = updateTask.mutateAsync

  const publish = useCallback((): void => {
    if (!state.mounted) return
    const dirty = changedFields(state.form, state.saved).length > 0
    const error = validateForm(state.form) ?? (dirty ? state.failure : null)
    setSnapshot({
      form: state.form,
      error,
      saveState: error ? 'error' : state.writing || dirty ? 'saving' : 'idle',
    })
  }, [state])

  const mergeStored = useCallback((): void => {
    const stored = stateFromTask(state.task)
    const form = { ...state.form }
    const saved = { ...state.saved }
    for (const key of TASK_FORM_FIELDS) {
      // This record may predate the pending write, so it cannot speak for its fields.
      if (state.writing?.has(key)) continue
      if (form[key] === saved[key]) {
        // Saving trims text; adopting that would eat a space while the user types.
        if (form[key].trim() === stored[key]) continue
        form[key] = stored[key]
      }
      saved[key] = stored[key]
    }
    state.form = form
    state.saved = saved
  }, [state])

  const flush = useCallback(async (): Promise<void> => {
    clearTimeout(state.timer)
    if (state.writing) return
    const attempted = state.form
    const fields = changedFields(attempted, state.saved)
    if (validateForm(attempted) || fields.length === 0) {
      publish()
      return
    }

    const attemptedRevision = state.revision
    const knownTask = state.task
    state.writing = new Set(fields)
    state.failure = null
    publish()
    let failure: string | null = null
    try {
      await mutateAsync(toTaskPatch(attempted, fields, state.task))
      const saved = { ...state.saved }
      for (const key of fields) saved[key] = attempted[key]
      state.saved = saved
    } catch (cause) {
      failure = errorMessage(cause)
    } finally {
      state.writing = null
      // Nothing was stored, so a record received meanwhile speaks for every field.
      if (failure !== null && state.task !== knownTask) mergeStored()
      // Compare revisions, not values: reverting an in-flight edit still needs a
      // write after that edit commits.
      if (state.revision !== attemptedRevision) void flush()
      else {
        state.failure = failure
        publish()
      }
    }
  }, [mergeStored, mutateAsync, publish, state])

  const flushRef = useRef(flush)
  useEffect(() => {
    flushRef.current = flush
  }, [flush])

  useEffect(() => {
    state.mounted = true
    return () => {
      state.mounted = false
      void flushRef.current()
    }
  }, [state])

  useEffect(() => {
    state.task = task
    mergeStored()
    publish()
  }, [mergeStored, publish, state, task])

  const patchForm = useCallback(
    (patch: Partial<TaskForm>): void => {
      state.form = { ...state.form, ...patch }
      state.revision += 1
      state.failure = null
      clearTimeout(state.timer)
      publish()
      if (!validateForm(state.form)) state.timer = setTimeout(() => void flushRef.current(), 350)
    },
    [publish, state],
  )

  return { ...snapshot, patchForm, flush }
}

function validateForm(form: TaskForm): string | null {
  if (!form.title.trim()) return 'Title is required'
  if (!form.priority.trim()) return null
  const priority = Number(form.priority)
  return Number.isInteger(priority) && priority >= 0 ? null : 'Priority must be a whole number'
}

const TASK_FORM_FIELDS = [
  'title',
  'description',
  'status',
  'priority',
  'projectId',
  'dueAt',
  'scheduledFor',
  'completedAt',
] as const satisfies ReadonlyArray<keyof TaskForm>

function changedFields(form: TaskForm, saved: TaskForm): Array<keyof TaskForm> {
  return TASK_FORM_FIELDS.filter((key) => form[key] !== saved[key])
}

function toTaskPatch(
  form: TaskForm,
  fields: ReadonlyArray<keyof TaskForm>,
  stored: Task,
): TaskPatch {
  const patch: TaskPatch = {}
  for (const field of fields) {
    switch (field) {
      case 'title':
        patch.title = form.title.trim()
        break
      case 'description':
        patch.description = form.description
        break
      case 'status':
        patch.status = form.status
        break
      case 'priority':
        patch.priority = form.priority.trim() === '' ? null : Number(form.priority)
        break
      case 'projectId':
        patch.projectId = form.projectId || null
        break
      case 'dueAt':
        patch.dueAt = form.dueAt || null
        break
      case 'scheduledFor':
        patch.scheduledFor = form.scheduledFor || null
        break
      case 'completedAt':
        patch.completedAt = form.completedAt || (form.status === 'done' ? todayDate() : null)
        break
    }
  }
  // updateTask stamps a new completion time when only the status is sent. Keep a
  // completion date the task already has, with its original time when known.
  if (patch.status === 'done' && patch.completedAt === undefined && form.completedAt) {
    patch.completedAt =
      localCalendarDay(stored.completedAt) === form.completedAt
        ? stored.completedAt
        : form.completedAt
  }
  return patch
}

function stateFromTask(task: Task): TaskForm {
  return {
    title: task.title,
    description: task.description ?? '',
    status: task.status,
    priority: task.priority == null ? '' : String(task.priority),
    projectId: task.projectId ?? '',
    dueAt: task.dueAt?.slice(0, 10) ?? '',
    scheduledFor: task.scheduledFor?.slice(0, 10) ?? '',
    completedAt: localCalendarDay(task.completedAt) ?? '',
  }
}

/** Local calendar date for a task's completion field. */
export function todayDate(): string {
  return localDateString()
}
