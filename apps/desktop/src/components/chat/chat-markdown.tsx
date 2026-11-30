import { useMemo, type ComponentPropsWithoutRef, type ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { cn } from '../../lib/utils'
import {
  chatSourceForCitationHref,
  isChatCitationHref,
  prepareChatCitationMarkdown,
  routeForChatSource,
  type ChatSource,
} from './chat-sources'

/** Tailwind-styled component overrides for react-markdown — no raw HTML. */
const components = {
  h1: ({ children }: ComponentPropsWithoutRef<'h1'>) => (
    <h1 className="mt-4 mb-1 text-sm font-semibold leading-5 text-balance">{children}</h1>
  ),
  h2: ({ children }: ComponentPropsWithoutRef<'h2'>) => (
    <h2 className="mt-3 mb-1 text-sm font-semibold leading-5 text-balance">{children}</h2>
  ),
  h3: ({ children }: ComponentPropsWithoutRef<'h3'>) => (
    <h3 className="mt-2 mb-0.5 text-sm font-medium leading-5 text-balance">{children}</h3>
  ),
  p: ({ children }: ComponentPropsWithoutRef<'p'>) => (
    <p className="my-1.5 leading-6">{children}</p>
  ),
  ul: ({ children }: ComponentPropsWithoutRef<'ul'>) => (
    <ul className="my-1.5 list-disc space-y-1 pl-4">{children}</ul>
  ),
  ol: ({ children }: ComponentPropsWithoutRef<'ol'>) => (
    <ol className="my-1.5 list-decimal space-y-1 pl-4">{children}</ol>
  ),
  li: ({ children }: ComponentPropsWithoutRef<'li'>) => (
    <li className="leading-6">{children}</li>
  ),
  code: ({ children, className }: ComponentPropsWithoutRef<'code'>) => {
    const isBlock = typeof className === 'string' && className.startsWith('language-')
    return isBlock ? (
      <code className="block">{children}</code>
    ) : (
      <code className="lb-inline-code">{children}</code>
    )
  },
  pre: ({ children }: ComponentPropsWithoutRef<'pre'>) => (
    <pre className="my-2 overflow-x-auto rounded-lg border border-border/70 bg-muted px-3 py-2 font-mono text-xs">
      {children}
    </pre>
  ),
  blockquote: ({ children }: ComponentPropsWithoutRef<'blockquote'>) => (
    <blockquote className="my-1.5 border-l-2 border-muted-foreground/30 pl-3 text-muted-foreground">
      {children}
    </blockquote>
  ),
  strong: ({ children }: ComponentPropsWithoutRef<'strong'>) => (
    <strong className="font-semibold">{children}</strong>
  ),
  em: ({ children }: ComponentPropsWithoutRef<'em'>) => (
    <em className="italic">{children}</em>
  ),
  hr: () => <hr className="my-2 border-border" />,
}

interface ChatMarkdownProps {
  text: string
  className?: string
  sources?: ReadonlyMap<string, ChatSource>
  onOpenSource?: (source: ChatSource) => void
}

const EMPTY_SOURCES = new Map<string, ChatSource>()
const REMARK_PLUGINS = [remarkGfm]

/**
 * Safe markdown renderer for settled assistant messages. Uses react-markdown
 * with remark-gfm; raw HTML is never enabled so inline `<script>` and other
 * unsafe content is always escaped.
 */
export function ChatMarkdown({
  text,
  className,
  sources = EMPTY_SOURCES,
  onOpenSource,
}: ChatMarkdownProps): ReactNode {
  const citationMarkdown = useMemo(
    () => prepareChatCitationMarkdown(text, sources),
    [sources, text],
  )
  const markdownComponents = useMemo(
    () => ({
      ...components,
      a: ({ children, href }: ComponentPropsWithoutRef<'a'>) => {
        if (isChatCitationHref(href)) {
          const source = chatSourceForCitationHref(href, sources)
          if (!source) return <span className="text-muted-foreground">{children}</span>
          const route = routeForChatSource(source)
          return route && onOpenSource ? (
            <button
              type="button"
              title={source.recordRef}
              className="mx-0.5 inline-flex select-none items-center rounded-full border border-border/80 bg-secondary/70 px-2 py-0.5 align-baseline text-[11px] font-medium leading-4 text-foreground transition-colors hover:border-primary/40 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => onOpenSource(source)}
            >
              {children}
            </button>
          ) : (
            <span
              title={source.recordRef}
              className="mx-0.5 inline-flex select-none items-center rounded-full border border-border/60 bg-secondary/40 px-2 py-0.5 align-baseline text-[11px] font-medium leading-4 text-muted-foreground"
            >
              {children}
            </span>
          )
        }

        return (
          <a
            href={href}
            className="text-primary underline underline-offset-2"
            target="_blank"
            rel="noopener noreferrer"
          >
            {children}
          </a>
        )
      },
    }),
    [onOpenSource, sources],
  )

  return (
    <div className={cn('min-w-0 select-text text-sm leading-6 text-foreground [overflow-wrap:anywhere]', className)}>
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={markdownComponents}>
        {citationMarkdown}
      </ReactMarkdown>
    </div>
  )
}
