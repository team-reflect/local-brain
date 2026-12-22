import {
  memo,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { cn } from '../../lib/utils'
import {
  chatSourceForCitationHref,
  isChatCitationHref,
  prepareChatCitationMarkdown,
  routeForChatSource,
  type ChatSource,
} from './chat-sources'
import { splitMarkdownBlocks } from './markdown-blocks'

/** Tailwind-styled component overrides for react-markdown — no raw HTML. */
const baseComponents: Components = {
  h1: ({ children }: ComponentPropsWithoutRef<'h1'>) => (
    <h1 className="mt-4 mb-1 text-lg font-semibold leading-5 text-balance">{children}</h1>
  ),
  h2: ({ children }: ComponentPropsWithoutRef<'h2'>) => (
    <h2 className="mt-3 mb-1 text-base font-semibold leading-5 text-balance">{children}</h2>
  ),
  h3: ({ children }: ComponentPropsWithoutRef<'h3'>) => (
    <h3 className="mt-2 mb-0.5 text-base font-medium leading-5 text-balance">{children}</h3>
  ),
  p: ({ children }: ComponentPropsWithoutRef<'p'>) => (
    <p className="my-1.5 leading-normal">{children}</p>
  ),
  ul: ({ children }: ComponentPropsWithoutRef<'ul'>) => (
    <ul className="my-1.5 list-disc space-y-1 pl-4">{children}</ul>
  ),
  ol: ({ children, start }: ComponentPropsWithoutRef<'ol'>) => (
    <ol start={start} className="my-1.5 list-decimal space-y-1 pl-4">{children}</ol>
  ),
  li: ({ children }: ComponentPropsWithoutRef<'li'>) => (
    <li className="leading-normal">{children}</li>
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
  // Never load an image: its URL can carry brain data to a server chosen by
  // injected text, and rendering alone would send the request.
  img: ({ alt, src }: ComponentPropsWithoutRef<'img'>) =>
    typeof src === 'string' && /^https?:/i.test(src) ? (
      <a
        href={src}
        className="text-primary underline underline-offset-2"
        target="_blank"
        rel="noopener noreferrer"
      >
        {alt || src}
      </a>
    ) : (
      <span>{alt}</span>
    ),
  hr: () => <hr className="my-2 border-border" />,
  table: ({ children }: ComponentPropsWithoutRef<'table'>) => (
    <div className="my-2 overflow-x-auto">
      <table className="w-full border-collapse text-left text-xs">{children}</table>
    </div>
  ),
  thead: ({ children }: ComponentPropsWithoutRef<'thead'>) => (
    <thead className="border-b border-border text-muted-foreground">{children}</thead>
  ),
  th: ({ children }: ComponentPropsWithoutRef<'th'>) => (
    <th className="px-2 py-1.5 font-medium">{children}</th>
  ),
  td: ({ children }: ComponentPropsWithoutRef<'td'>) => (
    <td className="border-b border-border/50 px-2 py-1.5 align-top">{children}</td>
  ),
}

interface ChatMarkdownProps {
  text: string
  className?: string
  isStreaming?: boolean
  sources?: ReadonlyMap<string, ChatSource>
  onOpenSource?: (source: ChatSource) => void
}

const EMPTY_SOURCES: ReadonlyMap<string, ChatSource> = new Map<string, ChatSource>()
const REMARK_PLUGINS = [remarkGfm]

function areStringSetsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true
  if (a.size !== b.size) return false
  for (const item of a) {
    if (!b.has(item)) return false
  }
  return true
}

function areChatSourcesEqual(
  a: ReadonlyMap<string, ChatSource>,
  b: ReadonlyMap<string, ChatSource>,
): boolean {
  if (a === b) return true
  if (a.size !== b.size) return false
  for (const [key, left] of a) {
    const right = b.get(key)
    if (!right) return false
    if (
      left.recordType !== right.recordType ||
      left.recordId !== right.recordId ||
      left.recordRef !== right.recordRef ||
      left.title !== right.title ||
      left.date !== right.date ||
      left.available !== right.available ||
      left.navigationRecordType !== right.navigationRecordType ||
      left.navigationRecordId !== right.navigationRecordId ||
      !areStringSetsEqual(left.chunkIds, right.chunkIds)
    ) {
      return false
    }
  }
  return true
}

function useStableSources(
  sources: ReadonlyMap<string, ChatSource>,
): ReadonlyMap<string, ChatSource> {
  const [stableSources, setStableSources] = useState(sources)
  if (!areChatSourcesEqual(stableSources, sources)) {
    setStableSources(sources)
    return sources
  }
  return stableSources
}

interface MarkdownBlockProps {
  block: string
  sources: ReadonlyMap<string, ChatSource>
  components: Components
}

const MarkdownBlock = memo(function MarkdownBlock({
  block,
  sources,
  components,
}: MarkdownBlockProps): ReactNode {
  const citationMarkdown = useMemo(
    () => prepareChatCitationMarkdown(block, sources),
    [block, sources],
  )
  return (
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={components}>
      {citationMarkdown}
    </ReactMarkdown>
  )
})

/**
 * Safe markdown renderer for both streaming and settled assistant messages.
 * Uses `useDeferredValue` plus top-level block memoization so fast streaming
 * deltas drop intermediate frames and settled preceding blocks do not re-parse.
 * Raw HTML is never enabled so inline `<script>` and other unsafe content is
 * always escaped.
 */
export function ChatMarkdown({
  text,
  className,
  isStreaming = false,
  sources = EMPTY_SOURCES,
  onOpenSource,
}: ChatMarkdownProps): ReactNode {
  const deferredText = useDeferredValue(text)
  const stableSources = useStableSources(sources)
  const hasOnOpenSource = Boolean(onOpenSource)

  // Read the click handler through a ref so changing callback identity never
  // invalidates `markdownComponents` or settled `MarkdownBlock` instances.
  const onOpenSourceRef = useRef(onOpenSource)
  useEffect(() => {
    onOpenSourceRef.current = onOpenSource
  }, [onOpenSource])

  const blocks = useMemo(() => splitMarkdownBlocks(deferredText), [deferredText])

  const markdownComponents = useMemo<Components>(
    () => ({
      ...baseComponents,
      a: ({ children, href }: ComponentPropsWithoutRef<'a'>) => {
        if (isChatCitationHref(href)) {
          const source = chatSourceForCitationHref(href, stableSources)
          if (!source) return <span className="text-muted-foreground">{children}</span>
          const route = routeForChatSource(source)
          return route && hasOnOpenSource ? (
            <button
              type="button"
              title={source.recordRef}
              className="mx-0.5 inline-flex select-none items-center rounded-full border border-border px-2.5 py-1 align-baseline text-xs font-medium leading-4 text-primary transition-colors hover:border-primary/40 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => onOpenSourceRef.current?.(source)}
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
    [hasOnOpenSource, stableSources],
  )

  return (
    <div
      data-streaming={isStreaming ? 'true' : undefined}
      className={cn(
        'min-w-0 select-text text-base leading-normal text-foreground [overflow-wrap:anywhere]',
        className,
      )}
    >
      {blocks.map((block, index) => (
        <MarkdownBlock
          key={index}
          block={block}
          sources={stableSources}
          components={markdownComponents}
        />
      ))}
    </div>
  )
}
