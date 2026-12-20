import { SendHorizontal } from 'lucide-react'
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Button, useUnsavedChangesGuard } from '../../ui'
import { replyOverflow } from '../../model/build/reply-length'
import { cn } from '../../ui/cn'
import { text as uiText } from './copy'

/** One quiet object under the transcript: optional reply chips, then a growing
 * textarea with the send button inside its frame. The keyboard contract (Enter
 * sends, Shift+Enter breaks a line, IME composition never sends) lives on the
 * send button's accessible description instead of as visible helper text, so
 * the area stays calm. Stage actions (用意する / 公開する) are not here: they
 * belong to the proposal message or the page header. */
export interface ComposerProps {
  /** Reply suggestions from the AI, or the options of an opening question. */
  chips?: { label: string; value: string }[]
  /** The opening question's title; undefined for plain suggestions. */
  chipsTitle?: string
  disabled: boolean
  /** Why nothing can be sent right now, shown above the input while it is disabled (e.g. a state this console does not know). */
  disabledReason?: string
  placeholder: string
  /**
   * Puts a message back (e.g. one a conflict kept from being sent); each new `nonce` is one request. An empty
   * input takes it; text typed since is never replaced without asking: the composer offers the swap instead.
   */
  restore?: { text: string; nonce: number }
  /** Trimmed, non-empty and within the conversation limit. */
  onSubmit(text: string): void
  onChip(value: string, label: string): void
}

function UnsentReply({ input }: { input: React.RefObject<HTMLTextAreaElement | null> }) {
  useUnsavedChangesGuard(true, uiText.composer.unsent, input)
  return null
}

const MIN_ROWS = 3
const MAX_ROWS = 8

export const Composer = forwardRef<HTMLTextAreaElement, ComposerProps>(function Composer({ chips, chipsTitle, disabled, disabledReason, placeholder, restore, onSubmit, onChip }, ref) {
  const textarea = useRef<HTMLTextAreaElement>(null)
  const lostFocus = useRef(false)
  useLayoutEffect(() => {
    if (disabled || !lostFocus.current) return
    lostFocus.current = false
    if (document.activeElement === document.body) textarea.current?.focus({ preventScroll: true })
  }, [disabled])
  useImperativeHandle(ref, () => textarea.current as HTMLTextAreaElement)
  const [text, setText] = useState('')
  const [offer, setOffer] = useState<string>()
  const typed = useRef(text)
  typed.current = text
  const trimmed = text.trim()
  const excess = replyOverflow(trimmed)
  const canSend = !disabled && trimmed.length > 0 && !excess

  useEffect(() => {
    if (!restore) return
    if (typed.current.trim()) { setOffer(restore.text); return }
    setText(restore.text)
    setOffer(undefined)
    textarea.current?.focus()
  }, [restore?.nonce])

  const fitReply = useCallback(() => {
    const element = textarea.current
    if (!element || !element.clientWidth) return
    const style = getComputedStyle(element)
    const lineHeight = Number.parseFloat(style.lineHeight) || 20
    const padding = Number.parseFloat(style.paddingTop) + Number.parseFloat(style.paddingBottom)
    const scrollTop = element.scrollTop
    element.style.height = 'auto'
    const wanted = Math.min(Math.max(element.scrollHeight, lineHeight * MIN_ROWS + padding), lineHeight * MAX_ROWS + padding)
    element.style.height = `${wanted}px`
    if (scrollTop) element.scrollTop = scrollTop
  }, [])
  useLayoutEffect(fitReply, [fitReply, text])
  useLayoutEffect(() => {
    const element = textarea.current
    if (!element) return
    // Ignore height changes caused by fitting. A hidden tab reports zero width before it reopens.
    let width = element.offsetWidth
    const observer = new ResizeObserver(() => {
      const next = element.offsetWidth
      if (next === width) return
      width = next
      fitReply()
    })
    observer.observe(element, { box: 'border-box' })
    return () => observer.disconnect()
  }, [fitReply])

  const submit = useCallback(() => {
    if (!canSend) return
    onSubmit(trimmed)
    setText('')
    textarea.current?.focus()
  }, [canSend, onSubmit, trimmed])

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // keyCode 229 covers browsers that do not expose isComposing during IME input.
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return
    event.preventDefault()
    submit()
  }

  const reason = disabled ? disabledReason : undefined
  return <div className="shrink-0 border-t border-stone-200 pt-3 [@media(max-height:36rem)]:pt-1">
    {trimmed && <UnsentReply input={textarea} />}
    {excess > 0 ? <p id="build-reply-limit" role="status" className="mb-2 text-xs text-bad-ink">{uiText.composer.overLimit(excess)}</p> : null}
    {reason ? <p id="build-reply-disabled" className="mb-2 text-xs leading-relaxed text-stone-500">{reason}</p> : null}
    {offer !== undefined ? <div role="status" className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-stone-600">
      <span className="min-w-0">{uiText.composer.restoreOffer}</span>
      <Button size="sm" onClick={() => { setText(offer); setOffer(undefined); textarea.current?.focus() }}>{uiText.composer.restoreReplace}</Button>
      <Button size="sm" tone="ghost" onClick={() => setOffer(undefined)}>{uiText.composer.restoreKeep}</Button>
    </div> : null}
    {chips?.length ? <div className="mb-2 [@media(max-height:36rem)]:mb-1" role="group" aria-label={chipsTitle ?? uiText.composer.suggestions}>
      {chipsTitle ? <p className="mb-1.5 text-sm font-medium text-stone-800">{chipsTitle}</p> : null}
      <div
        className="flex flex-wrap gap-1.5 [@media(max-height:36rem)]:flex-nowrap [@media(max-height:36rem)]:overflow-x-auto"
        onFocus={({ target, currentTarget }) => {
          if (currentTarget.scrollWidth > currentTarget.clientWidth) target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        }}
      >
        {chips.map((chip) => (
          <Button
            key={chip.value}
            size="sm"
            tone={chipsTitle ? 'secondary' : 'ghost'}
            className={cn(!chipsTitle && 'border border-stone-200')}
            disabled={disabled}
            onClick={() => {
              onChip(chip.value, chip.label)
              // A suggestion's short label need not be the message sent to the conversation.
              if (canSend && trimmed === chip.value.trim()) setText('')
              textarea.current?.focus()
            }}
          >
            {chip.label}
          </Button>
        ))}
      </div>
    </div> : null}
    <form onSubmit={(event) => { event.preventDefault(); submit() }} className={cn('relative rounded-lg border bg-white shadow-xs transition-colors focus-within:border-accent focus-within:outline-2 focus-within:outline-offset-0 focus-within:outline-accent', disabled ? 'border-stone-200 bg-stone-50' : 'border-stone-300')}>
      <label htmlFor="build-reply" className="sr-only">{uiText.composer.label}</label>
      <textarea
        id="build-reply"
        ref={textarea}
        value={text}
        rows={MIN_ROWS}
        aria-invalid={excess > 0 || undefined}
        disabled={disabled}
        placeholder={placeholder}
        aria-describedby={`${excess ? 'build-reply-limit ' : ''}${reason ? 'build-reply-disabled ' : ''}build-reply-keys`}
        onBlur={(event) => { lostFocus.current = event.currentTarget.disabled }}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={onKeyDown}
        className="block max-h-[clamp(3rem,50dvh-8rem,13rem)] w-full resize-none overflow-y-auto rounded-lg bg-transparent py-3 pr-14 pl-4 text-sm leading-6 text-stone-900 placeholder:text-stone-400 focus:outline-none disabled:cursor-not-allowed disabled:text-stone-500"
      />
      <p id="build-reply-keys" className="sr-only">{uiText.composer.keyHint}</p>
      <Button type="submit" tone="primary" size="sm" aria-label={uiText.composer.send} title={uiText.composer.keyHint} className="absolute right-2 bottom-2 w-9 rounded-md px-0 [@media(max-height:24rem)]:bottom-1" disabled={!canSend}><SendHorizontal aria-hidden /></Button>
    </form>
  </div>
})
