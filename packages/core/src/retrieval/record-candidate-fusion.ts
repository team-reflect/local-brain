import { scoreCandidateEvidence } from './record-candidate-chunks'
import { normalizedEvidenceText } from './record-candidate-evidence'
import {
  candidateKey,
  candidateRecordTime,
  type InternalCandidate,
  type RecordCandidate,
} from './record-candidate-types'
import { RRF_K, type SortMode } from './types'

export function mergeCandidate(
  existing: InternalCandidate,
  incoming: InternalCandidate,
  query: string,
): void {
  existing.title ??= incoming.title
  existing.date ??= incoming.date
  existing.navigationRecordType ??= incoming.navigationRecordType
  existing.navigationRecordId ??= incoming.navigationRecordId
  existing.exactTitle ||= incoming.exactTitle
  existing.quality = Math.min(existing.quality, incoming.quality)
  existing.fieldMatchedTerms = [...new Set([
    ...existing.fieldMatchedTerms,
    ...incoming.fieldMatchedTerms,
  ])]
  existing.matchReasons = [...new Set([...existing.matchReasons, ...incoming.matchReasons])]
  for (const hit of incoming.evidencePool) {
    const normalized = normalizedEvidenceText(hit.text)
    if (!existing.evidencePool.some((item) => (
      item.chunkId === hit.chunkId ||
      (hit.contentHash && item.contentHash === hit.contentHash) ||
      normalizedEvidenceText(item.text) === normalized
    ))) {
      existing.evidencePool.push(hit)
    }
  }
  scoreCandidateEvidence(existing, query)
}

/** @internal Deterministic record fusion, exported for narrow regression tests. */
export function fuseRecordLists(
  lists: readonly InternalCandidate[][],
  sort: SortMode,
  query: string,
): RecordCandidate[] {
  const fused = new Map<string, { candidate: InternalCandidate; score: number }>()
  for (const list of lists) {
    list.forEach((candidate, index) => {
      const key = candidateKey(candidate)
      const existing = fused.get(key)
      if (existing) {
        existing.score += 1 / (RRF_K + index + 1)
        mergeCandidate(existing.candidate, candidate, query)
      } else {
        fused.set(key, {
          candidate: {
            ...candidate,
            evidence: [...candidate.evidence],
            evidencePool: candidate.evidencePool.map((hit) => ({ ...hit })),
            fieldMatchedTerms: [...candidate.fieldMatchedTerms],
            matchedTerms: [...candidate.matchedTerms],
          },
          score: 1 / (RRF_K + index + 1),
        })
      }
    })
  }
  const ranked = [...fused.values()].sort((a, b) => {
    if (sort === 'recency') {
      return candidateRecordTime(b.candidate.date) - candidateRecordTime(a.candidate.date) || b.score - a.score
    }
    return (
      Number(b.candidate.exactTitle) - Number(a.candidate.exactTitle) ||
      b.candidate.termMatches - a.candidate.termMatches ||
      b.candidate.answerStrength - a.candidate.answerStrength ||
      b.score - a.score ||
      candidateRecordTime(b.candidate.date) - candidateRecordTime(a.candidate.date)
    )
  })
  return ranked.map(({
    candidate: {
      exactTitle: _exact,
      quality: _quality,
      fieldMatchedTerms: _fieldMatchedTerms,
      matchedTerms: _matchedTerms,
      termMatches: _terms,
      answerStrength: _answerStrength,
      evidencePool: _evidencePool,
      ...candidate
    },
  }) => candidate)
}

export function filterRelated(
  list: InternalCandidate[],
  allowed: ReadonlySet<string> | undefined,
): InternalCandidate[] {
  if (!allowed) return list
  return list
    .filter((candidate) => allowed.has(candidateKey(candidate)))
    .map((candidate) => ({
      ...candidate,
      matchReasons: [...new Set([...candidate.matchReasons, 'related'])],
    }))
}
