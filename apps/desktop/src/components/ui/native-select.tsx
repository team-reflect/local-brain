import type { ComponentProps, ReactNode } from 'react'
import { ChevronDown } from 'lucide-react'
import { controlClass } from '../../lib/ui'
import { cn } from '../../lib/utils'

/**
 * A styled native `<select>` (shadcn/ui "Native Select", house style). Keeps the
 * platform dropdown — right for a short, static option list — while matching the
 * `controlClass` field chrome and swapping the OS arrow for a calm lucide chevron.
 * Pass `<option>`s as children.
 *
 * `appearance-none`, `-webkit-appearance: none`, and `pr-8` are enforced after
 * caller classes so utility overrides (such as `px-2`) and macOS WKWebView
 * defaults never produce a double caret.
 */
function NativeSelect({
  className,
  style,
  children,
  ...props
}: ComponentProps<'select'>): ReactNode {
  return (
    <div data-slot="native-select" className="relative">
      <select
        className={cn(
          controlClass,
          'cursor-pointer',
          className,
          'appearance-none [-webkit-appearance:none] bg-none pr-8',
        )}
        style={{
          WebkitAppearance: 'none',
          appearance: 'none',
          ...style,
        }}
        {...props}
      >
        {children}
      </select>
      <ChevronDown
        aria-hidden
        className="pointer-events-none absolute top-1/2 right-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
      />
    </div>
  )
}

export { NativeSelect }
