import { afterEach, describe, expect, it } from 'vitest'
import { EMBEDDING_MODEL_ID } from '../embeddings/model'
import { getBridge, setBridge } from '../ipc/bridge'
import { paletteSearch } from './palette-search'

function lexicalDocumentRow(id: string, title: string, snippet: string | null = null) {
  return {
    id,
    title,
    subtitle: 'note',
    snippet,
    recordDate: '2026-06-01T00:00:00.000Z',
    bm25: -8,
  }
}

function semanticRow(overrides: {
  chunkId: string
  recordType: string
  recordId: string
  recordTitle: string
  text?: string
  distance?: number
  interactionKind?: string
}) {
  return {
    text: overrides.text ?? `semantic text ${overrides.chunkId}`,
    chunkIndex: 0,
    distance: overrides.distance ?? 0.2,
    ...overrides,
  }
}

function installPaletteBridge(options: {
  lexicalRows?: unknown[]
  semanticRows?: unknown[]
  enabled?: boolean
  ready?: boolean
}) {
  const commands: string[] = []
  setBridge({
    invoke: (command, args) => {
      commands.push(command)
      if (command === 'embed_status') {
        return Promise.resolve(
          options.ready === false
            ? { status: 'uninitialized' }
            : { status: 'ready', model: EMBEDDING_MODEL_ID },
        )
      }
      if (command === 'embed_query') return Promise.resolve([0.1, 0.2, 0.3])
      if (command === 'db_query') {
        const sql = String((args as { sql: string }).sql)
        if (sql.includes('settings')) {
          return Promise.resolve([{ valueJson: JSON.stringify(options.enabled ?? true) }])
        }
        if (sql.includes('chunk_vectors')) {
          return Promise.resolve(options.semanticRows ?? [])
        }
        if (sql.includes('documents_fts')) {
          return Promise.resolve(options.lexicalRows ?? [])
        }
        return Promise.resolve([])
      }
      return Promise.resolve(null)
    },
  })
  return commands
}

describe('paletteSearch', () => {
  afterEach(() => setBridge({ invoke: () => Promise.reject(new Error('no bridge')) }))

  it('returns lexical results when semantic search is disabled', async () => {
    const commands = installPaletteBridge({
      enabled: false,
      lexicalRows: [lexicalDocumentRow('d1', 'Lexical note', '[Lexical] note')],
      semanticRows: [
        semanticRow({ chunkId: 's1', recordType: 'document', recordId: 'd2', recordTitle: 'Semantic note' }),
      ],
    })

    const hits = await paletteSearch('planning')

    expect(hits.map((hit) => hit.id)).toEqual(['d1'])
    expect(commands).not.toContain('embed_status')
    expect(commands).not.toContain('embed_query')
  })

  it('does not run a chunk search whose results it would discard', async () => {
    installPaletteBridge({ enabled: false })
    const statements: string[] = []
    const working = getBridge()
    setBridge({
      invoke: (command, args) => {
        if (command === 'db_query') statements.push(String((args as { sql: string }).sql))
        return working.invoke(command, args)
      },
    })

    await paletteSearch('planning')

    expect(statements.length).toBeGreaterThan(0)
    expect(statements.filter((sql) => sql.includes('content_chunks'))).toEqual([])
  })

  it('includes a semantic-only navigable result when vectors contribute', async () => {
    installPaletteBridge({
      semanticRows: [
        semanticRow({
          chunkId: 's1',
          recordType: 'document',
          recordId: 'd1',
          recordTitle: 'Strategy memo',
          text: 'long-range positioning notes',
        }),
      ],
    })

    const hits = await paletteSearch('competitive moat')

    expect(hits).toMatchObject([
      {
        kind: 'document',
        id: 'd1',
        title: 'Strategy memo',
        snippet: 'long-range positioning notes',
      },
    ])
  })

  it('fuses duplicate lexical and semantic records into one hit and keeps the lexical snippet', async () => {
    installPaletteBridge({
      lexicalRows: [lexicalDocumentRow('d1', 'Lexical title', '[budget] plan')],
      semanticRows: [
        semanticRow({
          chunkId: 's1',
          recordType: 'document',
          recordId: 'd1',
          recordTitle: 'Semantic title',
          text: 'semantic budget context',
        }),
      ],
    })

    const hits = await paletteSearch('budget')

    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({
      kind: 'document',
      id: 'd1',
      title: 'Lexical title',
      subtitle: 'note',
      snippet: '[budget] plan',
    })
  })

  it('does not run semantic retrieval for tag-filtered queries', async () => {
    const commands = installPaletteBridge({
      lexicalRows: [lexicalDocumentRow('d1', 'Travel plan', '[travel] budget')],
      semanticRows: [
        semanticRow({ chunkId: 's1', recordType: 'document', recordId: 'd2', recordTitle: 'Semantic note' }),
      ],
    })

    const hits = await paletteSearch('budget #travel')

    expect(hits.map((hit) => hit.id)).toEqual(['d1'])
    expect(commands).not.toContain('embed_status')
    expect(commands).not.toContain('embed_query')
  })

  it('does not embed a query without any searchable words', async () => {
    const commands = installPaletteBridge({
      semanticRows: [
        semanticRow({ chunkId: 's1', recordType: 'document', recordId: 'd2', recordTitle: 'Semantic note' }),
      ],
    })

    expect(await paletteSearch('?!')).toEqual([])
    expect(commands).not.toContain('embed_status')
    expect(commands).not.toContain('embed_query')
  })

  it('returns lexical results when the embedding query fails', async () => {
    installPaletteBridge({ lexicalRows: [lexicalDocumentRow('d1', 'Lexical note', '[Lexical] note')] })
    const working = getBridge()
    setBridge({
      invoke: (command, args) =>
        command === 'embed_query'
          ? Promise.reject(new Error('model crashed'))
          : working.invoke(command, args),
    })

    expect((await paletteSearch('planning')).map((hit) => hit.id)).toEqual(['d1'])
  })

  it('labels a semantic-only interaction with its kind so type chips can place it', async () => {
    installPaletteBridge({
      semanticRows: [
        semanticRow({
          chunkId: 's1',
          recordType: 'interaction',
          recordId: 'i1',
          recordTitle: 'Contractor thread',
          interactionKind: 'email',
        }),
      ],
    })

    expect(await paletteSearch('renovation money')).toMatchObject([
      { kind: 'interaction', id: 'i1', subtitle: 'email' },
    ])
  })

  it('applies the kind scope to the vector query itself', async () => {
    installPaletteBridge({})
    const vectorParams: unknown[] = []
    const working = getBridge()
    setBridge({
      invoke: (command, args) => {
        const statement = args as { sql?: string; params?: unknown[] }
        if (statement.sql?.includes('chunk_vectors')) vectorParams.push(...(statement.params ?? []))
        return working.invoke(command, args)
      },
    })

    await paletteSearch('budget', { kinds: ['interaction'], interactionKinds: ['email'] })

    expect(vectorParams).toEqual(expect.arrayContaining(['interaction', 'email']))
    expect(vectorParams).not.toContain('document')
  })

  it('skips semantic search when the scope has no kinds it can return', async () => {
    const commands = installPaletteBridge({})
    await paletteSearch('budget', { kinds: ['memory'] })
    expect(commands).not.toContain('embed_query')
  })

  it('ignores non-navigable semantic source types', async () => {
    installPaletteBridge({
      semanticRows: [
        semanticRow({
          chunkId: 'profile',
          recordType: 'organization_profile',
          recordId: 'op1',
          recordTitle: 'Profile',
        }),
        semanticRow({
          chunkId: 'doc',
          recordType: 'document',
          recordId: 'd1',
          recordTitle: 'Navigable document',
        }),
      ],
    })

    const hits = await paletteSearch('market profile')

    expect(hits.map((hit) => `${hit.kind}:${hit.id}`)).toEqual(['document:d1'])
  })

  it('falls back to lexical hits when semantic contributes only non-navigable rows', async () => {
    installPaletteBridge({
      lexicalRows: [lexicalDocumentRow('d1', 'Lexical document', '[market] note')],
      semanticRows: [
        semanticRow({
          chunkId: 'profile',
          recordType: 'organization_profile',
          recordId: 'op1',
          recordTitle: 'Profile',
        }),
      ],
    })

    const hits = await paletteSearch('market profile')

    expect(hits.map((hit) => `${hit.kind}:${hit.id}`)).toEqual(['document:d1'])
    expect(hits[0]?.snippet).toBe('[market] note')
  })
})
