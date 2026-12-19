import { useQuery } from '@tanstack/react-query'
import { Sparkles } from 'lucide-react'
import { useLocation } from '@tanstack/react-router'
import { useEffect, useId, useLayoutEffect, useRef, useState, type RefCallback } from 'react'
import { commentsQuery, useMe } from '../../api/queries/console'
import { capabilitiesOptions } from '../../api/queries/build'
import { canImprove } from '../build/ai-access'
import { copy, relativeTime } from '../../copy'
import { isUnknownPerson, type AppComment, type BusinessApp } from '../../model/contracts/console'
import { paths } from '../../routes/paths'
import { Avatar, Button, Card, CardBody, HrefLink, ResourceBoundary } from '../../ui'
import { VOICES_ANCHOR } from '../inbox/model'
import { useFeedbackReader } from './use-feedback-reader'
import { ImproveDialog } from '../improve/entry'
import { text } from './copy'

function FeedbackBody({ body, onVisible }: { body: string; onVisible?: RefCallback<HTMLParagraphElement> }) {
  const id = useId()
  const paragraph = useRef<HTMLParagraphElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [clipped, setClipped] = useState(false)
  useLayoutEffect(() => {
    const element = paragraph.current
    if (!element) return
    const measure = () => {
      // An expanded paragraph has no overflow. Compare with the three-line
      // preview instead so a wider layout can retire a redundant toggle.
      const needsToggle = expanded
        ? element.scrollHeight > Math.round(3 * parseFloat(getComputedStyle(element).lineHeight))
        : element.scrollHeight > element.clientHeight
      if (!needsToggle && toggle.current === document.activeElement) element.focus({ preventScroll: true })
      if (document.activeElement === element) element.scrollIntoView({ block: 'nearest' })
      setClipped(needsToggle)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [body, expanded])
  useLayoutEffect(() => {
    const element = paragraph.current
    if (!element || !onVisible || (!expanded && element.scrollHeight > element.clientHeight)) return
    return onVisible(element)
  }, [onVisible, expanded, clipped, body])
  return (
    <>
      {clipped && (
        <button ref={toggle} type="button" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(!expanded)}
          className="inline-flex min-h-10 items-center text-sm font-medium text-accent-strong hover:underline md:min-h-8">
          {expanded ? text.maintainer.voicesCollapse : text.maintainer.voicesExpand}
        </button>
      )}
      <p id={id} ref={paragraph} tabIndex={-1} className={`mt-1 scroll-mt-24 text-sm leading-relaxed break-words whitespace-pre-wrap text-stone-800${expanded ? '' : ' line-clamp-3'}`}>{body}</p>
    </>
  )
}

// The inbox links to feedback from others. Don't let two newer replies by
// the reader crowd that message out of the two-row preview.
function previewComments(list: readonly AppComment[], linked: boolean, personId: string) {
  if (list.length <= 2) return list
  const [first, second] = list
  if (linked && first.author.id === personId && second.author.id === personId) {
    return [first, list.find(comment => comment.author.id !== personId) ?? second]
  }
  return [first, second]
}

/**
 * 「利用者の声」 on a maintainer's 概要 (ux-design §6.7/§6.10, WF-05 ④): a two-comment preview, how many were new
 * when the page opened, the way to the whole thread, and 「これを AIで直す」 per comment.
 * Keep the arrival count visible after the message is read.
 * `stackId`: the app's stack while it can be improved (no build session running); without it there is no AI entry.
 */
export function VoicesPanel({ app, projectId, stackId, covered }: { app: BusinessApp; projectId: string; stackId: string | undefined; covered: boolean }) {
  const comments = useQuery(commentsQuery(app.id))
  const panel = useRef<HTMLElement>(null)
  const linked = useLocation({ select: location => location.hash === VOICES_ANCHOR })
  // On a cold load the router can resolve the fragment before this panel mounts.
  useLayoutEffect(() => {
    if (!linked || comments.isPending || !panel.current) return
    const bounds = panel.current.getBoundingClientRect()
    if (bounds.top >= window.innerHeight || bounds.bottom <= 0) panel.current.scrollIntoView()
  }, [linked, comments.isPending])
  const access = useQuery({ ...capabilitiesOptions(projectId, stackId), enabled: !!stackId })
  const allowed = app.permissions.maintain && access.isSuccess && canImprove(access.data, true)
  const { data: me } = useMe()
  const [fixing, setFixing] = useState<AppComment>()
  const { unread, ready, feedbackRef } = useFeedbackReader(app.id, !covered && !fixing)
  const feedback = feedbackRef && comments.isSuccess && !comments.isFetching
    ? comments.data.find(comment => comment.author.id !== me.person.id)
    : undefined
  const [arrival, setArrival] = useState<number>()
  useEffect(() => {
    if (!covered && ready) setArrival(count => count ?? unread)
  }, [covered, ready, unread])
  const ownerIds = new Set(app.owners.filter((owner) => !isUnknownPerson(owner)).map((owner) => owner.id))
  const newCount = arrival ?? unread

  return (
    <section ref={panel} id={VOICES_ANCHOR} aria-labelledby="voices-title" className="scroll-mt-24" data-testid="voices-panel">
      <Card>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-stone-100 px-5 py-3">
          <h2 id="voices-title" className="text-sm font-semibold text-stone-900">{text.maintainer.voicesTitle}</h2>
          {newCount > 0 ? (
            <span className="rounded-full bg-busy-soft px-2 py-0.5 text-xs font-medium text-busy-ink" data-testid="voices-new">{text.maintainer.voicesNew(newCount)}</span>
          ) : null}
          <HrefLink
            href={`${paths.app(app.path, 'guide')}#comments`}
            className="ml-auto inline-flex min-h-10 items-center text-sm font-medium text-accent-strong underline-offset-2 hover:underline md:min-h-8"
          >
            {text.maintainer.voicesAll}
          </HrefLink>
        </div>
        <CardBody>
          <ResourceBoundary query={comments} resetKey={app.id}>
            {(list, stale) => (
              <>
                {stale ? <div className="mb-3">{stale}</div> : null}
                {list.length === 0 ? (
                  <p className="text-sm text-stone-500">{text.maintainer.voicesEmpty}</p>
                ) : (
                  <ul className="-my-3 divide-y divide-stone-100">
                    {previewComments(list, linked, me.person.id).map((comment) => {
                      // A removed person keeps their comment, shown without a name that no longer exists.
                      const author = isUnknownPerson(comment.author) ? undefined : comment.author
                      const authorName = author ? author.displayName : copy.common.unknownPerson
                      return (
                        <li key={comment.id} className="flex flex-col gap-3 py-3 sm:flex-row sm:items-start">
                          <div className="flex min-w-0 flex-1 items-start gap-3">
                            <Avatar person={author ?? { id: comment.author.id, displayName: authorName, avatarVersion: null }} />
                            <div className="min-w-0 flex-1">
                              <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-stone-500">
                                <span className={author ? 'font-medium text-stone-700' : undefined}>{authorName}</span>
                                {ownerIds.has(comment.author.id) ? <span className="rounded bg-stone-100 px-1.5 py-0.5 text-stone-700">{text.comments.ownerBadge}</span> : null}
                                <time dateTime={comment.createdAt}>{relativeTime(comment.createdAt)}</time>
                              </p>
                              <FeedbackBody body={comment.body} onVisible={comment === feedback ? feedbackRef?.(comment.createdAt) : undefined} />
                            </div>
                          </div>
                          {stackId && allowed ? (
                            <Button size="sm" icon={<Sparkles />} className="self-start sm:shrink-0" onClick={() => setFixing(comment)}>
                              {text.maintainer.voicesFix}
                            </Button>
                          ) : null}
                        </li>
                      )
                    })}
                  </ul>
                )}
              </>
            )}
          </ResourceBoundary>
        </CardBody>
      </Card>
      {stackId && allowed ? (
        <ImproveDialog
          app={app}
          stackId={stackId}
          projectId={projectId}
          open={fixing !== undefined}
          onOpenChange={(open) => { if (!open) setFixing(undefined) }}
          draft={fixing?.body ?? ''}
        />
      ) : null}
    </section>
  )
}
