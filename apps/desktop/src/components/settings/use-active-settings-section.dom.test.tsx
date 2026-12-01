// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { SettingsNavigator } from './settings-navigator'
import { SETTINGS_SECTIONS, settingsSectionDomId, type SettingsSectionId } from './sections'
import {
  resolveActiveSettingsSection,
  type MeasuredSettingsSection,
} from './use-active-settings-section'

describe('resolveActiveSettingsSection', () => {
  // Tall 900px viewport where Semantic search and CLI & agents sit below the top
  // 48px line even at maxScroll (the classic case that used to get stuck on AI providers).
  const contentTops: ReadonlyArray<{ id: SettingsSectionId; contentTop: number }> = [
    { id: 'about', contentTop: 24 },
    { id: 'appearance', contentTop: 180 },
    { id: 'brain', contentTop: 380 },
    { id: 'sync', contentTop: 580 },
    { id: 'ai-providers', contentTop: 740 },
    { id: 'search', contentTop: 960 },
    { id: 'cli-agents', contentTop: 1220 },
  ]
  const clientHeight = 900
  const scrollHeight = 1500 // maxScroll = 600

  function measureAt(scrollTop: number): MeasuredSettingsSection[] {
    return contentTops.map((section) => ({
      id: section.id,
      top: section.contentTop - scrollTop,
    }))
  }

  it('progresses cleanly through Semantic search and CLI & agents without getting stuck on AI providers', () => {
    expect(resolveActiveSettingsSection(measureAt(0), 0, clientHeight, scrollHeight)).toBe('about')
    expect(resolveActiveSettingsSection(measureAt(300), 300, clientHeight, scrollHeight)).toBe(
      'brain',
    )
    expect(resolveActiveSettingsSection(measureAt(420), 420, clientHeight, scrollHeight)).toBe(
      'ai-providers',
    )
    expect(resolveActiveSettingsSection(measureAt(520), 520, clientHeight, scrollHeight)).toBe(
      'search',
    )
    expect(resolveActiveSettingsSection(measureAt(597), 597, clientHeight, scrollHeight)).toBe(
      'cli-agents',
    )
  })
})

describe('SettingsNavigator scroll-spy', () => {
  it('highlights Semantic search and CLI & agents when clicked or scrolled to', () => {
    render(
      <div
        data-testid="scroll-container"
        style={{ overflowY: 'auto', height: '900px' }}
      >
        <SettingsNavigator />
        <div>
          {SETTINGS_SECTIONS.map((section) => (
            <section key={section.id} id={settingsSectionDomId(section.id)}>
              {section.title}
            </section>
          ))}
        </div>
      </div>,
    )

    const container = screen.getByTestId('scroll-container')
    Object.defineProperty(container, 'clientHeight', { value: 900, configurable: true })
    Object.defineProperty(container, 'scrollHeight', { value: 1500, configurable: true })
    container.getBoundingClientRect = () =>
      ({ top: 0, bottom: 900, left: 0, right: 1000, width: 1000, height: 900, x: 0, y: 0, toJSON: () => {} })

    const tops: Record<SettingsSectionId, number> = {
      about: 24,
      appearance: 180,
      brain: 380,
      calendar: 480,
      sync: 580,
      'ai-providers': 740,
      search: 960,
      'cli-agents': 1220,
    }

    for (const section of SETTINGS_SECTIONS) {
      const el = document.getElementById(settingsSectionDomId(section.id))!
      el.getBoundingClientRect = () => {
        const top = tops[section.id] - container.scrollTop
        return {
          top,
          bottom: top + 160,
          left: 0,
          right: 700,
          width: 700,
          height: 160,
          x: 0,
          y: top,
          toJSON: () => {},
        }
      }
    }

    // Simulate scrolling down to Semantic search.
    container.scrollTop = 520
    fireEvent.scroll(container)
    expect(
      screen.getByRole('button', { name: 'Semantic search' }).getAttribute('aria-current'),
    ).toBe('location')
    expect(
      screen.getByRole('button', { name: 'AI' }).getAttribute('aria-current'),
    ).toBeNull()

    // Simulate scrolling to the bottom for CLI & agents.
    container.scrollTop = 600
    fireEvent.scroll(container)
    expect(
      screen.getByRole('button', { name: 'CLI & agents' }).getAttribute('aria-current'),
    ).toBe('location')

    // Clicking a nav item immediately highlights it.
    fireEvent.click(screen.getByRole('button', { name: 'Sync & automation' }))
    expect(
      screen.getByRole('button', { name: 'Sync & automation' }).getAttribute('aria-current'),
    ).toBe('location')
  })
})
