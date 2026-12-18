import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { cn } from '../lib/utils'

type ButtonVariant = 'primary' | 'secondary' | 'outline' | 'ghost' | 'destructive'
type ButtonSize = 'sm' | 'md'

const BASE =
  'inline-flex cursor-default select-none items-center justify-center gap-1.5 whitespace-nowrap rounded-full font-medium leading-none transition-[color,background-color,border-color,transform,box-shadow] duration-100 active:scale-[0.985] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50'

const VARIANT: Record<ButtonVariant, string> = {
  primary:
    'bg-primary text-primary-foreground hover:bg-primary/92',
  secondary:
    'border border-primary/15 bg-accent/80 text-accent-foreground hover:bg-accent',
  outline:
    'border border-border bg-card text-foreground hover:bg-secondary/80',
  ghost: 'text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground',
  destructive:
    'bg-destructive text-destructive-foreground hover:bg-destructive/90',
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

/** Shared pill button for primary actions and their quieter alternatives. */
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
