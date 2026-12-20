import type { ReactNode } from 'react'
import { Blocks, Folder, MessageCircle } from 'lucide-react'
import type { OnboardingAgentTarget, OnboardingSourceId } from '@local-brain/core'
import antigravity from '../../../assets/onboarding/antigravity.png'
import codex from '../../../assets/onboarding/codex.png'
import claude from '../../../assets/onboarding/claude.png'
import granola from '../../../assets/onboarding/granola.png'
import reflect from '../../../assets/onboarding/reflect.png'
import { cn } from '../../lib/utils'

const artwork = { antigravity, codex, claude, granola, reflect }

/** Local marks identify the chosen apps consistently during selection and review. */
export function SetupIcon({
  id,
  size = 30,
}: {
  id: OnboardingAgentTarget | OnboardingSourceId | 'calendar'
  size?: number
}): ReactNode {
  const tile = 'inline-flex shrink-0 items-center justify-center rounded-[23%]'
  const style = { width: size, height: size }
  if (id === 'other') return <Blocks size={size} aria-hidden />
  if (id === 'calendar') {
    const date = new Date()
    return (
      <span
        aria-hidden
        className={cn(
          tile,
          'flex-col bg-white text-xs leading-none font-medium text-black shadow-sm ring-1 ring-black/10',
        )}
        style={style}
      >
        <span className="text-[9px] leading-none text-red-600">
          {date.toLocaleDateString(undefined, { weekday: 'short' })}
        </span>
        {date.getDate()}
      </span>
    )
  }
  if (id === 'files' || id === 'messages') {
    const Glyph = id === 'files' ? Folder : MessageCircle
    return (
      <span
        aria-hidden
        className={cn(
          tile,
          id === 'files' ? 'bg-blue-100 text-blue-600' : 'bg-green-500 text-white',
        )}
        style={style}
      >
        <Glyph size={size * 0.68} fill={id === 'files' ? 'none' : 'currentColor'} />
      </span>
    )
  }
  if (id === 'gmail')
    return (
      <span
        aria-hidden
        style={style}
        className={cn(tile, 'bg-white shadow-sm ring-1 ring-black/5')}
      >
        <svg width={size * 0.73} viewBox="0 0 22 18">
          <path fill="#4285f4" d="M0 4h4v13H2a2 2 0 0 1-2-2z" />
          <path fill="#34a853" d="M18 4h4v11q0 2-2 2h-2z" />
          <path fill="#fbbc04" d="M18 2Q22-1 22 4v2l-4 3z" />
          <path fill="#ea4335" d="M4 2l7 5.3L18 2v6.6L11 14 4 8.6z" />
          <path fill="#c5221f" d="M4 2Q0-1 0 4v2l4 3Z" />
        </svg>
      </span>
    )
  return (
    <span
      style={style}
      className={cn(tile, 'overflow-hidden shadow-sm ring-1 ring-black/5 dark:ring-white/10')}
    >
      <img alt="" src={artwork[id]} className="w-full scale-[1.22]" />
    </span>
  )
}
