import { useQuery } from '@tanstack/react-query'
import { useCallback, useRef } from 'react'
import { inboxQuery } from '../../api/queries/console'
import { useMarkCommentsSeen } from './mutations'

/** Attach to the newest message from someone else, never to the section heading. */
export function useFeedbackReader(appId: string, enabled: boolean) {
  const inbox = useQuery({ ...inboxQuery, enabled })
  const item = inbox.data?.find(item => item.kind === 'feedback' && item.app.id === appId)
  // DeriveInbox sets since to the newest unread comment's creation time.
  // The inbox and thread refresh independently; never acknowledge an older body.
  const since = item?.since
  const { mutate: markSeen } = useMarkCommentsSeen(appId)
  const marked = useRef<string | undefined>(undefined)
  const observe = useCallback((body: HTMLParagraphElement | null) => {
    if (!body || !since || marked.current === since) return
    let active = true
    let visible = false
    const read = () => {
      if (!active || !visible || document.hidden || marked.current === since) return
      marked.current = since
      markSeen()
    }
    const observer = new window.IntersectionObserver(entries => {
      visible = entries[entries.length - 1].isIntersecting
      read()
    }, { rootMargin: '-56px 0px 0px' })
    observer.observe(body)
    document.addEventListener('visibilitychange', read)
    return () => {
      active = false
      observer.disconnect()
      document.removeEventListener('visibilitychange', read)
    }
  }, [markSeen, since])
  const unread = item?.count ?? 0
  const feedbackRef = enabled && unread > 0
    ? (createdAt: string) => createdAt === since ? observe : undefined
    : undefined
  return { unread, ready: inbox.isSuccess, feedbackRef }
}
