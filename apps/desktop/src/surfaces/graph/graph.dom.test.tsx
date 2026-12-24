// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import type { Graph, IntroPathResult, IntroTarget } from '@local-brain/core'
import { InspectorSheetProvider } from '../../components/inspector-sheet'
import { getProjectColor } from '../../lib/project-colors'
import { renderWithProviders } from '../../test/utils'
import { layoutGraph } from './graph-layout'
import { clip, DEFAULT_VISIBLE_LABELS } from './graph-nodes'
import { GraphSurface } from './index'

const BASE_GRAPH: Graph = {
  selfId: 'self',
  nodes: [
    { id: 'self', kind: 'self', label: 'You' },
    { id: 'p1', kind: 'person', label: 'Ada Lovelace', relationshipStrength: 5 },
    { id: 'p2', kind: 'person', label: 'Grace Hopper', relationshipStrength: 2 },
    { id: 'org1', kind: 'organization', label: 'Analytical Engines' },
    { id: 'org-orphan', kind: 'organization', label: 'Unlinked Corp' },
    { id: 'proj1', kind: 'project', label: 'Picardo Launch' },
    { id: 'task1', kind: 'task', label: 'Launch checklist' },
    { id: 'doc1', kind: 'document', label: 'Architecture Memo' },
    { id: 'm1', kind: 'memory', label: 'Prefers written summaries' },
  ],
  edges: [
    { source: 'self', target: 'p1', kind: 'knows' },
    { source: 'self', target: 'p2', kind: 'knows' },
    { source: 'self', target: 'proj1', kind: 'owns' },
    { source: 'p1', target: 'org1', kind: 'affiliation' },
    { source: 'proj1', target: 'task1', kind: 'task' },
    { source: 'p1', target: 'm1', kind: 'memory' },
    { source: 'self', target: 'p1', kind: 'interaction', weight: 3, interactionId: 'int1' },
    {
      source: 'p1',
      target: 'p2',
      kind: 'relationship',
      relationshipId: 'rel1',
      relationshipKind: 'colleague',
      direction: 'undirected',
      strength: 4,
    },
  ],
}

const GRACE_INTRO_RESULT: IntroPathResult = {
  selfId: 'self',
  target: { kind: 'person', id: 'p2', name: 'Grace Hopper', found: true },
  paths: [
    {
      hops: [
        {
          fromPersonId: 'self',
          toPersonId: 'p1',
          fromName: 'You',
          toName: 'Ada Lovelace',
          score: 90,
          strength: 5,
          summary: 'Close friend · 4 shared meetings',
          explicitKinds: ['close_friend'],
          sharedInteractionCount: 4,
          smallGroupInteractionCount: 4,
          latestInteractionId: 'int1',
          latestInteractionTitle: 'Coffee catchup',
          sharedOrganizations: [],
          sharedProjects: [],
        },
        {
          fromPersonId: 'p1',
          toPersonId: 'p2',
          fromName: 'Ada Lovelace',
          toName: 'Grace Hopper',
          score: 75,
          strength: 4,
          summary: 'Colleague',
          explicitKinds: ['colleague'],
          sharedInteractionCount: 0,
          smallGroupInteractionCount: 0,
          latestInteractionId: null,
          latestInteractionTitle: null,
          sharedOrganizations: [],
          sharedProjects: [],
        },
      ],
      nodeIds: ['self', 'p1', 'p2'],
      connectors: [
        {
          id: 'p1',
          name: 'Ada Lovelace',
          headline: 'Mathematician',
          relationshipStrength: 5,
        },
      ],
      targetPerson: {
        id: 'p2',
        name: 'Grace Hopper',
        headline: 'Compiler pioneer',
        relationshipStrength: 2,
      },
      targetAffiliation: null,
      hopCount: 2,
      overallScore: 68,
      strength: 4,
      isDirect: false,
      summary: 'Via Ada Lovelace → Grace Hopper',
    },
  ],
}

let activeMockGraph: Graph = BASE_GRAPH
let activeIntroResult: IntroPathResult | undefined = undefined
const useIntroPathsSpy = vi.fn()

vi.mock('../../lib/queries', () => ({
  useGraph: () => ({ data: activeMockGraph, isLoading: false, isError: false, error: null, refetch: vi.fn() }),
  useIntroPaths: (target: IntroTarget | null, options?: unknown) => {
    useIntroPathsSpy(target, options)
    return {
      data: target ? activeIntroResult : undefined,
      isLoading: false,
      isError: false,
      error: null,
    }
  },
}))

vi.mock('./graph-layout', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./graph-layout')>()
  return {
    ...actual,
    layoutGraph: vi.fn(actual.layoutGraph),
  }
})

const layoutGraphMock = vi.mocked(layoutGraph)

beforeEach(() => {
  activeMockGraph = BASE_GRAPH
  activeIntroResult = undefined
  useIntroPathsSpy.mockClear()
  layoutGraphMock.mockClear()
})

function renderGraphWithInspector() {
  return renderWithProviders(
    <InspectorSheetProvider
      renderers={{
        person: (id) => <div data-testid="inspector-body">Person dossier {id}</div>,
        organization: (id) => <div data-testid="inspector-body">Organization dossier {id}</div>,
        project: (id) => <div data-testid="inspector-body">Project dossier {id}</div>,
        interaction: (id) => <div data-testid="inspector-body">Interaction dossier {id}</div>,
        task: (id) => <div data-testid="inspector-body">Task dossier {id}</div>,
        document: (id) => <div data-testid="inspector-body">Document dossier {id}</div>,
      }}
    >
      <GraphSurface />
    </InspectorSheetProvider>,
  )
}

async function findGraphSvg(): Promise<SVGSVGElement> {
  return (await screen.findByRole('group', {
    name: 'User-centered knowledge graph',
  })) as unknown as SVGSVGElement
}

async function mockGraphBounds(rect?: { width: number; height: number }): Promise<SVGSVGElement> {
  const width = rect?.width ?? 880
  const height = rect?.height ?? 760
  const svg = await findGraphSvg()
  Object.defineProperty(svg, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      bottom: height,
      height,
      left: 0,
      right: width,
      top: 0,
      width,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }),
  })
  Object.defineProperty(svg, 'setPointerCapture', {
    configurable: true,
    value: vi.fn(),
  })
  Object.defineProperty(svg, 'releasePointerCapture', {
    configurable: true,
    value: vi.fn(),
  })
  return svg
}

function dispatchPointer(
  target: Element,
  type: string,
  init: { pointerId: number; clientX: number; clientY: number; button?: number; buttons?: number },
): void {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperties(event, {
    button: { value: init.button ?? 0 },
    buttons: { value: init.buttons ?? 1 },
    clientX: { value: init.clientX },
    clientY: { value: init.clientY },
    pointerId: { value: init.pointerId },
  })
  fireEvent(target, event)
}

describe('GraphSurface (Living Graph 2.0)', () => {
  it('defers graph layout until after the initial tab render', async () => {
    renderGraphWithInspector()

    expect(screen.getByRole('button', { name: 'Filters' })).toBeDefined()
    expect(screen.queryByRole('group', { name: 'Graph node filters' })).toBeNull()
    expect(screen.getByText('Loading…')).toBeDefined()
    expect(screen.queryByRole('group', { name: 'User-centered knowledge graph' })).toBeNull()
    expect(layoutGraphMock).not.toHaveBeenCalled()

    await findGraphSvg()

    expect(layoutGraphMock).toHaveBeenCalledTimes(1)
  })

  it('defaults to People, Orgs, and Projects only and hides 0-edge orphans until opted in', async () => {
    const { container } = renderGraphWithInspector()

    await findGraphSvg()

    expect(container.querySelector('[data-node-id="p1"]')?.textContent).toContain('AL')
    expect(container.querySelector('[data-node-id="org1"] svg')).toBeTruthy()
    expect(screen.getByPlaceholderText('Find in graph')).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }))
    // Primary kinds enabled by default
    expect(screen.getByRole('button', { name: 'People' }).getAttribute('aria-pressed')).toBe('true')
    expect(
      screen.getByRole('button', { name: 'Organizations' }).getAttribute('aria-pressed'),
    ).toBe('true')
    expect(screen.getByRole('button', { name: 'Projects' }).getAttribute('aria-pressed')).toBe(
      'true',
    )

    // Opt-in kinds disabled by default
    expect(screen.getByRole('button', { name: 'Tasks' }).getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByRole('button', { name: 'Documents' }).getAttribute('aria-pressed')).toBe(
      'false',
    )
    expect(screen.getByRole('button', { name: 'Interactions' }).getAttribute('aria-pressed')).toBe(
      'false',
    )
    expect(screen.getByRole('button', { name: 'Show unlinked' }).getAttribute('aria-pressed')).toBe(
      'false',
    )

    // Connected primary nodes visible; tasks, docs, memories, interaction lines, and 0-edge orphans hidden.
    expect(screen.getByText('Ada Lovelace')).toBeDefined()
    expect(screen.getByText('Analytical Engines')).toBeDefined()
    expect(screen.getByText('Picardo Launch')).toBeDefined()
    expect(screen.queryByText('Unlinked Corp')).toBeNull()
    expect(screen.queryByText('Launch checklist')).toBeNull()
    expect(screen.queryByText('Architecture Memo')).toBeNull()
    expect(screen.queryByText('Prefers written summaries')).toBeNull()
    expect(container.querySelector('line[stroke="#ec4899"]')).toBeNull()

    // Project node renders its deterministic getProjectColor ring.
    const projectColor = getProjectColor('Picardo Launch').hex
    const projectNode = container.querySelector('[data-node-id="proj1"]')
    expect(projectNode?.querySelector(`circle[stroke="${projectColor}"]`)).not.toBeNull()

    // Opting into Unlinked reveals the 0-edge orphan org.
    fireEvent.click(screen.getByRole('button', { name: 'Show unlinked' }))
    expect(await screen.findByText('Unlinked Corp')).toBeDefined()

    // Opting into Tasks reveals linked tasks.
    fireEvent.click(screen.getByRole('button', { name: 'Tasks' }))
    expect(await screen.findByText('Launch checklist')).toBeDefined()
  })

  it('culls low-rank labels at default zoom and reveals them on hover or zoom', async () => {
    const peopleCount = 40
    activeMockGraph = {
      selfId: 'self',
      nodes: [
        { id: 'self', kind: 'self', label: 'You' },
        ...Array.from({ length: peopleCount }, (_, index) => ({
          id: `person-${index}`,
          kind: 'person' as const,
          label: `Contact ${String(index).padStart(2, '0')}`,
        })),
      ],
      edges: Array.from({ length: peopleCount }, (_, index) => ({
        source: 'self',
        target: `person-${index}`,
        kind: 'knows' as const,
      })),
    }

    const { container } = renderGraphWithInspector()
    await findGraphSvg()

    const initialLabels = container.querySelectorAll('[data-testid="graph-nodes-layer"] [data-node-label]')
    expect(initialLabels.length).toBe(DEFAULT_VISIBLE_LABELS)

    // Zooming in reveals additional labels smoothly.
    const zoomIn = screen.getByRole('button', { name: 'Zoom in' })
    fireEvent.click(zoomIn)
    fireEvent.click(zoomIn)
    fireEvent.click(zoomIn)

    await waitFor(() => {
      const zoomedLabels = container.querySelectorAll('[data-testid="graph-nodes-layer"] [data-node-label]')
      expect(zoomedLabels.length).toBeGreaterThan(DEFAULT_VISIBLE_LABELS)
    })
  })

  it('spotlights the hovered node and its 1-hop neighborhood while dimming non-neighbors', async () => {
    const { container } = renderGraphWithInspector()
    await findGraphSvg()

    const adaNode = screen.getByRole('button', { name: 'Select person Ada Lovelace' })
    const orgNode = container.querySelector('[data-node-id="org1"]')
    const graceNode = container.querySelector('[data-node-id="p2"]')
    const projNode = container.querySelector('[data-node-id="proj1"]')

    fireEvent.pointerEnter(adaNode)

    // Ada (hovered), Analytical Engines, and Grace (connected via explicit relationship) stay un-dimmed; Picardo dims.
    expect(adaNode.getAttribute('data-dimmed')).toBe('false')
    expect(orgNode?.getAttribute('data-dimmed')).toBe('false')
    expect(graceNode?.getAttribute('data-dimmed')).toBe('false')
    expect(projNode?.getAttribute('data-dimmed')).toBe('true')
    expect(projNode?.getAttribute('opacity')).toBe('0.14')

    // Hover metadata displays relationship strength for person nodes.
    const metaPill = screen.getByTestId('graph-node-meta')
    expect(metaPill.textContent).toContain('Ada Lovelace')
    expect(metaPill.textContent).toContain('5/5')

    fireEvent.pointerLeave(adaNode)
    expect(projNode?.getAttribute('data-dimmed')).toBe('false')
    expect(projNode?.getAttribute('opacity')).toBe('1')
  })

  it('opens the slide-over inspector on node click without resetting pan or zoom', async () => {
    renderGraphWithInspector()

    const svg = await mockGraphBounds()
    const viewport = screen.getByTestId('graph-viewport')

    // Pan and zoom the canvas first.
    dispatchPointer(svg, 'pointerdown', { pointerId: 1, button: 0, clientX: 100, clientY: 100 })
    dispatchPointer(svg, 'pointermove', { pointerId: 1, clientX: 188, clientY: 120 })
    dispatchPointer(svg, 'pointerup', { pointerId: 1, clientX: 188, clientY: 120 })
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))

    const transformBeforeClick = viewport.getAttribute('transform')
    expect(transformBeforeClick).not.toBe('translate(0 0) scale(1)')

    // Click Ada Lovelace -> opens inspector dossier while preserving exact viewport transform.
    fireEvent.click(await screen.findByRole('button', { name: 'Select person Ada Lovelace' }))

    expect(await screen.findByTestId('inspector-body')).toBeDefined()
    expect(screen.getByText('Person dossier p1')).toBeDefined()
    expect(viewport.getAttribute('transform')).toBe(transformBeforeClick)
  })

  it('focuses and selects a node from the dock quick search and supports Fit reset', async () => {
    renderGraphWithInspector()
    await findGraphSvg()

    const searchInput = screen.getByRole('textbox', { name: 'Focus person, org, or project' })
    fireEvent.focus(searchInput)
    fireEvent.change(searchInput, { target: { value: 'Analytical' } })

    const option = await screen.findByRole('option', { name: /Analytical Engines/ })
    fireEvent.mouseDown(option)

    const viewport = screen.getByTestId('graph-viewport')
    expect(viewport.getAttribute('transform')).not.toBe('translate(0 0) scale(1)')
    expect(await screen.findByText('Organization dossier org1')).toBeDefined()

    // Close the inspector drawer, then Fit resets back to default viewport.
    fireEvent.click(screen.getByRole('button', { name: 'Close inspector' }))
    fireEvent.click(screen.getByRole('button', { name: 'Fit graph', hidden: true }))
    expect(viewport.getAttribute('transform')).toBe('translate(0 0) scale(1)')
  })

  it('pans the graph with pointer drag and defers pointer capture until a real drag', async () => {
    renderGraphWithInspector()

    const svg = await mockGraphBounds()
    const viewport = screen.getByTestId('graph-viewport')
    const setCapture = svg.setPointerCapture as unknown as ReturnType<typeof vi.fn>
    expect(viewport.getAttribute('transform')).toBe('translate(0 0) scale(1)')

    // Plain tap does not capture.
    dispatchPointer(svg, 'pointerdown', { pointerId: 1, button: 0, clientX: 100, clientY: 100 })
    dispatchPointer(svg, 'pointerup', { pointerId: 1, clientX: 100, clientY: 100 })
    expect(setCapture).not.toHaveBeenCalled()

    // Real drag captures and translates viewport.
    dispatchPointer(svg, 'pointerdown', { pointerId: 2, button: 0, clientX: 100, clientY: 100 })
    dispatchPointer(svg, 'pointermove', { pointerId: 2, clientX: 188, clientY: 100 })
    expect(setCapture).toHaveBeenCalledTimes(1)
    dispatchPointer(svg, 'pointerup', { pointerId: 2, clientX: 188, clientY: 100 })

    expect(viewport.getAttribute('transform')).toBe('translate(88 0) scale(1)')
  })

  it('stops panning when the pointer returns after a release outside the canvas', async () => {
    renderGraphWithInspector()

    const svg = await mockGraphBounds()
    const viewport = screen.getByTestId('graph-viewport')
    dispatchPointer(svg, 'pointerdown', { pointerId: 1, button: 0, clientX: 878, clientY: 100 })
    dispatchPointer(svg, 'pointermove', { pointerId: 1, buttons: 0, clientX: 400, clientY: 300 })
    dispatchPointer(svg, 'pointermove', { pointerId: 1, buttons: 0, clientX: 300, clientY: 300 })

    expect(viewport.getAttribute('transform')).toBe('translate(0 0) scale(1)')
  })

  it('keeps search results available after clearing the query', async () => {
    renderGraphWithInspector()
    await findGraphSvg()
    const input = screen.getByRole('textbox', { name: 'Focus person, org, or project' })

    vi.useFakeTimers()
    try {
      act(() => input.focus())
      fireEvent.change(input, { target: { value: 'zzz' } })
      // Pressing the button blurs the input; the click then focuses it again.
      act(() => input.blur())
      fireEvent.click(screen.getByRole('button', { name: 'Clear graph search' }))
      act(() => vi.advanceTimersByTime(200))
      fireEvent.change(input, { target: { value: 'ada' } })
      expect(screen.getByRole('option', { name: /Ada Lovelace/ })).toBeDefined()

      act(() => input.blur())
      act(() => vi.advanceTimersByTime(200))
      expect(screen.queryByRole('listbox')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('clips long labels without splitting an emoji', () => {
    expect(clip('Twenty characters ok🎉🎉🎉')).toBe('Twenty characters ok🎉…')
    expect(clip('Twenty characters ok🎉🎉')).toBe('Twenty characters ok🎉🎉')
  })

  it('maps pan through uniform letterbox scale and anchors wheel zoom on the cursor', async () => {
    renderGraphWithInspector()

    const svg = await mockGraphBounds({ width: 440, height: 760 })
    const viewport = screen.getByTestId('graph-viewport')

    dispatchPointer(svg, 'pointerdown', { pointerId: 1, button: 0, clientX: 100, clientY: 100 })
    dispatchPointer(svg, 'pointermove', { pointerId: 1, clientX: 188, clientY: 188 })
    dispatchPointer(svg, 'pointerup', { pointerId: 1, clientX: 188, clientY: 188 })
    expect(viewport.getAttribute('transform')).toBe('translate(176 176) scale(1)')

    // Reset and test cursor-anchored wheel zoom on letterboxed box.
    fireEvent.click(screen.getByRole('button', { name: 'Fit graph' }))
    fireEvent.wheel(svg, { deltaY: -100, clientX: 220, clientY: 200 })

    const match = /^translate\(([-\d.]+) ([-\d.]+)\) scale\(([\d.]+)\)$/.exec(
      viewport.getAttribute('transform') ?? '',
    )
    expect(match).not.toBeNull()
    const [, txRaw, tyRaw, sRaw] = match as RegExpExecArray
    const tx = Number(txRaw)
    const ty = Number(tyRaw)
    const scale = Number(sRaw)
    expect(scale).toBeGreaterThan(1)
    expect(tx + 440 * scale).toBeCloseTo(440, 5)
    expect(ty + 20 * scale).toBeCloseTo(20, 5)
  })

  it('does not open a node after dragging from it', async () => {
    renderGraphWithInspector()

    await mockGraphBounds()
    const person = await screen.findByText('Ada Lovelace')

    dispatchPointer(person, 'pointerdown', { pointerId: 1, button: 0, clientX: 100, clientY: 100 })
    dispatchPointer(person, 'pointermove', { pointerId: 1, clientX: 150, clientY: 100 })
    dispatchPointer(person, 'pointerup', { pointerId: 1, clientX: 150, clientY: 100 })
    fireEvent.click(person)

    expect(screen.queryByTestId('inspector-body')).toBeNull()
  })

  it('opens interaction edges in the inspector when Interactions filter is opted in', async () => {
    const { container } = renderGraphWithInspector()

    await findGraphSvg()
    expect(container.querySelector('line[stroke="#ec4899"]')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Filters' }))
    fireEvent.click(screen.getByRole('button', { name: 'Interactions' }))

    await waitFor(() => {
      expect(container.querySelector('line[stroke="#ec4899"]')).not.toBeNull()
    })

    const hitLayer = screen.getByTestId('graph-node-hit-layer')
    const interactionLayer = screen.getByTestId('graph-interaction-edge-layer')
    expect(
      hitLayer.compareDocumentPosition(interactionLayer) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0)

    const edge = screen.getByRole('button', {
      name: 'Open interaction between You and Ada Lovelace',
    })
    fireEvent.click(edge)

    expect(await screen.findByText('Interaction dossier int1')).toBeDefined()
  })

  it('shows a helpful empty state with reset when all node types are toggled off', async () => {
    renderGraphWithInspector()
    await findGraphSvg()

    fireEvent.click(screen.getByRole('button', { name: 'Filters' }))
    fireEvent.click(screen.getByRole('button', { name: 'People' }))
    fireEvent.click(screen.getByRole('button', { name: 'Organizations' }))
    fireEvent.click(screen.getByRole('button', { name: 'Projects' }))

    expect(await screen.findByText('All node types hidden')).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: 'Reset filters' }))
    expect(await screen.findByText('Ada Lovelace')).toBeDefined()
  })

  it('shows explicit relationship edges by default, toggles them, and filters people by min strength', async () => {
    const { container } = renderGraphWithInspector()
    await findGraphSvg()

    // Explicit relationship edge is visible by default.
    expect(container.querySelectorAll('[data-edge-kind="relationship"]').length).toBe(1)
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }))
    const connectionsToggle = screen.getByRole('button', { name: 'Connections' })
    expect(connectionsToggle.getAttribute('aria-pressed')).toBe('true')

    // Toggling Connections off hides explicit relationship edges.
    fireEvent.click(connectionsToggle)
    await waitFor(() => {
      expect(container.querySelectorAll('[data-edge-kind="relationship"]').length).toBe(0)
    })

    // Strength filter 4+ keeps Ada (5) and You (self), hiding Grace (2).
    fireEvent.click(screen.getByRole('button', { name: 'Strength 4 or higher' }))
    await findGraphSvg()
    await waitFor(() => {
      expect(screen.getByText('Ada Lovelace')).toBeDefined()
      expect(screen.queryByText('Grace Hopper')).toBeNull()
    })
    expect(screen.getByText('You')).toBeDefined()

    // Returning to All restores Grace Hopper.
    fireEvent.click(screen.getByRole('button', { name: 'All strengths' }))
    expect(await screen.findByText('Grace Hopper')).toBeDefined()
  })

  it('highlights intro paths on the canvas and renders the floating intro card in Find intro mode', async () => {
    activeIntroResult = GRACE_INTRO_RESULT

    const { container } = renderGraphWithInspector()
    await findGraphSvg()

    fireEvent.click(screen.getByRole('button', { name: 'Filters' }))
    // Filter to 4+ first so Grace Hopper (strength 2) is hidden before intro mode preserves her.
    fireEvent.click(screen.getByRole('button', { name: 'Strength 4 or higher' }))
    await waitFor(() => {
      expect(screen.getByText('Ada Lovelace')).toBeDefined()
      expect(screen.queryByText('Grace Hopper')).toBeNull()
    })

    // Open Find intro popover and choose Grace Hopper.
    fireEvent.click(screen.getByRole('button', { name: 'Find intro' }))
    const targetOption = await screen.findByRole('option', { name: /Grace Hopper/ })
    fireEvent.click(targetOption)

    expect(useIntroPathsSpy).toHaveBeenCalledWith(
      { kind: 'person', id: 'p2' },
      { maxHops: 2, limit: 5 },
    )

    // Floating intro card displays path chain and hop evidence.
    const introCard = await screen.findByTestId('graph-intro-card')
    expect(introCard.textContent).toContain('Grace Hopper')
    expect(introCard.textContent).toContain('Ada Lovelace')
    expect(introCard.textContent).toContain('Close friend · 4 shared meetings')

    // Intro path nodes (You, Ada, Grace) are preserved & highlighted; non-path nodes (Picardo) dim.
    await waitFor(() => {
      const graceNode = container.querySelector('[data-node-id="p2"]')
      const adaNode = container.querySelector('[data-node-id="p1"]')
      const projNode = container.querySelector('[data-node-id="proj1"]')
      expect(graceNode?.getAttribute('data-intro-path')).toBe('true')
      expect(graceNode?.getAttribute('data-dimmed')).toBe('false')
      expect(adaNode?.getAttribute('data-intro-path')).toBe('true')
      expect(projNode?.getAttribute('data-dimmed')).toBe('true')
      expect(container.querySelectorAll('[data-intro-edge="true"]').length).toBe(2)
    })

    // Clicking clear exits intro mode and removes card.
    fireEvent.click(screen.getByRole('button', { name: 'Clear intro path' }))
    expect(screen.queryByTestId('graph-intro-card')).toBeNull()
  })

  async function openGraceIntro(): Promise<void> {
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }))
    fireEvent.click(screen.getByRole('button', { name: 'Find intro' }))
    fireEvent.click(await screen.findByRole('option', { name: /Grace Hopper/ }))
    await screen.findByTestId('graph-intro-card')
  }

  it('stacks edge, path, hit-target, interaction and node layers in a fixed order', async () => {
    activeIntroResult = GRACE_INTRO_RESULT
    const { container } = renderGraphWithInspector()
    await findGraphSvg()
    await openGraceIntro()
    await waitFor(() => expect(container.querySelector('[data-intro-edge]')).not.toBeNull())

    // Later layers paint on top: interaction links stay clickable above node hit targets.
    const viewport = container.querySelector('[data-testid="graph-viewport"]')
    expect(
      Array.from(viewport?.children ?? [], (layer) => layer.getAttribute('data-testid')),
    ).toEqual([
      null,
      'graph-relationship-edge-layer',
      'graph-intro-path-layer',
      'graph-node-hit-layer',
      'graph-interaction-edge-layer',
      'graph-nodes-layer',
    ])
  })

  it('exits intro mode on Escape, but not while the inspector is open', async () => {
    activeIntroResult = GRACE_INTRO_RESULT
    renderGraphWithInspector()
    await findGraphSvg()
    await openGraceIntro()

    const introCard = screen.getByTestId('graph-intro-card')
    fireEvent.click(within(introCard).getByText('Ada Lovelace'))
    await screen.findByTestId('inspector-body')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getByTestId('graph-intro-card')).toBeDefined()

    fireEvent.click(screen.getByLabelText('Close inspector'))
    await waitFor(() => expect(screen.queryByTestId('graph-node-meta')).toBeNull())
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('graph-intro-card')).toBeNull())
  })

  it('lets Escape forget an intro target that is missing from the current graph', async () => {
    activeIntroResult = GRACE_INTRO_RESULT
    renderGraphWithInspector()
    await findGraphSvg()
    await openGraceIntro()
    const refresh = (graph: Graph): void => {
      activeMockGraph = graph
      // The queries are mocked, so any state change re-reads the graph.
      fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    }

    refresh({
      ...BASE_GRAPH,
      nodes: BASE_GRAPH.nodes.filter((node) => node.id !== 'p2'),
      edges: BASE_GRAPH.edges.filter((edge) => edge.source !== 'p2' && edge.target !== 'p2'),
    })
    await waitFor(() => expect(screen.queryByTestId('graph-intro-card')).toBeNull())
    await findGraphSvg()
    fireEvent.keyDown(window, { key: 'Escape' })

    refresh(BASE_GRAPH)
    expect(await screen.findByText('Grace Hopper')).toBeDefined()
    expect(screen.queryByTestId('graph-intro-card')).toBeNull()
  })
})
