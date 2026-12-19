import { useRef } from 'react'
import { accessRequestCopy as words } from '../../copy/access-request'
import { Field, TextArea, useUnsavedChangesGuard } from '../../ui'

export const MAX_MESSAGE_LENGTH = 500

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
      error={remaining < 0 ? words.messageTooLong : undefined}
    >
      <TextArea ref={input} id="access-request-message" rows={3} value={message}
        onChange={(event) => onChange(event.target.value)} disabled={pending} invalid={remaining < 0} />
    </Field>
  )
}
