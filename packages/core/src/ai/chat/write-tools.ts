import { tool } from 'ai'
import { z } from 'zod'
import type { DatabaseIdentity } from '../../db/identity'
import {
  createInteraction,
  type InteractionParticipantInput,
} from '../../domains/interactions/setters'
import {
  createMemory,
  updateMemory,
  type MemoryLinkInput,
} from '../../domains/memories/setters'
import {
  createOrganization,
  updateOrganization,
} from '../../domains/organizations/setters'
import { createPerson, updatePerson } from '../../domains/people/setters'
import { createProject, updateProject } from '../../domains/projects/setters'
import { upsertPersonRelationship } from '../../domains/relationships/setters'
import { TASK_STATUSES } from '../../domains/tasks/lifecycle'
import { completeTask, createTask, updateTask } from '../../domains/tasks/setters'
import { MEMORY_KINDS } from '../../extraction/contracts'
import { trimToNull } from '../../text/normalize'
import { ValidationError } from '../../validation'

const optionalString = z.string().optional()
const nullableString = z.string().nullable().optional()
const optionalNumber = z.number().nullable().optional()
const idField = z.string().min(1).describe('Existing Local Brain record id')
const memoryKind = z.enum(MEMORY_KINDS)

type DefinedProperties<T extends object> = {
  [K in keyof T as undefined extends T[K] ? never : K]: T[K]
} & {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>
}

function stripUndefined<T extends object>(input: T): DefinedProperties<T> {
  const output: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) output[key] = value
  }
  return output as DefinedProperties<T>
}

function identityArgs(identity: DatabaseIdentity | undefined): [] | [DatabaseIdentity] {
  return identity ? [identity] : []
}

function requireAffected(kind: string, action: string, id: string, affected: number): number {
  if (affected === 0) {
    throw new ValidationError(
      `No ${kind} was ${action}; check that "${id}" is still the correct id.`,
    )
  }
  return affected
}

export const createTaskSchema = z.object({
  title: z.string().min(1),
  description: nullableString,
  status: z.enum(TASK_STATUSES).optional(),
  priority: optionalNumber,
  projectId: nullableString.describe('Existing project id, or null to clear'),
  dueAt: nullableString.describe('Due date/time string stored as-is, usually ISO 8601'),
  scheduledFor: nullableString.describe('Scheduled date/time string stored as-is, usually ISO 8601'),
})
export const updateTaskSchema = createTaskSchema.partial().extend({ id: idField })
export const completeTaskSchema = z.object({
  id: idField,
  completedAt: optionalString.describe('Completion timestamp; omit to use the current time'),
})

export const createPersonSchema = z.object({
  fullName: z.string().min(1),
  preferredName: nullableString,
  headline: nullableString,
  summary: nullableString,
  primaryEmail: nullableString,
  primaryPhone: nullableString,
  location: nullableString,
  notes: nullableString,
})
export const updatePersonSchema = createPersonSchema.partial().extend({ id: idField })

export const createOrganizationSchema = z.object({
  name: z.string().min(1),
  kind: nullableString,
  domain: nullableString,
  headline: nullableString,
  summary: nullableString,
  website: nullableString,
  industry: nullableString,
  location: nullableString,
  notes: nullableString,
})
export const updateOrganizationSchema = createOrganizationSchema.partial().extend({ id: idField })

export const createProjectSchema = z.object({
  name: z.string().min(1),
  status: optionalString,
  kind: nullableString,
  summary: nullableString,
  notes: nullableString,
  startedOn: nullableString,
  targetDate: nullableString,
  completedOn: nullableString,
})
export const updateProjectSchema = createProjectSchema.partial().extend({ id: idField })

const interactionParticipantSchema = z.object({
  personId: optionalString.describe('Existing person id when known'),
  role: nullableString,
  handle: nullableString,
  displayName: nullableString,
  sourceId: nullableString,
})

const memorySubjectSchema = z.object({
  recordType: z.enum(['person', 'organization', 'project', 'task', 'document', 'interaction']),
  recordId: idField,
  role: nullableString,
})

export const logInteractionSchema = z.object({
  kind: optionalString.describe('Interaction kind, e.g. meeting, call, email, message, note'),
  title: nullableString,
  bodyText: nullableString,
  summary: nullableString,
  occurredAt: nullableString,
  endedAt: nullableString,
  location: nullableString,
  participants: z.array(interactionParticipantSchema).optional(),
})

export const rememberFactSchema = z.object({
  claim: z.string().min(1),
  kind: memoryKind.optional(),
  confidence: z.number().min(0).max(1).nullable().optional(),
  validFrom: nullableString,
  validTo: nullableString,
  subjects: z.array(memorySubjectSchema).optional(),
})

export const updateMemorySchema = rememberFactSchema
  .omit({ subjects: true })
  .partial()
  .extend({ id: idField })

export const upsertPersonRelationshipSchema = z.object({
  fromPersonId: idField.describe('First person record id (use the user self record id when connecting to the user)'),
  toPersonId: idField.describe('Second person record id'),
  kind: z
    .string()
    .min(1)
    .describe(
      'Relationship kind, e.g. close_friend, friend, family, spouse, partner, cofounder, colleague, former_coworker, classmate, neighbor, advisor, investor, mentor, reports_to, introduced_by',
    ),
  direction: z.enum(['undirected', 'directed']).optional(),
  strength: z.number().int().min(1).max(5).nullable().optional(),
  startedOn: nullableString,
  endedOn: nullableString,
  notes: nullableString,
})

export const CHAT_WRITE_TOOL_NAMES = [
  'create_task',
  'update_task',
  'complete_task',
  'create_person',
  'update_person',
  'create_organization',
  'update_organization',
  'create_project',
  'update_project',
  'log_interaction',
  'remember_fact',
  'update_memory',
  'upsert_person_relationship',
] as const

export type ChatWriteToolName = (typeof CHAT_WRITE_TOOL_NAMES)[number]

export interface ChatWriteToolOutput {
  kind: string
  action: string
  id: string
  affected?: number
}

export function isChatWriteToolName(name: string): name is ChatWriteToolName {
  return CHAT_WRITE_TOOL_NAMES.includes(name as ChatWriteToolName)
}

function toParticipantInput(
  participant: z.infer<typeof interactionParticipantSchema>,
): InteractionParticipantInput {
  return {
    ...(participant.personId !== undefined ? { personId: participant.personId } : {}),
    ...(participant.role ? { role: participant.role } : {}),
    ...(participant.handle ? { handle: participant.handle } : {}),
    ...(participant.displayName ? { displayName: participant.displayName } : {}),
    ...(participant.sourceId ? { sourceId: participant.sourceId } : {}),
  }
}

export async function executeChatWriteTool(
  toolName: ChatWriteToolName,
  input: Record<string, unknown>,
  expectedIdentity?: DatabaseIdentity,
): Promise<ChatWriteToolOutput> {
  switch (toolName) {
    case 'create_task': {
      const parsed = createTaskSchema.parse(input)
      const id = await createTask(stripUndefined(parsed), ...identityArgs(expectedIdentity))
      return { kind: 'task', action: 'created', id }
    }
    case 'update_task': {
      const { id, ...patch } = updateTaskSchema.parse(input)
      const affected = await updateTask(id, stripUndefined(patch), ...identityArgs(expectedIdentity))
      return { kind: 'task', action: 'updated', id, affected: requireAffected('task', 'updated', id, affected) }
    }
    case 'complete_task': {
      const { id, completedAt } = completeTaskSchema.parse(input)
      const affected = await completeTask(
        id,
        trimToNull(completedAt) ?? undefined,
        ...identityArgs(expectedIdentity),
      )
      return { kind: 'task', action: 'completed', id, affected: requireAffected('task', 'completed', id, affected) }
    }
    case 'create_person': {
      const parsed = createPersonSchema.parse(input)
      const id = await createPerson(stripUndefined(parsed), ...identityArgs(expectedIdentity))
      return { kind: 'person', action: 'created', id }
    }
    case 'update_person': {
      const { id, ...patch } = updatePersonSchema.parse(input)
      const affected = await updatePerson(id, stripUndefined(patch), ...identityArgs(expectedIdentity))
      return { kind: 'person', action: 'updated', id, affected: requireAffected('person', 'updated', id, affected) }
    }
    case 'create_organization': {
      const parsed = createOrganizationSchema.parse(input)
      const id = await createOrganization(stripUndefined(parsed), ...identityArgs(expectedIdentity))
      return { kind: 'organization', action: 'created', id }
    }
    case 'update_organization': {
      const { id, ...patch } = updateOrganizationSchema.parse(input)
      const affected = await updateOrganization(
        id,
        stripUndefined(patch),
        ...identityArgs(expectedIdentity),
      )
      return {
        kind: 'organization',
        action: 'updated',
        id,
        affected: requireAffected('organization', 'updated', id, affected),
      }
    }
    case 'create_project': {
      const parsed = createProjectSchema.parse(input)
      const id = await createProject(stripUndefined(parsed), ...identityArgs(expectedIdentity))
      return { kind: 'project', action: 'created', id }
    }
    case 'update_project': {
      const { id, ...patch } = updateProjectSchema.parse(input)
      const affected = await updateProject(id, stripUndefined(patch), ...identityArgs(expectedIdentity))
      return { kind: 'project', action: 'updated', id, affected: requireAffected('project', 'updated', id, affected) }
    }
    case 'log_interaction': {
      const { participants, ...parsed } = logInteractionSchema.parse(input)
      const id = await createInteraction(
        stripUndefined(parsed),
        (participants ?? []).map(toParticipantInput),
        ...identityArgs(expectedIdentity),
      )
      return { kind: 'interaction', action: 'created', id }
    }
    case 'remember_fact': {
      const { subjects, ...parsed } = rememberFactSchema.parse(input)
      const result = await createMemory(
        stripUndefined(parsed),
        (subjects ?? []).map<MemoryLinkInput>((subject) => ({
          recordType: subject.recordType,
          recordId: subject.recordId,
          role: subject.role ?? null,
        })),
        ...identityArgs(expectedIdentity),
      )
      return { kind: 'memory', action: result.created ? 'created' : 'existing', id: result.id }
    }
    case 'update_memory': {
      const { id, ...patch } = updateMemorySchema.parse(input)
      const affected = await updateMemory(id, stripUndefined(patch), ...identityArgs(expectedIdentity))
      return { kind: 'memory', action: 'updated', id, affected: requireAffected('memory', 'updated', id, affected) }
    }
    case 'upsert_person_relationship': {
      const parsed = upsertPersonRelationshipSchema.parse(input)
      const saved = await upsertPersonRelationship(
        stripUndefined(parsed),
        ...(expectedIdentity ? [{ databaseIdentity: expectedIdentity }] : []),
      )
      return { kind: 'relationship', action: 'saved', id: saved.id }
    }
  }
}

function makeWriteTool<TSchema extends z.ZodObject<z.ZodRawShape>>(
  name: ChatWriteToolName,
  action: string,
  inputSchema: TSchema,
  identity: DatabaseIdentity | undefined,
) {
  return tool({
    description: `${action} Requires explicit user approval before it changes Local Brain.`,
    inputSchema,
    needsApproval: true,
    execute: (input: z.infer<TSchema>) => executeChatWriteTool(name, input, identity),
  })
}

function createChatWriteTools(identity: DatabaseIdentity | undefined) {
  return {
    create_task: makeWriteTool(
      'create_task',
      'Create a task after the user asks to track a concrete follow-up or action item.',
      createTaskSchema,
      identity,
    ),
    update_task: makeWriteTool(
      'update_task',
      'Update an existing task by id. Only call this after resolving the task id; ask the user if the target is ambiguous.',
      updateTaskSchema,
      identity,
    ),
    complete_task: makeWriteTool(
      'complete_task',
      'Mark an existing task done by id.',
      completeTaskSchema,
      identity,
    ),
    create_person: makeWriteTool(
      'create_person',
      'Create a person record for a real person the user wants in the brain.',
      createPersonSchema,
      identity,
    ),
    update_person: makeWriteTool(
      'update_person',
      'Update an existing person by id. Only call this after resolving the person id; ask when ambiguous.',
      updatePersonSchema,
      identity,
    ),
    create_organization: makeWriteTool(
      'create_organization',
      'Create an organization record for a real company, group, or institution.',
      createOrganizationSchema,
      identity,
    ),
    update_organization: makeWriteTool(
      'update_organization',
      'Update an existing organization by id. Only call this after resolving the organization id; ask when ambiguous.',
      updateOrganizationSchema,
      identity,
    ),
    create_project: makeWriteTool(
      'create_project',
      'Create a project only when the user explicitly agrees to that project boundary.',
      createProjectSchema,
      identity,
    ),
    update_project: makeWriteTool(
      'update_project',
      'Update an existing project by id. Prefer list_projects to resolve project ids first.',
      updateProjectSchema,
      identity,
    ),
    log_interaction: makeWriteTool(
      'log_interaction',
      'Create an interaction note for a meeting, call, email, message, or other user-confirmed contact event.',
      logInteractionSchema,
      identity,
    ),
    remember_fact: makeWriteTool(
      'remember_fact',
      'Store a concise durable memory, optionally linked to existing people, organizations, projects, tasks, documents, or interactions.',
      rememberFactSchema,
      identity,
    ),
    update_memory: makeWriteTool(
      'update_memory',
      'Update an existing memory by id. Use this for correcting the claim, kind, confidence, or validity dates.',
      updateMemorySchema,
      identity,
    ),
    upsert_person_relationship: makeWriteTool(
      'upsert_person_relationship',
      'Save an explicit durable connection between two people (friend, cofounder, colleague, advisor, investor, mentor, introduced_by, etc.). Resolve both person ids first.',
      upsertPersonRelationshipSchema,
      identity,
    ),
  }
}

export type ChatWriteTools = ReturnType<typeof createChatWriteTools>

export function buildChatWriteTools(identity?: DatabaseIdentity): ChatWriteTools {
  return createChatWriteTools(identity)
}
