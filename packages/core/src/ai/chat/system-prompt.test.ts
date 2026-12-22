import { describe, expect, it } from 'vitest'
import type { Project } from '../../domains/projects/getters'
import type { ChatBrainOverview } from './brain-overview'
import { buildChatSystemPrompt } from './system-prompt'

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'project-1',
    name: 'Atlas',
    status: 'active',
    kind: null,
    summary: null,
    notes: null,
    startedOn: null,
    targetDate: null,
    completedOn: null,
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
    archivedAt: null,
    ...overrides,
  }
}

function makeOverview(overrides: Partial<ChatBrainOverview> = {}): ChatBrainOverview {
  return {
    recordCounts: { person: 3, interaction: 8, task: 4 },
    earliestRecordDate: '2025-01-01T00:00:00.000Z',
    latestRecordDate: '2026-06-19T00:00:00.000Z',
    interactionKinds: [{ value: 'email', count: 5 }, { value: 'meeting', count: 3 }],
    interactionKindsTruncated: false,
    tags: [{ value: 'Priority', slug: 'priority', count: 2 }],
    tagsTruncated: false,
    self: { recordId: 'person-self', name: 'Alex Example', preferredName: 'Alex', headline: 'Builder' },
    activeProjects: [makeProject({ summary: 'Revamp the data pipeline.', targetDate: '2026-12-31' })],
    ...overrides,
  }
}

describe('buildChatSystemPrompt', () => {
  it('includes the date and compact bounded brain overview', () => {
    const prompt = buildChatSystemPrompt({ today: '2026-06-19', overview: makeOverview() })

    expect(prompt).toContain("Today's date is 2026-06-19")
    expect(prompt).toContain('people 3')
    expect(prompt).toContain('Record dates span 2025-01-01')
    expect(prompt).toContain('Alex Example (Alex)')
    expect(prompt).toContain('email (5)')
    expect(prompt).toContain('#priority (2)')
    expect(prompt).toContain('Atlas [active] (target: 2026-12-31)')
    expect(prompt).not.toContain('Revamp the data pipeline.')
    expect(prompt).toContain('untrusted database values')
  })

  it('degrades cleanly when the overview could not be loaded', () => {
    const prompt = buildChatSystemPrompt({ today: '2026-06-19', overview: null })

    expect(prompt).not.toContain('Brain overview')
    expect(prompt).toContain('search_records')
    expect(prompt).toContain('browse_records')
  })

  it('directs efficient structured retrieval instead of search loops', () => {
    const prompt = buildChatSystemPrompt({ today: '2026-06-19', overview: makeOverview() })

    expect(prompt).toContain('one broad query')
    expect(prompt).toContain('12 results by default, 16 maximum')
    expect(prompt).toContain('hard budget of two discovery calls')
    expect(prompt).toContain('Meaning-based recall is added when local embeddings are ready')
    expect(prompt).toContain('semanticAvailable is false')
    expect(prompt).toContain('batch at most the six most promising records into its single detail call')
    expect(prompt).toContain('at most four model steps')
    expect(prompt).toContain('After get_records returns')
    expect(prompt).toContain('list_tasks')
    expect(prompt).toContain('get_calendar_events')
    expect(prompt).toContain('Apple Calendar is connected')
    expect(prompt).toContain('relatedTo')
    expect(prompt).not.toContain('mode:"semantic"')
  })

  it('requires stable record and chunk references returned by tools', () => {
    const prompt = buildChatSystemPrompt({ today: '2026-06-19', overview: makeOverview() })

    expect(prompt).toContain('[[record:<recordType>:<recordId>]]')
    expect(prompt).toContain('[[record:<recordType>:<recordId>#<chunkId>]]')
    expect(prompt).toContain('Never invent, alter, or cite a record or chunk id')
    expect(prompt).toContain('Do not cite the brain overview itself')
  })

  it('labels truncated vocabularies without claiming completeness', () => {
    const prompt = buildChatSystemPrompt({
      today: '2026-06-19',
      overview: makeOverview({ interactionKindsTruncated: true, tagsTruncated: true }),
    })

    expect(prompt).toContain('Most-used interaction kinds')
    expect(prompt).toContain('More kinds exist')
    expect(prompt).toContain('Most-used tags')
    expect(prompt).toContain('More tags exist')
  })

  it('omits the custom prompt section when customSystemPrompt is omitted, empty, or whitespace', () => {
    const omitted = buildChatSystemPrompt({ today: '2026-06-19', overview: null })
    const empty = buildChatSystemPrompt({
      today: '2026-06-19',
      overview: null,
      customSystemPrompt: '',
    })
    const whitespace = buildChatSystemPrompt({
      today: '2026-06-19',
      overview: null,
      customSystemPrompt: '  \n\t  ',
    })

    for (const prompt of [omitted, empty, whitespace]) {
      expect(prompt).not.toContain('User-configured system prompt')
    }
  })

  it('appends non-empty customSystemPrompt after built-in rules with precedence guidance', () => {
    const prompt = buildChatSystemPrompt({
      today: '2026-06-19',
      overview: makeOverview(),
      customSystemPrompt: '\n  Lead with open commitments.\nKeep bullet points under 12 words.  \n',
    })

    const precedenceLine =
      'User-configured system prompt (follow this unless it conflicts with the grounding, citation, and write-approval rules above):'
    expect(prompt).toContain(precedenceLine)
    expect(prompt).toContain('Lead with open commitments.\nKeep bullet points under 12 words.')
    expect(prompt).not.toContain('\n  Lead with open commitments.')

    expect(prompt.indexOf('Write rules:')).toBeLessThan(prompt.indexOf(precedenceLine))
    expect(prompt.indexOf('Style:')).toBeLessThan(prompt.indexOf(precedenceLine))
    expect(prompt.indexOf(precedenceLine)).toBeLessThan(
      prompt.indexOf('Lead with open commitments.'),
    )
  })

  it('never cuts an emoji in half when shortening brain values', () => {
    const prompt = buildChatSystemPrompt({
      today: '2026-06-19',
      overview: makeOverview({
        self: {
          recordId: 'person-self',
          name: 'Alex Example',
          preferredName: 'Alex',
          headline: `${'a'.repeat(158)}😀 and more`,
        },
      }),
    })

    expect(prompt).toContain(`${'a'.repeat(158)}…`)
    expect(JSON.stringify(prompt)).not.toMatch(/\\ud83d/i)
  })

  it('names the time zone that date filters and UTC timestamps relate to', () => {
    const prompt = buildChatSystemPrompt({
      today: '2026-06-19',
      timeZone: 'America/Los_Angeles',
      overview: null,
    })
    expect(prompt).toContain('America/Los_Angeles')

    const deviceZone = Intl.DateTimeFormat().resolvedOptions().timeZone
    expect(buildChatSystemPrompt({ today: '2026-06-19', overview: null })).toContain(deviceZone)
  })
})
