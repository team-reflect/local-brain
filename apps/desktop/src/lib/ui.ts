/**
 * Shared chrome class strings. Centralising recurring chrome (quiet section
 * labels, mono metadata, recessed glass input fields, and keyboard keycaps)
 * keeps surfaces consistent with the native macOS material tokens without
 * forking a component per use.
 *
 * Conventions: section/field labels are small, medium-weight, calm grey,
 * sentence case (never uppercase), and non-selectable. Mono is reserved for
 * metadata — dates, counts, statuses, IDs, and keyboard hints.
 */

/** Small, quiet label above a section or form field. */
export const sectionLabel =
  'select-none text-[11px] font-medium tracking-[0.01em] text-muted-foreground'

/** Mono metadata: dates, counts, statuses, IDs. */
export const metaText = 'font-mono text-[11px] text-muted-foreground lb-tabular'

/** Standard text input / textarea field over solid or translucent surfaces. */
export const controlClass =
  'lb-glass-input w-full min-w-0 rounded-md px-2.5 py-1.5 text-sm text-foreground outline-none transition-[border-color,box-shadow,background-color] duration-100 placeholder:text-muted-foreground/80 focus:border-ring focus:ring-2 focus:ring-ring/25 disabled:cursor-not-allowed disabled:bg-secondary/60 disabled:opacity-50'

/** A monospace keyboard keycap (⌘K, ↩, etc.). */
export const keycapClass =
  'inline-flex h-[18px] min-w-[18px] select-none items-center justify-center rounded-sm border border-border/80 bg-foreground/[0.05] px-1 font-mono text-[10px] font-medium text-muted-foreground shadow-[inset_0_1px_0_hsl(var(--lb-specular-top))]'
