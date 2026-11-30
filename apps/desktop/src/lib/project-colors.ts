/**
 * Deterministic color assignments for projects and life areas.
 *
 * Curated keywords receive stable, recognizable colors (`House` terracotta,
 * `Finance` emerald, `Travel` sky, `Health` rose, `Picardo` indigo, `Personal`
 * violet, `Reflect` amber); any other project name hashes cleanly into the
 * same muted palette so dots, pills, and charts stay consistent across surfaces.
 */

export interface ProjectColor {
  /** Tailwind background class for a subtle colored dot. */
  dot: string
  /** Tailwind classes for a soft-tinted badge or pill. */
  badge: string
  /** Tailwind text class for subtle colored label text. */
  text: string
  /** Hex value for canvas, SVG, or inline style consumers. */
  hex: string
}

const PALETTE = {
  terracotta: {
    dot: 'bg-orange-500 dark:bg-orange-400',
    badge: 'bg-orange-500/12 text-orange-700 dark:bg-orange-400/15 dark:text-orange-300',
    text: 'text-orange-700 dark:text-orange-300',
    hex: '#E07A5F',
  },
  emerald: {
    dot: 'bg-emerald-500 dark:bg-emerald-400',
    badge: 'bg-emerald-500/12 text-emerald-700 dark:bg-emerald-400/15 dark:text-emerald-300',
    text: 'text-emerald-700 dark:text-emerald-300',
    hex: '#10B981',
  },
  sky: {
    dot: 'bg-sky-500 dark:bg-sky-400',
    badge: 'bg-sky-500/12 text-sky-700 dark:bg-sky-400/15 dark:text-sky-300',
    text: 'text-sky-700 dark:text-sky-300',
    hex: '#0EA5E9',
  },
  rose: {
    dot: 'bg-rose-500 dark:bg-rose-400',
    badge: 'bg-rose-500/12 text-rose-700 dark:bg-rose-400/15 dark:text-rose-300',
    text: 'text-rose-700 dark:text-rose-300',
    hex: '#F43F5E',
  },
  indigo: {
    dot: 'bg-indigo-500 dark:bg-indigo-400',
    badge: 'bg-indigo-500/12 text-indigo-700 dark:bg-indigo-400/15 dark:text-indigo-300',
    text: 'text-indigo-700 dark:text-indigo-300',
    hex: '#6366F1',
  },
  violet: {
    dot: 'bg-violet-500 dark:bg-violet-400',
    badge: 'bg-violet-500/12 text-violet-700 dark:bg-violet-400/15 dark:text-violet-300',
    text: 'text-violet-700 dark:text-violet-300',
    hex: '#8B5CF6',
  },
  amber: {
    dot: 'bg-amber-500 dark:bg-amber-400',
    badge: 'bg-amber-500/12 text-amber-700 dark:bg-amber-400/15 dark:text-amber-300',
    text: 'text-amber-700 dark:text-amber-300',
    hex: '#F59E0B',
  },
  teal: {
    dot: 'bg-teal-500 dark:bg-teal-400',
    badge: 'bg-teal-500/12 text-teal-700 dark:bg-teal-400/15 dark:text-teal-300',
    text: 'text-teal-700 dark:text-teal-300',
    hex: '#14B8A6',
  },
  cyan: {
    dot: 'bg-cyan-500 dark:bg-cyan-400',
    badge: 'bg-cyan-500/12 text-cyan-700 dark:bg-cyan-400/15 dark:text-cyan-300',
    text: 'text-cyan-700 dark:text-cyan-300',
    hex: '#06B6D4',
  },
  fuchsia: {
    dot: 'bg-fuchsia-500 dark:bg-fuchsia-400',
    badge: 'bg-fuchsia-500/12 text-fuchsia-700 dark:bg-fuchsia-400/15 dark:text-fuchsia-300',
    text: 'text-fuchsia-700 dark:text-fuchsia-300',
    hex: '#D946EF',
  },
} as const satisfies Record<string, ProjectColor>

const FALLBACK_SWATCHES: readonly ProjectColor[] = [
  PALETTE.indigo,
  PALETTE.emerald,
  PALETTE.sky,
  PALETTE.terracotta,
  PALETTE.violet,
  PALETTE.rose,
  PALETTE.amber,
  PALETTE.teal,
  PALETTE.cyan,
  PALETTE.fuchsia,
]

const CURATED_RULES: ReadonlyArray<{ pattern: RegExp; color: ProjectColor }> = [
  { pattern: /\b(house|home|renovation|property|adu)\b/i, color: PALETTE.terracotta },
  { pattern: /\b(finance|finances|tax|taxes|investing|wealth|accounting)\b/i, color: PALETTE.emerald },
  { pattern: /\b(travel|trip|trips|flights|vacation)\b/i, color: PALETTE.sky },
  { pattern: /\b(health|fitness|medical|wellness|doctor)\b/i, color: PALETTE.rose },
  { pattern: /\bpicardo\b/i, color: PALETTE.indigo },
  { pattern: /\b(personal|life|family|admin)\b/i, color: PALETTE.violet },
  { pattern: /\breflect\b/i, color: PALETTE.amber },
]

function hashName(value: string): number {
  let hash = 2166136261
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

/** Return a deterministic subtle color token set for a project name. */
export function getProjectColor(name: string): ProjectColor {
  const normalized = name.trim().toLowerCase()
  if (!normalized) return PALETTE.indigo

  for (const rule of CURATED_RULES) {
    if (rule.pattern.test(normalized)) {
      return rule.color
    }
  }

  return FALLBACK_SWATCHES[hashName(normalized) % FALLBACK_SWATCHES.length] ?? PALETTE.indigo
}
