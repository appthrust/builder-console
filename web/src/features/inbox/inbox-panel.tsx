// 「あなたの対応待ち」 (ux-design §6.3, WF-02): one row per thing to do, most
// urgent first, each with exactly one next action. Nothing to do → no section.
import { useLayoutEffect, useRef, useState } from 'react'
import { HrefLink, LoadFailed, cn } from '../../ui'
import { StaleNotice } from '../app/notices'
import { inboxText } from './copy'
import type { InboxItem, InboxKind } from './model'
import { useInbox } from './use-inbox'

const PILL: Record<InboxKind, string> = {
  problem: 'bg-bad-soft text-bad-ink ring-red-200',
  proposal: 'bg-busy-soft text-busy-ink ring-amber-200',
  accessRequest: 'bg-busy-soft text-busy-ink ring-amber-200',
  feedback: 'bg-busy-soft text-busy-ink ring-amber-200',
  draft: 'bg-stone-100 text-stone-600 ring-stone-200',
}

/** `limit` rows at most; when more wait, 「すべて見る」 leads to `seeAllHref`. */
export function InboxPanel({ limit = 5, seeAllHref, mineHandledByPage = false }: {
  limit?: number
  seeAllHref?: string
  mineHandledByPage?: boolean
}) {
  const { items, total, failure } = useInbox({ mineHandledByPage })
  const heading = useRef<HTMLHeadingElement>(null)
  const notice = useRef<HTMLDivElement>(null)
  const [showEmptyResult, setShowEmptyResult] = useState(false)
  const retryRequested = useRef(false)
  const retry = () => {
    retryRequested.current = true
    failure?.retry()
  }
  useLayoutEffect(() => {
    if (!retryRequested.current || failure?.fetching || (!failure && total === undefined)) return
    retryRequested.current = false
    if (document.activeElement !== document.body) return
    // A successful empty read removes the panel. Keep its result available
    // to the keyboard user until they move on, not on ordinary page loads.
    if (total === 0) {
      setShowEmptyResult(true)
      return
    }
    const target = notice.current?.querySelector('button') ?? heading.current
    target?.focus({ preventScroll: true })
    target?.scrollIntoView({ block: 'nearest' })
  }, [total, failure])
  useLayoutEffect(() => {
    if (showEmptyResult) heading.current?.focus()
  }, [showEmptyResult])
  if (!items.length && !failure && !showEmptyResult) return null
  return (
    <section aria-labelledby="inbox-title">
      <div className="mb-3 flex items-end justify-between gap-4">
        <h2 ref={heading} tabIndex={-1} id="inbox-title" onBlur={() => setShowEmptyResult(false)}
          className="flex scroll-mt-24 items-baseline gap-2 text-lg font-semibold text-stone-900">
          {inboxText.title}
          {total !== undefined ? <span className="text-sm font-normal text-stone-500">{inboxText.count(total)}</span> : null}
        </h2>
        {seeAllHref && items.length > limit ? (
          <HrefLink href={seeAllHref} className="inline-flex min-h-10 shrink-0 items-center text-sm font-medium text-accent-strong hover:underline">
            {inboxText.seeAll}
          </HrefLink>
        ) : null}
      </div>
      {failure ? (
        <div ref={notice}>
          {failure.stale
            ? <StaleNotice updatedAt={failure.updatedAt} refetching={failure.fetching} onRetry={retry} />
            : <LoadFailed error={failure.error} onRetry={retry} />}
        </div>
      ) : null}
      {items.length > 0 ? (
        <ul aria-label={inboxText.rowsLabel} className="@container divide-y divide-stone-100 overflow-hidden rounded-lg border border-line bg-white">
          {items.slice(0, limit).map((item) => <InboxRow key={`${item.kind}-${item.app.id}`} item={item} />)}
        </ul>
      ) : null}
    </section>
  )
}

function InboxRow({ item }: { item: InboxItem }) {
  const action = inboxText.action[item.kind]
  const pill: (count: number) => string = inboxText.pill[item.kind]
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-4 gap-y-0.5 px-4 py-2 text-sm @max-sm:pt-1 @2xl:grid-cols-[8.5rem_10rem_minmax(0,1fr)_auto]">
      <span className={cn('inline-flex items-center justify-self-start rounded-full px-2.5 py-0.5 text-xs font-medium whitespace-nowrap ring-1 ring-inset', PILL[item.kind])}>
        {pill(item.count)}
      </span>
      <span className="min-w-0 truncate font-medium text-stone-900 @max-sm:col-span-3 @max-sm:row-start-2">{item.app.displayName}</span>
      <span className="col-span-3 min-w-0 text-stone-600 @2xl:col-span-1">{item.note}</span>
      <HrefLink
        href={item.href}
        aria-label={inboxText.actionLabel(action, item.app.displayName)}
        className="col-start-3 row-start-1 inline-flex min-h-10 items-center justify-self-end text-sm font-medium whitespace-nowrap text-accent-strong underline underline-offset-2 hover:text-accent @2xl:col-start-auto @2xl:row-start-auto md:min-h-8"
      >
        {action}
      </HrefLink>
    </li>
  )
}
