import { useMemo, useState, type FormEvent, type ReactNode } from 'react'
import {
  CANONICAL_RELATIONSHIP_KINDS,
  defaultStrengthForKind,
  formatRelationshipKindLabel,
  type CanonicalRelationshipKind,
} from '@local-brain/core'
import { usePeople, useUpsertPersonRelationship } from '../../lib/queries'
import { controlClass, sectionLabel } from '../../lib/ui'
import { Button } from '../button'
import { NativeSelect } from '../ui/native-select'
import { StrengthMeter } from './strength-meter'

const STRENGTH_OPTIONS = [
  { value: '5', label: '5 — Closest' },
  { value: '4', label: '4 — Strong' },
  { value: '3', label: '3 — Regular' },
  { value: '2', label: '2 — Light' },
  { value: '1', label: '1 — Distant' },
] as const

interface AddConnectionFormProps {
  personId: string
  personName?: string
  /** Called after a successful save and when the user cancels. */
  onClose: () => void
}

/**
 * Inline editor for one new explicit relationship. Mount it only while the user
 * is adding: unmounting is what clears the draft and any save error.
 */
export function AddConnectionForm({
  personId,
  personName,
  onClose,
}: AddConnectionFormProps): ReactNode {
  const [selectedPersonId, setSelectedPersonId] = useState('')
  const [kind, setKind] = useState<CanonicalRelationshipKind>('friend')
  const [strengthInput, setStrengthInput] = useState('')
  const [notes, setNotes] = useState('')
  const peopleQuery = usePeople()
  const upsert = useUpsertPersonRelationship()

  const candidatePeople = useMemo(
    () =>
      (peopleQuery.data ?? [])
        .filter((person) => person.id !== personId)
        .sort((a, b) => a.fullName.localeCompare(b.fullName)),
    [peopleQuery.data, personId],
  )

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (!selectedPersonId) return
    try {
      await upsert.mutateAsync({
        fromPersonId: personId,
        toPersonId: selectedPersonId,
        kind,
        // Re-adding a saved pair reactivates it; blanks must not erase what it holds.
        ...(strengthInput !== '' ? { strength: Number(strengthInput) } : {}),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
        endedOn: null,
      })
      onClose()
    } catch {
      // Mutation error state is rendered inline below.
    }
  }

  const defaultKindStrength = defaultStrengthForKind(kind)
  const previewStrength = strengthInput === '' ? defaultKindStrength : Number(strengthInput)

  return (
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
          onClick={onClose}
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
  )
}
