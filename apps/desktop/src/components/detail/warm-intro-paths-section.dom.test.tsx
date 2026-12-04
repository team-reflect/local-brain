// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, screen } from '@testing-library/react'
import type { IntroPathResult, IntroTarget } from '@local-brain/core'
import { renderWithProviders } from '../../test/utils'
import { WarmIntroPathsSection } from './warm-intro-paths-section'

let mockIntroResult: IntroPathResult | undefined = undefined
const useIntroPathsSpy = vi.fn()

vi.mock('../../lib/queries', () => ({
  useIntroPaths: (target: IntroTarget | null, options?: unknown) => {
    useIntroPathsSpy(target, options)
    return {
      data: mockIntroResult,
      isLoading: false,
      isError: false,
      error: null,
    }
  },
}))

beforeEach(() => {
  mockIntroResult = undefined
  useIntroPathsSpy.mockClear()
})

describe('WarmIntroPathsSection', () => {
  it('renders direct and 2-hop warm intro paths on Person pages with clickable connectors', () => {
    mockIntroResult = {
      selfId: 'self',
      target: { kind: 'person', id: 'p-target', name: 'Grace Hopper', found: true },
      paths: [
        {
          hops: [
            {
              fromPersonId: 'self',
              toPersonId: 'p-target',
              fromName: 'You',
              toName: 'Grace Hopper',
              score: 88,
              strength: 5,
              summary: 'Friend · 2 shared meetings',
              explicitKinds: ['friend'],
              sharedInteractionCount: 2,
              smallGroupInteractionCount: 2,
              latestInteractionId: 'int-1',
              latestInteractionTitle: 'Coffee',
              sharedOrganizations: [],
              sharedProjects: [],
            },
          ],
          nodeIds: ['self', 'p-target'],
          connectors: [],
          targetPerson: {
            id: 'p-target',
            name: 'Grace Hopper',
            headline: 'Compiler lead',
            relationshipStrength: 5,
          },
          targetAffiliation: null,
          hopCount: 1,
          overallScore: 88,
          strength: 5,
          isDirect: true,
          summary: 'Direct connection with Grace Hopper (Friend · 2 shared meetings)',
        },
        {
          hops: [
            {
              fromPersonId: 'self',
              toPersonId: 'p-conn',
              fromName: 'You',
              toName: 'Ada Lovelace',
              score: 92,
              strength: 5,
              summary: 'Close friend',
              explicitKinds: ['close_friend'],
              sharedInteractionCount: 4,
              smallGroupInteractionCount: 4,
              latestInteractionId: null,
              latestInteractionTitle: null,
              sharedOrganizations: [],
              sharedProjects: [],
            },
            {
              fromPersonId: 'p-conn',
              toPersonId: 'p-target',
              fromName: 'Ada Lovelace',
              toName: 'Grace Hopper',
              score: 70,
              strength: 4,
              summary: 'Colleague · Acme Labs',
              explicitKinds: ['colleague'],
              sharedInteractionCount: 1,
              smallGroupInteractionCount: 1,
              latestInteractionId: null,
              latestInteractionTitle: null,
              sharedOrganizations: ['Acme Labs'],
              sharedProjects: [],
            },
          ],
          nodeIds: ['self', 'p-conn', 'p-target'],
          connectors: [
            {
              id: 'p-conn',
              name: 'Ada Lovelace',
              headline: 'Principal researcher',
              relationshipStrength: 5,
            },
          ],
          targetPerson: {
            id: 'p-target',
            name: 'Grace Hopper',
            headline: 'Compiler lead',
            relationshipStrength: 5,
          },
          targetAffiliation: null,
          hopCount: 2,
          overallScore: 65,
          strength: 4,
          isDirect: false,
          summary: 'Via Ada Lovelace → Grace Hopper',
        },
      ],
    }

    const onOpenPerson = vi.fn()
    renderWithProviders(
      <WarmIntroPathsSection
        target={{ kind: 'person', id: 'p-target' }}
        limit={4}
        onOpenPerson={onOpenPerson}
      />,
    )

    expect(useIntroPathsSpy).toHaveBeenCalledWith(
      { kind: 'person', id: 'p-target' },
      { maxHops: 2, limit: 4 },
    )
    expect(screen.getByRole('heading', { name: 'Warm intro paths' })).toBeDefined()
    expect(screen.getByText('Direct')).toBeDefined()
    expect(screen.getByText('Friend · 2 shared meetings')).toBeDefined()
    expect(screen.getByText('You → Ada Lovelace')).toBeDefined()
    expect(screen.getByText('Ada Lovelace → Grace Hopper')).toBeDefined()
    expect(screen.getByText('5/5')).toBeDefined()
    expect(screen.getByText('4/5')).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: 'Ada Lovelace' }))
    expect(onOpenPerson).toHaveBeenCalledWith('p-conn')
  })

  it('renders direct contacts and 2-hop warm paths with Current/Alumni badges on Organization pages', () => {
    mockIntroResult = {
      selfId: 'self',
      target: { kind: 'organization', id: 'org-1', name: 'Acme Labs', found: true },
      paths: [
        {
          hops: [
            {
              fromPersonId: 'self',
              toPersonId: 'p-direct',
              fromName: 'You',
              toName: 'Ada Lovelace',
              score: 90,
              strength: 5,
              summary: 'Cofounder',
              explicitKinds: ['cofounder'],
              sharedInteractionCount: 5,
              smallGroupInteractionCount: 5,
              latestInteractionId: null,
              latestInteractionTitle: null,
              sharedOrganizations: [],
              sharedProjects: [],
            },
          ],
          nodeIds: ['self', 'p-direct'],
          connectors: [],
          targetPerson: {
            id: 'p-direct',
            name: 'Ada Lovelace',
            headline: 'CTO',
            relationshipStrength: 5,
          },
          targetAffiliation: {
            organizationId: 'org-1',
            organizationName: 'Acme Labs',
            title: 'CTO',
            role: 'executive',
            isCurrent: true,
            weight: 1,
          },
          hopCount: 1,
          overallScore: 90,
          strength: 5,
          isDirect: true,
          summary: 'Direct connection with Ada Lovelace (CTO at Acme Labs)',
        },
        {
          hops: [
            {
              fromPersonId: 'self',
              toPersonId: 'p-conn',
              fromName: 'You',
              toName: 'Alan Turing',
              score: 80,
              strength: 4,
              summary: 'Friend',
              explicitKinds: ['friend'],
              sharedInteractionCount: 2,
              smallGroupInteractionCount: 2,
              latestInteractionId: null,
              latestInteractionTitle: null,
              sharedOrganizations: [],
              sharedProjects: [],
            },
            {
              fromPersonId: 'p-conn',
              toPersonId: 'p-alum',
              fromName: 'Alan Turing',
              toName: 'Grace Hopper',
              score: 70,
              strength: 4,
              summary: 'Classmate',
              explicitKinds: ['classmate'],
              sharedInteractionCount: 0,
              smallGroupInteractionCount: 0,
              latestInteractionId: null,
              latestInteractionTitle: null,
              sharedOrganizations: [],
              sharedProjects: [],
            },
          ],
          nodeIds: ['self', 'p-conn', 'p-alum'],
          connectors: [
            {
              id: 'p-conn',
              name: 'Alan Turing',
              headline: 'Advisor',
              relationshipStrength: 4,
            },
          ],
          targetPerson: {
            id: 'p-alum',
            name: 'Grace Hopper',
            headline: 'VP Engineering',
            relationshipStrength: 2,
          },
          targetAffiliation: {
            organizationId: 'org-1',
            organizationName: 'Acme Labs',
            title: 'Former VP Engineering',
            role: 'engineering',
            isCurrent: false,
            weight: 0.6,
          },
          hopCount: 2,
          overallScore: 54,
          strength: 3,
          isDirect: false,
          summary: 'Via Alan Turing → Grace Hopper (Former VP Engineering at Acme Labs, former)',
        },
      ],
    }

    const onOpenPerson = vi.fn()
    renderWithProviders(
      <WarmIntroPathsSection
        target={{ kind: 'organization', id: 'org-1' }}
        limit={6}
        onOpenPerson={onOpenPerson}
      />,
    )

    expect(screen.getByRole('heading', { name: 'Ways in' })).toBeDefined()
    expect(screen.getByText('CTO')).toBeDefined()
    expect(screen.getByText('Current')).toBeDefined()
    expect(screen.getByText('Former VP Engineering')).toBeDefined()
    expect(screen.getByText('Alumni')).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: 'Ada Lovelace' }))
    expect(onOpenPerson).toHaveBeenCalledWith('p-direct')
    fireEvent.click(screen.getByRole('button', { name: 'Alan Turing' }))
    expect(onOpenPerson).toHaveBeenCalledWith('p-conn')
    fireEvent.click(screen.getByRole('button', { name: 'Grace Hopper' }))
    expect(onOpenPerson).toHaveBeenCalledWith('p-alum')
  })

  it('renders nothing when no paths are found', () => {
    mockIntroResult = {
      selfId: 'self',
      target: { kind: 'person', id: 'p-empty', name: 'Nobody', found: true },
      paths: [],
    }
    const { container } = renderWithProviders(
      <WarmIntroPathsSection target={{ kind: 'person', id: 'p-empty' }} onOpenPerson={vi.fn()} />,
    )
    expect(container.textContent).toBe('')
  })
})
