import type { ReactNode } from 'react'
import { settingsSectionDomId, settingsSectionTitle, type SettingsSectionId } from './sections'

interface SettingsSectionProps {
  /**
   * Which {@link SETTINGS_SECTIONS} entry this section renders. Supplies the
   * heading text and the DOM anchor the sticky navigator jumps to.
   */
  id: SettingsSectionId
  /** The section's rows, separated by hairline dividers. */
  children: ReactNode
}

/**
 * A registered heading and a group of rows separated by fine dividers. The
 * navigator uses the section id to scroll the main pane.
 */
export function SettingsSection({ id, children }: SettingsSectionProps): ReactNode {
  const title = settingsSectionTitle(id)
  return (
    <section id={settingsSectionDomId(id)} aria-label={title} className="scroll-mt-6">
      <h2 className="px-4 text-lg tracking-tight font-semibold text-foreground">{title}</h2>
      <div className="mt-2 divide-y divide-border/75">
        {children}
      </div>
    </section>
  )
}
