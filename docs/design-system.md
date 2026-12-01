# Design System

Local Brain pairs the **Obsidian & Warm Paper** token palette with a **native
macOS frosted-glass vibrancy material system** built on Reflect Open's compact
workspace layout. The desktop app should feel calm, dense, and truly native on
macOS: a translucent sunken sidebar over real `NSVisualEffectView` vibrancy, a
unified macOS toolbar with a full-width drag region, frosted cards with
specular hairline edges, crisp SF Pro typography, and a single indigo accent.

We adapt Reflect's **visual discipline**, not its product model. Local Brain
stays a local-first personal CRM and memory surface — it is not a note editor.

## Reference Sources

The layout grammar and component ergonomics are adapted from Reflect Open's
desktop app and refined for native macOS vibrancy:

- `reflect-open/design-system/readme.md`, `SKILL.md`, `styles.css`
- `reflect-open/design-system/tokens/{colors,fonts,typography,spacing}.css`
- `reflect-open/design-system/components/{buttons,data-display,forms}/*`
- `reflect-open/design-system/ui_kits/app/{AppShell,Sidebar,SearchModal,Views}.jsx`
- `reflect-open/apps/desktop/src/components/{ui,sidebar}/*`

Historical porting notes live in
[`reflect-design-system/final-report.md`](reflect-design-system/final-report.md).

## Product Feel

Core qualities:

- **Native macOS craft:** SF Pro system typography, `NSVisualEffectView` window
  vibrancy, unified `48px` toolbar chrome, `select-none` + `cursor-default` on
  UI chrome, subtle inactive-window dimming, and no stray browser context menus.
- **Operational:** quick to scan, useful for inspection, correction, navigation.
- **Dense:** compact rows, small quiet labels, tabular mono metadata, little
  wasted space.
- **Calm:** tiered translucency that lets desktop wallpaper tone breathe softly
  through without sacrificing text contrast, backed by crisp hairline borders
  and solid fallbacks.
- **Focused accent:** indigo is the only saturated color, reserved for the brand
  mark, primary actions, focus rings, active-nav icons, and citations.
- **Demonstrable:** Graph and detail pages make the brain legible quickly.
- **Agent-aware:** recent changes, citations, and reports are easy to inspect.

Avoid oversized heroes, decorative gradients/orbs, nested cards, heavy
illustration, marketing whitespace, and any copy that explains the design system
inside the app.

## Implementation Stack

- Tauri 2 desktop shell with native macOS vibrancy (`transparent: true` +
  `NSVisualEffectView` effects controlled via `set_window_appearance`); React 19
  + TypeScript; Vite 6 build.
- **Tailwind CSS v4** with `@theme inline` and `@utility` material primitives in
  `apps/desktop/src/app/globals.css`, theming shadcn-compatible HSL variables.
- `lucide-react` for icons (never hand-roll an icon Lucide already provides).
- `cn()` (`clsx` + `tailwind-merge`) for conditional classes.
- Shared primitives (`components/button.tsx`, `components/badge.tsx`) and shared
  chrome class strings in `lib/ui.ts`.

The design system themes components through CSS variables and shared material
utilities in `globals.css`, not by forking per-component color overrides.

## Theme Tokens ("Obsidian & Warm Paper")

Tokens live in `apps/desktop/src/app/globals.css` as HSL triplets consumed via
`hsl(var(--token))`, mapped onto Tailwind/shadcn roles in `@theme inline`.
`ThemeProvider` controls both theme (`system` | `light` | `dark`, persisted
under `appearance.theme`) and window translucency (`appearance.translucent`,
defaulting to translucent on macOS desktop) and syncs both to the native window
via `setWindowAppearance`.

### Light Mode — Warm Editorial Paper (`:root`)

```css
:root {
  --background: 40 20% 99%;    /* #FCFCFA warm editorial canvas */
  --foreground: 224 24% 12%;   /* deep ink */

  --card: 0 0% 100%;           /* crisp white card surface */
  --card-foreground: 224 24% 12%;
  --popover: 0 0% 100%;
  --popover-foreground: 224 24% 12%;

  --primary: 243 75% 59%;      /* indigo-600 — primary brand & action */
  --primary-foreground: 0 0% 100%;

  --secondary: 40 12% 95%;     /* warm neutral wash */
  --secondary-foreground: 220 15% 26%;
  --muted: 40 12% 95%;
  --muted-foreground: 220 9% 44%;

  --accent: 226 100% 94%;      /* soft indigo selection tint */
  --accent-foreground: 245 58% 51%;

  --destructive: 0 72% 51%;
  --destructive-foreground: 0 0% 100%;

  --border: 36 12% 90%;        /* warm hairline border */
  --input: 36 12% 88%;
  --ring: 239 84% 67%;         /* indigo focus ring */

  --radius: 0.5rem;            /* 8px house radius (sm 4 / md 6 / lg 8 / xl 12) */

  --lb-sidebar: 40 16% 96%;    /* #F7F6F3 sunken sidebar */
  --lb-glass-border: 220 14% 12% / 0.08;
  --lb-specular-top: 0 0% 100% / 0.78;
}
```

### Dark Mode — Neutral Obsidian (`.dark`)

```css
.dark {
  --background: 240 6% 7%;     /* #111113 neutral obsidian canvas */
  --foreground: 240 5% 96%;

  --card: 240 5% 10%;          /* #18181B elevated card */
  --popover: 240 5% 11%;

  --primary: 239 84% 67%;      /* crisp indigo accent */
  --secondary: 240 4% 14%;
  --muted: 240 4% 14%;
  --muted-foreground: 240 5% 60%;

  --accent: 243 45% 24%;
  --accent-foreground: 239 90% 84%;

  --border: 240 4% 16%;        /* neutral zinc hairline */
  --input: 240 4% 18%;

  --lb-sidebar: 240 7% 5.5%;   /* #0D0D0F sunken sidebar */
  --lb-glass-border: 0 0% 100% / 0.09;
  --lb-specular-top: 0 0% 100% / 0.07;
}
```

### Native macOS Vibrancy & Tiered Translucency

When `html[data-translucent="true"]` is set (and the OS does not request
`prefers-reduced-transparency: reduce`), `html, body` become transparent so
native macOS `NSVisualEffectView` vibrancy breathes softly through the window
in calibrated tiers:

| Layer | Utility class | Dark tint | Light tint | Treatment |
| --- | --- | --- | --- | --- |
| Sidebar | `lb-sidebar-surface` | `56%` `--lb-sidebar` | `62%` `--lb-sidebar` | Whisper-thin right hairline (`--lb-glass-border`) |
| Main canvas | `lb-canvas-surface` | `78%` `--background` | `84%` `--background` | High-readability workspace field |
| Unified topbar | `lb-topbar-surface` | `62%` `--background` | `72%` `--background` | `blur(16px) saturate(140%)` + hairline bottom divider |
| Cards | `lb-card-elevated` | `72%` `--card` | `78%` `--card` | Luminous hairline border + top specular edge (`inset 0 1px 0`) |
| Floating overlays | `lb-glass-popover` | `86%` `--popover` | `86%` `--popover` | `blur(24px) saturate(160%)` + `1px` specular ring + macOS shadow |
| Inputs & composers | `lb-glass-input` | `58%` `--card` | `68%` `--card` | Recessed inner shadow + luminous hairline border |
| Segmented controls | `lb-segmented-track`, `lb-segmented-item`, `lb-segmented-item-active` | translucent track + crisp pill | translucent track + crisp pill | macOS `NSSegmentedControl` proportions & elevation |
| Sidebar active row | `lb-nav-active` | `9%` white highlight | `7%` ink highlight | Specular inner ring; softens when `data-window-focused="false"` |
| Window edge | `lb-window-rim` | `10%` white `1px` inset | `8%` ink `1px` inset | Delicate specular frame around desktop window |

Users can switch between **Translucent** and **Solid** at any time in
**Settings → Appearance → Window appearance**. Both Solid mode and
`@media (prefers-reduced-transparency: reduce)` fall back cleanly to 100%
opaque tokens with `backdrop-filter: none`.

### Accent Discipline

Indigo is the sole saturated color. It appears in: the brand mark, primary
buttons, focus rings, the active-nav icon, the soft `accent` tint
(selected/secondary emphasis), and citation rules. Status badges use muted
translucent emerald/amber/rose tints mapped once in `components/badge.tsx`. Do
not introduce new palettes or per-screen status color switch statements.

## Typography

Local Brain uses **macOS SF Pro (system sans) plus SF Mono** — there is **no
serif**.

```css
--font-sans: -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'SF Pro Display',
  'Inter', 'Inter Variable', ui-sans-serif, system-ui, 'Segoe UI', Roboto,
  Helvetica, Arial, sans-serif;
--font-mono: ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Monaco, Consolas,
  'Liberation Mono', monospace;
```

Rules:

- Body defaults to `13px` / `1.5` line height with `-0.006em` tracking and
  `-webkit-font-smoothing: antialiased`.
- Titles use sans **semibold** with tight tracking (`-0.02em`), never serif.
- Section/field labels (`sectionLabel`) are small (`11px`), medium weight, calm
  grey, `select-none`, **sentence case — never uppercase, never mono**.
- Mono (`metaText`) is reserved for metadata: dates, counts, statuses, IDs, and
  keyboard hints, with tabular numerals (`lb-tabular`).
- Record titles wrap instead of hiding their identity behind an ellipsis.
  Balance short headings, use pretty wrapping for short help/empty-state text,
  and allow long URLs or identifiers to wrap inside bounded value columns.

## Native Chrome & Interaction Discipline

Installed at startup via `installNativeChromeBehaviors()` in
`apps/desktop/src/lib/window-chrome.ts`:

- **Selection & cursors:** UI chrome (`button`, `nav`, `aside`, `header`, `th`,
  `kbd`, tabs, menus) uses `user-select: none` and `cursor: default`. Readable
  content (`main`, `.lb-prose`, `[data-selectable="true"]`) and editable fields
  (`input`, `textarea`, `[contenteditable="true"]`) stay cleanly
  text-selectable.
- **Inactive-window state:** `document.documentElement.dataset.windowFocused`
  tracks window `focus`/`blur`, gently dimming sidebar/toolbar chrome and active
  nav highlights when the window is in the background.
- **Context-menu guard:** On macOS Tauri desktop, default WKWebView context
  menus ("Reload", etc.) are suppressed on non-editable chrome when no text is
  selected, while native Copy/Paste/Look Up menus remain intact on text
  selections and editable fields.

## Shape and Spacing

- Sidebar: `216px` (`lb-sidebar-surface`), collapsible via `⌘\` (`Mod-\`) or the
  toolbar toggle (`PanelLeft`), with traffic-light clearance when collapsed.
- Topbar: `48px` (`h-12`, `lb-topbar-surface`), unified full-width drag region
  (`WindowDragRegion`) with interactive controls tagged `window-drag-control`.
- Dense row baseline ~`32px`; table rows compact with `px-3 py-2`.
- Standalone toolbar, footer, and composer actions have generous hit areas while
  icons remain compact. Never overlap neighboring hit targets.
- House radius `8px` (`--radius`): buttons/inputs `rounded-md` (`6px`),
  cards/tables `rounded-lg` (`8px`), overlays `rounded-xl` (`12px`), badges
  `rounded-full`.
- Prefer luminous hairline borders and subtle top specular edges over heavy
  drop shadows; reserve deeper shadows for floating `lb-glass-popover` layers.

## Layout Patterns

### App Shell (`components/app-shell.tsx`)

- Root shell applies `lb-window-rim` on macOS desktop.
- `216px` frosted sidebar (`lb-sidebar-surface`): traffic-light clearance at top,
  compact nav rows (`lb-nav-active` on the current route with an indigo icon),
  projects list, and a pinned footer holding `UpdateNotice`, `SyncHealthPill`,
  and `BrainSwitcher` next to Settings.
- Unified `48px` topbar (`lb-topbar-surface`): sidebar toggle (`⌘\`), history
  back/forward buttons, and a recessed frosted Search trigger (`lb-glass-input`)
  with a `⌘K` keycap.
- Main content column uses `lb-canvas-surface`, `px-7 py-6`.

### Page Head (`components/page-head.tsx`)

Quiet grey eyebrow + sans-semibold tight-tracking title + right-aligned actions
above a subtle hairline bottom divider.

### Lists and Tables (`components/data-list.tsx`)

Glass-friendly `rounded-lg` frame, frosted sticky header (`backdrop-blur-md`),
transparent rows so canvas translucency breathes cleanly, crisp hover wash,
`cursor-default`. No zebra striping. Statuses render as `StatusBadge`;
dates/counts/IDs use mono; missing values render as `—` in muted text.

### Detail Pages

`PageHead` + `DetailFields` (`140px` label grid) + spaced `Section` blocks of
related records — never nested cards. Status fields render as a `StatusBadge`.
Citations use a left indigo rule.

### Graph

User-centered node graph with a floating `lb-glass-popover` HUD control dock
(`graph-dock.tsx`). Node colors come from a single cool palette (indigo self,
blue/violet/emerald/cyan/etc.); edges and chrome use token colors.

## Components

### Button (`components/button.tsx`)

Variants: `primary` (indigo solid with subtle top specular highlight),
`secondary` (soft indigo), `outline` (glass-friendly hairline border), `ghost`
(subtle translucent hover wash), `destructive`. Uses `cursor-default`,
`select-none`, and subtle pointer-down scale feedback. Icon-only buttons need
`aria-label`.

### Badge (`components/badge.tsx`)

Compact `rounded-full` tinted glass pill with matching hairline borders and
`select-none`. Tones `neutral | accent | success | warning | danger`.
`StatusBadge` maps a status string to a tone once.

### Overlays (Spotlight `⌘K` in `components/command-palette/`, Dialogs, Popovers, Menus, Inspector)

Floating surfaces use `lb-glass-popover` with crisp specular inner rings, soft
frosted backdrop scrims, and native macOS menu row hover/focus washes. Preserve
`Cmd/Ctrl+K`, `Escape`, `ArrowUp/Down`, `Enter`.

### Inputs

Use `controlClass` from `lib/ui.ts` (built on `lb-glass-input`) with quiet
`sectionLabel` field labels and indigo focus rings. Disabled fields use a muted
surface and reduced opacity.

### Interaction Feedback

- Keyboard `:focus-visible` ring (`2px solid hsl(var(--primary))`) remains
  visible on every interactive control without noisy pointer focus outlines.
- Brain switches and folder reveals show pending and recoverable error feedback.
- Task completion uses one fixed checkbox footprint for idle and pending states.
- Respect `prefers-reduced-motion: reduce` and
  `prefers-reduced-transparency: reduce` everywhere.

## Tailwind Usage

1. Reach for the `Button`/`Badge` primitives, `lb-*` material utilities, and
   shared `lib/ui.ts` classes first.
2. Theme through tokens and `globals.css` — never hardcode opaque light/dark
   hex values on surfaces that should participate in translucency.
3. Add Tailwind utilities for local layout and one-off adjustments.
4. Use `cn()` for conditional classes.
5. Avoid inline hard-coded colors except dynamic values (graph
   coordinates/colors).

## Things to Avoid

- Off-token palettes or opaque surface fills that break tiered translucency.
- Serif type, uppercase-mono section labels, or metadata in non-mono.
- Large rounded cards, nested card stacks, decorative gradients/orbs, hero
  sections.
- Custom buttons/badges/inputs when the primitives fit.
- Per-screen status color switch statements (map them in `badge.tsx`).
- Long explanatory text — or any text about the design system — inside app
  screens.
