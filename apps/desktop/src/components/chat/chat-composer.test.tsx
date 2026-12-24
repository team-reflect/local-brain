// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { createEvent, fireEvent, render, screen } from '@testing-library/react'
import type { FormEvent } from 'react'
import type { ChatAttachment } from '../../lib/ai/chat-attachments'
import type { ChatModelOption } from '../../lib/ai/chat-model-options'
import { ChatComposer, type ChatComposerProps } from './chat-composer'

const MODEL_OPTIONS: ChatModelOption[] = [
  {
    provider: 'codex',
    model: 'gpt-5.4',
    groupLabel: 'Codex CLI',
    label: 'GPT-5.4',
    triggerLabel: 'Codex · GPT-5.4',
    value: 'codex:gpt-5.4',
  },
]

const SAMPLE_ATTACHMENT: ChatAttachment = {
  id: 'att-1',
  name: 'whiteboard.png',
  mediaType: 'image/png',
  dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
}

function renderComposer(overrides: Partial<ChatComposerProps> = {}) {
  const onSubmit = vi.fn((event: FormEvent) => {
    event.preventDefault()
  })
  const props: ChatComposerProps = {
    draft: '',
    modelOptions: MODEL_OPTIONS,
    pending: false,
    selectedModelValue: 'codex:gpt-5.4',
    setDraft: vi.fn(),
    setSelectedModelValue: vi.fn(),
    onSubmit,
    ...overrides,
  }
  const view = render(<ChatComposer {...props} />)
  return { ...view, onSubmit, props }
}

describe('ChatComposer', () => {
  it('passes files from the image picker to the attachment handler without submitting', () => {
    const onAttachImages = vi.fn()
    const { container, onSubmit } = renderComposer({ onAttachImages })
    const picker = container.querySelector<HTMLInputElement>('input[type="file"]')
    if (!picker) throw new Error('Missing image picker')
    const open = vi.spyOn(picker, 'click')
    fireEvent.click(screen.getByRole('button', { name: 'Attach images' }))
    expect(open).toHaveBeenCalledOnce()
    const image = new File(['image'], 'receipt.png', { type: 'image/png' })
    fireEvent.change(picker, { target: { files: [image] } })
    expect(onAttachImages).toHaveBeenCalledWith([image])
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('submits on Enter when draft has text', () => {
    const { onSubmit } = renderComposer({ draft: 'Summarize yesterday' })
    const textarea = screen.getByLabelText('Chat message')

    fireEvent.keyDown(textarea, { key: 'Enter' })

    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it('does not submit on Shift+Enter', () => {
    const { onSubmit } = renderComposer({ draft: 'Line one' })
    const textarea = screen.getByLabelText('Chat message')

    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true })

    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('does not submit on Enter while IME composition is active', () => {
    const { onSubmit } = renderComposer({ draft: 'にほんご' })
    const textarea = screen.getByLabelText('Chat message')

    const composingEvent = createEvent.keyDown(textarea, { key: 'Enter' })
    Object.defineProperty(composingEvent, 'isComposing', { value: true })
    fireEvent(textarea, composingEvent)

    const keyCode229Event = createEvent.keyDown(textarea, { key: 'Enter', keyCode: 229 })
    fireEvent(textarea, keyCode229Event)

    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('stops streaming on Escape and prevents default', () => {
    const onStop = vi.fn()
    renderComposer({ draft: '', pending: true, streaming: true, onStop })
    const textarea = screen.getByLabelText('Chat message')

    const escapeEvent = createEvent.keyDown(textarea, { key: 'Escape' })
    fireEvent(textarea, escapeEvent)

    expect(onStop).toHaveBeenCalledTimes(1)
    expect(escapeEvent.defaultPrevented).toBe(true)
  })

  it('does not call onStop on Escape when not streaming', () => {
    const onStop = vi.fn()
    renderComposer({ draft: 'Hello', streaming: false, onStop })
    const textarea = screen.getByLabelText('Chat message')

    fireEvent.keyDown(textarea, { key: 'Escape' })

    expect(onStop).not.toHaveBeenCalled()
  })

  it('replaces Send with an enabled Stop button and updates the hint while streaming', () => {
    const onStop = vi.fn()
    const { onSubmit } = renderComposer({
      draft: 'Queued thought',
      pending: true,
      streaming: true,
      onStop,
    })

    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull()
    expect(screen.getByText('Esc Stop')).not.toBeNull()

    const stopButton = screen.getByRole('button', { name: 'Stop' })
    expect(stopButton.getAttribute('type')).toBe('button')
    expect((stopButton as HTMLButtonElement).disabled).toBe(false)

    fireEvent.click(stopButton)

    expect(onStop).toHaveBeenCalledTimes(1)
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('does not submit on Enter while streaming', () => {
    const onStop = vi.fn()
    const { onSubmit } = renderComposer({
      draft: 'Next message',
      pending: true,
      streaming: true,
      onStop,
    })
    const textarea = screen.getByLabelText('Chat message')

    fireEvent.keyDown(textarea, { key: 'Enter' })

    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('attaches pasted images and ignores text-only pastes', () => {
    const onAttachImages = vi.fn()
    renderComposer({ onAttachImages })
    const textarea = screen.getByLabelText('Chat message')

    const imageFile = new File(['png-bytes'], 'clip.png', { type: 'image/png' })
    const imagePaste = createEvent.paste(textarea)
    Object.defineProperty(imagePaste, 'clipboardData', {
      value: { files: [imageFile], items: [] },
    })
    fireEvent(textarea, imagePaste)

    expect(imagePaste.defaultPrevented).toBe(true)
    expect(onAttachImages).toHaveBeenCalledTimes(1)
    expect(onAttachImages).toHaveBeenCalledWith([imageFile])

    const textPaste = createEvent.paste(textarea)
    Object.defineProperty(textPaste, 'clipboardData', {
      value: { files: [], items: [] },
    })
    fireEvent(textarea, textPaste)

    expect(textPaste.defaultPrevented).toBe(false)
    expect(onAttachImages).toHaveBeenCalledTimes(1)
  })

  it('renders attachment thumbnails and invokes onRemoveAttachment', () => {
    const onRemoveAttachment = vi.fn()
    renderComposer({
      attachments: [SAMPLE_ATTACHMENT],
      onRemoveAttachment,
    })

    const img = screen.getByAltText('whiteboard.png') as HTMLImageElement
    expect(img.getAttribute('src')).toBe(SAMPLE_ATTACHMENT.dataUrl)

    const removeButton = screen.getByRole('button', { name: 'Remove whiteboard.png' })
    fireEvent.click(removeButton)

    expect(onRemoveAttachment).toHaveBeenCalledTimes(1)
    expect(onRemoveAttachment).toHaveBeenCalledWith('att-1')
  })

  it('enables Send and allows Enter submission for photo-only messages with empty draft', () => {
    const { onSubmit } = renderComposer({
      draft: '   ',
      pending: false,
      attachments: [SAMPLE_ATTACHMENT],
    })

    const sendButton = screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement
    expect(sendButton.disabled).toBe(false)

    const textarea = screen.getByLabelText('Chat message')
    fireEvent.keyDown(textarea, { key: 'Enter' })

    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it('relies on CSS field-sizing-content without imperative inline height mutations', () => {
    const { rerender, props } = renderComposer({ draft: '' })
    const textarea = screen.getByLabelText('Chat message') as HTMLTextAreaElement

    expect(textarea.className).toContain('field-sizing-content')
    expect(textarea.style.height).toBe('')

    rerender(<ChatComposer {...props} draft={'Line 1\nLine 2\nLine 3'} />)
    expect(textarea.style.height).toBe('')
  })
})
