import { useQuery } from '@tanstack/react-query'
import { useCallback, useRef } from 'react'
import { inboxQuery } from '../../api/queries/console'
import { useMarkCommentsSeen } from './mutations'

/** Attach to the newest message from someone else, never to the section heading. */
export function useFeedbackReader(appId: string, enabled: boolean) {
  const inbox = useQuery({ ...inboxQuery, enabled })
  const unread = inbox.data?.find(item => item.kind === 'feedback' && item.app.id === appId)?.count ?? 0
  const { mutate: markSeen } = useMarkCommentsSeen(appId)
  const marked = useRef(false)
  const observe = useCallback((body: HTMLParagraphElement | null) => {
    if (!body || marked.current) return
    let active = true
    let visible = false
    const read = () => {
      if (!active || !visible || document.hidden || marked.current) return
      marked.current = true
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
  }, [markSeen])
  return { unread, ready: inbox.isSuccess, feedbackRef: enabled && unread > 0 ? observe : undefined }
}
