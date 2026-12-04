import { db } from '../../db/client'
import { getDocument } from '../../domains/documents/getters'
import {
  getInteraction,
  getInteractionEventDetail,
} from '../../domains/interactions/getters'
import { getMemory } from '../../domains/memories/getters'
import { getOrganization } from '../../domains/organizations/getters'
import {
  getPerson,
  listPersonAffiliations,
  listPersonEmails,
  listPersonPhones,
} from '../../domains/people/getters'
import { getProject } from '../../domains/projects/getters'
import { listPersonRelationships } from '../../domains/relationships/getters'
import { getTask, listTaskAssignees } from '../../domains/tasks/getters'
import type { SourceRecordType } from '../../retrieval/types'
import {
  aiNoteSummary,
  assetSummary,
  extractedFactSummary,
  interactionTranscriptSummary,
  organizationProfileSummary,
  type RecordSummary,
} from './record-summary-derived'
import { cleanMetadata, parseJsonField } from './record-summary-metadata'
import { isVisibleArchived } from './record-visibility'

export type { RecordSummary } from './record-summary-derived'

async function personSummary(id: string): Promise<RecordSummary | undefined> {
  const [person, emails, phones, affiliations, relationships] = await Promise.all([
    getPerson(id),
    listPersonEmails(id),
    listPersonPhones(id),
    listPersonAffiliations(id),
    listPersonRelationships(id),
  ])
  if (!person || !isVisibleArchived(person)) return undefined

  return {
    title: person.fullName,
    date: person.lastInteractionAt ?? person.updatedAt,
    metadata: cleanMetadata({
      preferredName: person.preferredName,
      headline: person.headline,
      summary: person.summary,
      notes: person.notes,
      primaryEmail: person.primaryEmail,
      primaryPhone: person.primaryPhone,
      location: person.location,
      city: person.city,
      region: person.region,
      country: person.country,
      timezone: person.timezone,
      linkedinUrl: person.linkedinUrl,
      website: person.website,
      isSelf: Boolean(person.isSelf),
      currentOrganizationId: person.currentOrganizationId,
      currentTitle: person.currentTitle,
      currentDepartment: person.currentDepartment,
      roleFamily: person.roleFamily,
      seniority: person.seniority,
      lastInteractionAt: person.lastInteractionAt,
      relationshipStrength: person.relationshipStrength,
      emails: emails.map((email) => ({
        email: email.email,
        label: email.label,
        isPrimary: Boolean(email.isPrimary),
      })),
      phones: phones.map((phone) => ({
        phone: phone.phone,
        label: phone.label,
        isPrimary: Boolean(phone.isPrimary),
      })),
      affiliations: affiliations.map((affiliation) => ({
        organizationId: affiliation.organizationId,
        organizationName: affiliation.organizationName,
        title: affiliation.title,
        department: affiliation.department,
        role: affiliation.role,
        startedOn: affiliation.startedOn,
        endedOn: affiliation.endedOn,
        isCurrent: Boolean(affiliation.isCurrent),
        isPrimary: Boolean(affiliation.isPrimary),
      })),
      relationships: relationships.map((relationship) => ({
        otherPersonId: relationship.otherPersonId,
        otherPersonName: relationship.otherPersonName,
        kind: relationship.kind,
        direction: relationship.direction,
        role: relationship.role,
        strength: relationship.effectiveStrength,
        startedOn: relationship.startedOn,
        endedOn: relationship.endedOn,
        notes: relationship.notes,
      })),
      createdAt: person.createdAt,
      updatedAt: person.updatedAt,
    }),
  }
}

async function organizationSummary(id: string): Promise<RecordSummary | undefined> {
  const organization = await getOrganization(id)
  if (!organization || !isVisibleArchived(organization)) return undefined
  return {
    title: organization.name,
    date: organization.updatedAt,
    metadata: cleanMetadata({
      kind: organization.kind,
      domain: organization.domain,
      headline: organization.headline,
      summary: organization.summary,
      website: organization.website,
      industry: organization.industry,
      location: organization.location,
      hqCity: organization.hqCity,
      hqRegion: organization.hqRegion,
      hqCountry: organization.hqCountry,
      notes: organization.notes,
      createdAt: organization.createdAt,
      updatedAt: organization.updatedAt,
    }),
  }
}

async function projectSummary(id: string): Promise<RecordSummary | undefined> {
  const project = await getProject(id)
  if (!project || !isVisibleArchived(project)) return undefined
  return {
    title: project.name,
    date: project.targetDate ?? project.updatedAt,
    metadata: cleanMetadata({
      status: project.status,
      kind: project.kind,
      summary: project.summary,
      notes: project.notes,
      startedOn: project.startedOn,
      targetDate: project.targetDate,
      completedOn: project.completedOn,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
    }),
  }
}

async function taskSummary(id: string): Promise<RecordSummary | undefined> {
  const [task, assignees] = await Promise.all([getTask(id), listTaskAssignees(id)])
  if (!task || !isVisibleArchived(task)) return undefined
  return {
    title: task.title,
    date: task.dueAt ?? task.scheduledFor ?? task.updatedAt,
    metadata: cleanMetadata({
      status: task.status,
      priority: task.priority,
      description: task.description,
      projectId: task.projectId,
      dueAt: task.dueAt,
      scheduledFor: task.scheduledFor,
      completedAt: task.completedAt,
      originDocumentId: task.originDocumentId,
      originInteractionId: task.originInteractionId,
      sourceRecordType: task.sourceRecordType,
      sourceRecordId: task.sourceRecordId,
      assignees,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
    }),
  }
}

async function documentSummary(id: string): Promise<RecordSummary | undefined> {
  const document = await getDocument(id)
  if (!document || !isVisibleArchived(document)) return undefined
  return {
    title: document.title,
    date: document.occurredAt ?? document.authoredAt ?? document.updatedAt,
    metadata: cleanMetadata({
      kind: document.kind,
      summary: document.summary,
      mimeType: document.mimeType,
      originalPath: document.originalPath,
      originalUrl: document.originalUrl,
      contentHash: document.contentHash,
      authoredAt: document.authoredAt,
      occurredAt: document.occurredAt,
      createdAt: document.createdAt,
      updatedAt: document.updatedAt,
    }),
  }
}

async function listResolvedInteractionParticipants(interactionId: string) {
  return db
    .selectFrom('interactionParticipants')
    .leftJoin('people', (join) =>
      join
        .onRef('people.id', '=', 'interactionParticipants.personId')
        .on('people.archivedAt', 'is', null),
    )
    .select([
      'interactionParticipants.personId',
      'interactionParticipants.role',
      'interactionParticipants.handle',
      'interactionParticipants.displayName',
      'people.fullName as personName',
    ])
    .where('interactionParticipants.interactionId', '=', interactionId)
    .orderBy('interactionParticipants.createdAt', 'asc')
    .execute()
}

async function interactionSummary(id: string): Promise<RecordSummary | undefined> {
  const [interaction, participants, eventDetail] = await Promise.all([
    getInteraction(id),
    listResolvedInteractionParticipants(id),
    getInteractionEventDetail(id),
  ])
  if (!interaction || !isVisibleArchived(interaction)) return undefined

  return {
    title: interaction.title,
    date: interaction.occurredAt ?? interaction.updatedAt,
    metadata: cleanMetadata({
      kind: interaction.kind,
      summary: interaction.summary,
      occurredAt: interaction.occurredAt,
      endedAt: interaction.endedAt,
      durationSeconds: interaction.durationSeconds,
      location: interaction.location,
      externalId: interaction.externalId,
      originalPath: interaction.originalPath,
      originalUrl: interaction.originalUrl,
      contentHash: interaction.contentHash,
      metadata: parseJsonField(interaction.metadataJson),
      participants: participants.map((row) => ({
        personId: row.personId,
        name: row.personName ?? row.displayName ?? row.handle,
        role: row.role,
        handle: row.handle,
        displayName: row.displayName,
      })),
      event: eventDetail,
      createdAt: interaction.createdAt,
      updatedAt: interaction.updatedAt,
    }),
  }
}

async function memorySummary(id: string): Promise<RecordSummary | undefined> {
  const memory = await getMemory(id)
  if (!memory || !isVisibleArchived(memory)) return undefined
  return {
    title: memory.claim,
    date: memory.validFrom ?? memory.updatedAt,
    metadata: cleanMetadata({
      kind: memory.kind,
      claim: memory.claim,
      confidence: memory.confidence,
      validFrom: memory.validFrom,
      validTo: memory.validTo,
      promotedFromFactId: memory.promotedFromFactId,
      createdAt: memory.createdAt,
      updatedAt: memory.updatedAt,
    }),
  }
}

export function recordSummary(
  recordType: SourceRecordType,
  recordId: string,
): Promise<RecordSummary | undefined> {
  switch (recordType) {
    case 'person':
      return personSummary(recordId)
    case 'organization':
      return organizationSummary(recordId)
    case 'organization_profile':
      return organizationProfileSummary(recordId)
    case 'project':
      return projectSummary(recordId)
    case 'task':
      return taskSummary(recordId)
    case 'document':
      return documentSummary(recordId)
    case 'interaction':
      return interactionSummary(recordId)
    case 'interaction_transcript':
      return interactionTranscriptSummary(recordId)
    case 'ai_note':
      return aiNoteSummary(recordId)
    case 'extracted_fact':
      return extractedFactSummary(recordId)
    case 'memory':
      return memorySummary(recordId)
    case 'asset':
      return assetSummary(recordId)
  }
}
