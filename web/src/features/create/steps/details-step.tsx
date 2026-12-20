// Step 1: app name, description, tags, owner group and URL name.
// Existing work asks for its source first.
import { useStore } from '@tanstack/react-form'
import { Plus, X } from 'lucide-react'
import { useRef, useState, type KeyboardEvent } from 'react'
import type { GroupNode } from '../../../model/contracts/console'
import { copy } from '../../../copy'
import { appUrl, isValidAppName } from '../../../model/create'
import { Button, Field, Select, TextInput } from '../../../ui'
import { text } from '../copy'
import { commitTagDraft, detailsSchema, firstError, ownerGroupError, repositoryDisplayName, syncUrlName, type CreateFormApi } from '../form'
import type { CreateSession } from '../persistence'
import { RepositoryPicker } from './repository-picker'

/** The select's value for 自分だけ: a Radix select item cannot carry the form's '' (no group). */
const PERSONAL_CHOICE = '-personal'

/** A URL name someone already uses: found by the Step 1 check, or `reported` by a failed create. */
export interface TakenUrlName {
  urlName: string
  /** Preflight answers apply only to the checked owner, entry and name. */
  key?: string
  /** A free numbered variant, once found. */
  suggestion?: string
  reported?: boolean
}

export function DetailsStep({
  form,
  showErrors,
  invalidDetails,
  projectId,
  sourceConnectionId,
  groups,
  personalAllowed,
  domain,
  nameTaken,
  checkingName,
  onUrlNameSettled,
}: {
  form: CreateFormApi
  showErrors: boolean
  invalidDetails: CreateSession['invalidDetails']
  projectId: string
  sourceConnectionId: string | undefined
  /** Depth-first tree of the groups the caller belongs to: a new app goes only into one of them. */
  groups: GroupNode[]
  /** 自分だけ (no group) is offered: a ひな形, in a Project that does not require a group (`ownerChoiceAllowed`). */
  personalAllowed: boolean
  /** Publish domain; undefined while unknown. */
  domain: string | undefined
  nameTaken: TakenUrlName | undefined
  /** A check of the URL name is running. */
  checkingName: boolean
  /** The URL name may have its final value (blur): check whether it is free. */
  onUrlNameSettled: () => void
}) {
  const entry = useStore(form.store, (state) => state.values.entry)
  const repositoryLimit = useStore(form.store, (state) => state.values.repositoryLimit)
  const nameInput = useRef<HTMLInputElement>(null)
  return (
    <div className="space-y-6">
      {entry === 'existing' ? (
        <form.Field name="repository" validators={{ onChange: detailsSchema.shape.repository }}>
          {(field) => (
            <RepositoryPicker
              projectId={projectId}
              connectionId={sourceConnectionId}
              selected={field.state.value}
              initialFilter={form.state.values.repositoryFilter}
              limit={repositoryLimit}
              onLimitChange={(limit) => form.setFieldValue('repositoryLimit', limit)}
              onFilterChange={(filter) => form.setFieldValue('repositoryFilter', filter)}
              onSelect={(repository) => {
                const previous = repositoryDisplayName(field.state.value)
                const name = form.state.values.displayName
                field.handleChange(repository)
                if (!name || name === previous) {
                  form.setFieldValue('displayName', repositoryDisplayName(repository))
                }
                syncUrlName(form)
                if (repository) nameInput.current?.focus()
              }}
              error={firstError(field.state.meta.errors) ?? ((showErrors || invalidDetails?.includes('repository')) && !field.state.value ? copy.create.existing.required : undefined)}
            />
          )}
        </form.Field>
      ) : null}
      {entry === 'existing' ? <p className="text-sm leading-relaxed text-stone-600">{copy.create.existing.dockerfile}</p> : null}

      <form.Field
        name="displayName"
        validators={{ onChange: detailsSchema.shape.displayName }}
        listeners={{ onChange: () => syncUrlName(form) }}
      >
        {(field) => {
          const error = firstError(field.state.meta.errors) ?? ((showErrors || invalidDetails?.includes('displayName')) && !field.state.value.trim() ? copy.create.details.nameRequired : undefined)
          return (
            <Field id="create-name" label={copy.create.details.name} hint={copy.create.details.nameHint} error={error} required>
              <TextInput
                id="create-name"
                ref={nameInput}
                value={field.state.value}
                onChange={(event) => field.handleChange(event.target.value)}
                onBlur={() => {
                  field.handleBlur()
                  // The URL name follows the name until the user takes it over.
                  if (!form.state.values.urlNameEdited) onUrlNameSettled()
                }}
                invalid={Boolean(error)}
                autoComplete="off"
                autoFocus={entry !== 'existing'}
                className="max-w-md"
              />
            </Field>
          )
        }}
      </form.Field>

          <form.Field name="description">
            {(field) => (
              <Field id="create-description" label={copy.create.details.description} hint={copy.create.details.descriptionHint}>
                <TextInput
                  id="create-description"
                  value={field.state.value}
                  onChange={(event) => field.handleChange(event.target.value)}
                  autoComplete="off"
                />
              </Field>
            )}
          </form.Field>
          <form.Field name="tags">
            {(field) => (
              <Field id="create-tags" label={copy.create.details.tags} hint={copy.create.details.tagsHint}>
                <TagEditor form={form} tags={field.state.value} onChange={(tags) => field.handleChange(tags)} />
              </Field>
            )}
          </form.Field>

      <form.Field name="groupId" validators={{ onChange: ({ value }) => ownerGroupError(value, personalAllowed) }}>
        {(field) => {
          const error = firstError(field.state.meta.errors)
          const personal = personalAllowed && !field.state.value
          return (
            <Field id="create-group" label={copy.create.details.group} hint={personal ? text.personal.hint : copy.create.details.groupHint} error={error} required={!personalAllowed}>
              <Select
                id="create-group"
                value={personal ? PERSONAL_CHOICE : field.state.value || undefined}
                onChange={(choice) => {
                  field.handleChange(choice === PERSONAL_CHOICE ? '' : choice)
                  onUrlNameSettled()
                }}
                options={[
                  ...(personalAllowed ? [{ value: PERSONAL_CHOICE, label: text.personal.option }] : []),
                  ...groups.map((group) => ({ value: group.id, label: group.name, indent: group.depth })),
                ]}
                disabled={groups.length === 0 && !personalAllowed}
                invalid={Boolean(error)}
                className="max-w-sm"
              />
            </Field>
          )
        }}
      </form.Field>

      <form.Field name="urlName" validators={{ onChange: detailsSchema.shape.urlName }}>
        {(field) => (
          <UrlNameField
            form={form}
            value={field.state.value}
            onChange={field.handleChange}
            onBlur={() => {
              field.handleBlur()
              onUrlNameSettled()
            }}
            error={firstError(field.state.meta.errors) ?? (showErrors || invalidDetails?.includes('urlName') ? detailsSchema.shape.urlName.safeParse(field.state.value).error?.issues[0]?.message : undefined)}
            taken={nameTaken?.urlName === field.state.value ? nameTaken : undefined}
            checking={checkingName}
            domain={domain}
          />
        )}
      </form.Field>
    </div>
  )
}

function UrlNameField({
  form,
  value,
  onChange,
  onBlur,
  error,
  taken,
  checking,
  domain,
}: {
  form: CreateFormApi
  value: string
  onChange: (value: string) => void
  onBlur: () => void
  error: string | undefined
  /** Set when this very name is already used. */
  taken: TakenUrlName | undefined
  checking: boolean
  /** Shows the app URL preview; undefined for the AI entry (its plan decides the URL). */
  domain: string | undefined
}) {
  const edited = useStore(form.store, (state) => state.values.urlNameEdited)
  const [editing, setEditing] = useState(false)
  const editButton = useRef<HTMLButtonElement>(null)
  const urlInput = useRef<HTMLInputElement>(null)
  const shown = error ?? (taken ? copy.create.details.urlNameTaken : undefined)
  const url = domain && isValidAppName(value) ? appUrl(value, domain) : undefined
  const suggestion = taken?.suggestion
  const closeEditor = () => {
    setEditing(false)
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) editButton.current?.focus()
    })
  }
  return (
    <div>
      {editing || edited ? (
        <Field
          id="create-url"
          label={copy.create.details.urlName}
          hint={copy.create.details.urlNameHint}
          // A taken name arrives after a check, so it is announced; the format error follows typing.
          error={!error && taken ? <span role="alert">{shown}</span> : shown}
        >
          <TextInput
            id="create-url"
            ref={urlInput}
            value={value}
            onChange={(event) => {
              if (!edited) form.setFieldValue('urlNameEdited', true)
              onChange(event.target.value)
            }}
            onKeyDown={(event) => {
              if (edited || event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229) return
              event.preventDefault()
              closeEditor()
            }}
            onBlur={onBlur}
            invalid={Boolean(shown)}
            autoComplete="off"
            spellCheck={false}
            autoFocus
            className="max-w-sm font-mono"
          />
          <Button tone="ghost" size="sm" onClick={() => {
            form.setFieldValue('urlNameEdited', false)
            syncUrlName(form)
            onBlur()
            closeEditor()
          }}>
            {copy.create.details.urlNameReset}
          </Button>
        </Field>
      ) : (
        <div>
          <p id="create-url-label" className="text-sm font-medium text-stone-800">
            {copy.create.details.urlName}
          </p>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            <code className="min-w-0 break-all rounded-md bg-stone-100 px-2 py-1 font-mono text-stone-900" data-testid="url-name">
              {value}
            </code>
            <span className="text-stone-500">{copy.create.details.urlNameAuto}</span>
            <Button
              tone="ghost"
              size="sm"
              ref={editButton}
              aria-describedby="create-url-label"
              onClick={() => setEditing(true)}
            >
              {copy.create.details.urlNameEdit}
            </Button>
          </div>
          {shown ? (
            <p className="mt-1 text-xs text-red-700" role="alert">
              {shown}
            </p>
          ) : null}
        </div>
      )}
      {suggestion && !error ? (
        <Button
          id="create-url-suggestion"
          size="sm"
          className="mt-2 h-auto min-h-10 max-w-full break-all whitespace-normal font-mono md:h-auto md:min-h-8"
          data-testid="url-name-suggestion"
          onClick={() => {
            onChange(suggestion)
            form.setFieldValue('urlNameEdited', true)
            urlInput.current?.focus()
          }}
        >
          {copy.create.details.urlNameUse(suggestion)}
        </Button>
      ) : null}
      {url && !shown ? (
        <p className="mt-2 text-sm text-stone-500" data-testid="url-preview">
          {copy.create.details.urlPreview}: <span className="font-mono break-all text-stone-700">{url}</span>
        </p>
      ) : null}
      {/* Checking starts on blur, between pointer down and up on Next. Keep its position stable. */}
      <div className="min-h-6 pt-2" role="status">
        {checking && !shown ? (
          <p className="text-xs text-stone-500" data-testid="url-name-checking">
            {copy.create.details.urlNameChecking}
          </p>
        ) : null}
      </div>
    </div>
  )
}

function TagEditor({ form, tags, onChange }: { form: CreateFormApi; tags: string[]; onChange: (tags: string[]) => void }) {
  const draft = useStore(form.store, (state) => state.values.tagDraft)
  const input = useRef<HTMLInputElement>(null)
  const add = () => {
    commitTagDraft(form)
    input.current?.focus()
  }
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return
    event.preventDefault()
    add()
  }
  return (
    <div className="space-y-2">
      {tags.length > 0 ? (
        <ul className="flex flex-wrap gap-1.5">
          {tags.map((tag) => (
            <li key={tag} className="inline-flex max-w-full items-center gap-1 rounded-xl bg-stone-100 py-0.5 pr-1 pl-2.5 text-sm text-stone-700">
              <span className="min-w-0 break-all">{tag}</span>
              <button
                type="button"
                onClick={() => {
                  onChange(tags.filter((item) => item !== tag))
                  input.current?.focus()
                }}
                aria-label={copy.create.details.tagRemove(tag)}
                className="rounded-full p-0.5 text-stone-500 hover:bg-stone-200 hover:text-stone-900"
              >
                <X aria-hidden className="size-3.5" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex max-w-sm gap-2">
        <TextInput ref={input} id="create-tags" value={draft} onChange={(event) => form.setFieldValue('tagDraft', event.target.value)} onKeyDown={onKeyDown} autoComplete="off" />
        <Button onClick={add} disabled={!draft.trim()} icon={<Plus className="size-4" />}>
          {copy.create.details.tagAdd}
        </Button>
      </div>
    </div>
  )
}
