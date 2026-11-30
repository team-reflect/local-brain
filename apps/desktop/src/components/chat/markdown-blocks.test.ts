import { describe, expect, it } from 'vitest'
import { splitMarkdownBlocks } from './markdown-blocks'

describe('splitMarkdownBlocks', () => {
  it('returns an empty array for empty or whitespace-only input', () => {
    expect(splitMarkdownBlocks('')).toEqual([])
    expect(splitMarkdownBlocks('   \n\n\t  ')).toEqual([])
  })

  it('splits paragraphs, headings, and horizontal rules into separate blocks', () => {
    const markdown = [
      '# Overview',
      '',
      'First paragraph with **bold** text.',
      '',
      '---',
      '',
      'Second paragraph.',
    ].join('\n')

    expect(splitMarkdownBlocks(markdown)).toEqual([
      '# Overview',
      'First paragraph with **bold** text.',
      '---',
      'Second paragraph.',
    ])
  })

  it('keeps setext headings attached to their paragraph instead of splitting as an hr', () => {
    const markdown = ['Section Title', '---', '', 'Body paragraph.'].join('\n')

    expect(splitMarkdownBlocks(markdown)).toEqual(['Section Title\n---', 'Body paragraph.'])
  })

  it('does not split inside backtick or tilde fenced code blocks containing blank lines', () => {
    const markdown = [
      'Before code.',
      '',
      '```ts',
      'const a = 1',
      '',
      '# not a heading',
      '',
      'const b = 2',
      '```',
      '',
      '~~~python',
      'def greet():',
      '',
      '    return "hi"',
      '~~~',
      '',
      'After code.',
    ].join('\n')

    expect(splitMarkdownBlocks(markdown)).toEqual([
      'Before code.',
      '```ts\nconst a = 1\n\n# not a heading\n\nconst b = 2\n```',
      '~~~python\ndef greet():\n\n    return "hi"\n~~~',
      'After code.',
    ])
  })

  it('keeps an unclosed fenced code block mid-stream as a single block', () => {
    const markdown = [
      'Streaming explanation.',
      '',
      '```sql',
      'SELECT id, title',
      '',
      'FROM tasks',
    ].join('\n')

    expect(splitMarkdownBlocks(markdown)).toEqual([
      'Streaming explanation.',
      '```sql\nSELECT id, title\n\nFROM tasks',
    ])
  })

  it('respects longer fences enclosing shorter backtick fences', () => {
    const markdown = [
      '````markdown',
      '```ts',
      'const x = 1',
      '```',
      '',
      'Still inside outer fence.',
      '````',
      '',
      'Outside paragraph.',
    ].join('\n')

    expect(splitMarkdownBlocks(markdown)).toEqual([
      '````markdown\n```ts\nconst x = 1\n```\n\nStill inside outer fence.\n````',
      'Outside paragraph.',
    ])
  })

  it('keeps tight, nested, and loose lists together without splitting', () => {
    const markdown = [
      'Intro:',
      '',
      '- Item one',
      '  - Nested child A',
      '  - Nested child B',
      '',
      '- Item two',
      '',
      '  Continuation paragraph inside item two.',
      '',
      '  ```js',
      '  const x = 1',
      '',
      '  const y = 2',
      '  ```',
      '',
      '- Item three',
      '',
      'Closing paragraph.',
    ].join('\n')

    expect(splitMarkdownBlocks(markdown)).toEqual([
      'Intro:',
      [
        '- Item one',
        '  - Nested child A',
        '  - Nested child B',
        '',
        '- Item two',
        '',
        '  Continuation paragraph inside item two.',
        '',
        '  ```js',
        '  const x = 1',
        '',
        '  const y = 2',
        '  ```',
        '',
        '- Item three',
      ].join('\n'),
      'Closing paragraph.',
    ])
  })

  it('keeps loose ordered lists together to preserve numbering', () => {
    const markdown = ['1. First step', '', '2. Second step', '', 'Done.'].join('\n')

    expect(splitMarkdownBlocks(markdown)).toEqual(['1. First step\n\n2. Second step', 'Done.'])
  })

  it('keeps GFM tables intact as a single block', () => {
    const markdown = [
      'Summary:',
      '',
      '| Person | Status |',
      '| --- | --- |',
      '| Maya | Open |',
      '| Alex | Done |',
      '',
      'Next steps.',
    ].join('\n')

    expect(splitMarkdownBlocks(markdown)).toEqual([
      'Summary:',
      '| Person | Status |\n| --- | --- |\n| Maya | Open |\n| Alex | Done |',
      'Next steps.',
    ])
  })

  it('keeps blockquotes and fences inside blockquotes intact', () => {
    const markdown = [
      '> Quote line 1',
      '> ```ts',
      '> const a = 1',
      '>',
      '> const b = 2',
      '> ```',
      '',
      'After quote.',
    ].join('\n')

    expect(splitMarkdownBlocks(markdown)).toEqual([
      '> Quote line 1\n> ```ts\n> const a = 1\n>\n> const b = 2\n> ```',
      'After quote.',
    ])
  })

  it('preserves reference-style link definitions on blocks that reference them', () => {
    const markdown = [
      'Read [the guide][guide] for details.',
      '',
      'Unrelated paragraph stays unchanged.',
      '',
      'Also see [guide][] and [Shortcut].',
      '',
      '[guide]: https://example.com/guide "Guide"',
      '[shortcut]: https://example.com/shortcut',
    ].join('\n')

    expect(splitMarkdownBlocks(markdown)).toEqual([
      'Read [the guide][guide] for details.\n\n[guide]: https://example.com/guide "Guide"',
      'Unrelated paragraph stays unchanged.',
      'Also see [guide][] and [Shortcut].\n\n[guide]: https://example.com/guide "Guide"\n[shortcut]: https://example.com/shortcut',
    ])
  })

  it('does not append reference-style link definitions inside closed or unclosed code fences', () => {
    const markdown = [
      '[label]: https://example.com/label',
      '',
      'See [label] here.',
      '',
      '```ts',
      'const value = obj[label]',
      '```',
      '',
      '```ts',
      'const streaming = items[label]',
    ].join('\n')

    expect(splitMarkdownBlocks(markdown)).toEqual([
      'See [label] here.\n\n[label]: https://example.com/label',
      '```ts\nconst value = obj[label]\n```',
      '```ts\nconst streaming = items[label]',
    ])
  })

  it('keeps settled prefix blocks byte-for-byte identical as trailing tokens stream in', () => {
    const first = splitMarkdownBlocks('# Plan\n\nFirst paragraph.\n\nSecond par')
    const second = splitMarkdownBlocks('# Plan\n\nFirst paragraph.\n\nSecond paragraph with more text.')

    expect(first[0]).toBe(second[0])
    expect(first[1]).toBe(second[1])
    expect(first[2]).not.toBe(second[2])
  })
})
