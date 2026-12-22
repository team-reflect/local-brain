// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { CopyChip, DetailFields, InitialsAvatar } from './detail-fields'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function FakeLink({ href }: { href?: string | null }) {
  return href ? <a href={href}>{href}</a> : '—'
}

describe('DetailFields', () => {
  it('renders all fields by default for backwards compatibility', () => {
    render(
      <DetailFields
        fields={[
          { label: 'Email', value: 'alex@example.com' },
          { label: 'Phone', value: '—' },
        ]}
      />,
    )

    expect(screen.getByText('Email')).toBeDefined()
    expect(screen.getByText('Phone')).toBeDefined()
    expect(screen.queryByRole('button', { name: /empty field/i })).toBeNull()
  })

  it('hides empty fields behind a collapsible toggle when hideEmpty is true', () => {
    render(
      <DetailFields
        hideEmpty
        fields={[
          { label: 'Email', value: 'alex@example.com' },
          { label: 'Phone', value: '—' },
          { label: 'LinkedIn', value: <FakeLink href={null} /> },
          { label: 'Timezone', value: null },
        ]}
      />,
    )

    expect(screen.getByText('Email')).toBeDefined()
    expect(screen.queryByText('Phone')).toBeNull()
    expect(screen.queryByText('LinkedIn')).toBeNull()
    expect(screen.queryByText('Timezone')).toBeNull()

    const toggle = screen.getByRole('button', { name: 'Show 3 empty fields' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(toggle)

    expect(screen.getByText('Phone')).toBeDefined()
    expect(screen.getByText('LinkedIn')).toBeDefined()
    expect(screen.getByText('Timezone')).toBeDefined()
    expect(screen.getByRole('button', { name: 'Hide empty fields' }).getAttribute('aria-expanded')).toBe(
      'true',
    )
  })
})

describe('CopyChip', () => {
  it('copies the value to the clipboard when clicked', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    render(<CopyChip value="alex@example.com" />)

    fireEvent.click(screen.getByRole('button', { name: 'Copy alex@example.com' }))

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('alex@example.com')
    })
  })
})

describe('InitialsAvatar', () => {
  it('extracts two uppercase initials for multi-word names and one for single words', () => {
    const { rerender, container } = render(<InitialsAvatar name="Alex MacCaw" />)
    expect(container.textContent).toBe('AM')

    rerender(<InitialsAvatar name="Picardo" />)
    expect(container.textContent).toBe('P')

    rerender(<InitialsAvatar name="🌟 Nova Labs" />)
    expect(container.textContent).toBe('🌟L')

    rerender(<InitialsAvatar name="   " />)
    expect(container.textContent).toBe('?')
  })
})
