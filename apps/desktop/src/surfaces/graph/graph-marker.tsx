import type { ReactNode } from 'react'
import { Building2, CircleCheck, FileText, Folder } from 'lucide-react'
import { extractInitials } from '../../components/detail-fields'
import type { PositionedNode } from './graph-layout'

/** Labelled nodes use profile monograms and record symbols. Distant nodes stay dots. */
export function GraphMarker({
  node,
  accent,
  detailed,
}: {
  node: PositionedNode
  accent: string
  detailed: boolean
}): ReactNode {
  const { kind, radius: r } = node
  const contact = kind === 'person' || kind === 'self'
  const Icon =
    kind === 'organization'
      ? Building2
      : kind === 'project'
        ? Folder
        : kind === 'task'
          ? CircleCheck
          : FileText
  if (!detailed) return <circle r={r} fill={accent} stroke="hsl(var(--background))" />
  if (contact) {
    return (
      <g aria-hidden>
        <circle r={r} fill={accent} stroke="hsl(var(--background))" strokeWidth={2.5} />
        <circle r={r - 1} fill="url(#graph-monogram)" />
        <text
          textAnchor="middle"
          y={r * 0.25}
          fill="white"
          fontSize={r * 0.72}
          fontWeight={550}
          pointerEvents="none"
        >
          {extractInitials(node.label)}
        </text>
      </g>
    )
  }
  const corner = kind === 'organization' ? r * 0.5 : r
  return (
    <g aria-hidden>
      <rect
        x={-r}
        y={-r}
        width={2 * r}
        height={2 * r}
        rx={corner}
        fill="hsl(var(--background))"
        stroke="hsl(var(--background))"
        strokeWidth={5}
      />
      <rect x={-r} y={-r} width={2 * r} height={2 * r} rx={corner} fill={accent} fillOpacity={0.16} />
      <Icon
        x={-r * 0.52}
        y={-r * 0.52}
        size={r * 1.04}
        color={accent}
        fill={kind === 'project' ? accent : 'none'}
        strokeWidth={1.8}
      />
    </g>
  )
}
