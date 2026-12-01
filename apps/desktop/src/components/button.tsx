import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { cn } from '../lib/utils'

type ButtonVariant = 'primary' | 'secondary' | 'outline' | 'ghost' | 'destructive'
type ButtonSize = 'sm' | 'md'

const BASE =
  'inline-flex cursor-default select-none items-center justify-center gap-1.5 whitespace-nowrap rounded-md font-medium leading-none transition-[color,background-color,border-color,transform,box-shadow] duration-100 active:scale-[0.985] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50'

const VARIANT: Record<ButtonVariant, string> = {
  primary:
    'bg-primary text-primary-foreground shadow-[inset_0_1px_0_rgba(255,255,255,0.22),0_1px_2px_rgba(0,0,0,0.12)] hover:bg-primary/92 hover:brightness-[1.04]',
  secondary:
    'border border-primary/15 bg-accent/80 text-accent-foreground hover:bg-accent',
  outline:
    'border border-border/80 bg-card/70 text-foreground shadow-[inset_0_1px_0_rgba(255,255,255,0.06)] hover:bg-secondary/80',
  ghost: 'text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground',
  destructive:
    'bg-destructive text-destructive-foreground shadow-[inset_0_1px_0_rgba(255,255,255,0.2),0_1px_2px_rgba(0,0,0,0.12)] hover:bg-destructive/90',
}

const SIZE: Record<ButtonSize, string> = {
  sm: 'h-7 px-2.5 text-xs',
  md: 'h-8 px-3 text-sm',
}

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  size?: ButtonSize
  children?: ReactNode
}

/** The Reflect button: a single indigo solid action plus calm grey/outline/ghost siblings. */
export function Button({
  variant = 'outline',
  size = 'md',
  className,
  type = 'button',
  children,
  ...props
}: ButtonProps): ReactNode {
  return (
    <button type={type} className={cn(BASE, VARIANT[variant], SIZE[size], className)} {...props}>
      {children}
    </button>
  )
}
