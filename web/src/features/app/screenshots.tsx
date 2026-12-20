import { ChevronLeft, ChevronRight, ImagePlus, Trash2 } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useRef, useState, type ChangeEvent, type FormEvent, type RefObject } from 'react'
import { isConsoleError, screenshotUrl } from '../../api/console'
import { type Screenshot } from '../../model/contracts/console'
import { ActionError, Button, ConfirmDialog, Dialog, Field, IconButton, Notice, TextInput, useUnsavedChangesGuard } from '../../ui'
import { text } from './copy'
import { useAppReadBack, useRemoveScreenshot, useReorderScreenshots, useUploadScreenshot } from './mutations'
import { isUnconfirmedWrite, UnconfirmedNotice, useWriteConfirmation } from './notices'

export const MAX_SCREENSHOTS = 5
export const MAX_SCREENSHOT_BYTES = 2 * 1024 * 1024
const MAX_CAPTION_LENGTH = 100
const ACCEPTED_TYPES = ['image/png', 'image/jpeg', 'image/webp']
const THUMB_HEIGHT = 220
const THUMB_MIN_WIDTH = 120
const THUMB_MAX_WIDTH = 560

/** Checks the browser can do before uploading; the server re-checks the bytes themselves. */
export function screenshotFileProblem(file: Pick<File, 'type' | 'size'>, count: number): string | undefined {
  if (count >= MAX_SCREENSHOTS) return text.screenshots.tooMany
  if (!ACCEPTED_TYPES.includes(file.type)) return text.screenshots.wrongType
  if (file.size > MAX_SCREENSHOT_BYTES) return text.screenshots.tooLarge
  return undefined
}

/** Japanese text for the upload's known refusals; undefined lets ActionError explain anything else. */
export function screenshotErrorText(error: unknown): string | undefined {
  if (!isConsoleError(error)) return undefined
  if (error.status === 409) return text.screenshots.tooMany
  if (error.status === 400 || error.status === 413) return text.screenshots.rejected
  return undefined
}

/** The ids with the screenshot at `index` moved one place (`delta` -1 or +1); unchanged at either end. */
export function moveScreenshot(ids: readonly string[], index: number, delta: -1 | 1): string[] {
  const target = index + delta
  const order = [...ids]
  if (index < 0 || index >= order.length || target < 0 || target >= order.length) return order
  ;[order[index], order[target]] = [order[target]!, order[index]!]
  return order
}

/** Fixed-height thumbnail width that keeps the picture's shape, within bounds for very wide or tall screens. */
export function thumbWidth(shot: Pick<Screenshot, 'width' | 'height'>): number {
  const natural = Math.round((THUMB_HEIGHT * shot.width) / shot.height)
  return Math.min(THUMB_MAX_WIDTH, Math.max(THUMB_MIN_WIDTH, natural))
}

/**
 * The app page's picture strip (store-ux §3.4): horizontal thumbnails, a large
 * view with ←/→, and for owners add / remove / reorder. Viewers with no
 * pictures see nothing at all.
 */
export function ScreenshotStrip({ appId, screenshots: received, canEdit, emptyFocusRef }: {
  appId: string
  screenshots: Screenshot[]
  canEdit: boolean
  emptyFocusRef?: RefObject<HTMLElement | null>
}) {
  const headingId = useId()
  const fileInput = useRef<HTMLInputElement>(null)
  const strip = useRef<HTMLUListElement>(null)
  const add = useRef<HTMLButtonElement>(null)
  const afterRemoval = useRef<HTMLElement | null>(null)
  const removalIndex = useRef(-1)
  const viewerOpener = useRef<HTMLButtonElement>(null)
  const [viewing, setViewing] = useState<string>()
  const [removingId, setRemovingId] = useState<string>()
  const [picked, setPicked] = useState<{ file: File; caption: string }>()
  const [problem, setProblem] = useState<string>()
  const [addedId, setAddedId] = useState<string>()
  const focusAfterUpload = useRef(false)
  const remove = useRemoveScreenshot(appId)
  // The successful mutation can render before the refreshed app. Never
  // return focus to the thumbnail that is about to disappear.
  const screenshots = remove.isSuccess && received.some(shot => shot.id === remove.variables)
    ? received.filter(shot => shot.id !== remove.variables)
    : received
  const reorder = useReorderScreenshots(appId)
  // A change whose answer could not be read may have happened: the app (and its pictures) is read back before another.
  const confirmation = useWriteConfirmation([remove.error, reorder.error], () => { remove.reset(); reorder.reset() }, useAppReadBack(appId))
  const busy = remove.isPending || reorder.isPending || confirmation.unconfirmed
  const ids = screenshots.map((shot) => shot.id)
  const index = viewing === undefined ? -1 : ids.indexOf(viewing)
  const removingIndex = removingId === undefined ? -1 : ids.indexOf(removingId)
  const removing = screenshots[removingIndex]
  if (viewing !== undefined && index < 0) setViewing(undefined)
  if (removingId !== undefined && (!removing || !canEdit)) setRemovingId(undefined)
  const room = screenshots.length < MAX_SCREENSHOTS
  const addedIndex = addedId === undefined ? -1 : ids.indexOf(addedId)
  useLayoutEffect(() => {
    if (!focusAfterUpload.current || picked) return
    if (document.activeElement !== document.body) {
      focusAfterUpload.current = false
      return
    }
    // The refreshed list may arrive after the upload response.
    if (addedId !== undefined && addedIndex < 0) return
    focusAfterUpload.current = false
    const target = addedId === undefined
      ? add.current ?? strip.current?.lastElementChild?.querySelector<HTMLButtonElement>('figure button')
      : strip.current?.children[addedIndex]?.querySelector<HTMLButtonElement>('figure button')
    target?.focus()
    if (target === add.current) target?.scrollIntoView({ block: 'nearest', inline: 'end' })
  }, [picked, addedId, addedIndex])

  // Both dialogs can lose their target on refresh. Remember its last
  // position; an ordinary close instead returns to the original trigger.
  const dialogIndex = removingIndex >= 0 ? removingIndex : index
  useLayoutEffect(() => {
    if (dialogIndex >= 0) {
      removalIndex.current = dialogIndex
      afterRemoval.current = null
    } else if (removalIndex.current >= 0) {
      const buttons = strip.current?.querySelectorAll<HTMLButtonElement>('figure button')
      afterRemoval.current = buttons?.[Math.min(removalIndex.current, buttons.length - 1)] ?? add.current ?? emptyFocusRef?.current ?? null
      removalIndex.current = -1
    }
  }, [dialogIndex, emptyFocusRef])

  const move = (index: number, direction: -1 | 1) => {
    const thumbnail = strip.current?.children[index]?.querySelector<HTMLButtonElement>('figure button')
    reorder.mutate(moveScreenshot(ids, index, direction), {
      onSettled: () => {
        if (document.activeElement === document.body) thumbnail?.focus()
      },
    })
  }

  if (screenshots.length === 0 && !canEdit) return null

  // Opened from the click itself so the browser treats it as the user's choice.
  const pick = () => {
    fileInput.current?.click()
  }
  const choose = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || !room) return
    setAddedId(undefined)
    const found = screenshotFileProblem(file, screenshots.length)
    setProblem(found)
    if (!found) setPicked({ file, caption: picked?.caption ?? '' })
  }
  const addButton = (
    <Button ref={add} size="sm" icon={<ImagePlus />} onClick={pick}>{text.screenshots.add}</Button>
  )

  return (
    <section aria-labelledby={headingId} className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id={headingId} className={canEdit ? 'text-base font-semibold text-stone-900' : 'sr-only'}>{text.screenshots.label}</h2>
        {canEdit ? <p className="text-xs text-stone-500">{text.screenshots.count(screenshots.length)}・{text.screenshots.limits}</p> : null}
      </div>
      {canEdit ? (
        <input
          ref={fileInput}
          type="file"
          accept={ACCEPTED_TYPES.join(',')}
          className="sr-only"
          tabIndex={-1}
          aria-hidden
          onChange={choose}
        />
      ) : null}

      {screenshots.length === 0 && !picked ? (
        <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed border-stone-300 bg-white px-6 py-10 text-center">
          <ImagePlus aria-hidden className="size-6 text-stone-400" />
          <p className="max-w-sm text-sm text-stone-600">{text.screenshots.emptyOwner}</p>
          {addButton}
        </div>
      ) : null}

      {screenshots.length > 0 ? (
        <ul ref={strip} className="-mx-1 flex snap-x gap-3 overflow-x-auto px-1 pt-1 pb-3">
          {screenshots.map((shot, index) => {
            const name = shot.caption || text.screenshots.nth(index + 1)
            const width = thumbWidth(shot)
            return (
              <li key={shot.id} className="max-w-[80vw] shrink-0 snap-start" style={{ width }}>
                <figure>
                  <button
                    type="button"
                    onClick={(event) => {
                      viewerOpener.current = event.currentTarget
                      setViewing(shot.id)
                    }}
                    onFocus={(event) => event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' })}
                    aria-label={text.screenshots.open(name)}
                    className="block w-full overflow-hidden rounded-lg border border-stone-200 bg-stone-100 transition hover:border-stone-300 hover:shadow-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                  >
                    <img
                      src={screenshotUrl(appId, shot.id)}
                      alt=""
                      width={width}
                      height={THUMB_HEIGHT}
                      loading="lazy"
                      decoding="async"
                      className="block w-full object-cover"
                      style={{ height: THUMB_HEIGHT }}
                    />
                  </button>
                  {shot.caption ? <figcaption className="mt-1.5 truncate text-xs text-stone-600" title={shot.caption}>{shot.caption}</figcaption> : null}
                </figure>
                {canEdit ? (
                  <div className="mt-1 flex items-center gap-1">
                    <IconButton label={text.screenshots.moveEarlier(index + 1)} icon={<ChevronLeft />} disabled={busy || index === 0} onClick={() => move(index, -1)} />
                    <IconButton label={text.screenshots.moveLater(index + 1)} icon={<ChevronRight />} disabled={busy || index === screenshots.length - 1} onClick={() => move(index, 1)} />
                    <IconButton
                      label={text.screenshots.remove(index + 1)}
                      icon={<Trash2 />}
                      className="ml-auto text-bad-ink hover:bg-bad-soft hover:text-bad-ink"
                      disabled={busy}
                      onClick={() => {
                        remove.reset()
                        setRemovingId(shot.id)
                      }}
                    />
                  </div>
                ) : null}
              </li>
            )
          })}
          {canEdit && room && !picked ? (
            <li className="shrink-0 snap-start">
              <button
                ref={add}
                type="button"
                onClick={pick}
                className="flex w-40 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-stone-300 bg-white text-sm text-stone-600 hover:border-stone-400 hover:bg-stone-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                style={{ height: THUMB_HEIGHT }}
              >
                <ImagePlus aria-hidden className="size-5 text-stone-400" />
                {text.screenshots.add}
              </button>
            </li>
          ) : null}
        </ul>
      ) : null}

      {canEdit && !room ? <p className="text-xs text-stone-500">{text.screenshots.full}</p> : null}
      {problem ? <Notice tone="error">{problem}</Notice> : null}
      {confirmation.unconfirmed ? <UnconfirmedNotice onConfirm={() => void confirmation.confirm()} confirming={confirmation.confirming} /> : reorder.error ? <ActionError error={reorder.error} /> : null}
      {addedIndex >= 0 ? <p role="status" className="text-sm text-accent-strong">{text.screenshots.added}</p> : null}

      {canEdit && picked ? (
        <ScreenshotUpload
          key={`${picked.file.name}-${picked.file.lastModified}-${picked.file.size}`}
          appId={appId}
          file={picked.file}
          caption={picked.caption}
          onCaptionChange={(caption) => setPicked({ file: picked.file, caption })}
          invalidSelection={Boolean(problem)}
          full={!room}
          onChooseAgain={pick}
          onDone={(shot) => {
            focusAfterUpload.current = true
            setPicked(undefined)
            setAddedId(shot.id)
          }}
          onCancel={() => {
            focusAfterUpload.current = true
            setPicked(undefined)
            setProblem(undefined)
          }}
        />
      ) : null}

      <ScreenshotViewer appId={appId} screenshots={screenshots} index={index < 0 ? undefined : index}
        returnFocusRef={afterRemoval} onSelect={setViewing} onClose={() => {
          if (viewerOpener.current?.isConnected) removalIndex.current = -1
          setViewing(undefined)
        }} />

      <ConfirmDialog
        open={removing !== undefined}
        returnFocusRef={afterRemoval}
        onOpenChange={(open) => {
          if (!open) {
            removalIndex.current = -1
            setRemovingId(undefined)
            if (!confirmation.unconfirmed) remove.reset()
          }
        }}
        title={removing ? text.screenshots.removeTitle(removingIndex + 1, removing.caption) : null}
        body={removing ? (
          <div className="space-y-3">
            <img src={screenshotUrl(appId, removing.id)} alt="" className="max-h-40 rounded-md border border-stone-200 object-contain" />
            <p>{text.screenshots.removeBody}</p>
          </div>
        ) : null}
        tone="danger"
        confirmLabel={text.screenshots.removeConfirm}
        pending={remove.isPending}
        error={remove.error}
        onConfirm={() => {
          if (!removing || remove.isPending) return
          remove.mutate(removing.id, { onError: (error) => { if (isUnconfirmedWrite(error)) setRemovingId(undefined) } })
        }}
      />
    </section>
  )
}

/** Large view of one picture; ←/→ step through the strip while it is open. */
function ScreenshotViewer({ appId, screenshots, index, onSelect, onClose, returnFocusRef }: {
  appId: string
  screenshots: Screenshot[]
  index: number | undefined
  onSelect: (id: string | undefined) => void
  onClose: () => void
  returnFocusRef: RefObject<HTMLElement | null>
}) {
  const shot = index === undefined ? undefined : screenshots[index]
  const total = screenshots.length
  const previous = index === undefined ? undefined : screenshots[(index - 1 + total) % total]?.id
  const next = index === undefined ? undefined : screenshots[(index + 1) % total]?.id
  useEffect(() => {
    if (previous === undefined || next === undefined || total < 2) return
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return
      if (event.key === 'ArrowLeft') onSelect(previous)
      if (event.key === 'ArrowRight') onSelect(next)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [previous, next, total, onSelect])

  return (
    <Dialog
      open={shot !== undefined}
      returnFocusRef={returnFocusRef}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      title={shot?.caption || text.screenshots.label}
      description={index !== undefined && total > 1 ? text.screenshots.of(index + 1, total) : undefined}
      className="grid grid-rows-[auto_minmax(0,1fr)] sm:max-w-5xl"
    >
      {shot && index !== undefined ? (
        <div className="flex h-full flex-col gap-4">
          <img
            src={screenshotUrl(appId, shot.id)}
            alt={shot.caption || text.screenshots.nth(index + 1)}
            width={shot.width}
            height={shot.height}
            className="mx-auto block h-auto max-h-[70dvh] min-h-16 w-auto max-w-full rounded-md border border-stone-200 bg-stone-50 object-contain"
          />
          {total > 1 ? (
            <div className="flex shrink-0 items-center justify-between gap-3">
              <Button size="sm" icon={<ChevronLeft />} onClick={() => onSelect(previous)}>{text.screenshots.previous}</Button>
              <Button size="sm" onClick={() => onSelect(next)}>
                {text.screenshots.next}
                <ChevronRight aria-hidden />
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </Dialog>
  )
}

/** The chosen picture, an optional caption, then upload. */
function ScreenshotUpload({ appId, file, caption, onCaptionChange, invalidSelection, full, onChooseAgain, onDone, onCancel }: {
  appId: string
  file: File
  caption: string
  onCaptionChange: (caption: string) => void
  invalidSelection: boolean
  full: boolean
  onChooseAgain: () => void
  onDone: (shot: Screenshot) => void
  onCancel: () => void
}) {
  const id = useId()
  const upload = useUploadScreenshot(appId)
  const readBack = useAppReadBack(appId)
  const confirmation = useWriteConfirmation([upload.error], upload.reset, readBack)
  const [preview, setPreview] = useState<string>()
  const captionInput = useRef<HTMLInputElement>(null)
  useUnsavedChangesGuard(!upload.isPending, text.screenshots.unsaved, captionInput)
  const captionTooLong = Array.from(caption.trim()).length > MAX_CAPTION_LENGTH
  const uploadError = upload.error ? screenshotErrorText(upload.error) : undefined
  const blocked = full || invalidSelection || captionTooLong || upload.isPending || confirmation.unconfirmed
  // Once the list reflects a capacity refusal, its live count owns the warning.
  const { error, reset } = upload
  useEffect(() => {
    if (full && isConsoleError(error) && error.status === 409) reset()
  }, [full, error, reset])

  // The object URL must be created inside the effect so StrictMode's simulated unmount revokes
  // only its own URL and the re-run creates a fresh one; a memoised URL would be revoked for good.
  useEffect(() => {
    const url = URL.createObjectURL(file)
    // eslint-disable-next-line react-hooks/set-state-in-effect -- object URL lifetime is bound to this effect.
    setPreview(url)
    return () => URL.revokeObjectURL(url)
  }, [file])

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (blocked) return
    upload.mutate({ file, caption: caption.trim() || undefined }, {
      onSuccess: onDone,
      onError: (error) => {
        if (isConsoleError(error) && error.status === 409) void readBack()
      },
    })
  }

  return (
    <form onSubmit={submit} aria-labelledby={`${id}-title`} className="space-y-4 rounded-lg border border-stone-200 bg-white p-4">
      <h3 id={`${id}-title`} className="text-sm font-semibold text-stone-900">{text.screenshots.addTitle}</h3>
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
        <div className="shrink-0 space-y-2 sm:w-56">
          <div className="flex h-36 items-center justify-center overflow-hidden rounded-md border border-stone-200 bg-stone-50">
            {preview ? <img src={preview} alt="" className="h-full w-full object-contain" /> : null}
          </div>
          <Button size="sm" tone="ghost" onClick={onChooseAgain} disabled={full || upload.isPending}>{text.screenshots.chooseAgain}</Button>
        </div>
        <Field
          id={`${id}-caption`}
          label={text.screenshots.caption}
          hint={text.screenshots.captionHint}
          error={captionTooLong ? text.screenshots.captionTooLong : undefined}
          className="min-w-0 flex-1"
        >
          <TextInput
            ref={captionInput}
            id={`${id}-caption`}
            value={caption}
            invalid={captionTooLong}
            onChange={(event) => onCaptionChange(event.target.value)}
            onFocus={(event) => event.currentTarget.scrollIntoView({ block: 'nearest' })}
            className="scroll-mt-24 scroll-mb-4"
            disabled={upload.isPending}
            autoComplete="off"
            autoFocus
          />
        </Field>
      </div>
      {confirmation.unconfirmed ? <UnconfirmedNotice onConfirm={() => void confirmation.confirm()} confirming={confirmation.confirming} /> : upload.error ? uploadError ? <Notice tone="error">{uploadError}</Notice> : <ActionError error={upload.error} /> : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button onClick={onCancel} disabled={upload.isPending}>{text.screenshots.cancel}</Button>
        <Button type="submit" tone="primary" loading={upload.isPending} disabled={blocked}>{text.screenshots.upload}</Button>
      </div>
    </form>
  )
}
