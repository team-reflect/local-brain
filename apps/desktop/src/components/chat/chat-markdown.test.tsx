// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { ChatMarkdown } from './chat-markdown'
import { chatSourcesFromMessageParts } from './chat-sources'

function groundingSources() {
  return chatSourcesFromMessageParts([
    {
      type: 'tool-search_records',
      state: 'output-available',
      output: {
        records: [
          {
            recordType: 'document',
            recordId: 'doc-1',
            recordRef: 'document:doc-1',
            title: 'Atlas plan',
            date: '2026-06-18T00:00:00.000Z',
            evidence: [{ chunkId: 'chunk-1', chunkIndex: 0 }],
          },
        ],
      },
    },
  ])
}

describe('ChatMarkdown citations', () => {
  it('renders a tool-validated record/chunk citation as a clickable source', () => {
    const onOpenSource = vi.fn()
    render(
      <ChatMarkdown
        text="The deadline is Friday [[record:document:doc-1#chunk-1]]."
        sources={groundingSources()}
        onOpenSource={onOpenSource}
      />,
    )

    const citation = screen.getByRole('button', { name: 'Atlas plan' })
    fireEvent.click(citation)
    expect(onOpenSource).toHaveBeenCalledWith(
      expect.objectContaining({ recordRef: 'document:doc-1' }),
    )
  })

  it('leaves unseen records and unseen chunks inert', () => {
    render(
      <ChatMarkdown
        text={
          'Unsupported [[record:document:missing#chunk-x]] and ' +
          '[[record:document:doc-1#made-up-chunk]].'
        }
        sources={groundingSources()}
        onOpenSource={vi.fn()}
      />,
    )

    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByText(/\[\[record:document:missing#chunk-x\]\]/)).not.toBeNull()
    expect(screen.getByText(/\[\[record:document:doc-1#made-up-chunk\]\]/)).not.toBeNull()
  })
})

describe('ChatMarkdown streaming and block memoization', () => {
  it('renders live markdown while streaming including unclosed code fences', () => {
    render(
      <ChatMarkdown
        isStreaming
        text={'## Summary\n\n**Bold** update.\n\n```ts\nconst status = "ok"'}
      />,
    )

    expect(screen.getByRole('heading', { name: 'Summary' })).not.toBeNull()
    expect(screen.getByText('Bold').tagName).toBe('STRONG')
    expect(screen.getByText('const status = "ok"')).not.toBeNull()
  })

  it('keeps partial citations inert while streaming and turns them clickable once closed', () => {
    const sources = groundingSources()
    const onOpenSource = vi.fn()

    const { rerender } = render(
      <ChatMarkdown
        isStreaming
        text="See [[record:document:doc-1#chu"
        sources={sources}
        onOpenSource={onOpenSource}
      />,
    )

    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByText(/\[\[record:document:doc-1#chu/)).not.toBeNull()

    rerender(
      <ChatMarkdown
        isStreaming
        text="See [[record:document:doc-1#chunk-1]]."
        sources={sources}
        onOpenSource={onOpenSource}
      />,
    )

    const citation = screen.getByRole('button', { name: 'Atlas plan' })
    fireEvent.click(citation)
    expect(onOpenSource).toHaveBeenCalledWith(
      expect.objectContaining({ recordRef: 'document:doc-1' }),
    )
  })

  it('preserves settled preceding block DOM nodes across streaming updates and new callback identities', () => {
    const firstHandler = vi.fn()
    const secondHandler = vi.fn()

    const { rerender } = render(
      <ChatMarkdown
        isStreaming
        text={'Settled first paragraph [[record:document:doc-1#chunk-1]].\n\nStreaming seco'}
        sources={groundingSources()}
        onOpenSource={firstHandler}
      />,
    )

    const settledParagraph = screen.getByText(/Settled first paragraph/).closest('p')
    expect(settledParagraph).not.toBeNull()

    rerender(
      <ChatMarkdown
        isStreaming
        text={
          'Settled first paragraph [[record:document:doc-1#chunk-1]].\n\nStreaming second paragraph complete.'
        }
        sources={groundingSources()}
        onOpenSource={secondHandler}
      />,
    )

    expect(screen.getByText(/Settled first paragraph/).closest('p')).toBe(settledParagraph)
    expect(screen.getByText('Streaming second paragraph complete.')).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Atlas plan' }))
    expect(firstHandler).not.toHaveBeenCalled()
    expect(secondHandler).toHaveBeenCalledWith(
      expect.objectContaining({ recordRef: 'document:doc-1' }),
    )
  })

  it('escapes raw HTML and resolves reference-style links across blocks', () => {
    render(
      <ChatMarkdown
        text={
          'Hello <script>alert(1)</script> and read [the docs][docs].\n\nAnother paragraph.\n\n[docs]: https://example.com/docs'
        }
      />,
    )

    expect(document.querySelector('script')).toBeNull()
    const link = screen.getByRole('link', { name: 'the docs' })
    expect(link.getAttribute('href')).toBe('https://example.com/docs')
  })
})

describe('ChatMarkdown content safety and fidelity', () => {
  it('never loads an image named by the text', () => {
    const { container } = render(
      <ChatMarkdown
        text={
          '![Chart](https://attacker.example/p.png?d=ada%40example.com)\n\n' +
          '![](https://attacker.example/q.png)\n\n![Local](/logo.png)'
        }
      />,
    )

    expect(container.querySelector('img')).toBeNull()
    expect(document.querySelector('link[rel="preload"]')).toBeNull()
    expect(screen.getByRole('link', { name: 'Chart' }).getAttribute('href')).toBe(
      'https://attacker.example/p.png?d=ada%40example.com',
    )
    expect(screen.getByRole('link', { name: 'https://attacker.example/q.png' })).not.toBeNull()
    expect(screen.getByText('Local')).not.toBeNull()
  })

  it('keeps the numbers of a list interrupted by paragraphs', () => {
    render(<ChatMarkdown text={'1. First\n\nWhy.\n\n2. Second\n\nWhy.\n\n3. Third'} />)

    expect(
      screen.getAllByRole('list').map((list) => (list as HTMLOListElement).start),
    ).toEqual([1, 2, 3])
  })
})
