import { useForm, useStore } from '@tanstack/react-form'
import { Pencil } from 'lucide-react'
import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { inboxQuery } from '../../api/queries/console'
import { z } from 'zod'
import { isUnknownPerson, type BusinessApp, type Person } from '../../model/contracts/console'
import { copy, relativeTime } from '../../copy'
import type { AppView } from '../../model/app'
import { ActionError, Button, Card, CardBody, CardHeader, ConfirmDialog, Field, Markdown, Notice, TextArea, useUnsavedChangesGuard } from '../../ui'
import { Comments } from './comments'
import { text } from './copy'
import { useAppReadBack, useMarkCommentsSeen, useSaveGuide } from './mutations'
import { UnconfirmedNotice, useWriteConfirmation } from './notices'
import { fieldError, SaveRow } from './settings/parts'
import { useLiveFields } from './use-live-fields'

const guideFields = ['guide', 'capabilities'] as const

const MAX_CAPABILITIES = 10
const MAX_CAPABILITY_LENGTH = 60
const MAX_GUIDE_LENGTH = 4000

export function parseCapabilities(value: string): string[] {
  return value.split('\n').map((line) => line.trim()).filter(Boolean)
}

export function capabilitiesError(value: string): string | undefined {
  const capabilities = parseCapabilities(value)
  if (capabilities.length > MAX_CAPABILITIES) return text.app.capabilitiesTooMany
  if (capabilities.some((item) => Array.from(item).length > MAX_CAPABILITY_LENGTH)) return text.app.capabilityTooLong
  return undefined
}

const schema = z.object({
  capabilities: z.string().superRefine((value, context) => {
    const message = capabilitiesError(value)
    if (message) context.addIssue({ code: 'custom', message })
  }),
  guide: z.string().refine((value) => Array.from(value).length <= MAX_GUIDE_LENGTH, { error: () => text.app.guideTooLong }),
})

// Unlike the overview, the guide may have a long document above the thread.
function useFeedbackReader(appId: string, enabled: boolean) {
  const inbox = useQuery({ ...inboxQuery, enabled })
  const unread = inbox.data?.some(item => item.kind === 'feedback' && item.app.id === appId && item.count > 0)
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
    const observer = new IntersectionObserver(entries => {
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
  return enabled && unread ? observe : undefined
}

export function GuideTab({ app, view, canEdit, covered }: { app: BusinessApp; view: AppView; canEdit: boolean; covered: boolean }) {
  const feedbackRef = useFeedbackReader(app.id, canEdit && !view.draft && !covered)
  const [editing, setEditing] = useState<'capabilities' | 'guide'>()
  const editButton = useRef<HTMLButtonElement>(null)
  const returnToEdit = useRef(false)
  useLayoutEffect(() => {
    if (!editing && returnToEdit.current) {
      returnToEdit.current = false
      editButton.current?.focus({ preventScroll: true })
      editButton.current?.scrollIntoView({ block: 'nearest' })
    }
  }, [editing])
  const [saved, setSaved] = useState<Pick<BusinessApp, 'guide' | 'capabilities'>>()
  if (saved && (saved.guide !== app.guide || saved.capabilities.length !== app.capabilities.length ||
    saved.capabilities.some((item, index) => item !== app.capabilities[index]))) setSaved(undefined)
  const updatedAt = relativeTime(app.updatedAt)
  const owner = app.owners.find((person): person is Person => !isUnknownPerson(person))?.displayName
  const guideEmpty = canEdit ? text.app.guideEmptyOwner : owner ? text.app.guideEmptyViewer(owner) : text.app.guideEmpty
  const beginEditing = (field: 'capabilities' | 'guide') => {
    setSaved(undefined)
    setEditing(field)
  }
  const finishEditing = () => {
    returnToEdit.current = true
    setEditing(undefined)
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader
          title={text.app.capabilities}
          actions={canEdit && !editing ? <Button ref={editButton} className="scroll-mt-24" size="sm" icon={<Pencil />} onClick={() => beginEditing('capabilities')}>{text.app.edit}</Button> : undefined}
        />
        <CardBody className="space-y-6">
          {editing && canEdit ? (
            <GuideEditor app={app} initialField={editing} onCancel={finishEditing} onSaved={({ guide, capabilities }) => {
              finishEditing()
              setSaved({ guide, capabilities })
            }} />
          ) : (
            <>
              {app.capabilities.length > 0 ? (
                <ul className="list-disc space-y-1 pl-5 text-sm leading-relaxed break-words text-stone-800">
                  {app.capabilities.map((capability, index) => <li key={index}>{capability}</li>)}
                </ul>
              ) : <p className="text-sm text-stone-500">{text.app.capabilitiesEmpty}</p>}
              <section aria-label={copy.app.tabs.guide} className="space-y-3">
                <h2 className="text-base font-semibold text-stone-900">{copy.app.tabs.guide}</h2>
                {app.guide.trim() ? <Markdown source={app.guide} /> : (
                  <div className="space-y-3">
                    <p className="text-sm leading-relaxed text-stone-500">{guideEmpty}</p>
                    {canEdit ? <Button size="sm" onClick={() => beginEditing('guide')}>{text.app.write}</Button> : null}
                  </div>
                )}
              </section>
              {updatedAt ? <p className="text-xs text-stone-500">{copy.app.updated(updatedAt)}</p> : null}
              {saved ? <p role="status" className="text-sm text-accent-strong">{copy.app.settings.saved}</p> : null}
            </>
          )}
        </CardBody>
      </Card>
      {view.draft ? <p className="text-sm text-stone-500">{text.comments.draft}</p> : <Comments appId={app.id} owners={app.owners} canDeleteAny={canEdit} feedbackRef={feedbackRef} />}
    </div>
  )
}

function GuideEditor({ app, initialField, onCancel, onSaved }: {
  app: BusinessApp
  initialField: 'capabilities' | 'guide'
  onCancel: () => void
  onSaved: (updated: BusinessApp) => void
}) {
  const id = useId()
  const lastEdited = useRef<HTMLTextAreaElement>(null)
  const mutation = useSaveGuide(app.id)
  const confirmation = useWriteConfirmation([mutation.error], mutation.reset, useAppReadBack(app.id))
  const [discarding, setDiscarding] = useState(false)
  const latest = useMemo(() => ({ guide: app.guide, capabilities: app.capabilities.join('\n') }), [app.guide, app.capabilities])
  const [base, setBase] = useState(latest)
  const form = useForm({
    defaultValues: base,
    validators: { onChange: schema },
    onSubmit: ({ formApi }) => {
      if (!dirty || conflict || mutation.isPending || confirmation.unconfirmed) return
      mutation.mutate(
        {
          ...(changed('guide') && { guide: values.guide }),
          ...(changed('capabilities') && { capabilities }),
        },
        { onSuccess: (updated) => {
          formApi.reset({ guide: updated.guide, capabilities: updated.capabilities.join('\n') })
          onSaved(updated)
        } }
      )
    },
  })
  const values = useStore(form.store, (state) => state.values)
  const capabilities = useMemo(() => values.capabilities === base.capabilities ? undefined
    : parseCapabilities(values.capabilities), [values.capabilities, base.capabilities])
  const normalized = useMemo(() => ({
    guide: values.guide,
    capabilities: capabilities?.join('\n') ?? base.capabilities,
  }), [values.guide, capabilities, base.capabilities])
  const { dirty, conflict, changed, acceptLatest } = useLiveFields(guideFields, base, latest, normalized, mutation.isPending, setBase, form.setFieldValue)
  const unsaved = text.settings.unsaved(copy.app.tabs.guide)
  useUnsavedChangesGuard(dirty, unsaved, lastEdited)

  return (
    <>
      <form className="space-y-5" noValidate onFocusCapture={(event) => {
        const field = event.target
        if (!(field instanceof HTMLTextAreaElement)) return
        lastEdited.current = field
        // The dialog restores focus without scrolling, even on a narrow screen.
        field.scrollIntoView({ block: 'nearest' })
      }} onSubmit={(event) => {
        event.preventDefault()
        void form.handleSubmit()
      }}>
        <form.Field name="capabilities">
          {(field) => {
            const error = fieldError(field.state.meta.errors)
            return (
              <Field id={`${id}-capabilities`} label={text.app.capabilities} hint={text.app.capabilitiesHint} error={error}>
                <TextArea
                  id={`${id}-capabilities`}
                  autoFocus={initialField === 'capabilities'}
                  className="scroll-mt-24"
                  name={field.name}
                  rows={4}
                  value={field.state.value}
                  onChange={(event) => field.handleChange(event.target.value)}
                  onBlur={field.handleBlur}
                  invalid={error !== undefined}
                  disabled={mutation.isPending}
                />
              </Field>
            )
          }}
        </form.Field>
        <form.Field name="guide">
          {(field) => {
            const error = fieldError(field.state.meta.errors)
            return (
              <div className="grid min-w-0 gap-5 md:grid-cols-2">
                <Field id={`${id}-guide`} label={copy.app.tabs.guide} hint={text.app.guideHint} error={error}>
                  <TextArea
                    id={`${id}-guide`}
                    autoFocus={initialField === 'guide'}
                    className="scroll-mt-24"
                    name={field.name}
                    rows={12}
                    value={field.state.value}
                    onChange={(event) => field.handleChange(event.target.value)}
                    onBlur={field.handleBlur}
                    invalid={error !== undefined}
                    disabled={mutation.isPending}
                  />
                </Field>
                <section aria-label={text.app.preview} className="min-w-0 space-y-3">
                  <h3 className="text-sm font-medium text-stone-800">{text.app.preview}</h3>
                  {field.state.value.trim() ? <Markdown source={field.state.value} /> : <p className="text-sm text-stone-500">{text.app.previewEmpty}</p>}
                </section>
              </div>
            )
          }}
        </form.Field>
        {conflict && !mutation.isPending ? (
          <Notice tone="warning" actions={<Button size="sm" onClick={acceptLatest}>{text.settings.generalReload}</Button>}>
            {text.settings.generalConflict}
          </Notice>
        ) : null}
        <div className="flex flex-wrap items-center gap-3">
          <form.Subscribe selector={(state) => state.canSubmit}>
            {(canSubmit) => <SaveRow pending={mutation.isPending} disabled={!dirty || conflict || !canSubmit || confirmation.unconfirmed} saved={false} />}
          </form.Subscribe>
          <Button disabled={mutation.isPending} onClick={() => dirty ? setDiscarding(true) : onCancel()}>{copy.common.cancel}</Button>
        </div>
        {confirmation.unconfirmed ? <UnconfirmedNotice onConfirm={() => void confirmation.confirm()} confirming={confirmation.confirming} /> : mutation.error ? <ActionError error={mutation.error} /> : null}
      </form>
      <ConfirmDialog
        open={discarding}
        onOpenChange={setDiscarding}
        returnFocusRef={lastEdited}
        title={text.app.discardTitle}
        body={unsaved}
        confirmLabel={text.app.discard}
        cancelLabel={text.app.keepEditing}
        onConfirm={onCancel}
      />
    </>
  )
}
