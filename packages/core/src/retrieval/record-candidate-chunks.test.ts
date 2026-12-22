import { afterEach, describe, expect, it } from 'vitest'
import { EMBEDDING_MODEL_ID } from '../embeddings/model'
import { setBridge } from '../ipc/bridge'
import { semanticChunkCandidates } from './record-candidate-chunks'

function installSemanticBridge(recordTitle: unknown): void {
  setBridge({
    invoke: (command, args) => {
      if (command === 'embed_status') {
        return Promise.resolve({ status: 'ready', model: EMBEDDING_MODEL_ID })
      }
      if (command === 'embed_query') return Promise.resolve([0.1, 0.2])
      const sql = String((args as { sql: string }).sql)
      if (sql.includes('settings')) return Promise.resolve([{ valueJson: 'true' }])
      return Promise.resolve([
        {
          chunkId: 'c1',
          chunkIndex: 0,
          text: 'Roadmap notes',
          recordType: 'document',
          recordId: 'd1',
          recordTitle,
          recordDate: null,
          distance: 0.2,
        },
      ])
    },
  })
}

describe('semanticChunkCandidates', () => {
  afterEach(() => setBridge({ invoke: () => Promise.reject(new Error('no bridge')) }))

  it('groups semantic hits into record candidates', async () => {
    installSemanticBridge('Roadmap')
    const candidates = await semanticChunkCandidates('roadmap', {}, 1)
    expect(candidates?.map((candidate) => candidate.recordRef)).toEqual(['document:d1'])
  })

  it('returns null when grouping fails, so search falls back to lexical results', async () => {
    // A non-text title passes the vector query and only breaks the grouping step.
    installSemanticBridge(42)
    expect(await semanticChunkCandidates('roadmap', {}, 1)).toBeNull()
  })
})
