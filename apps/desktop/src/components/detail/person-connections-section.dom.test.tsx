// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useState, type ReactNode } from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import type {
  NewPersonRelationship,
  Person,
  PersonConnectionSummary,
  PersonRelationshipView,
} from '@local-brain/core'
import { renderWithProviders } from '../../test/utils'
import { PersonConnectionsSection } from './person-connections-section'

let mockRelationships: PersonRelationshipView[] = []
let mockConnections: PersonConnectionSummary[] = []
let mockPeople: Person[] = []
const upsertMutateAsync = vi.fn<(input: NewPersonRelationship) => Promise<unknown>>()
const deleteMutate = vi.fn<(id: string) => void>()

vi.mock('../../lib/queries', () => ({
  usePersonRelationships: () => ({
    data: mockRelationships,
    isLoading: false,
    isError: false,
    error: null,
  }),
  usePersonConnections: () => ({
    data: mockConnections,
    isLoading: false,
    isError: false,
    error: null,
  }),
  usePeople: (_options: unknown, enabled = true) => ({
    data: enabled ? mockPeople : undefined,
    isLoading: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  }),
  useUpsertPersonRelationship: () => ({
    mutateAsync: upsertMutateAsync,
    isPending: false,
    isError: false,
    error: null,
    reset: vi.fn(),
  }),
  useDeletePersonRelationship: () => ({
    mutate: deleteMutate,
    isPending: false,
    isError: false,
    error: null,
    reset: vi.fn(),
    variables: undefined,
  }),
}))

function makePerson(id: string, fullName: string): Person {
  return {
    id,
    fullName,
    preferredName: null,
    headline: null,
    summary: null,
    primaryEmail: null,
    primaryPhone: null,
    location: null,
    city: null,
    region: null,
    country: null,
    timezone: null,
    linkedinUrl: null,
    website: null,
    importantDatesJson: null,
    notes: null,
    isSelf: 0,
    currentTitle: null,
    currentDepartment: null,
    currentOrganizationId: null,
    roleFamily: null,
    seniority: null,
    lastInteractionAt: null,
    lastSeenAt: null,
    relationshipStrength: null,
    createdAt: '2026-06-01T00:00:00.000Z',
    updatedAt: '2026-06-01T00:00:00.000Z',
    archivedAt: null,
  }
}

beforeEach(() => {
  upsertMutateAsync.mockReset()
  upsertMutateAsync.mockResolvedValue({ id: 'rel-new' })
  deleteMutate.mockReset()
  mockPeople = [
    makePerson('p1', 'Ada Lovelace'),
    makePerson('p2', 'Grace Hopper'),
    makePerson('p3', 'Alan Turing'),
  ]
  mockRelationships = [
    {
      id: 'rel-1',
      personId: 'p1',
      otherPersonId: 'p2',
      otherPersonName: 'Grace Hopper',
      otherPersonHeadline: 'Compiler pioneer',
      otherPersonStrength: 4,
      kind: 'introduced_by',
      direction: 'directed',
      role: 'outgoing',
      strength: 5,
      effectiveStrength: 5,
      confidence: 1,
      startedOn: null,
      endedOn: null,
      notes: 'Introduced at the Royal Society',
      evidenceRefId: 'ev-1',
      evidence: {
        evidenceRefId: 'ev-1',
        chunkId: 'chunk-1',
        recordType: 'interaction',
        recordId: 'int-royal',
        recordTitle: 'Royal Society Dinner',
        snippet: 'Grace introduced Ada at the Royal Society.',
      },
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    },
  ]
  mockConnections = [
    {
      personId: 'p3',
      name: 'Alan Turing',
      headline: 'Mathematician',
      relationshipStrength: 4,
      score: 78,
      strength: 4,
      summary: '3 shared meetings · Bletchley Park',
      explicitKinds: [],
      sharedInteractionCount: 3,
      smallGroupInteractionCount: 3,
      latestInteractionId: 'int-1',
      latestInteractionTitle: 'Research seminar',
      sharedOrganizations: ['Bletchley Park'],
      sharedProjects: [],
      isSelf: false,
      isMutualWithSelf: true,
      selfTieScore: 82,
    },
  ]
})

/** Reuses one section instance across people, as a route change does. */
function PersonSwitcher(): ReactNode {
  const [personId, setPersonId] = useState('p1')
  return (
    <>
      {['p1', 'p2'].map((id) => (
        <button key={id} type="button" onClick={() => setPersonId(id)}>
          View {id}
        </button>
      ))}
      <PersonConnectionsSection personId={personId} onOpenPerson={vi.fn()} />
    </>
  )
}

function openFormWithDraft(personId: string, notes: string): void {
  fireEvent.click(screen.getByRole('button', { name: 'Add connection' }))
  fireEvent.change(screen.getByLabelText('Person'), { target: { value: personId } })
  fireEvent.change(screen.getByLabelText('Connection notes'), { target: { value: notes } })
}

function notesValue(): string {
  return (screen.getByLabelText('Connection notes') as HTMLInputElement).value
}

describe('PersonConnectionsSection', () => {
  it('renders explicit relationships with direction cue, notes, strength, and inferred mutual connections', () => {
    const onOpenPerson = vi.fn()
    const onOpenEvidence = vi.fn()
    renderWithProviders(
      <PersonConnectionsSection
        personId="p1"
        personName="Ada Lovelace"
        onOpenPerson={onOpenPerson}
        onOpenEvidence={onOpenEvidence}
      />,
    )

    // Explicit relationship details
    expect(screen.getByRole('button', { name: 'Grace Hopper' })).toBeDefined()
    expect(screen.getByText('Introduced by')).toBeDefined()
    expect(screen.getByLabelText('Outgoing')).toBeDefined()
    expect(screen.getByText('Introduced at the Royal Society')).toBeDefined()
    expect(screen.getByRole('img', { name: 'Relationship strength 5 of 5' })).toBeDefined()

    // Clicking the backing evidence citation opens that source record.
    fireEvent.click(screen.getByRole('button', { name: 'Royal Society Dinner' }))
    expect(onOpenEvidence).toHaveBeenCalledWith('interaction', 'int-royal')

    // Inferred / mutual connection details (both explicit Grace with strength 4 and inferred Alan show Mutual)
    expect(screen.getByRole('button', { name: 'Alan Turing' })).toBeDefined()
    expect(screen.getAllByText('Mutual')).toHaveLength(2)
    expect(screen.getByText('3 shared meetings · Bletchley Park')).toBeDefined()

    // Clicking a counterparty or inferred connection opens their dossier.
    fireEvent.click(screen.getByRole('button', { name: 'Grace Hopper' }))
    expect(onOpenPerson).toHaveBeenCalledWith('p2')
    fireEvent.click(screen.getByRole('button', { name: 'Alan Turing' }))
    expect(onOpenPerson).toHaveBeenCalledWith('p3')
  })

  it('supports adding an explicit connection excluding the current person and deleting an existing one', async () => {
    renderWithProviders(
      <PersonConnectionsSection personId="p1" personName="Ada Lovelace" onOpenPerson={vi.fn()} />,
    )

    // Delete existing relationship
    fireEvent.click(
      screen.getByRole('button', { name: 'Remove Introduced by connection with Grace Hopper' }),
    )
    expect(deleteMutate).toHaveBeenCalledWith('rel-1')

    // Open inline add-connection editor
    fireEvent.click(screen.getByRole('button', { name: 'Add connection' }))
    const personSelect = screen.getByLabelText('Person') as HTMLSelectElement
    const optionValues = [...personSelect.options].map((option) => option.value)
    expect(optionValues).not.toContain('p1')
    expect(optionValues).toContain('p3')

    fireEvent.change(personSelect, { target: { value: 'p3' } })
    fireEvent.change(screen.getByLabelText('Relationship kind'), {
      target: { value: 'close_friend' },
    })
    fireEvent.change(screen.getByLabelText('Strength'), { target: { value: '5' } })
    fireEvent.change(screen.getByLabelText('Connection notes'), {
      target: { value: 'Collaborated on proofs' },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(upsertMutateAsync).toHaveBeenCalledWith({
        fromPersonId: 'p1',
        toPersonId: 'p3',
        kind: 'close_friend',
        strength: 5,
        notes: 'Collaborated on proofs',
        endedOn: null,
      })
    })
  })

  it('keeps the form and its draft when saving fails, and clears the draft on cancel', async () => {
    upsertMutateAsync.mockRejectedValueOnce(new Error('disk full'))
    renderWithProviders(<PersonConnectionsSection personId="p1" onOpenPerson={vi.fn()} />)

    openFormWithDraft('p3', 'Kept draft')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(upsertMutateAsync).toHaveBeenCalledOnce())
    await act(async () => {})
    expect(notesValue()).toBe('Kept draft')

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('form', { name: 'Add connection' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Add connection' }))
    expect(notesValue()).toBe('')
    expect((screen.getByLabelText('Person') as HTMLSelectElement).value).toBe('')
  })

  it('discards the open form and its draft when the viewed person changes', () => {
    renderWithProviders(<PersonSwitcher />)

    openFormWithDraft('p3', 'Draft for Ada')
    fireEvent.click(screen.getByRole('button', { name: 'View p2' }))
    expect(screen.queryByRole('form', { name: 'Add connection' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Add connection' }))
    expect(notesValue()).toBe('')
    const options = [...(screen.getByLabelText('Person') as HTMLSelectElement).options]
    expect(options.map((option) => option.value)).toEqual(['', 'p1', 'p3'])
  })

  it.each([
    { path: ['View p2'], label: 'another person' },
    { path: ['View p2', 'View p1'], label: 'the same person after a round trip' },
  ])('does not let an in-flight save close the form opened for $label', async ({ path }) => {
    let finishSave: () => void = () => {}
    upsertMutateAsync.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSave = () => resolve({ id: 'rel-new' })
        }),
    )
    renderWithProviders(<PersonSwitcher />)

    openFormWithDraft('p3', 'First save')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(upsertMutateAsync).toHaveBeenCalledWith(expect.objectContaining({ fromPersonId: 'p1' }))

    for (const name of path) fireEvent.click(screen.getByRole('button', { name }))
    openFormWithDraft('p3', 'Second draft')
    await act(async () => finishSave())

    expect(notesValue()).toBe('Second draft')
  })

  it('closes the form after its own save succeeds', async () => {
    renderWithProviders(<PersonConnectionsSection personId="p1" onOpenPerson={vi.fn()} />)
    openFormWithDraft('p3', 'Done')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(screen.queryByRole('form', { name: 'Add connection' })).toBeNull(),
    )
  })

  it('leaves blank strength and notes out so re-adding a pair cannot erase them', async () => {
    renderWithProviders(
      <PersonConnectionsSection personId="p1" personName="Ada Lovelace" onOpenPerson={vi.fn()} />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Add connection' }))
    fireEvent.change(screen.getByLabelText('Person'), { target: { value: 'p2' } })
    fireEvent.change(screen.getByLabelText('Connection notes'), { target: { value: '   ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(upsertMutateAsync).toHaveBeenCalledOnce())
    expect(upsertMutateAsync.mock.calls[0]?.[0]).toStrictEqual({
      fromPersonId: 'p1',
      toPersonId: 'p2',
      kind: 'friend',
      endedOn: null,
    })
  })
})
