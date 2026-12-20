import type { UseQueryResult } from '@tanstack/react-query'
import { useLayoutEffect, useRef, type RefObject } from 'react'
import { accessRequestCopy as words } from '../../copy/access-request'
import { Field, TextArea, useUnsavedChangesGuard } from '../../ui'

export const MAX_MESSAGE_LENGTH = 500

/** Only a manual retry owns focus; background refreshes leave the reader alone. */
export function useRequestRetry(query: UseQueryResult<unknown, unknown>, requested: RefObject<boolean>) {
  useLayoutEffect(() => {
    if (!requested.current || query.isFetching) return
    // Platform may hand off to a still-loading Console read.
    const heading = document.getElementById('access-request-title')
    if (!heading) return
    requested.current = false
    if (document.activeElement !== document.body) return
    const input = document.getElementById('access-request-message')
    const target = query.isSuccess && input ? input : heading
    target.focus()
  }, [requested, query.isFetching, query.isSuccess, query.dataUpdatedAt, query.errorUpdatedAt])
  return () => {
    requested.current = true
    void query.refetch()
  }
}

/** A successful write removes its button. A poll or a direct visit must not move focus. */
export function RequestHeading({ title, submitted, withdrawn = false }: {
  title: string
  submitted: boolean
  withdrawn?: boolean
}) {
  const heading = useRef<HTMLHeadingElement>(null)
  const previous = useRef({ submitted, withdrawn })
  useLayoutEffect(() => {
    const completed = (submitted && !previous.current.submitted) || (withdrawn && !previous.current.withdrawn)
    previous.current = { submitted, withdrawn }
    if (completed && document.activeElement === document.body) heading.current?.focus()
  }, [submitted, withdrawn])
  return <h1 ref={heading} id="access-request-title" tabIndex={-1} className="scroll-mt-24 text-xl font-semibold text-stone-900">{title}</h1>
}

export function RequestMessage({ message, length, onChange, pending }: {
  message: string
  length: number
  onChange: (value: string) => void
  pending: boolean
}) {
  const input = useRef<HTMLTextAreaElement>(null)
  useUnsavedChangesGuard(message.trim().length > 0, words.unsent, input)
  const remaining = MAX_MESSAGE_LENGTH - length
  return (
    <Field
      id="access-request-message"
      label={words.message}
      hint={remaining >= 0 ? <span className="block text-right">{words.remaining(remaining)}</span> : undefined}
      error={remaining < 0 ? <span role="status">{words.messageTooLong(-remaining)}</span> : undefined}
    >
      <TextArea ref={input} id="access-request-message" rows={3} value={message}
        onChange={(event) => onChange(event.target.value)} disabled={pending} invalid={remaining < 0} />
    </Field>
  )
}
