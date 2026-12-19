import { useQuery } from '@tanstack/react-query'
import { MoreHorizontal, Trash2 } from 'lucide-react'
import { useId, useLayoutEffect, useRef, useState, type ReactNode, type RefCallback } from 'react'
import { isConsoleError } from '../../api/console'
import { isUnknownPerson, membershipRoots, type AppComment, type Group, type Me, type PersonRef } from '../../model/contracts/console'
import { commentsQuery, useGroups, useMe } from '../../api/queries/console'
import { copy, relativeTime } from '../../copy'
import { ActionError, Avatar, Button, ConfirmDialog, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, IconButton, Notice, ResourceBoundary, Section, TextArea } from '../../ui'
import { useUnsavedChangesGuard } from '../../ui/use-unsaved-changes-guard'
import { text } from './copy'
import { usePostComment, useRemoveComment } from './mutations'

const MAX_COMMENT_LENGTH = 1000
const COMMENT_COUNTER_THRESHOLD = 900
const COMMENT_LIST_LIMIT = 100

export function commentInput(body: string) {
  const length = Array.from(body).length
  const trimmed = body.trim()
  const tooLong = length > MAX_COMMENT_LENGTH
  return { body: trimmed, length, tooLong, canSend: trimmed.length > 0 && !tooLong }
}

/** The caller's shallowest membership root, from `me` without another request. */
export function commentDepartment(me: Pick<Me, 'effectiveGroupIds'>, groups: readonly Group[]): string | undefined {
  return membershipRoots(me, groups)
    .sort((a, b) => a.path.split('/').length - b.path.split('/').length || a.name.localeCompare(b.name, 'ja'))[0]?.name
}

export function canDeleteComment(comment: AppComment, personId: string, canDeleteAny: boolean): boolean {
  return comment.author.id === personId || canDeleteAny
}

export function commentPreview(body: string): string {
  const characters = Array.from(body)
  return characters.slice(0, 30).join('') + (characters.length > 30 ? '…' : '')
}

export function commentErrorText(error: unknown): string | undefined {
  if (!isConsoleError(error)) return undefined
  if (error.status === 429) return text.comments.tooMany
  if (error.status === 400) return text.comments.tooLong
  return undefined
}

/** The section's heading; the default is 「コメント（N）」, the intro page passes 「担当者に伝える」 (ux-design §6.10). */
export type CommentsHeading = { title: ReactNode; lead?: ReactNode; actions?: ReactNode }

type CommentsProps = {
  appId: string
  owners: readonly PersonRef[]
  canDeleteAny: boolean
  heading?: CommentsHeading
  feedbackRef?: (createdAt: string) => RefCallback<HTMLParagraphElement> | undefined
}

/** Anchor of the comments section (the maintainer's 「利用者の声」 links to it on the guide tab). */
export const COMMENTS_ANCHOR = 'comments'

/** Shared by the guide, the intro page and the directory entry; never needs the full app or its visibility policy. */
export function Comments(props: CommentsProps) {
  // Changing apps must discard the previous thread's composer and delete target.
  return <CommentThread key={props.appId} {...props} />
}

function CommentThread({ appId, owners, canDeleteAny, heading, feedbackRef }: CommentsProps) {
  const me = useMe().data
  const groups = useGroups().data
  const comments = useQuery(commentsQuery(appId))
  const feedback = feedbackRef && comments.isSuccess && !comments.isFetching
    ? comments.data.find(comment => comment.author.id !== me.person.id)
    : undefined
  const post = usePostComment(appId)
  const remove = useRemoveComment(appId)
  const [body, setBody] = useState('')
  const [focused, setFocused] = useState(false)
  const [deletingId, setDeletingId] = useState<string>()
  const deleting = deletingId === undefined ? undefined : comments.data?.find((comment) =>
    comment.id === deletingId && canDeleteComment(comment, me.person.id, canDeleteAny)
  )
  if (deletingId !== undefined && !deleting) setDeletingId(undefined)
  const id = useId()
  const input = commentInput(body)
  const composer = useRef<HTMLTextAreaElement>(null)
  const thread = useRef<HTMLUListElement>(null)
  const menuIndex = useRef(-1)
  const returnFocus = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    if (!deletingId && menuIndex.current < 0) return
    const menus = thread.current?.querySelectorAll<HTMLButtonElement>('button[data-comment-menu]')
    if (deletingId) {
      const index = menus ? Array.from(menus).findIndex(button => button.dataset.commentMenu === deletingId) : -1
      menuIndex.current = index
      returnFocus.current = menus?.[index] ?? composer.current
    } else {
      // Cancellation keeps the original trigger. After removal the next
      // available menu occupies its place, or the preceding one at the end.
      if (!returnFocus.current?.isConnected) {
        returnFocus.current = menus?.[Math.min(menuIndex.current, menus.length - 1)] ?? composer.current
      }
      menuIndex.current = -1
    }
  }, [deletingId])
  const send = useRef<HTMLButtonElement>(null)
  const resumeAfterPost = useRef(false)
  useUnsavedChangesGuard(input.body.length > 0, text.comments.unsent, composer)
  useLayoutEffect(() => {
    if (resumeAfterPost.current && !post.isPending) {
      resumeAfterPost.current = false
      // A fast response can arrive before the disabled button loses focus.
      if (document.activeElement === document.body || document.activeElement === send.current) composer.current?.focus()
    }
    if (focused) composer.current?.scrollIntoView({ block: 'nearest' })
  }, [focused, post.isPending, body === ''])
  const department = commentDepartment(me, groups)
  // An owner the server can no longer resolve is not marked as one.
  const ownerIds = new Set(owners.filter((owner) => !isUnknownPerson(owner)).map((owner) => owner.id))
  const showCounter = input.length > COMMENT_COUNTER_THRESHOLD
  const title = heading?.title ?? (comments.data ? text.comments.title(comments.data.length) : text.comments.loadingTitle)

  return (
    <Section id={COMMENTS_ANCHOR} title={title} lead={heading?.lead} actions={heading?.actions}>
      <form className="space-y-3" onSubmit={(event) => {
        event.preventDefault()
        if (!input.canSend || post.isPending) return
        post.mutate(input.body, { onSuccess: () => {
          resumeAfterPost.current = true
          setBody('')
          post.reset()
        } })
      }}>
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <TextArea
              ref={composer}
              id={id}
              aria-label={text.comments.body}
              aria-describedby={showCounter ? `${id}-hint` : undefined}
              placeholder={text.comments.placeholder}
              className="min-h-0 scroll-mt-24 scroll-mb-4 resize-y"
              rows={focused ? 3 : 1}
              value={body}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              onChange={(event) => {
                setBody(event.target.value)
                if (post.isError) post.reset()
              }}
              disabled={post.isPending}
              invalid={input.tooLong}
            />
            {showCounter ? (
              <p id={`${id}-hint`} className={`mt-1.5 text-right text-xs ${input.tooLong ? 'text-bad-ink' : 'text-stone-500'}`} aria-live="polite">
                {input.tooLong ? text.comments.overLimit(input.length - MAX_COMMENT_LENGTH) : text.comments.remaining(MAX_COMMENT_LENGTH - input.length)}
              </p>
            ) : null}
          </div>
          <Button ref={send} type="submit" tone="primary" loading={post.isPending} disabled={!input.canSend}>{text.comments.send}</Button>
        </div>
        {post.error ? <CommentError error={post.error} /> : null}
      </form>

      {/* The list can fail or go stale on its own; the composer above stays usable either way. */}
      <div className="mt-4">
        <ResourceBoundary
          query={comments}
          resetKey={appId}
          failure={(error, retry) => (
            <div className="space-y-3">
              <CommentError error={error} />
              <Button size="sm" onClick={retry} loading={comments.isFetching}>{copy.common.retry}</Button>
            </div>
          )}
        >
          {(list, stale) => list.length === 0 ? <>{stale}<p className="py-6 text-sm text-stone-500">{text.comments.empty}</p></> : (
            <>
              {stale ? <div className="mb-3">{stale}</div> : null}
              <ul ref={thread} className="divide-y divide-stone-100">
                {list.map((comment) => {
                  const authorDepartment = comment.author.id === me.person.id ? department : undefined
                  // A removed person keeps their comment, shown without a name or contact that no longer exists.
                  const author = isUnknownPerson(comment.author) ? undefined : comment.author
                  const authorName = author ? author.displayName : copy.common.unknownPerson
                  return (
                    <li key={comment.id} className="flex items-start gap-3 py-4">
                      <Avatar person={author ?? { id: comment.author.id, displayName: authorName, avatarVersion: null }} />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-stone-500">
                          <span className={author ? 'text-sm font-medium break-words text-stone-900' : 'text-sm font-medium text-stone-500'}>{authorName}</span>
                          {authorDepartment ? <span>{authorDepartment}</span> : null}
                          {ownerIds.has(comment.author.id) ? <span className="rounded bg-stone-100 px-1.5 py-0.5 text-stone-700">{text.comments.ownerBadge}</span> : null}
                          <time dateTime={comment.createdAt}>{relativeTime(comment.createdAt)}</time>
                        </div>
                        <p ref={comment === feedback && !deleting ? feedbackRef?.(comment.createdAt) : undefined} className="mt-2 text-sm leading-relaxed break-words whitespace-pre-wrap text-stone-800">{comment.body}</p>
                      </div>
                      {canDeleteComment(comment, me.person.id, canDeleteAny) ? (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <IconButton label={text.comments.menu} icon={<MoreHorizontal />} data-comment-menu={comment.id}
                              className="scroll-mt-24 scroll-mb-4" onFocus={(event) => event.currentTarget.scrollIntoView({ block: 'nearest' })} />
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem onSelect={() => {
                              remove.reset()
                              setDeletingId(comment.id)
                            }} className="text-bad-ink data-highlighted:bg-bad-soft data-highlighted:text-bad-ink [&_svg]:text-bad">
                              <Trash2 aria-hidden />
                              {text.comments.delete}
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      ) : null}
                    </li>
                  )
                })}
              </ul>
              {list.length >= COMMENT_LIST_LIMIT ? <p className="mt-3 text-xs text-stone-500">{text.comments.truncated}</p> : null}
            </>
          )}
        </ResourceBoundary>
      </div>

      <ConfirmDialog
        open={deleting !== undefined}
        returnFocusRef={returnFocus}
        onOpenChange={(open) => {
          if (!open) {
            setDeletingId(undefined)
            remove.reset()
          }
        }}
        title={text.comments.deleteTitle}
        body={deleting ? <div className="space-y-3">
          <p className="break-words whitespace-pre-wrap">{text.comments.deleteBody(commentPreview(deleting.body))}</p>
          {remove.error ? <CommentError error={remove.error} /> : null}
        </div> : null}
        tone="danger"
        confirmLabel={text.comments.delete}
        pending={remove.isPending}
        onConfirm={() => {
          if (!deleting || remove.isPending) return
          remove.mutate(deleting.id, { onSuccess: () => setDeletingId(undefined) })
        }}
      />
    </Section>
  )
}

function CommentError({ error }: { error: unknown }) {
  const message = commentErrorText(error)
  return message ? <Notice tone="error">{message}</Notice> : <ActionError error={error} />
}
