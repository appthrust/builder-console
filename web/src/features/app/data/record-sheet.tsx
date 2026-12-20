// One row of a 表 in a right-side Sheet (design "Layout"): view → 「編集」 →
// form with 「保存」/「キャンセル」, 「⋯」 → 「この行を削除」, and the same Sheet
// empty for 「+ 行を追加」. The Sheet holds no PostgREST or platform words:
// model/data-record.ts parses the form and maps save errors, mutations.ts
// writes and refreshes the 表's cached pages.
import { useQueries } from '@tanstack/react-query'
import { Lock, MoreHorizontal, Pencil, RotateCw, Trash2, X } from 'lucide-react'
import { Dialog as RDialog } from 'radix-ui'
import { useEffect, useId, useRef, useState, type Dispatch, type FormEvent, type RefObject, type SetStateAction } from 'react'
import { databaseTableSchemaQuery } from '../../../api/queries/data'
import { platformErrorEnvelope } from '../../../api/platform-error'
import { copy } from '../../../copy'
import { deriveCollection, displayValue, formatValue, valueText, type Collection, type DataRow, type Field } from '../../../model/data-catalog'
import {
  changedFields,
  CREATED_AT,
  diff,
  expectedFor,
  formatTimestampFull,
  mapSaveError,
  parseFormField,
  parseFormValues,
  rebaseForm,
  toFormValues,
  UPDATED_AT,
  type FormValues,
  type SaveError,
} from '../../../model/data-record'
import {
  Button,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Notice,
  useReturnFocus,
  useUnsavedChangesGuard,
} from '../../../ui'
import { isUnconfirmedWrite, UnconfirmedNotice } from '../notices'
import { writeText } from './copy-write'
import { DeleteRowDialog } from './delete-dialog'
import { FieldEditor } from './field-kinds/editors'
import { useDatabaseRowMutations } from './mutations'

export interface RecordSheetProps {
  projectId: string
  databaseId: string
  collection: Collection
  /** null = create a row. */
  row: DataRow | null
  open: boolean
  returnRow: RefObject<HTMLAnchorElement | null>
  onOpenChange: (open: boolean) => void
  onCreated: (key: string | undefined) => void
  onUpdated: (key: string) => void
  canEdit: boolean
}

export function RecordSheet(props: RecordSheetProps) {
  const focus = useReturnFocus(props.open, props.returnRow)
  // The body reports unsaved input here: Escape and outside clicks ask before discarding it.
  const dirtyRef = useRef(false)
  const [confirmDiscard, setConfirmDiscard] = useState<DiscardTarget>()
  const guardDismiss = (event: Event) => {
    if (!dirtyRef.current) return
    event.preventDefault()
    setConfirmDiscard('sheet')
  }
  // Overlay and Content are the Portal's direct children (like the kit Dialog), so the
  // overlay is portalled first and never covers the sheet.
  return (
    <RDialog.Root open={props.open} onOpenChange={props.onOpenChange}>
      <RDialog.Portal>
        <RDialog.Overlay className="fixed inset-0 z-50 bg-stone-900/40 animate-fade-in" />
        <RDialog.Content
          aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            focus.onCloseAutoFocus(event)
            props.returnRow.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
            props.returnRow.current = null
          }}
          onEscapeKeyDown={guardDismiss}
          onPointerDownOutside={guardDismiss}
          className="fixed inset-0 z-50 flex flex-col bg-white shadow-xl animate-fade-in focus:outline-none sm:inset-y-0 sm:right-0 sm:left-auto sm:w-full sm:max-w-lg sm:border-l sm:border-line"
        >
          {/* Remounted per row: a different row (or create) never inherits a draft. */}
          <SheetBody
            key={props.row?.key ?? '+'}
            {...props}
            dirtyRef={dirtyRef}
            confirmDiscard={confirmDiscard}
            setConfirmDiscard={setConfirmDiscard}
          />
        </RDialog.Content>
      </RDialog.Portal>
    </RDialog.Root>
  )
}

type DiscardTarget = 'sheet' | 'edit'
type SheetNotice = { tone: 'success' | 'info'; text: string }

function SheetBody({
  projectId,
  databaseId,
  collection,
  row,
  onOpenChange,
  onCreated,
  onUpdated,
  canEdit,
  dirtyRef,
  confirmDiscard,
  setConfirmDiscard,
}: RecordSheetProps & {
  /** Written with this body's unsaved state for the Content's dismiss guard. */
  dirtyRef: RefObject<boolean>
  confirmDiscard: DiscardTarget | undefined
  setConfirmDiscard: Dispatch<SetStateAction<DiscardTarget | undefined>>
}) {
  const mutations = useDatabaseRowMutations(projectId, databaseId, collection, () => {
    onCreated(undefined)
    onOpenChange(false)
  }, onUpdated)
  const idPrefix = useId()
  const formId = `${idPrefix}-form`
  // The edit button is replaced by the form; it takes over again on discard.
  const editRef = useRef<HTMLElement | null>(null)
  const menuRef = useRef<HTMLButtonElement>(null)

  // A created row stays in the Sheet (with its auto-filled 番号 and dates) until it closes.
  const [created, setCreated] = useState<DataRow>()
  const current = created ?? row
  const [editing, setEditing] = useState(current === null)
  /** The row as it was when editing started: the diff and the optimistic lock are against it. */
  const [base, setBase] = useState<DataRow | null>(current)
  const [form, setForm] = useState<FormValues>(() => toFormValues(collection, current))
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const validateChanges = useRef(false)
  const [saveError, setSaveError] = useState<SaveError>()
  const [notice, setNotice] = useState<SheetNotice>()
  const [reloading, setReloading] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [deleteError, setDeleteError] = useState<string>()

  const mode = base ? 'update' : 'create'
  const dirty = editing && Object.entries(toFormValues(collection, base)).some(([name, value]) => form[name] !== value)
  useUnsavedChangesGuard(dirty, writeText.sheet.unsaved)
  useEffect(() => {
    dirtyRef.current = dirty
    return () => {
      dirtyRef.current = false
    }
  }, [dirty, dirtyRef])

  // `canEdit` is current: a fresh hint or a refused write withdraws it while the Sheet is open.
  const permitted = canEdit && collection.editable
  const writable = permitted && !mutations.editingUnavailable
  // Writing withdrawn: an edit or a delete in progress ends (the typed input is dropped, nothing is sent).
  if (!permitted && (editing || deleteOpen)) {
    setEditing(false)
    setFieldErrors({})
    setDeleteOpen(false)
    setDeleteError(undefined)
  }
  const pending = mutations.create.isPending || mutations.update.isPending
  const auditFields = collection.fields.filter((field) => field.name === CREATED_AT || field.name === UPDATED_AT)
  const referenceLabels = useReferenceLabels(projectId, databaseId, collection)

  const requestClose = (target: DiscardTarget) => {
    if (dirty) setConfirmDiscard(target)
    else if (target === 'edit') cancelEditing()
    else onOpenChange(false)
  }

  const startEditing = () => {
    validateChanges.current = false
    setBase(current)
    setForm(toFormValues(collection, current))
    setFieldErrors({})
    setSaveError(undefined)
    setNotice(undefined)
    setEditing(true)
  }

  const cancelEditing = () => {
    setEditing(false)
    if (!confirmDiscard) requestAnimationFrame(() => editRef.current?.focus())
    setFieldErrors({})
    setSaveError(undefined)
  }

  const fail = (error: unknown, op: 'save' | 'delete') => {
    const mapped = mapSaveError(platformErrorEnvelope(error), collection, op)
    if (mapped.kind === 'editingUnavailable') {
      // Seen once, 編集 and 削除 disappear for this database; the reason stays visible.
      mutations.markEditingUnavailable()
      setEditing(false)
      setDeleteOpen(false)
    }
    return mapped
  }

  const focusField = (name: string | undefined) => {
    if (name) document.getElementById(`${idPrefix}-${name}`)?.focus()
  }
  // A server-side field error arrives while the inputs are still disabled for
  // the pending save; focus once the re-enabled field has rendered.
  useEffect(() => {
    if (!saveError || pending) return
    focusField(collection.fields.find((field) => saveError.fieldErrors[field.name])?.name)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- focus once per error
  }, [saveError, pending])

  const changeField = (field: Field, value: string) => {
    editRef.current = document.getElementById(`${idPrefix}-${field.name}`)
    setForm((previous) => ({ ...previous, [field.name]: value }))
    if (!validateChanges.current) return
    // A server rejection describes the submitted value, not the next one.
    if (saveError && Object.hasOwn(saveError.fieldErrors, field.name)) setSaveError(undefined)
    const parsed = parseFormField(field, value, mode)
    const error = parsed && 'error' in parsed ? parsed.error : undefined
    if (error === fieldErrors[field.name]) return
    setFieldErrors((previous) => {
      const next = { ...previous }
      if (error) next[field.name] = error
      else delete next[field.name]
      return next
    })
  }

  const save = (event: FormEvent) => {
    event.preventDefault()
    // A write that may have happened is read back first; nothing is sent again before that. Nothing is
    // sent once writing is withdrawn.
    if (mutations.unconfirmed || !permitted) return
    validateChanges.current = true
    const parsed = parseFormValues(collection, form, mode)
    setFieldErrors(parsed.errors)
    setSaveError(undefined)
    const firstInvalid = collection.fields.find((field) => parsed.errors[field.name])
    if (firstInvalid) {
      focusField(firstInvalid.name)
      return
    }
    const onError = (error: unknown) => {
      // An unreadable 2xx keeps the form as typed; the notice offers only the read-back.
      if (isUnconfirmedWrite(error)) return
      const mapped = fail(error, 'save')
      setFieldErrors(mapped.fieldErrors)
      setSaveError(mapped)
    }
    if (!base) {
      mutations.create.mutate(parsed.values, {
        onSuccess: (saved) => {
          setCreated(saved)
          onCreated(saved.key)
          setEditing(false)
          setNotice({ tone: 'success', text: writeText.sheet.created })
        },
        onError,
      })
      return
    }
    // Both sides go through the same parse, so untouched inputs never count as changes.
    const changes = diff(parseFormValues(collection, toFormValues(collection, base), 'update').values, parsed.values)
    if (Object.keys(changes).length === 0) {
      setEditing(false)
      return
    }
    mutations.update.mutate(
      { key: base.key, values: changes, expected: expectedFor(collection, base, changes) },
      {
        onSuccess: (saved) => {
          if (created) setCreated(saved)
          setEditing(false)
          setNotice({ tone: 'success', text: writeText.sheet.saved })
        },
        onError,
      }
    )
  }

  const reloadLatest = async () => {
    if (!base) return
    setReloading(true)
    try {
      const latest = await mutations.reload(base.key)
      if (!latest) {
        setSaveError({ kind: 'other', fieldErrors: {}, message: writeText.errors.notFound })
        return
      }
      const others = changedFields(collection, base, latest)
      setForm(rebaseForm(collection, base, latest, form))
      setBase(latest)
      if (created) setCreated(latest)
      setSaveError(undefined)
      setFieldErrors({})
      setNotice({
        tone: 'info',
        text: others.length ? writeText.errors.reloaded(others.map((field) => field.label).join(writeText.errors.fieldSeparator)) : writeText.errors.reloadedSame,
      })
    } catch (error) {
      setSaveError(fail(error, 'save'))
    } finally {
      setReloading(false)
    }
  }

  /**
   * 「最新の状態を確認する」 after an unconfirmed write: the 表 is read back.
   * An edit keeps the person's own changes on top of the row as it is now
   * stored (a write that did happen leaves nothing to save); a row that is
   * gone closes the Sheet. A new row's form stays as typed.
   */
  const confirmWrite = async () => {
    if (!(await mutations.confirm())) return
    const subject = base ?? current
    if (!subject) return
    const latest = mutations.cachedRow(subject.key)
    if (!latest) {
      if (editing && !deleteOpen) {
        setSaveError({ kind: 'other', fieldErrors: {}, message: writeText.errors.notFound })
        return
      }
      setDeleteOpen(false)
      onOpenChange(false)
      return
    }
    if (created) setCreated(latest)
    if (!editing) return
    setForm(rebaseForm(collection, subject, latest, form))
    setBase(latest)
    setSaveError(undefined)
    setFieldErrors({})
    setNotice({ tone: 'info', text: writeText.errors.reloadedSame })
  }

  const confirmDelete = () => {
    if (!current || !permitted) return
    setDeleteError(undefined)
    mutations.remove.mutate(current.key, {
      onError: (error) => {
        if (isUnconfirmedWrite(error)) return
        const mapped = fail(error, 'delete')
        if (mapped.kind === 'editingUnavailable') setSaveError(mapped)
        else setDeleteError(mapped.message)
      },
    })
  }

  const title = current ? writeText.sheet.title(collection.label, displayValue(collection, current)) : writeText.sheet.createTitle(collection.label)
  const formError = saveError && Object.keys(saveError.fieldErrors).length === 0 ? saveError : undefined
  const fieldErrorShown = saveError && !formError

  return (
    <>
      <div className="flex items-start gap-2 border-b border-stone-100 px-5 py-4">
        <RDialog.Title className="min-w-0 flex-1 pt-1.5 text-base font-semibold break-words text-stone-900">{title}</RDialog.Title>
        {current && !editing && writable ? (
          <>
            <Button ref={button => { editRef.current = button }} size="sm" icon={<Pencil />} onClick={startEditing} disabled={mutations.unconfirmed}>
              {writeText.sheet.edit}
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button ref={menuRef} size="sm" tone="ghost" aria-label={writeText.sheet.menu} disabled={mutations.unconfirmed}>
                  <MoreHorizontal aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent>
                <DropdownMenuItem onSelect={() => setDeleteOpen(true)}>
                  <Trash2 aria-hidden />
                  {writeText.sheet.delete}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        ) : null}
        <button
          type="button"
          aria-label={copy.common.close}
          onClick={() => requestClose('sheet')}
          className="-mr-1 flex size-10 shrink-0 items-center justify-center rounded-md text-stone-500 hover:bg-stone-100 hover:text-stone-800 md:size-8"
        >
          <X aria-hidden className="size-4" />
        </button>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
        {mutations.unconfirmed ? <UnconfirmedNotice confirming={mutations.confirming} onConfirm={() => void confirmWrite()} /> : null}
        {notice ? <Notice tone={notice.tone}>{notice.text}</Notice> : null}
        {mutations.writesRefused && formError?.kind !== 'forbidden' ? <Notice tone="warning">{writeText.errors.forbidden}</Notice> : null}
        {!collection.editable ? (
          <p className="flex items-center gap-2 text-sm text-stone-500">
            <Lock aria-hidden className="size-4 shrink-0" />
            {writeText.sheet.readOnlyTable}
          </p>
        ) : null}
        {saveError?.kind === 'conflict' ? (
          <Notice
            tone="warning"
            actions={
              <Button size="sm" icon={<RotateCw />} loading={reloading} onClick={() => void reloadLatest()}>
                {writeText.errors.reload}
              </Button>
            }
          >
            {saveError.message}
          </Notice>
        ) : formError ? (
          <Notice tone={formError.kind === 'editingUnavailable' || formError.kind === 'forbidden' ? 'warning' : 'error'}>{formError.message}</Notice>
        ) : fieldErrorShown ? (
          <Notice tone="error">{writeText.validation.fixBelow}</Notice>
        ) : null}

        {editing ? (
          <form id={formId} noValidate onSubmit={save} className="space-y-5" onFocus={({ target }) => {
            if (target === editRef.current) target.scrollIntoView({ block: 'nearest' })
          }}>
            {collection.fields.map((field) => (
              <FieldEditor
                key={field.name}
                id={`${idPrefix}-${field.name}`}
                field={field}
                value={form[field.name] ?? ''}
                stored={base?.values[field.name]}
                onChange={(value) => changeField(field, value)}
                error={fieldErrors[field.name]}
                mode={mode}
                referenceLabel={field.reference ? referenceLabels.get(`${field.reference.schema}.${field.reference.table}`) : undefined}
                disabled={pending}
              />
            ))}
          </form>
        ) : current ? (
          <RowValues
            collection={collection}
            row={current}
            fields={collection.fields.filter((field) => !auditFields.includes(field))}
            referenceLabels={referenceLabels}
          />
        ) : null}
      </div>

      {editing ? (
        <div className="flex flex-col-reverse gap-2 border-t border-stone-100 bg-stone-50/60 px-5 py-3 sm:flex-row sm:justify-end">
          <Button onClick={() => requestClose(current ? 'edit' : 'sheet')} disabled={pending}>
            {writeText.sheet.cancel}
          </Button>
          <Button type="submit" form={formId} tone="primary" loading={pending} disabled={mutations.unconfirmed}>
            {pending ? writeText.sheet.saving : writeText.sheet.save}
          </Button>
        </div>
      ) : current && auditFields.length ? (
        <p className="flex flex-wrap gap-x-4 gap-y-1 border-t border-stone-100 px-5 py-3 text-xs text-stone-500" data-testid="row-audit">
          {auditFields.map((field) => {
            const at = formatTimestampFull(current.values[field.name])
            return at ? (
              <span key={field.name}>
                {field.name === CREATED_AT ? writeText.sheet.createdAt : writeText.sheet.updatedAt} {at}
              </span>
            ) : null
          })}
        </p>
      ) : null}

      <ConfirmDialog
        open={confirmDiscard !== undefined}
        returnFocusRef={editRef}
        onOpenChange={(open) => { if (!open) setConfirmDiscard(undefined) }}
        title={confirmDiscard === 'edit' ? writeText.sheet.cancelEditTitle : writeText.sheet.discardTitle}
        body={writeText.sheet.discardBody}
        confirmLabel={confirmDiscard === 'edit' ? writeText.sheet.cancelEditConfirm : writeText.sheet.discardConfirm}
        cancelLabel={writeText.sheet.discardCancel}
        onConfirm={() => {
          setConfirmDiscard(undefined)
          if (confirmDiscard === 'edit') cancelEditing()
          else onOpenChange(false)
        }}
      />
      {current ? (
        <DeleteRowDialog
          open={deleteOpen}
          onOpenChange={(next) => {
            setDeleteOpen(next)
            if (!next) setDeleteError(undefined)
          }}
          rowName={displayValue(collection, current)}
          onConfirm={confirmDelete}
          pending={mutations.remove.isPending}
          error={deleteError}
          unconfirmed={mutations.unconfirmed ? { confirming: mutations.confirming, onConfirm: () => void confirmWrite() } : undefined}
          returnFocusRef={menuRef}
        />
      ) : null}
    </>
  )
}

/** The read view: every field in full (the grid truncates), references named by their 表. */
function RowValues({ collection, row, fields, referenceLabels }: { collection: Collection; row: DataRow; fields: Field[]; referenceLabels: ReadonlyMap<string, string> }) {
  return (
    <dl className="divide-y divide-stone-100" aria-label={collection.label}>
      {fields.map((field) => {
        const value = row.values[field.name]
        const empty = value === null || value === undefined
        return (
          <div key={field.name} data-field={field.name} className="grid gap-1 py-2.5 sm:grid-cols-[9rem_1fr] sm:gap-4">
            <dt className="text-sm text-stone-500">
              {field.label}
              {field.unlistedType ? <span className="ml-1.5 font-mono text-[11px] text-stone-400" data-testid="field-type">{field.unlistedType}</span> : null}
            </dt>
            <dd className="min-w-0 text-sm break-words text-stone-900">
              {empty ? (
                <span className="text-stone-400">{formatValue(field, value)}</span>
              ) : field.kind === 'json' ? (
                <pre className="overflow-x-auto rounded-md bg-stone-50 p-2 font-mono text-xs">{JSON.stringify(value, null, 2)}</pre>
              ) : field.kind === 'timestamp' ? (
                formatTimestampFull(value) ?? formatValue(field, value)
              ) : field.kind === 'text' || field.kind === 'longtext' || field.kind === 'uuid' ? (
                <span className="whitespace-pre-wrap">{valueText(value)}</span>
              ) : field.kind === 'reference' ? (
                <>
                  <span className="font-mono">{valueText(value)}</span>
                  {field.reference ? (
                    <span className="ml-2 text-xs text-stone-500">
                      {writeText.sheet.referenceNote(writeText.field.referenceHint(referenceLabels.get(`${field.reference.schema}.${field.reference.table}`) ?? field.reference.table))}
                    </span>
                  ) : null}
                </>
              ) : (
                formatValue(field, value)
              )}
            </dd>
          </div>
        )
      })}
    </dl>
  )
}

/** `schema.table` → 表 label for every 表 a field points to (descriptions are cached by the catalog). */
function useReferenceLabels(projectId: string, databaseId: string, collection: Collection): ReadonlyMap<string, string> {
  const targets = [...new Set(collection.fields.flatMap((field) => (field.reference ? [`${field.reference.schema}.${field.reference.table}`] : [])))]
  return useQueries({
    queries: targets.map((target) => {
      const [schema = '', table = ''] = target.split('.')
      return databaseTableSchemaQuery(projectId, databaseId, schema, table)
    }),
    combine: (results) => new Map(results.flatMap((result) => (result.data ? [[`${result.data.schema}.${result.data.name}`, deriveCollection(result.data).label] as const] : []))),
  })
}
