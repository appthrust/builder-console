import { useForm, useStore } from '@tanstack/react-form'
import { useMemo, useRef, useState } from 'react'
import { z } from 'zod'
import type { BusinessApp } from '../../../model/contracts/console'
import { copy } from '../../../copy'
import { ActionError, Button, Field, Notice, TextArea, TextInput, useUnsavedChangesGuard } from '../../../ui'
import { text } from '../copy'
import { useLiveFields } from '../use-live-fields'
import { useAppReadBack, useUpdateApp } from '../mutations'
import { UnconfirmedNotice, useWriteConfirmation } from '../notices'
import { fieldError, SaveRow, SettingsCard } from './parts'

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

const schema = z.object({
  displayName: z.string().refine((value) => value.trim().length > 0, { error: () => text.settings.nameRequired }),
  description: z.string(),
  icon: z.string(),
  tags: z.string(),
})

type GeneralValues = z.infer<typeof schema>
const fields = ['displayName', 'description', 'icon', 'tags'] as const

const valuesOf = (app: BusinessApp): GeneralValues => ({
  displayName: app.displayName,
  description: app.description,
  icon: app.icon,
  tags: app.tags.join(', '),
})

/** 名前・説明・アイコン・タグ. */
export function GeneralSection({ app, canEdit }: { app: BusinessApp; canEdit: boolean }) {
  const mutation = useUpdateApp(app)
  const confirmation = useWriteConfirmation([mutation.error], mutation.reset, useAppReadBack(app.id))
  const latest = useMemo(() => valuesOf(app), [app])
  const [base, setBase] = useState(latest)
  const [lastSave, setLastSave] = useState<GeneralValues>()
  if (lastSave && fields.some(key => latest[key] !== lastSave[key])) setLastSave(undefined)
  const form = useForm({
    defaultValues: base,
    validators: { onChange: schema },
    onSubmit: ({ formApi }) => {
      if (!canEdit || !dirty || conflict || mutation.isPending || confirmation.unconfirmed) return
      mutation.mutate(
        {
          ...(changed('displayName') && { displayName: normalized.displayName }),
          ...(changed('description') && { description: normalized.description }),
          ...(changed('tags') && { tags }),
          ...(changed('icon') && { icon: normalized.icon }),
        },
        { onSuccess: (updated) => {
          const saved = valuesOf(updated)
          setBase(saved)
          setLastSave(saved)
          formApi.reset(saved)
        } }
      )
    },
  })
  const values = useStore(form.store, (state) => state.values)
  // Compare the values a PATCH would persist, without rewriting text as the user types.
  const tags = useMemo(() => values.tags === base.tags ? undefined
    : [...new Set(values.tags.split(/[,、，]/).map(tag => tag.trim()).filter(Boolean))], [values.tags, base.tags])
  const normalized = useMemo(() => ({
    displayName: values.displayName === base.displayName ? base.displayName : values.displayName.trim(),
    description: values.description === base.description ? base.description : values.description.trim(),
    icon: values.icon === base.icon ? base.icon : values.icon.trim(),
    tags: tags?.join(', ') ?? base.tags,
  }), [values, base, tags])
  const { dirty, conflict, changed, acceptLatest } = useLiveFields(fields, base, latest, normalized, mutation.isPending, setBase, form.setFieldValue)
  const disabled = !canEdit || mutation.isPending
  const lastEdited = useRef<HTMLElement | null>(null)
  useUnsavedChangesGuard(canEdit && dirty, text.settings.unsaved(copy.app.settings.general), lastEdited)

  return (
    <SettingsCard id="name" title={copy.app.settings.general} lead={text.settings.generalLead}>
      <form
        noValidate
        onChangeCapture={(event) => {
          if (event.target instanceof HTMLElement) lastEdited.current = event.target
          if (lastSave) setLastSave(undefined)
        }}
        onSubmit={(event) => {
          event.preventDefault()
          void form.handleSubmit()
        }}
        className="grid gap-5 sm:grid-cols-[minmax(0,1fr)_12rem] [&_:is(input,textarea)]:scroll-mt-48 md:[&_:is(input,textarea)]:scroll-mt-24 [&_:is(input,textarea)]:scroll-mb-4"
        onFocus={({ target }) => {
          if (target === lastEdited.current) target.scrollIntoView({ block: 'nearest' })
        }}
      >
        <form.Field name="displayName">
          {(field) => {
            const error = fieldError(field.state.meta.errors)
            return (
              <Field id="settings-name" label={copy.app.settings.name} error={error} required>
                <TextInput
                  id="settings-name"
                  name={field.name}
                  value={field.state.value}
                  onChange={(event) => field.handleChange(event.target.value)}
                  onBlur={field.handleBlur}
                  invalid={error !== undefined}
                  disabled={disabled}
                />
              </Field>
            )
          }}
        </form.Field>
        <form.Field name="icon" validators={{
          onChange: ({ value }) => {
            if (value === app.icon) return
            const icon = value.trim()
            if (icon && graphemes.segment(icon).containing(0)?.segment !== icon) return text.settings.iconLength
          },
        }}>
          {(field) => {
            const error = fieldError(field.state.meta.errors)
            return (
              <Field id="settings-icon" label={copy.app.settings.icon} error={error}>
                <div className="w-20">
                  <TextInput
                    id="settings-icon"
                    name={field.name}
                    value={field.state.value}
                    onChange={(event) => field.handleChange(event.target.value)}
                    onBlur={field.handleBlur}
                    invalid={error !== undefined}
                    disabled={disabled}
                    className="text-center text-lg"
                  />
                </div>
              </Field>
            )
          }}
        </form.Field>
        <form.Field name="description">
          {(field) => (
            <Field id="settings-description" label={copy.app.settings.description} className="sm:col-span-2">
              <TextArea
                id="settings-description"
                name={field.name}
                rows={2}
                value={field.state.value}
                onChange={(event) => field.handleChange(event.target.value)}
                onBlur={field.handleBlur}
                disabled={disabled}
              />
            </Field>
          )}
        </form.Field>
        <form.Field name="tags">
          {(field) => (
            <Field id="settings-tags" label={copy.app.settings.tags} className="sm:col-span-2">
              <TextInput
                id="settings-tags"
                name={field.name}
                value={field.state.value}
                onChange={(event) => field.handleChange(event.target.value)}
                onBlur={field.handleBlur}
                disabled={disabled}
              />
            </Field>
          )}
        </form.Field>
        <div className="sm:col-span-2">
          {conflict && !mutation.isPending && (
            <Notice tone="warning" className="mb-3" actions={
              <Button size="sm" onClick={acceptLatest}>{text.settings.generalReload}</Button>
            }>{text.settings.generalConflict}</Notice>
          )}
          <form.Subscribe selector={(state) => state.canSubmit}>
            {(canSubmit) => (
              <SaveRow pending={mutation.isPending} disabled={!canEdit || !dirty || conflict || !canSubmit || confirmation.unconfirmed} saved={!!lastSave && !dirty} />
            )}
          </form.Subscribe>
          {confirmation.unconfirmed ? (
            <div className="mt-3">
              <UnconfirmedNotice onConfirm={() => void confirmation.confirm()} confirming={confirmation.confirming} />
            </div>
          ) : mutation.isError ? (
            <div className="mt-3">
              <ActionError error={mutation.error} />
            </div>
          ) : null}
        </div>
      </form>
    </SettingsCard>
  )
}
