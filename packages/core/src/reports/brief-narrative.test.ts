import { describe, expect, it } from 'vitest'
import { briefNarrative, validateBriefNarrative } from './brief-narrative'

const allowed = new Set(['[[record:task:ship]]', '[[record:interaction:email]]'])

describe('brief narrative', () => {
  it('preserves sentence boundaries for storage, then renders two paragraphs and unique sources', () => {
    const saved = validateBriefNarrative([
      '**Check delivery.** [[record:task:ship]] [[record:interaction:email]]',
      'The window closes tomorrow. [[record:interaction:email]]',
      'Friday is too late. [[record:interaction:email]]',
    ].join('\n'), allowed)
    expect(saved.split('\n\n')).toHaveLength(3)
    expect(briefNarrative(saved)).toEqual({
      text: '**Check delivery.**\n\nThe window closes tomorrow. Friday is too late.',
      sources: [{ kind: 'task', id: 'ship' }, { kind: 'interaction', id: 'email' }],
      details: null,
    })
  })

  it.each([
    '',
    '## Top priorities',
    '- Check delivery. [[record:task:ship]]',
    'Check delivery. [[record:task:invented]]',
    'Check delivery. [[record:interaction:ship]]',
    'No citation.',
    '[[record:task:ship]]',
    'Check today. [[record:task:ship]]\nUncited second thought.',
    'Check today. [[record:task:ship]]\n'.repeat(4),
    'Long '.repeat(76) + '[[record:task:ship]]',
  ])('rejects invalid model output before it can replace a saved note (%#)', (text) => {
    expect(() => validateBriefNarrative(text, allowed)).toThrow()
  })

  it('can explain an empty brain without fabricating a source', () => {
    expect(validateBriefNarrative('Nothing to report yet.', new Set())).toBe('Nothing to report yet.')
  })

  it('keeps a legacy lead and the full list behind a single disclosure', () => {
    const legacy = 'Daily Brief — Friday\n\nThe start time changed.\n\n## Waiting\n- Ask the host'
    expect(briefNarrative(legacy)).toEqual({
      text: 'The start time changed.',
      sources: [],
      details: 'The start time changed.\n\n## Waiting\n- Ask the host',
    })
    expect(briefNarrative('## Priorities\n- First item\n- Next item').text).toBe('First item')
    expect(briefNarrative('**Just a short note.**').details).toBeNull()
  })

  it('drops invalid and unsupported links, and hides completed task lines without losing unrelated context', () => {
    expect(briefNarrative('Follow up. [[record:task:ship]]', []).sources).toEqual([])
    expect(briefNarrative('Follow up. [[record:task:ship]]', []).text).not.toContain('Follow up')
    const note = 'Follow up. [[record:task:ship]]\nToday is a holiday. [[record:asset:a]] [[record:person:p#c]]'
    expect(briefNarrative(note, [])).toEqual({
      text: 'Today is a holiday.',
      sources: [{ kind: 'person', id: 'p' }],
      details: null,
    })
  })
})
