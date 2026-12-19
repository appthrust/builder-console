import { accessRequestCopy } from '../../copy/access-request'
import { audienceCopy } from '../../copy/audience'

export function PendingBadge({ count, partial = false }: { count: number; partial?: boolean }) {
  if (count < 1 && !partial) return null
  const label = partial ? audienceCopy.partialCount(count) : count
  return (
    <span
      role="status"
      aria-label={`${accessRequestCopy.section}: ${label}`}
      data-testid="access-request-pending-badge"
      className="inline-flex min-w-5 shrink-0 items-center justify-center rounded-full bg-busy-soft px-1.5 text-xs font-medium tabular-nums text-busy-ink"
    >
      {label}
    </span>
  )
}
