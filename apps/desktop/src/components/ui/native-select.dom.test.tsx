// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { NativeSelect } from './native-select'

afterEach(() => {
  cleanup()
})

describe('NativeSelect', () => {
  it('enforces appearance-none and pr-8 even when caller passes px-2', () => {
    render(
      <NativeSelect aria-label="Status" className="px-2 py-1">
        <option value="open">Open</option>
        <option value="done">Done</option>
      </NativeSelect>,
    )

    const select = screen.getByRole('combobox', { name: 'Status' }) as HTMLSelectElement
    expect(select.className).toContain('appearance-none')
    expect(select.className).toContain('pr-8')
    expect(select.style.appearance).toBe('none')
  })
})
