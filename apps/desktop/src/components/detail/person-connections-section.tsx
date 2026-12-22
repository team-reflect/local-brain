import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import {
  CANONICAL_RELATIONSHIP_KINDS,
  defaultStrengthForKind,
  formatRelationshipKindLabel,
  type CanonicalRelationshipKind,
  type PersonRelationshipView,
} from '@local-brain/core'
import { ArrowLeft, ArrowRight, FileText, Plus, Trash2 } from 'lucide-react'
import {
  useDeletePersonRelationship,
  usePeople,
  usePersonConnections,
  usePersonRelationships,
  useUpsertPersonRelationship,
} from '../../lib/queries'
import { controlClass, metaText, sectionLabel } from '../../lib/ui'
import { Badge } from '../badge'
import { Button } from '../button'
import { Section } from '../section'
import { NativeSelect } from '../ui/native-select'
import { StrengthMeter } from './strength-meter'

const NAVIGABLE_EVIDENCE_TYPES = new Set([
  'interaction',
  'document',
  'person',
  'organization',
  'project',
  'task',
])

const STRENGTH_OPTIONS = [
  { value: '5', label: '5 — Closest' },
  { value: '4', label: '4 — Strong' },
  { value: '3', label: '3 — Regular' },
  { value: '2', label: '2 — Light' },
  { value: '1', label: '1 — Distant' },
] as const

export interface PersonConnectionsSectionProps {
  personId: string
  personName?: string
  /** True when rendering the user's own `self` dossier (suppresses "Mutual" badge). */
  isSelf?: boolean
  onOpenPerson: (personId: string) => void
  onOpenEvidence?: (recordType: string, recordId: string) => void
}

function directionCue(
  relationship: PersonRelationshipView,
  personName?: string,
): { icon: ReactNode; label: string; title: string } | null {
  if (relationship.direction !== 'directed') return null
  const subject = personName ?? 'This person'
  if (relationship.role === 'outgoing') {
    return {
      icon: <ArrowRight aria-hidden className="size-3" />,
      label: 'Outgoing',
      title: `${subject} → ${relationship.otherPersonName}`,
    }
  }
  if (relationship.role === 'incoming') {
    return {
      icon: <ArrowLeft aria-hidden className="size-3" />,
      label: 'Incoming',
      title: `${relationship.otherPersonName} → ${subject}`,
    }
  }
  return null
}

/**
 * Explicit person-to-person relationships (with inline add/remove) plus top
 * inferred and mutual connections from the pairwise relationship graph.
 */
export function PersonConnectionsSection({
  personId,
  personName,
  isSelf = false,
  onOpenPerson,
  onOpenEvidence,
}: PersonConnectionsSectionProps): ReactNode {
  const [isAdding, setIsAdding] = useState(false)
  const [selectedPersonId, setSelectedPersonId] = useState('')
  const [kind, setKind] = useState<CanonicalRelationshipKind>('friend')
  const [strengthInput, setStrengthInput] = useState('')
  const [notes, setNotes] = useState('')
  const activePersonIdRef = useRef(personId)
  activePersonIdRef.current = personId
  const draftTokenRef = useRef(0)

  const relationshipsQuery = usePersonRelationships(personId)
  const connectionsQuery = usePersonConnections(personId, { limit: 6, excludeExplicit: true })
  const peopleQuery = usePeople({}, isAdding)
  const upsert = useUpsertPersonRelationship()
  const remove = useDeletePersonRelationship()

  useEffect(() => {
    draftTokenRef.current += 1
    setIsAdding(false)
    setSelectedPersonId('')
    setKind('friend')
    setStrengthInput('')
    setNotes('')
    upsert.reset()
    remove.reset()
    // Reset inline editor and mutation error state whenever the viewed person changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [personId])

  const explicitRelationships = relationshipsQuery.data ?? []
  const allConnections = connectionsQuery.data ?? []

  const mutualPersonIds = useMemo(() => {
    const ids = new Set<string>()
    for (const connection of allConnections) {
      if (connection.isMutualWithSelf) ids.add(connection.personId)
    }
    return ids
  }, [allConnections])

  const explicitCounterpartyIds = useMemo(
    () => new Set(explicitRelationships.map((rel) => rel.otherPersonId)),
    [explicitRelationships],
  )

  const inferredConnections = useMemo(
    () => allConnections.filter((conn) => !explicitCounterpartyIds.has(conn.personId)),
    [allConnections, explicitCounterpartyIds],
  )

  const candidatePeople = useMemo(
    () =>
      (peopleQuery.data ?? [])
        .filter((person) => person.id !== personId)
        .sort((a, b) => a.fullName.localeCompare(b.fullName)),
    [peopleQuery.data, personId],
  )

  const resetForm = (): void => {
    setSelectedPersonId('')
    setKind('friend')
    setStrengthInput('')
    setNotes('')
    upsert.reset()
  }

  const handleCancel = (): void => {
    resetForm()
    setIsAdding(false)
  }

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (!selectedPersonId) return
    const submittedPersonId = personId
    const submittedToken = draftTokenRef.current
    try {
      await upsert.mutateAsync({
        fromPersonId: submittedPersonId,
        toPersonId: selectedPersonId,
        kind,
        // Re-adding a saved pair reactivates it; blanks must not erase what it holds.
        ...(strengthInput !== '' ? { strength: Number(strengthInput) } : {}),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
        endedOn: null,
      })
      if (
        activePersonIdRef.current === submittedPersonId &&
        draftTokenRef.current === submittedToken
      ) {
        resetForm()
        setIsAdding(false)
      }
    } catch {
      // Mutation error state is rendered inline below.
    }
  }

  const defaultKindStrength = defaultStrengthForKind(kind)
  const previewStrength = strengthInput === '' ? defaultKindStrength : Number(strengthInput)

  return (
    <Section
      title="Connections"
      action={
        !isAdding ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              upsert.reset()
              setIsAdding(true)
            }}
            className="h-7 gap-1 px-2 text-xs"
          >
            <Plus aria-hidden className="size-3.5" />
            <span>Add connection</span>
          </Button>
        ) : null
      }
    >
      {isAdding ? (
        <form
          onSubmit={(event) => void handleSubmit(event)}
          aria-label="Add connection"
          className="lb-card-elevated flex flex-col gap-3 rounded-xl p-3.5"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground">
              {personName ? `Connect ${personName} with…` : 'New connection'}
            </span>
            <StrengthMeter strength={previewStrength} showLabel />
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <label className="flex flex-col gap-1">
              <span className={sectionLabel}>Person</span>
              <NativeSelect
                aria-label="Person"
                value={selectedPersonId}
                onChange={(event) => setSelectedPersonId(event.target.value)}
                disabled={peopleQuery.isLoading || upsert.isPending}
                required
              >
                <option value="">
                  {peopleQuery.isLoading ? 'Loading people…' : 'Select person…'}
                </option>
                {candidatePeople.map((candidate) => (
                  <option key={candidate.id} value={candidate.id}>
                    {candidate.fullName}
                  </option>
                ))}
              </NativeSelect>
            </label>

            <label className="flex flex-col gap-1">
              <span className={sectionLabel}>Relationship kind</span>
              <NativeSelect
                aria-label="Relationship kind"
                value={kind}
                onChange={(event) => setKind(event.target.value as CanonicalRelationshipKind)}
                disabled={upsert.isPending}
              >
                {CANONICAL_RELATIONSHIP_KINDS.map((option) => (
                  <option key={option} value={option}>
                    {formatRelationshipKindLabel(option)}
                  </option>
                ))}
              </NativeSelect>
            </label>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            <label className="flex flex-col gap-1">
              <span className={sectionLabel}>Strength</span>
              <NativeSelect
                aria-label="Strength"
                value={strengthInput}
                onChange={(event) => setStrengthInput(event.target.value)}
                disabled={upsert.isPending}
              >
                <option value="">Default ({defaultKindStrength}/5)</option>
                {STRENGTH_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </NativeSelect>
            </label>

            <label className="flex flex-col gap-1 sm:col-span-2">
              <span className={sectionLabel}>Notes</span>
              <input
                type="text"
                aria-label="Connection notes"
                value={notes}
                onChange={(event) => setNotes(event.target.value)}
                disabled={upsert.isPending}
                placeholder="How they know each other…"
                className={controlClass}
              />
            </label>
          </div>

          {peopleQuery.isError ? (
            <div role="alert" className="flex items-center justify-between gap-2 text-xs text-destructive">
              <span>
                {peopleQuery.error instanceof Error
                  ? peopleQuery.error.message
                  : 'Could not load people list.'}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => void peopleQuery.refetch()}
                className="h-6 px-2 text-xs"
              >
                Retry
              </Button>
            </div>
          ) : null}

          {upsert.isError ? (
            <p role="alert" className="text-xs text-destructive">
              {upsert.error instanceof Error
                ? upsert.error.message
                : 'Could not save connection.'}
            </p>
          ) : null}

          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={handleCancel}
              disabled={upsert.isPending}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              disabled={!selectedPersonId || upsert.isPending}
            >
              {upsert.isPending ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </form>
      ) : null}

      {remove.isError ? (
        <p role="alert" className="text-xs text-destructive">
          {remove.error instanceof Error ? remove.error.message : 'Could not remove connection.'}
        </p>
      ) : null}

      {explicitRelationships.length > 0 ? (
        <ul
          aria-label="Explicit relationships"
          className="divide-y divide-border/70 border-y border-border/70"
        >
          {explicitRelationships.map((rel) => {
            const direction = directionCue(rel, personName)
            const isMutual =
              !isSelf &&
              ((rel.otherPersonStrength !== null && rel.otherPersonStrength > 0) ||
                mutualPersonIds.has(rel.otherPersonId))
            const kindLabel = formatRelationshipKindLabel(rel.kind)
            const isDeleting = remove.isPending && remove.variables === rel.id
            return (
              <li
                key={rel.id}
                className="group flex items-start justify-between gap-3 py-2.5"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => onOpenPerson(rel.otherPersonId)}
                      className="cursor-pointer truncate text-left text-[13px] font-medium text-foreground underline-offset-2 hover:text-primary hover:underline"
                    >
                      {rel.otherPersonName}
                    </button>
                    <Badge tone="accent">{kindLabel}</Badge>
                    {direction ? (
                      <span
                        title={direction.title}
                        aria-label={direction.label}
                        className="inline-flex size-5 items-center justify-center rounded-full border border-border/70 bg-foreground/[0.03] text-muted-foreground"
                      >
                        {direction.icon}
                      </span>
                    ) : null}
                    {isMutual ? <Badge tone="neutral">Mutual</Badge> : null}
                    {rel.endedOn ? (
                      <span className={metaText}>Ended {rel.endedOn.slice(0, 10)}</span>
                    ) : null}
                  </div>
                  {rel.notes ? (
                    <p className="mt-1 whitespace-pre-wrap text-xs leading-5 text-muted-foreground">
                      {rel.notes}
                    </p>
                  ) : null}
                  {rel.evidence ? (
                    <div className="mt-1 flex items-center gap-1.5">
                      {onOpenEvidence && NAVIGABLE_EVIDENCE_TYPES.has(rel.evidence.recordType) ? (
                        <button
                          type="button"
                          onClick={() =>
                            onOpenEvidence(rel.evidence!.recordType, rel.evidence!.recordId)
                          }
                          title={rel.evidence.snippet || undefined}
                          className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded border border-border/70 bg-foreground/[0.03] px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
                        >
                          <FileText aria-hidden className="size-3 shrink-0 text-primary/80" />
                          <span className="truncate">
                            {rel.evidence.recordTitle ?? rel.evidence.recordType}
                          </span>
                        </button>
                      ) : (
                        <span
                          title={rel.evidence.snippet || undefined}
                          className="inline-flex max-w-full items-center gap-1 rounded border border-border/70 bg-foreground/[0.03] px-1.5 py-0.5 text-[11px] text-muted-foreground"
                        >
                          <FileText aria-hidden className="size-3 shrink-0 text-primary/80" />
                          <span className="truncate">
                            {rel.evidence.recordTitle ?? rel.evidence.recordType}
                          </span>
                        </span>
                      )}
                    </div>
                  ) : null}
                </div>

                <div className="flex shrink-0 items-center gap-2 pt-0.5">
                  <StrengthMeter strength={rel.effectiveStrength} />
                  <button
                    type="button"
                    onClick={() => remove.mutate(rel.id)}
                    disabled={isDeleting}
                    aria-label={`Remove ${kindLabel} connection with ${rel.otherPersonName}`}
                    title="Remove connection"
                    className="inline-flex size-6 cursor-default select-none items-center justify-center rounded-md text-muted-foreground opacity-40 transition-[color,background-color,opacity] group-hover:opacity-100 hover:bg-destructive/10 hover:text-destructive focus-visible:opacity-100 disabled:opacity-30"
                  >
                    <Trash2 aria-hidden className="size-3.5" />
                  </button>
                </div>
              </li>
            )
          })}
        </ul>
      ) : null}

      {inferredConnections.length > 0 ? (
        <div className="flex flex-col gap-1.5 pt-2">
          <p className={sectionLabel}>Inferred &amp; mutual connections</p>
          <ul
            aria-label="Inferred and mutual connections"
            className="divide-y divide-border/70 border-y border-border/70"
          >
            {inferredConnections.map((connection) => (
              <li
                key={connection.personId}
                className="flex items-start justify-between gap-3 py-2.5"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => onOpenPerson(connection.personId)}
                      className="cursor-pointer truncate text-left text-[13px] font-medium text-foreground underline-offset-2 hover:text-primary hover:underline"
                    >
                      {connection.name}
                    </button>
                    {!isSelf && connection.isMutualWithSelf ? (
                      <Badge tone="neutral">Mutual</Badge>
                    ) : null}
                  </div>
                  {connection.summary ? (
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">
                      {connection.summary}
                    </p>
                  ) : null}
                </div>
                <div className="shrink-0 pt-0.5">
                  <StrengthMeter strength={connection.strength} />
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {relationshipsQuery.isError || connectionsQuery.isError ? (
        <p role="alert" className="text-xs text-destructive">
          {relationshipsQuery.error instanceof Error
            ? relationshipsQuery.error.message
            : connectionsQuery.error instanceof Error
              ? connectionsQuery.error.message
              : 'Could not load connections.'}
        </p>
      ) : null}

      {!isAdding &&
      explicitRelationships.length === 0 &&
      inferredConnections.length === 0 &&
      !relationshipsQuery.isLoading &&
      !connectionsQuery.isLoading &&
      !relationshipsQuery.isError &&
      !connectionsQuery.isError ? (
        <p className="text-xs text-muted-foreground">No connections recorded yet.</p>
      ) : null}
    </Section>
  )
}
