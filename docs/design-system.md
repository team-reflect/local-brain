# Design System

Local Brain uses system typography and the violet palette from its
[Grove icon](../apps/desktop/assets/app-icon-grove.svg). On macOS
the desktop background shows through the toolbar and sidebar. An inset
opaque reading pane keeps long text, tables and form controls legible in both
light and dark mode.

## Guided setup

Use the light or dark landscape only on the welcome window and the progress
rail in setup. Give the first run the entire window. Reopened setup stays
in a dialog above the current workspace. Place Open an existing brain at
the top right of the welcome screen and group the suggested folder with
Create my brain. At narrow widths, hide the
rail and retain the step counter, Back and Finish later. Scroll the form
independently of its actions. On step changes move keyboard focus to the
heading. Use checkboxes for sources and a labeled switch for daily sync.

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
  vibrancy, a unified 60-point toolbar, `select-none` + `cursor-default` on
  UI chrome, subtle inactive-window dimming, and no stray browser context menus.
- **Operational:** quick to scan, useful for inspection, correction, navigation.
- **Dense:** compact rows, small quiet labels, tabular mono metadata, little
  wasted space.
- **Calm:** tiered translucency that lets desktop wallpaper tone breathe softly
  through without sacrificing text contrast, backed by crisp hairline borders
  and solid fallbacks.
- **Grove violet** marks primary actions, keyboard focus, the
  selected navigation icon and citations. Project swatches, custom brain
  colors and status dots keep their own colors.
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

## Theme and material

`apps/desktop/src/app/globals.css` defines the semantic HSL tokens and maps
them to Tailwind and shadcn. `app/shell.css` defines window layout, control
sizes, interaction states and compact widths. Keep these files authoritative
for color values.

`ThemeProvider` stores the theme (System, Light or Dark) and window material
(Translucent or Solid) and synchronizes both with Tauri. The sidebar and
toolbar share the macOS `NSVisualEffectView` Popover material in its active
state with a transparent shell frame so desktop wallpaper tone shows through
in both light and dark mode. Use the same material at launch and after
appearance changes. Solid mode, Reduce Transparency and Increase Contrast use
an opaque frame. Floating overlays use backdrop blur. Keep the violet Add button
flat with a white, unscaled plus so its edges stay crisp when pressed.

- Pair `--primary` with `--primary-foreground` for filled actions. The icon's
  sky violet (`#6336fa`) takes white text in light mode. Its hillside lavender
  (`#b3a4f7`) takes dark text in dark mode.
- Use `--lb-accent-solid` for fills that keep white content in both modes,
  including Add, Ask messages, the selected directory row and the Graph's
  central node. Reserve the sun's gold for decorative task-completion sparks.
- Use `--secondary` for search, input and segmented control backgrounds.
- Use `--lb-sidebar-selection` for the current row and `--lb-sidebar-hover`
  for pointer feedback. Keep project colors visible in both states.
- Use `--hairline` for frame edges and the inset divider above the brain picker.
  At 2× scale it occupies a single physical pixel.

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
  `-webkit-font-smoothing: antialiased`. Use the shared Tailwind scale for
  metadata (`text-xs`, 12px), interface text (`text-sm`, 13px), task titles
  and conversation text (`text-base`, 14px), section headings (`text-lg`,
  16px), toolbar headings (`text-xl`, 18px) and profile names (`text-2xl`, 20px).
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

## Layout and controls

- The sidebar scales from 204 to 232 points. The top row reserves the macOS
  window controls, followed by the
  sidebar toggle, a separate Settings button and a Back/Forward pair. These
  controls remain mounted when the sidebar closes. They share the sidebar's
  immediate hover feedback.
- The sidebar starts with Today, Ask, Tasks and Network. Projects has separate
  buttons for navigation, disclosure and creation. The 30-point navigation
  and footer rows share an 18-point icon column with the 27-point project
  rows. Use the same colored folder in the sidebar, task labels and Projects.
  Apply hover and selection immediately without moving the highlight
  between rows. Sync status has its own
  row above the brain picker. The picker shows a 12-point swatch, one line of
  text and the menu chevrons. Match the 12-point sync label and use the
  brain's saved color.
- `WorkspaceToolbar` places each surface's title and controls in the shell via
  React portals. The surface owns its local actions. Search stays between the
  heading and trailing controls. Buttons keep their accessible names when
  labels collapse at small widths.
- Use `SegmentedTrack` for mutually exclusive filters. Allow clicks, dragging
  and arrow keys. Keep native radio behavior in Settings.
- Keep the 32-point toolbar controls above the inset scrolling pane. Use
  `--spacing-section` (18 points) for vertical insets and section gaps.
  Full-bleed views such as Graph and the directory offset the same insets.
  Preserve the router's focus
  and scroll restoration, independent list scrolling, and the macOS drag area.
- Use the standard `Button`, `Input`, `NativeSelect`, `Textarea` and Radix
  primitives. Keep a visible keyboard focus ring and a generous target for
  icon-only actions. Respect Reduce Motion throughout.

### Ask, Tasks, Network and Projects

- Center a new Ask composer in a 590-point column. Keep attachment, model and
  send controls inside the field. In an active thread, align the composer with
  the 736-point reading column. Use violet for the user's messages and plain
  text for answers. Keep approval controls next to the requested action.
- When the reading pane has at least 640 points of content width, Today
  shows two independently scrolling columns. The left column contains a
  short 15-point brief with one source disclosure, Ask and Schedule. Keep
  the actionable rows in the right column. Below that width, stack them in
  one scrolling view. Omit the repeated day heading in the single-day
  schedule and align known end times below their start times.
- Tasks uses collapsible sections and 52-point rows that grow for wrapping
  titles. Put the project filter beside the first
  heading, the project and note below each title, and dates on a stable right
  edge. Keep row shortcuts reachable by keyboard.
- Use the same contact initials across task rows, calendar results, Network
  and Graph. People have round monograms. Organizations use a tinted square
  with a building symbol. The selected directory row uses white on violet.
  Keep the 54-point directory row and the virtual scroll estimate in sync.
- Let the graph fill the reading pane. Float search and Filters above it,
  with record counts and zoom below. Preserve legibility in dense graphs by
  showing symbols on labelled nodes and dots for distant records.
- Projects uses the sidebar colors for folders. Group rows by recent activity
  with task shortcuts and contact initials. On detail pages, keep the task
  deadline visible beside row actions. At 760 points or wider, keep the
  project summary above independently scrolling work and context columns.
  Limit long summaries to 40% of the pane height and let them scroll.
  Stack related records below the work in a single scroll area at narrower
  widths and in inspectors.

## Components

### Button (`components/button.tsx`)

Variants include `primary` (solid accent), `secondary` (soft tint),
`outline` (glass-friendly hairline border), `ghost` (subtle translucent
hover wash) and `destructive`. Uses `cursor-default`,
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
`sectionLabel` field labels and accent focus rings. Disabled fields use a muted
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
- Serif type, uppercase-mono section labels, or decorative type in metadata.
- Large rounded cards, nested card stacks, decorative gradients/orbs, hero
  sections.
- Custom buttons/badges/inputs when the primitives fit.
- Per-screen status color switch statements (map them in `badge.tsx`).
- Long explanatory text — or any text about the design system — inside app
  screens.
