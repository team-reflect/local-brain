// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { fireEvent, screen } from '@testing-library/react'
import { InspectorSheetProvider } from '../../components/inspector-sheet'
import { installFakeBridge, renderWithProviders } from '../../test/utils'
import { DocumentDetail } from './document'
import { OrganizationDetail } from './organization'
import { PersonDetail } from './person'

const personRow = {
  id: 'p1',
  full_name: 'Ada Lovelace',
  preferred_name: 'Ada',
  headline: 'Computing collaborator',
  summary: 'Works closely with analytical engine teams.',
  primary_email: 'ada@example.com',
  primary_phone: '+1 555 0100',
  location: null,
  city: 'London',
  region: 'England',
  country: 'UK',
  timezone: 'Europe/London',
  linkedin_url: 'linkedin.com/in/ada',
  website: 'ada.example.com',
  important_dates_json: JSON.stringify({ birthday: '1815-12-10' }),
  notes: 'Prefers concise project updates.',
  is_self: 0,
  current_title: 'Principal collaborator',
  current_department: 'Research',
  current_organization_id: 'org1',
  role_family: 'engineering',
  seniority: 'principal',
  last_interaction_at: '2026-06-12T09:00:00.000Z',
  relationship_strength: 84,
  created_at: '2026-06-01T00:00:00.000Z',
  updated_at: '2026-06-13T00:00:00.000Z',
  archived_at: null,
}

const sparsePersonRow = {
  ...personRow,
  id: 'p3',
  full_name: 'Minimal Contact',
  preferred_name: null,
  headline: 'Advisor',
  summary: null,
  primary_email: 'minimal@example.com',
  primary_phone: null,
  location: null,
  city: null,
  region: null,
  country: null,
  timezone: null,
  linkedin_url: null,
  website: null,
  important_dates_json: null,
  notes: null,
  current_title: null,
  current_department: null,
  current_organization_id: null,
  role_family: null,
  seniority: null,
  last_interaction_at: '2026-05-01T10:00:00.000Z',
  relationship_strength: 3,
}

const personWithoutCurrentAffiliationRow = {
  ...personRow,
  id: 'p2',
  full_name: 'Grace Hopper',
  preferred_name: null,
  current_title: 'Compiler lead',
  current_organization_id: 'org-secret-id',
}

const organizationRow = {
  id: 'org1',
  name: 'Acme Labs',
  kind: 'company',
  domain: 'acme.test',
  headline: 'Builds analytical engines for research teams.',
  summary: 'A compact research tooling company.',
  website: 'acme.test',
  industry: 'Research software',
  location: 'London',
  hq_city: 'London',
  hq_region: 'England',
  hq_country: 'UK',
  notes: 'Potential partner for engine demos.',
  created_at: '2026-06-01T00:00:00.000Z',
  updated_at: '2026-06-14T00:00:00.000Z',
  archived_at: null,
}

const documentRow = {
  id: 'doc1',
  kind: 'note',
  title: 'Engine Architecture',
  summary: '--- \ntags: [arch]\n--- Summary of engine architecture.',
  body_text:
    '---\ntitle: Engine Architecture\nauthor: Ada\n---\nf47ac10b-58cc|First paragraph.\n\nSecond paragraph.',
  authored_at: '2026-06-10T00:00:00.000Z',
  original_url: null,
  original_path: null,
  external_id: null,
  content_hash: null,
  metadata_json: null,
  created_at: '2026-06-10T00:00:00.000Z',
  updated_at: '2026-06-10T00:00:00.000Z',
  archived_at: null,
}

function installProfileBridge(): void {
  installFakeBridge({
    query: (sql, params) => {
      if (sql.includes('from "people"') && sql.includes('where "people"."id" = ?')) {
        if (params[0] === 'p1') return [personRow]
        if (params[0] === 'p2') return [personWithoutCurrentAffiliationRow]
        if (params[0] === 'p3') return [sparsePersonRow]
        return []
      }
      if (sql.includes('from "documents"') && sql.includes('where "id" = ?')) {
        return params[0] === 'doc1' ? [documentRow] : []
      }
      if (sql.includes('from "person_emails"')) {
        if (params[0] === 'p3') return []
        return [
          {
            id: 'em1',
            person_id: 'p1',
            email: 'ada@example.com',
            normalized_email: 'ada@example.com',
            label: 'work',
            is_primary: 1,
            source_id: null,
            created_at: '2026-06-01T00:00:00.000Z',
            updated_at: '2026-06-01T00:00:00.000Z',
          },
          {
            id: 'em2',
            person_id: 'p1',
            email: 'ada@personal.test',
            normalized_email: 'ada@personal.test',
            label: 'personal',
            is_primary: 0,
            source_id: null,
            created_at: '2026-06-01T00:00:00.000Z',
            updated_at: '2026-06-01T00:00:00.000Z',
          },
        ]
      }
      if (sql.includes('from "person_phones"')) {
        if (params[0] === 'p3') return []
        return [
          {
            id: 'ph1',
            person_id: 'p1',
            phone: '+1 555 0100',
            normalized_phone: '+15550100',
            label: 'mobile',
            is_primary: 1,
            source_id: null,
            created_at: '2026-06-01T00:00:00.000Z',
            updated_at: '2026-06-01T00:00:00.000Z',
          },
        ]
      }
      if (sql.includes('from "tasks"') && sql.includes('inner join "task_people"')) {
        if (params[0] === 'p1') {
          return [
            {
              id: 't-active',
              title: 'Send architecture notes',
              status: 'open',
              due_at: '2026-06-20',
              scheduled_for: null,
              priority: 1,
            },
            {
              id: 't-done',
              title: 'Schedule kickoff',
              status: 'done',
              due_at: null,
              scheduled_for: null,
              priority: null,
            },
          ]
        }
        return []
      }
      if (
        sql.includes('from "interactions"') &&
        sql.includes('inner join "interaction_participants"')
      ) {
        if (params[0] === 'p1') {
          return [
            {
              id: 'int-future',
              title: 'Future 2027 Annual Summit',
              subtitle: '2027-09-15T14:00:00.000Z',
            },
            {
              id: 'int-past',
              title: 'Coffee catchup in London',
              subtitle: '2026-06-12T09:00:00.000Z',
            },
          ]
        }
        return []
      }
      if (sql.includes('from "people"') && sql.includes('inner join "document_people"')) {
        return params[0] === 'doc1'
          ? [{ id: 'p1', title: 'Ada Lovelace', subtitle: 'author' }]
          : []
      }
      if (sql.includes('from "affiliations"') && sql.includes('left join "organizations"')) {
        if (params[0] === 'p2' || params[0] === 'p3') return []
        return [
          {
            id: 'aff1',
            person_id: 'p1',
            organization_id: 'org1',
            organization_name: 'Acme Labs',
            title: 'Principal collaborator',
            department: 'Research',
            role: 'advisor',
            role_family: 'engineering',
            seniority: 'principal',
            started_on: '2026-01-01',
            ended_on: null,
            is_current: 1,
            is_primary: 1,
            evidence_ref_id: 'ev1',
            notes: 'Primary company relationship.',
            created_at: '2026-06-01T00:00:00.000Z',
            updated_at: '2026-06-01T00:00:00.000Z',
          },
        ]
      }
      if (sql.includes('from "organizations"') && sql.includes('where "id" = ?')) {
        return params[0] === 'org1' ? [organizationRow] : []
      }
      if (sql.includes('from "organization_profiles"')) {
        return [
          {
            id: 'op1',
            organization_id: 'org1',
            model: 'gpt-test',
            prompt_fingerprint: 'prompt-123',
            canonical_name: 'Acme Laboratories',
            website: 'https://acme.test',
            one_line_description: 'Research software for analytical teams.',
            category: 'software',
            why_it_matters: 'Useful context for technical partnerships.',
            offerings_json: JSON.stringify(['Analysis tools', 'Workflow automation']),
            notable_people_json: JSON.stringify(['Ada Lovelace']),
            suggested_tags_json: JSON.stringify(['research', 'software']),
            review_flags_json: JSON.stringify(['verify funding']),
            source_urls_json: JSON.stringify(['https://acme.test/about']),
            raw_enrichment_json: JSON.stringify({ ok: true }),
            researched_at: '2026-06-10T00:00:00.000Z',
            created_at: '2026-06-10T00:00:00.000Z',
            updated_at: '2026-06-10T00:00:00.000Z',
          },
          {
            id: 'op-secret-id',
            organization_id: 'org1',
            model: null,
            prompt_fingerprint: null,
            canonical_name: null,
            website: null,
            one_line_description: null,
            category: null,
            why_it_matters: null,
            offerings_json: null,
            notable_people_json: null,
            suggested_tags_json: null,
            review_flags_json: null,
            source_urls_json: null,
            raw_enrichment_json: null,
            researched_at: null,
            created_at: '2026-06-09T00:00:00.000Z',
            updated_at: '2026-06-09T00:00:00.000Z',
          },
        ]
      }
      if (sql.includes('from "record_provenance"')) {
        return [
          {
            id: 'prov1',
            record_type: params[0],
            record_id: params[1],
            provenance_kind: 'imported',
            source_id: 'src1',
            source_name: 'Contacts',
            source_slug: 'contacts',
            external_identity_id: 'eid1',
            external_kind: 'contact',
            external_id: 'external-1',
            external_url: 'https://contacts.test/external-1',
            original_path: null,
            original_url: 'https://source.test/record',
            imported_at: '2026-06-11T00:00:00.000Z',
            model: null,
            prompt_fingerprint: null,
            metadata_json: JSON.stringify({ batch: 'daily' }),
            created_at: '2026-06-11T00:00:00.000Z',
          },
        ]
      }
      if (sql.includes('from "external_identities"')) {
        return [
          {
            id: 'eid1',
            entity_type: params[0],
            entity_id: params[1],
            source_id: 'src1',
            source_name: 'Contacts',
            source_slug: 'contacts',
            kind: 'contact',
            external_id: 'external-1',
            url: 'https://contacts.test/external-1',
            metadata_json: null,
            created_at: '2026-06-11T00:00:00.000Z',
            updated_at: '2026-06-11T00:00:00.000Z',
          },
        ]
      }
      return []
    },
  })
}

describe('Smart record dossiers', () => {
  it('renders rich person dossier with hero CopyChips (deduplicated), active tasks, past-only interactions, and zero empty wall', async () => {
    installProfileBridge()
    renderWithProviders(
      <InspectorSheetProvider
        renderers={{
          interaction: (id) => <div data-testid="opened-interaction">Interaction {id}</div>,
        }}
      >
        <PersonDetail id="p1" />
      </InspectorSheetProvider>,
    )

    expect(await screen.findByRole('heading', { name: 'Ada Lovelace' })).toBeDefined()
    expect(screen.getByRole('img', { name: 'Relationship strength 4 of 5' })).toBeDefined()

    // Primary email & phone appear ONCE as Hero CopyChips — never duplicated in contact methods or metadata!
    expect(screen.getAllByText('ada@example.com')).toHaveLength(1)
    expect(screen.getAllByText('+1 555 0100')).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Copy ada@example.com' })).toBeDefined()
    expect(screen.getByRole('button', { name: 'Copy +1 555 0100' })).toBeDefined()
    // Secondary email still appears in Other contact methods.
    expect(screen.getByText('ada@personal.test')).toBeDefined()

    // Actionable context: active tasks upfront, completed tasks collapsed by default.
    expect(await screen.findByText('Send architecture notes')).toBeDefined()
    expect(screen.queryByText('Schedule kickoff')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Show 1 completed task' }))
    expect(screen.getByText('Schedule kickoff')).toBeDefined()

    // Recent interactions strictly <= now(): past coffee catchup appears, future 2027 summit is excluded!
    expect(screen.getByText('Coffee catchup in London')).toBeDefined()
    expect(screen.queryByText('Future 2027 Annual Summit')).toBeNull()

    // Clicking a linked interaction opens it in the Inspector sheet.
    fireEvent.click(screen.getByText('Coffee catchup in London'))
    expect(await screen.findByTestId('opened-interaction')).toBeDefined()

    // Populated rich metadata & notes still render cleanly.
    expect(screen.getByText('Ada')).toBeDefined()
    expect(screen.getAllByText('Principal collaborator at Acme Labs').length).toBeGreaterThan(0)
    expect(screen.getByText('Europe/London')).toBeDefined()
    expect(screen.getByText('birthday: 1815-12-10')).toBeDefined()
    expect(screen.getByText('Prefers concise project updates.')).toBeDefined()
    expect(screen.getByText('Primary company relationship.')).toBeDefined()
    expect(screen.getAllByText('external-1').length).toBeGreaterThan(0)
  })

  it('hides empty metadata fields behind progressive disclosure on sparse person records', async () => {
    installProfileBridge()
    renderWithProviders(<PersonDetail id="p3" />)

    expect(await screen.findByRole('heading', { name: 'Minimal Contact' })).toBeDefined()
    // Zero empty "—" rows upfront!
    expect(screen.queryByText('—')).toBeNull()
    expect(screen.queryByText('Timezone')).toBeNull()

    const revealButton = screen.getByRole('button', { name: /Show \d+ empty fields/ })
    fireEvent.click(revealButton)
    expect(screen.getByText('Timezone')).toBeDefined()
  })

  it('does not expose raw organization ids in the current role field', async () => {
    installProfileBridge()
    renderWithProviders(<PersonDetail id="p2" />)

    expect(await screen.findByRole('heading', { name: 'Grace Hopper' })).toBeDefined()
    expect(screen.getByText('Compiler lead')).toBeDefined()
    expect(screen.queryByText(/org-secret-id/)).toBeNull()
  })

  it('renders rich organization fields, research profile, and sources without empty dashes', async () => {
    installProfileBridge()
    renderWithProviders(<OrganizationDetail id="org1" />)

    expect(await screen.findByRole('heading', { name: 'Acme Labs' })).toBeDefined()
    expect(screen.getByText('Research software')).toBeDefined()
    expect(screen.getByText('London, England, UK')).toBeDefined()
    expect(screen.getByText('Builds analytical engines for research teams.')).toBeDefined()
    expect(screen.getByText('Potential partner for engine demos.')).toBeDefined()
    expect(screen.getByText('Acme Laboratories')).toBeDefined()
    expect(screen.getByText('Useful context for technical partnerships.')).toBeDefined()
    expect(screen.getByText('Analysis tools')).toBeDefined()
    expect(screen.getByText('verify funding')).toBeDefined()
    expect(screen.getByText('Profile created 2026-06-10')).toBeDefined()
    expect(screen.getAllByText('Updated 2026-06-10').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Organization profile').length).toBeGreaterThan(0)
    expect(screen.queryByText(/op-secret-id/)).toBeNull()
    expect(screen.queryByText('—')).toBeNull()
    expect(screen.getAllByText('external-1').length).toBeGreaterThan(0)
  })

  it('renders DocumentDetail with hideEmpty metadata, frontmatter-stripped prose, and inspector links', async () => {
    installProfileBridge()
    renderWithProviders(
      <InspectorSheetProvider
        renderers={{
          person: (id) => <div data-testid="doc-linked-person">Opened {id}</div>,
        }}
      >
        <DocumentDetail id="doc1" />
      </InspectorSheetProvider>,
    )

    expect(await screen.findByRole('heading', { name: 'Engine Architecture' })).toBeDefined()
    expect(screen.queryByText('—')).toBeNull()
    expect(screen.queryByText(/author: Ada/)).toBeNull()
    expect(screen.queryByText(/f47ac10b-58cc/)).toBeNull()
    expect(screen.getByText('Summary of engine architecture.')).toBeDefined()
    expect(screen.getByText(/First paragraph\./)).toBeDefined()
    expect(screen.getByText(/Second paragraph\./)).toBeDefined()

    // Clicking linked person opens inspector
    fireEvent.click(await screen.findByText('Ada Lovelace'))
    expect(await screen.findByTestId('doc-linked-person')).toBeDefined()
  })
})
