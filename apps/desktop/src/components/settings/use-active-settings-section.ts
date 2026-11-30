import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { findScrollContainer, SECTION_JUMP_OFFSET_PX } from './section-scrolling'
import { SETTINGS_SECTIONS, settingsSectionDomId, type SettingsSectionId } from './sections'

/**
 * Base reading line (px) below the scroll container's top edge. Sits just below
 * {@link SECTION_JUMP_OFFSET_PX} so jumping to a section lands with it active.
 */
const BASE_ACTIVATION_LINE_PX = SECTION_JUMP_OFFSET_PX + 24

/** Pixel tolerance for bottom-of-container detection on fractional Retina DPRs. */
const BOTTOM_SNAP_TOLERANCE_PX = 4

/** Measured section top relative to the scroll container's viewport top edge. */
export interface MeasuredSettingsSection {
  id: SettingsSectionId
  top: number
}

/**
 * Resolve which settings section should be highlighted for a given scroll state.
 *
 * Normally a section activates once its top crosses {@link BASE_ACTIVATION_LINE_PX}.
 * On tall viewports where bottom sections (`Semantic search`, `CLI & agents`)
 * cannot scroll all the way to the top edge because the page reaches `maxScroll`
 * first, the effective reading line eases smoothly down toward the final section's
 * resting bottom position so every lower section highlights in order rather than
 * getting stuck on an earlier card.
 */
export function resolveActiveSettingsSection(
  sections: readonly MeasuredSettingsSection[],
  scrollTop: number,
  clientHeight: number,
  scrollHeight: number,
): SettingsSectionId {
  if (sections.length === 0) return SETTINGS_SECTIONS[0].id

  const maxScroll = Math.max(0, scrollHeight - clientHeight)
  if (maxScroll > 0 && scrollTop >= maxScroll - BOTTOM_SNAP_TOLERANCE_PX) {
    return sections[sections.length - 1]!.id
  }

  const lastSection = sections[sections.length - 1]!
  const lastContentTop = lastSection.top + scrollTop
  const lastTopAtBottom = lastContentTop - maxScroll

  let effectiveLine = BASE_ACTIVATION_LINE_PX
  if (maxScroll > 0 && lastTopAtBottom > BASE_ACTIVATION_LINE_PX) {
    const progress = Math.max(0, Math.min(1, scrollTop / maxScroll))
    const targetBottomLine = lastTopAtBottom + 16
    effectiveLine =
      BASE_ACTIVATION_LINE_PX + progress * progress * (targetBottomLine - BASE_ACTIVATION_LINE_PX)
  }

  let current: SettingsSectionId = sections[0]!.id
  for (const section of sections) {
    if (section.top <= effectiveLine) {
      current = section.id
    }
  }
  return current
}

export interface ActiveSettingsSectionState {
  activeId: SettingsSectionId
  selectSection: (id: SettingsSectionId) => void
}

/**
 * Tracks which settings section the user is reading inside the settings scroll
 * container. Combines scroll-position measurement with `IntersectionObserver`
 * and `ResizeObserver` so async card growth and tall viewports never leave the
 * active highlight stuck on an earlier section.
 */
export function useActiveSettingsSection(
  anchorRef: RefObject<HTMLElement | null>,
  initialSection?: SettingsSectionId,
): ActiveSettingsSectionState {
  const [activeId, setActiveId] = useState<SettingsSectionId>(
    initialSection ?? SETTINGS_SECTIONS[0].id,
  )
  const pinnedSectionRef = useRef<SettingsSectionId | null>(initialSection ?? null)

  useEffect(() => {
    if (!initialSection) return
    pinnedSectionRef.current = initialSection
    setActiveId(initialSection)
  }, [initialSection])

  const selectSection = useCallback((id: SettingsSectionId): void => {
    pinnedSectionRef.current = id
    setActiveId(id)
  }, [])

  useEffect(() => {
    const anchor = anchorRef.current
    if (!anchor) return

    const container = findScrollContainer(anchor)
    if (!container) return

    const clearPinOnUserScroll = (): void => {
      pinnedSectionRef.current = null
    }

    const compute = (): void => {
      const containerTop = container.getBoundingClientRect().top
      const measured: MeasuredSettingsSection[] = []
      for (const section of SETTINGS_SECTIONS) {
        const element = document.getElementById(settingsSectionDomId(section.id))
        if (element) {
          measured.push({
            id: section.id,
            top: element.getBoundingClientRect().top - containerTop,
          })
        }
      }
      if (measured.length === 0) return

      const next = resolveActiveSettingsSection(
        measured,
        container.scrollTop,
        container.clientHeight,
        container.scrollHeight,
      )

      if (pinnedSectionRef.current !== null) {
        const pinned = measured.find((section) => section.id === pinnedSectionRef.current)
        const pinnedVisible =
          pinned !== undefined &&
          pinned.top >= -48 &&
          pinned.top <= Math.max(container.clientHeight, BASE_ACTIVATION_LINE_PX + 120)
        if (pinnedVisible) {
          setActiveId(pinnedSectionRef.current)
          return
        }
        pinnedSectionRef.current = null
      }

      setActiveId(next)
    }

    compute()
    container.addEventListener('scroll', compute, { passive: true })
    container.addEventListener('wheel', clearPinOnUserScroll, { passive: true })
    container.addEventListener('touchstart', clearPinOnUserScroll, { passive: true })
    container.addEventListener('pointerdown', clearPinOnUserScroll, { passive: true })

    let resizeObserver: ResizeObserver | null = null
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(compute)
      resizeObserver.observe(container)
      if (anchor.parentElement) {
        resizeObserver.observe(anchor.parentElement)
      }
    }

    let intersectionObserver: IntersectionObserver | null = null
    if (typeof IntersectionObserver === 'function') {
      intersectionObserver = new IntersectionObserver(compute, {
        root: container,
        threshold: [0, 0.25, 0.5, 1],
      })
      for (const section of SETTINGS_SECTIONS) {
        const element = document.getElementById(settingsSectionDomId(section.id))
        if (element) intersectionObserver.observe(element)
      }
    }

    return () => {
      container.removeEventListener('scroll', compute)
      container.removeEventListener('wheel', clearPinOnUserScroll)
      container.removeEventListener('touchstart', clearPinOnUserScroll)
      container.removeEventListener('pointerdown', clearPinOnUserScroll)
      resizeObserver?.disconnect()
      intersectionObserver?.disconnect()
    }
  }, [anchorRef])

  return { activeId, selectSection }
}
