import { useForm, useStore } from '@tanstack/react-form'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { createColumnHelper, getCoreRowModel, useReactTable } from '@tanstack/react-table'
import { KeyRound, Pencil, Plus, RotateCcw, RotateCw, Trash2 } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { envVarsKey, envWriteRefusal, isEnvReadForbidden, updateEnvVars, useEnvVars, type ComponentScope } from '../../../api/queries/app'
import { isTransientError } from '../../../api/platform-error'
import { isOneOf } from '../../../model/contracts/build'
import { copy } from '../../../copy'
import { Button, Checkbox, cn, DataTable, Disclosure, EmptyState, Field, LoadFailed, Loading, Notice, TextInput, useUnsavedChangesGuard } from '../../../ui'
import { text } from '../copy'
import { hasUnsupportedEntry, isUserOwned, pendingRows, rebaseChanges, stageAdd, stageEdit, stageRemove, unstage, variablesToSave, type EnvChanges, type EnvRow, type EnvVariable } from './env-changes'
import { StaleNotice, UnconfirmedNotice, useWriteConfirmation } from '../notices'
import { fieldError, SaveRow, SettingsCard } from './parts'

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Per-render state the cells read; columns stay stable within a mount so the inline input keeps focus while typing. */
interface EnvMeta {
  canEdit: boolean
  busy: boolean
  editing: { key: string; value: string } | undefined
  setEditing: (editing: { key: string; value: string } | undefined) => void
  apply: (key: string, value: string) => void
  remove: (key: string) => void
  undo: (key: string) => void
}

const CHANGE_BADGE: Record<NonNullable<EnvRow['change']>, string> = {
  added: 'bg-accent-soft text-accent-strong ring-accent-line',
  edited: 'bg-busy-soft text-busy-ink ring-amber-200',
  removed: 'bg-bad-soft text-bad-ink ring-red-200',
}

/** Staged-change actions for a user-owned value; null for automatic values or read-only viewers. */
function rowActions(entry: EnvRow, meta: EnvMeta) {
  if (!isUserOwned(entry) || !meta.canEdit) return null
  const undo = (
    <Button size="sm" tone="ghost" icon={<RotateCcw />} disabled={meta.busy} onClick={() => meta.undo(entry.key)}
      data-env-action={entry.change === 'removed' ? entry.key : undefined} aria-label={text.settings.envUndoLabel(entry.key)}>
      {text.settings.envUndo}
    </Button>
  )
  if (entry.change === 'removed') return <span className="inline-flex gap-1">{undo}</span>
  if (meta.editing?.key === entry.key) {
    return (
      <span className="inline-flex max-w-full flex-wrap justify-end gap-2 md:flex-nowrap">
        <Button size="sm" tone="primary" onClick={() => meta.apply(entry.key, meta.editing?.value ?? '')}>
          {text.settings.envApply}
        </Button>
        <Button size="sm" onClick={() => meta.setEditing(undefined)}>
          {copy.common.cancel}
        </Button>
      </span>
    )
  }
  return (
    <span className="inline-flex max-w-full flex-wrap justify-end gap-1 md:flex-nowrap">
      <Button
        size="sm"
        tone="ghost"
        icon={<Pencil />}
        disabled={meta.busy}
        onClick={() => meta.setEditing({ key: entry.key, value: entry.sensitive ? '' : (entry.value ?? '') })}
        aria-label={text.settings.envEditLabel(entry.key)}
        data-env-action={entry.key}
      >
        {text.settings.envEdit}
      </Button>
      <Button
        size="sm"
        tone="ghost"
        icon={<Trash2 />}
        disabled={meta.busy}
        onClick={() => meta.remove(entry.key)}
        aria-label={text.settings.envRemoveLabel(entry.key)}
      >
        {copy.app.settings.envRemove}
      </Button>
      {entry.change === 'edited' ? undo : null}
    </span>
  )
}

const column = createColumnHelper<EnvRow>()

const createColumns = () => [
  column.accessor('key', {
    header: copy.app.settings.envKey,
    meta: { className: 'w-2/5' },
    cell: ({ row, table }) => {
      const entry = row.original
      const actions = rowActions(entry, table.options.meta as EnvMeta)
      return (
        <span className="flex flex-wrap items-center gap-2">
          <span className={cn('font-mono break-all text-stone-900', entry.change === 'removed' && 'text-stone-500 line-through')}>{entry.key}</span>
          {entry.change ? (
            <span className={cn('rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset', CHANGE_BADGE[entry.change])}>
              {text.settings.envChange[entry.change]}
            </span>
          ) : null}
          {/* Narrow screens show rows as cards; the actions sit in the card title instead of their own line. */}
          {actions ? <span className="ml-auto max-w-full md:hidden">{actions}</span> : null}
        </span>
      )
    },
  }),
  column.display({
    id: 'value',
    header: copy.app.settings.envValue,
    cell: ({ row, table }) => {
      const entry = row.original
      const meta = table.options.meta as EnvMeta
      if (meta.editing?.key === entry.key) {
        return (
          <TextInput
            aria-label={text.settings.envNewValue(entry.key)}
            data-env-editor={entry.key}
            onBlur={(event) => {
              // A breakpoint hides one copy of the editor and reveals the other.
              // Ordinary focus changes, including tabbing out, must stay put.
              const input = event.currentTarget
              if (event.relatedTarget || input.getClientRects().length) return
              const editors = input.closest('section')?.querySelectorAll<HTMLInputElement>('input[data-env-editor]')
              if (!editors) return
              for (const other of editors) {
                if (other.dataset.envEditor !== entry.key || !other.getClientRects().length) continue
                other.focus()
                other.setSelectionRange(input.selectionStart, input.selectionEnd, input.selectionDirection ?? undefined)
                break
              }
            }}
            type={entry.sensitive ? 'password' : 'text'}
            value={meta.editing.value}
            onChange={(event) => meta.setEditing({ key: entry.key, value: event.target.value })}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return
              if (event.key === 'Enter') {
                // Do not activate the edit button that receives focus on commit.
                event.preventDefault()
                meta.apply(entry.key, meta.editing?.value ?? '')
              }
              if (event.key === 'Escape') meta.setEditing(undefined)
            }}
            autoFocus
            autoComplete="off"
            spellCheck={false}
            className="font-mono"
          />
        )
      }
      const removed = entry.change === 'removed' && 'line-through'
      if (isOneOf(entry.source, 'generated')) return <span className="text-stone-500">{copy.app.settings.envAutomatic}</span>
      if (entry.sensitive || entry.value === undefined) return <span className={cn('text-stone-500', removed)}>{copy.app.settings.envHidden}</span>
      return <span className={cn('font-mono break-all text-stone-800', removed && 'text-stone-500 line-through')}>{entry.value}</span>
    },
  }),
  column.display({
    id: 'actions',
    header: () => <span className="sr-only">{text.settings.envActions}</span>,
    meta: { label: text.settings.envActions, className: 'w-px text-right whitespace-nowrap', hideOnMobile: true },
    cell: ({ row, table }) => rowActions(row.original, table.options.meta as EnvMeta),
  }),
]

const NO_CHANGES: EnvChanges = {}

/**
 * 設定値 (branch config of the web component). Adds, edits and removals are
 * staged and marked in the table; 保存 sends them as one PUT of the full
 * user-owned list, like every other settings section, conditional on the
 * revision they were made on. Maintaining the app in the console does not
 * mean the Platform lets this person write the branch's configuration: a
 * refusal keeps every staged change and says what to ask for.
 */
export function EnvSection({ scope, canEdit }: { scope: ComponentScope | undefined; canEdit: boolean }) {
  return <EnvEditor key={envVarsKey(scope).join(':')} scope={scope} canEdit={canEdit} />
}

function EnvEditor({ scope, canEdit }: { scope: ComponentScope | undefined; canEdit: boolean }) {
  const queryClient = useQueryClient()
  const [columns] = useState(createColumns)
  const config = useEnvVars(scope)
  // Keep the editing baseline until the user accepts a refresh. Otherwise
  // a background deletion unmounts the input before its value can be staged.
  const [baseline, setBaseline] = useState<typeof config.data>()
  const entries = useMemo(() => (baseline ?? config.data)?.variables ?? [], [baseline, config.data])
  const [staged, setStaged] = useState<EnvChanges>(NO_CHANGES)
  const changes = useMemo(() => rebaseChanges(entries, staged), [entries, staged])
  const restage = (next: (current: EnvChanges) => EnvChanges) => setStaged((current) => next(rebaseChanges(entries, current)))
  const [editing, setEditing] = useState<{ key: string; value: string }>()
  const tableRoot = useRef<HTMLDivElement>(null)
  const addName = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const revealInput = () => {
      const input = document.activeElement
      if (input instanceof HTMLInputElement && input.form && input.form === addName.current?.form) {
        input.scrollIntoView({ block: 'nearest' })
      }
    }
    window.addEventListener('resize', revealInput)
    return () => window.removeEventListener('resize', revealInput)
  }, [])
  const returnTo = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    const key = returnTo.current
    if (key === undefined) return
    returnTo.current = undefined
    // The visible row offers Edit or, after removal, Undo. Removing an
    // unsaved addition leaves no row, so return to the add form instead.
    for (const button of tableRoot.current?.querySelectorAll<HTMLButtonElement>('button[data-env-action]') ?? []) {
      if (button.dataset.envAction === key && button.getClientRects().length) {
        button.focus()
        return
      }
    }
    addName.current?.focus()
  }, [editing?.key, staged])
  const rows = useMemo(() => pendingRows(entries, changes), [entries, changes])
  const ownRows = useMemo(() => rows.filter(isUserOwned), [rows])
  const automaticRows = useMemo(() => rows.filter((entry) => !isUserOwned(entry)), [rows])
  const unsupported = hasUnsupportedEntry(entries)

  const mutation = useMutation({
    // PUT replaces the user-owned set of the branch the changes were made on.
    mutationFn: (write: { scope: ComponentScope; variables: EnvVariable[]; revision: string }) => updateEnvVars(write.scope, write.variables, write.revision),
    onSuccess: async (written, write) => {
      // A read that started before the write must not land over the written configuration.
      await queryClient.cancelQueries({ queryKey: envVarsKey(write.scope), exact: true })
      queryClient.setQueryData(envVarsKey(write.scope), written)
      // An unfinished add survives Save and now belongs to our own new revision.
      setBaseline(written)
      setStaged(NO_CHANGES)
      setEditing(undefined)
    },
  })
  const refusal = envWriteRefusal(mutation.error)
  const [reloading, setReloading] = useState(false)
  // Someone else's change came first: read it, keep the staged changes on top, and only then offer 保存 again.
  const reloadAfterConflict = async () => {
    setStaged(pending)
    setEditing(undefined)
    setReloading(true)
    try {
      // A failed read keeps the notice: the next 保存 must not go out on the revision that was refused.
      const refreshed = await config.refetch()
      if (refreshed.isSuccess) {
        setBaseline(refreshed.data)
        setStaged((current) => rebaseChanges(refreshed.data.variables, current))
        mutation.reset()
      }
    } finally {
      setReloading(false)
    }
  }
  // A save whose answer could not be read may have happened: the staged changes stay, and the saved list is read back first.
  const confirmation = useWriteConfirmation([mutation.error], mutation.reset, reloadAfterConflict)

  const busy = mutation.isPending || confirmation.unconfirmed || reloading
  const edited = editing ? rows.find((entry) => entry.key === editing.key) : undefined
  const editingDirty = Boolean(editing && editing.value !== (edited?.sensitive ? '' : edited?.value ?? ''))
  const meta = useMemo<EnvMeta>(() => ({
    canEdit,
    busy,
    editing,
    setEditing: (next) => {
      // Switching rows stages the current edit; only an explicit cancel drops it.
      if (editing && next && editing.key !== next.key && editingDirty) {
        restage((current) => stageEdit(entries, current, editing.key, editing.value))
      }
      if (!next) returnTo.current = editing?.key
      setEditing(next)
    },
    apply: (key, value) => {
      returnTo.current = key
      restage((current) => stageEdit(entries, current, key, value))
      setEditing(undefined)
    },
    remove: (key) => {
      returnTo.current = key
      restage((current) => stageRemove(current, key))
    },
    undo: (key) => {
      returnTo.current = key
      restage((current) => unstage(current, key))
    },
  }), [entries, canEdit, busy, editing, editingDirty])

  const table = useReactTable({
    data: ownRows,
    columns,
    meta,
    enableSorting: false,
    getCoreRowModel: getCoreRowModel(),
    getRowId: (entry) => entry.key,
  })
  const automaticTable = useReactTable({
    data: automaticRows,
    columns,
    meta,
    enableSorting: false,
    getCoreRowModel: getCoreRowModel(),
    getRowId: (entry) => entry.key,
  })

  const keyTaken = (key: string) => rows.some((entry) => entry.key === key && entry.change !== 'removed')
  const form = useForm({
    defaultValues: { key: '', value: '', sensitive: false },
    onSubmit: ({ value, formApi }) => {
      if (busy || keyTaken(value.key.trim())) return
      restage((current) => stageAdd(entries, current, value.key.trim(), value.value, value.sensitive))
      formApi.reset()
      addName.current?.focus()
    },
  })
  const addingDirty = useStore(form.store, (state) => !state.isDefaultValue)
  // Removing or restoring a row changes availability without changing the input.
  const addKey = useStore(form.store, (state) => state.values.key.trim())
  const duplicate = Boolean(addKey) && keyTaken(addKey)
  // The inline edit participates in Save even before the row's apply button is pressed.
  const pending = useMemo(() => editing && editingDirty
    ? stageEdit(entries, changes, editing.key, editing.value)
    : changes, [editing, editingDirty, entries, changes])
  const pendingCount = Object.keys(pending).length
  const dirty = pendingCount > 0 || addingDirty
  // Undoing a later edit is not another save. Keep failed writes available
  // for conflict and unknown-outcome recovery.
  const { isSuccess, reset } = mutation
  useEffect(() => {
    if (isSuccess && dirty) reset()
  }, [isSuccess, dirty, reset])
  useUnsavedChangesGuard(canEdit && dirty, text.settings.unsaved(text.settings.sections.env))

  // A background refresh is not the user's approval to overwrite a newer value.
  const editingConfig = dirty || editing !== undefined
  if (editingConfig && !baseline && config.data) setBaseline(config.data)
  if (!editingConfig && baseline) setBaseline(undefined)
  const conflict = refusal === 'changed' || (editingConfig && baseline !== undefined && baseline.revision !== config.data?.revision)

  const discarding = useRef(false)
  useLayoutEffect(() => {
    if (!discarding.current) return
    discarding.current = false
    addName.current?.focus()
  }, [dirty, editingDirty])
  const discard = () => {
    discarding.current = true
    setStaged(NO_CHANGES)
    setEditing(undefined)
    form.reset()
    mutation.reset()
  }
  // A revoked read must hide the previous answer, including generated keys.
  if (config.isError && isEnvReadForbidden(config.error)) {
    return (
      <SettingsCard id="env" title={copy.app.settings.env} lead={copy.app.settings.envHelp}>
        <Notice tone="error">{text.settings.envReadForbidden}</Notice>
      </SettingsCard>
    )
  }
  const ready = scope !== undefined && config.data !== undefined
  const stale = config.isError && config.data !== undefined

  return (
    <SettingsCard id="env" title={copy.app.settings.env} lead={copy.app.settings.envHelp}>
      {stale ? <div className="mb-4"><StaleNotice updatedAt={config.dataUpdatedAt} refetching={config.isFetching} onRetry={() => void config.refetch()} /></div> : null}
      {ready && unsupported ? <div className="mb-4"><Notice tone="warning">{text.unsupported.env}</Notice></div> : null}
      {!scope ? (
        <EmptyState icon={<KeyRound />} title={copy.app.settings.envEmpty} />
      ) : config.data === undefined && config.isError ? (
        <LoadFailed onRetry={() => void config.refetch()} error={config.error} />
      ) : config.data === undefined ? (
        <Loading />
      ) : (
        <div ref={tableRoot} data-testid="env-table">
          <DataTable table={table} caption={copy.app.settings.env} emptyState={<EmptyState icon={<KeyRound />} title={copy.app.settings.envEmpty} />} />
        </div>
      )}

      {ready && canEdit ? (
        <form
          noValidate
          onSubmit={(event) => {
            event.preventDefault()
            void form.handleSubmit()
          }}
          className="mt-5 rounded-lg border border-dashed border-stone-300 p-4 [&_input]:scroll-mt-48 md:[&_input]:scroll-mt-24 [&_input]:scroll-mb-4"
          onFocus={({ target }) => {
            if (target instanceof HTMLInputElement) target.scrollIntoView({ block: 'nearest' })
          }}
          aria-label={text.settings.envAdding}
        >
          <div className="grid gap-4 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
            <form.Field
              name="key"
              validators={{
                onChange: ({ value }) => {
                  const trimmed = value.trim()
                  if (!trimmed) return text.settings.envKeyRequired
                  if (!ENV_KEY.test(trimmed)) return copy.app.settings.envKeyInvalid
                  return undefined
                },
              }}
            >
              {(field) => {
                const error = duplicate ? copy.app.settings.envKeyDuplicate : field.state.meta.isTouched ? fieldError(field.state.meta.errors) : undefined
                return (
                  <Field id="env-key" label={copy.app.settings.envKey} error={error}>
                    <TextInput
                      ref={addName}
                      id="env-key"
                      name="env-key"
                      value={field.state.value}
                      onChange={(event) => field.handleChange(event.target.value)}
                      onBlur={field.handleBlur}
                      invalid={error !== undefined}
                      autoComplete="off"
                      spellCheck={false}
                      className="font-mono"
                    />
                  </Field>
                )
              }}
            </form.Field>
            <form.Subscribe selector={(state) => state.values.sensitive}>
              {(sensitive) => (
                <form.Field name="value">
                  {(field) => (
                    <Field id="env-value" label={copy.app.settings.envValue}>
                      <TextInput
                        id="env-value"
                        name="env-value"
                        type={sensitive ? 'password' : 'text'}
                        value={field.state.value}
                        onChange={(event) => field.handleChange(event.target.value)}
                        onBlur={field.handleBlur}
                        autoComplete="off"
                        spellCheck={false}
                        className="font-mono"
                      />
                    </Field>
                  )}
                </form.Field>
              )}
            </form.Subscribe>
          </div>
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <form.Field name="sensitive">
              {(field) => (
                <Checkbox
                  id="env-sensitive"
                  name="env-sensitive"
                  checked={field.state.value}
                  onCheckedChange={(checked) => field.handleChange(checked)}
                  label={copy.app.settings.envSecret}
                />
              )}
            </form.Field>
            <form.Subscribe selector={(state) => state.canSubmit}>
              {(canSubmit) => (
                <Button type="submit" icon={<Plus />} disabled={busy || !addKey || duplicate || !canSubmit}>
                  {copy.app.settings.envAdd}
                </Button>
              )}
            </form.Subscribe>
          </div>
        </form>
      ) : null}

      {ready && canEdit ? (
        <form
          noValidate
          onSubmit={(event) => {
            event.preventDefault()
            if (!scope || !config.data || busy || stale || unsupported || conflict || !pendingCount) return
            mutation.mutate({ scope, variables: variablesToSave(entries, pending), revision: config.data.revision })
          }}
          className="mt-5 space-y-3"
        >
          {pendingCount > 0 ? <p className="text-sm text-stone-600">{text.settings.envPending(pendingCount)}</p> : null}
          {addingDirty ? <p className="text-sm text-stone-600">{text.settings.envNotAdded}</p> : null}
          <div className="flex flex-wrap items-center gap-3">
            <SaveRow pending={mutation.isPending} disabled={busy || stale || unsupported || conflict || pendingCount === 0}
              saved={mutation.isSuccess && !dirty && !stale && mutation.data.revision === config.data.revision} />
            {dirty || editingDirty ? (
              <Button tone="ghost" disabled={busy} onClick={discard}>
                {text.settings.envDiscard}
              </Button>
            ) : null}
          </div>
          {confirmation.unconfirmed ? (
            <UnconfirmedNotice onConfirm={() => void confirmation.confirm()} confirming={confirmation.confirming} />
          ) : conflict ? (
            <Notice
              tone="warning"
              title={text.settings.envConflictTitle}
              actions={<Button size="sm" icon={<RotateCw />} loading={reloading} onClick={() => void reloadAfterConflict()}>{text.settings.envConflictReload}</Button>}
            >
              {text.settings.envConflictBody}
            </Notice>
          ) : refusal === 'forbidden' ? (
            <Notice tone="error" title={text.settings.envForbiddenTitle}>{text.settings.envForbiddenBody}</Notice>
          ) : mutation.isError ? (
            // Any other failure: what happened to the input and what to do, never the Platform's own wording.
            <Notice tone="error" title={isTransientError(mutation.error) ? copy.errors.transient : copy.common.actionFailed}>{text.settings.envSaveFailedBody}</Notice>
          ) : null}
        </form>
      ) : null}

      {automaticRows.length > 0 ? (
        <div className="mt-5">
          <Disclosure title={text.settings.advanced}>
            <Disclosure title={text.settings.automatic(automaticRows.length)}>
              <DataTable table={automaticTable} caption={text.settings.automatic(automaticRows.length)} />
            </Disclosure>
          </Disclosure>
        </div>
      ) : null}
    </SettingsCard>
  )
}
