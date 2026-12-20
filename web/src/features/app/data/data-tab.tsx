// データ tab (design/platform/builder-console-app-data.md): orchestration only.
// Row links preserve the table, search, sort and page: the sheet resolves its
// key against the visible page, not the whole table. Platform vocabulary
// stays in src/model/data-catalog.ts and src/api/queries.ts. The app page passes
// its app and view; an operations panel without a Console app passes a DataContext.
import { useLocation, useNavigate, useSearch } from '@tanstack/react-router'
import { Eye, Lock, Plus, Search, Table2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { BusinessApp } from '../../../model/contracts/console'
import { dataPreconditionReason, isDataForbidden, useDatabaseCatalog, useDatabaseRows, type DatabaseCatalogQuery } from '../../../api/queries/data'
import { accessLost } from '../../../api/queries/private-read'
import { copy, relativeTime } from '../../../copy'
import type { AppView } from '../../../model/app'
import { rowKey, toDataRow, type Catalog, type Collection, type DataRow } from '../../../model/data-catalog'
import { paths, type AppDataSearch } from '../../../routes/paths'
import { Button, Card, EmptyState, LinkButton, Loading, LoadFailed, Notice, ResourceBoundary, TextInput } from '../../../ui'
import { text } from '../copy'
import { StaleNotice, UnconfirmedNotice } from '../notices'
import { OwnerContact } from '../owner-contact'
import { CollectionNav } from './collection-nav'
import { dataText } from './copy'
import { MembershipUnboundNotice } from './membership-unbound'
import { writeText } from './copy-write'
import { useRowsFence, useRowWritesRefused, useRowWriteConfirmation } from './mutations'
import { RecordGrid, type GridSort } from './record-grid'
import { RecordSheet } from './record-sheet'

export const DATA_PAGE_SIZE = 50
const SEARCH_DEBOUNCE_MS = 300

/**
 * The データ tab outside an app page: one exact database of a Platform stack, with no Console app behind it.
 * Nothing here names an owner to contact; only what the caller passes is offered on a refusal.
 */
export interface DataContext {
  databaseId: string | undefined
  /** Where a 表 / search / row link goes; keep it stable across renders (the search debounce depends on it). */
  href: (search: AppDataSearch) => string
  /** The app's URL, offered when the database is suspended. */
  url?: string
  /** Who to ask when the data is refused; nothing is shown without it. */
  contact?: ReactNode
}

type DataTabProps = { projectId: string; canEdit: boolean; isAdmin: boolean } & (
  | { app: BusinessApp; view: AppView; context?: undefined }
  | { context: DataContext; app?: undefined; view?: undefined }
)

export function DataTab(props: DataTabProps) {
  const { projectId, canEdit, isAdmin } = props
  const appPath = props.app?.path
  const appHref = useCallback((next: AppDataSearch) => paths.appData(appPath ?? '', next), [appPath])
  const { href, databaseId, url, contact } = props.context
    ? props.context
    : { href: appHref, databaseId: props.view.stack?.databaseComponentId, url: props.view.url, contact: <OwnerContact app={props.app} /> }
  const catalog = useDatabaseCatalog(projectId, databaseId)
  const search: AppDataSearch = useSearch({ strict: false })
  const navigate = useNavigate()
  const go = useCallback(
    (next: AppDataSearch, replace = false, resetScroll = true) => void navigate({ href: href(next), replace, resetScroll }),
    [navigate, href]
  )
  const blocked = (error: unknown, onRetry: () => void) => <Blocked error={error} url={url} contact={contact} isAdmin={isAdmin} onRetry={onRetry} />

  if (!databaseId) return null
  if (catalog.error) return blocked(catalog.error, catalog.refetch)
  // A refresh this caller is refused hides what was read before; only an unreachable refresh keeps it as stale.
  if (catalog.stale && accessLost(catalog.stale.error)) return blocked(catalog.stale.error, catalog.refetch)
  if (!catalog.catalog) return <Loading />

  const visible = catalog.catalog.collections.filter((collection) => !collection.hidden)
  if (visible.length === 0) return <EmptyState icon={<Table2 />} title={dataText.noTables} />
  const selected = visible.find((collection) => collection.id === search.table)
  // A saved row key is meaningful only in its original table.
  const missingTable = search.table !== undefined && !selected

  return (
    <CollectionView
      projectId={projectId}
      databaseId={databaseId}
      href={href}
      blocked={blocked}
      catalog={catalog.catalog}
      catalogQuery={catalog}
      collections={visible}
      collection={selected ?? visible[0]!}
      missingTable={missingTable}
      search={missingTable ? {} : search}
      go={go}
      canEdit={canEdit}
    />
  )
}

/**
 * State that starts over per 表 without remounting the view, so the 表 Select in
 * the toolbar keeps focus across a switch. Another 表 (or coming back) reads `initial`.
 */
function usePerCollection<T>(collectionId: string, initial: T) {
  const [state, setState] = useState({ collectionId, value: initial })
  const switched = state.collectionId !== collectionId
  if (switched) setState({ collectionId, value: initial })
  const set = useCallback((next: T) => setState({ collectionId, value: next }), [collectionId])
  return [switched ? initial : state.value, set] as const
}

function CollectionView({ projectId, databaseId, href, blocked, catalog, catalogQuery, collections, collection, missingTable, search, go, canEdit }: {
  projectId: string
  databaseId: string
  href: (search: AppDataSearch) => string
  blocked: (error: unknown, onRetry: () => void) => ReactNode
  catalog: Catalog
  catalogQuery: DatabaseCatalogQuery
  /** Visible collections, for the 表 Select. */
  collections: readonly Collection[]
  collection: Collection
  missingTable: boolean
  search: AppDataSearch
  go: (next: AppDataSearch, replace?: boolean, resetScroll?: boolean) => void
  canEdit: boolean
}) {
  const q = search.q?.trim() ?? ''
  const [draft, setDraft] = usePerCollection(collection.id, q)
  const searchInput = useRef<HTMLInputElement>(null)
  const clearSearch = () => {
    setDraft('')
    searchInput.current?.focus()
    searchInput.current?.scrollIntoView({ block: 'nearest' })
  }
  const orderBy = collection.fields.find((field) => field.name === search.orderBy && field.kind !== 'json')?.name
  const direction = orderBy && search.direction === 'desc' ? 'desc' : 'asc'
  const sort: GridSort = { orderBy, direction }
  const requested = Number(search.offset)
  const offset = Number.isSafeInteger(requested) && requested > 0 && requested % DATA_PAGE_SIZE === 0 ? requested : 0
  const grid: AppDataSearch = {
    table: collection.id, q: q || undefined, orderBy,
    direction: orderBy ? direction : undefined, offset: offset ? String(offset) : undefined,
  }
  // A confirmed history move to another row must replace the local create sheet.
  const [creating, setCreating] = usePerCollection(JSON.stringify([collection.id, search.row]), false)

  const rows = useDatabaseRows(projectId, databaseId, collection.schema, collection.name, {
    limit: DATA_PAGE_SIZE,
    offset,
    ...(sort.orderBy ? { orderBy: sort.orderBy, direction: sort.direction } : {}),
    ...(q ? { q } : {}),
  })

  const results = useRef<HTMLDivElement>(null)
  const returnRow = useRef<HTMLAnchorElement | null>(null)
  const paging = useRef<{ offset: number; trigger: Element | null } | null>(null)
  const changePage = (next: number, replace = false) => {
    paging.current = { offset: next, trigger: document.activeElement }
    go({ ...grid, offset: next ? String(next) : undefined }, replace, false)
  }
  useEffect(() => {
    const request = paging.current
    if (!request || rows.isPlaceholderData || rows.isPending) return
    paging.current = null
    if (offset !== request.offset || !rows.isSuccess || search.row) return
    if (document.activeElement !== request.trigger && document.activeElement !== document.body) return
    results.current?.focus({ preventScroll: true })
    results.current?.scrollIntoView({ block: 'start' })
  }, [offset, collection.id, search.row, rows.isPlaceholderData, rows.isPending, rows.isSuccess])

  // Only the history entry that submitted the change may drop its row link.
  const locationKey = useLocation({ select: (location) => location.state.__TSR_key })
  const [updated, setUpdated] = useState<{ locationKey?: string; row: string }>()
  const gridKey = JSON.stringify(grid)
  const [moved, setMoved] = usePerCollection(gridKey, false)
  const [addedKey, setAddedKey] = usePerCollection<string | undefined>(gridKey, undefined)
  const updatedHere = updated && updated.locationKey === locationKey && updated.row === search.row
  const movedOffPage = updatedHere && rows.isSuccess && !rows.isPlaceholderData && !rows.isFetching &&
    !rows.data.rows.some((item) => rowKey(collection, item) === updated.row)
  useEffect(() => {
    if (!updated) return
    if (updatedHere && (rows.isFetching || rows.isPlaceholderData)) return
    setUpdated(undefined)
    if (movedOffPage) {
      setMoved(true)
      go(grid, true)
    }
  }, [updated, updatedHere, rows.isFetching, rows.isPlaceholderData, movedOffPage, setMoved, go, grid])

  // Typing settles for 300 ms before the search reaches the URL (and the server).
  useEffect(() => {
    const term = draft.trim()
    if (term === q) return
    const timer = setTimeout(() => go({
      table: collection.id, q: term || undefined, orderBy, direction: orderBy ? direction : undefined,
    }, true, false), SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [draft, q, collection.id, orderBy, direction, go])

  // Back/forward changed the term: the box follows the URL.
  const [syncedQ, setSyncedQ] = useState(q)
  if (syncedQ !== q) {
    setSyncedQ(q)
    if (draft.trim() !== q) setDraft(q)
  }

  // A row write that may have happened unseen keeps every write of the 表 off until it is read back.
  const confirmation = useRowWriteConfirmation(projectId, databaseId, collection)
  // A write refused to the caller ends every write of the database on this visit, whatever `canEdit` said.
  const writesRefused = useRowWritesRefused(projectId, databaseId)
  const writable = canEdit && !writesRefused
  // A write refused for who is asking hides every row read before it, until a read after it grants them.
  const fence = useRowsFence(projectId, databaseId, collection)
  const reauthorized = fence.pending && rows.isSuccess && !rows.isPlaceholderData
  useEffect(() => {
    if (reauthorized) fence.lift()
  }, [reauthorized, fence])

  // Refused rows (signed out, 403, 404, membership unbound): no 表, no 行を追加 and no Sheet, open or being
  // filled in; a later grant starts over.
  if (rows.isError && accessLost(rows.error)) {
    if (creating) setCreating(false)
    return blocked(rows.error, () => void rows.refetch())
  }
  // Fenced by a refused write: nothing of the 表 (its name, size, description, rows or row) and no new row
  // shows until a read after the refusal succeeds; a read that fails otherwise offers its retry.
  if (fence.pending && !reauthorized) {
    if (creating) setCreating(false)
    return rows.error ? blocked(rows.error, () => void rows.refetch()) : <Loading />
  }

  const canAdd = collection.editable && writable
  // Writing withdrawn (a fresh hint, a refused write): a new row being filled in is dropped, never sent.
  if (creating && !canAdd) setCreating(false)
  const openValues = search.row ? rows.data?.rows.find((item) => rowKey(collection, item) === search.row) : undefined
  const openRow: DataRow | undefined = openValues ? toDataRow(collection, openValues) : undefined
  const sheetOpen = creating || openRow !== undefined
  if (moved && sheetOpen) setMoved(false)
  if (addedKey && !creating && openRow) setAddedKey(undefined)
  // The 表's size for the Select: the latest read unless a search narrowed it.
  const estimate = (q ? undefined : rows.data?.totalEstimate) ?? collection.rowCountEstimate
  const fetchedAt = rows.dataUpdatedAt ? relativeTime(new Date(rows.dataUpdatedAt).toISOString()) : undefined
  const addButton = canAdd ? (
    <Button
      tone="primary"
      icon={<Plus aria-hidden />}
      className="scroll-mt-20 scroll-mb-4"
      onFocus={event => event.currentTarget.scrollIntoView({ block: 'nearest' })}
      onClick={() => {
        setAddedKey(undefined)
        setCreating(true)
      }}
      disabled={confirmation.unconfirmed}
    >
      {dataText.addRow}
    </Button>
  ) : null

  return (
    <section aria-labelledby="data-collection-title" className="space-y-4">
      {missingTable ? (
        <Notice tone="warning" title={dataText.missingTable(collection.label)} actions={
          <Button onClick={() => go({ table: collection.id }, true)}>{dataText.showList}</Button>
        } />
      ) : null}
      <Card className="px-5 py-4">
        <h2 id="data-collection-title" className="sr-only">{collection.label}</h2>
        <div className="flex flex-wrap items-center gap-2">
          <CollectionNav collections={collections} current={collection.id} currentEstimate={estimate} onSelect={(table) => go({ table })} />
          <label className="relative min-w-0 flex-1 sm:w-64 sm:flex-none">
            <span className="sr-only">{dataText.search}</span>
            <Search aria-hidden className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-stone-400" />
            <TextInput ref={searchInput} type="search" value={draft} onChange={(event) => setDraft(event.target.value)} placeholder={dataText.searchPlaceholder} className="scroll-mt-20 pl-9" />
          </label>
          {addButton ? <div className="ml-auto">{addButton}</div> : null}
        </div>
        {collection.description ? <p className="mt-2 text-sm text-stone-500">{collection.description}</p> : null}
        {!collection.editable ? (
          <p className="mt-2 inline-flex items-center gap-1.5 text-sm text-stone-600">
            <Eye aria-hidden className="size-4 text-stone-400" />
            {dataText.readOnly}
          </p>
        ) : null}
      </Card>

      <ResourceBoundary
        query={rows}
        resetKey={collection.id}
        failure={blocked}
      >
        {(page, stale) => (
          <div ref={results} role="group" aria-labelledby="data-collection-title" tabIndex={-1} className="scroll-mt-20 space-y-3">
            {/* One notice by the grid: the rows' own, else the 表 descriptions'. */}
            {stale ?? (catalogQuery.stale ? <StaleNotice updatedAt={catalogQuery.stale.updatedAt} refetching={catalogQuery.isFetching} onRetry={catalogQuery.refetch} /> : null)}
            {confirmation.unconfirmed && !sheetOpen ? <UnconfirmedNotice confirming={confirmation.confirming} onConfirm={() => void confirmation.confirm()} /> : null}
            {writesRefused ? <Notice tone="warning">{writeText.errors.forbidden}</Notice> : null}
            {moved && !search.row ? <Notice tone="success">{dataText.savedOffPage}</Notice> : null}
            {addedKey && !sheetOpen && !stale && !rows.isFetching && !rows.isPlaceholderData &&
              !page.rows.some((item) => rowKey(collection, item) === addedKey) ? (
                <Notice tone="success">{dataText.addedOffPage}</Notice>
              ) : null}
            {search.row && !openRow && !movedOffPage && page.rows.length > 0 && !rows.isFetching && !stale ? (
              <Notice title={dataText.missingRow} actions={
                <Button onClick={() => go(grid, true)}>{dataText.showList}</Button>
              } />
            ) : null}
            <RecordGrid
              // A fresh grid (and horizontal scroll) per 表; keys are siblings of the sheet's.
              key={`grid:${collection.id}`}
              catalog={catalog}
              collection={collection}
              rows={page.rows}
              sort={sort}
              onSortChange={(next) => go({
                table: collection.id, q: grid.q, orderBy: next.orderBy, direction: next.orderBy ? next.direction : undefined,
              }, true)}
              rowHref={collection.primaryKey ? (row) => href({ ...grid, row: row.key }) : undefined}
              emptyState={
                offset > 0 ? (
                  <EmptyState icon={<Table2 />} title={dataText.emptyPage} action={
                    <Button onClick={() => changePage(0, true)}>{dataText.firstPage}</Button>
                  } />
                ) : q ? (
                  <EmptyState icon={<Search />} title={dataText.noMatches(q)} action={<Button onClick={clearSearch}>{dataText.clearSearch}</Button>} />
                ) : (
                  <EmptyState icon={<Table2 />} title={dataText.noRows} action={addButton} />
                )
              }
              offset={offset}
              limit={DATA_PAGE_SIZE}
              hasNext={page.truncated}
              onPage={changePage}
              fetchedAt={fetchedAt}
              refreshing={rows.isFetching}
              onRefresh={() => {
                void rows.refetch()
                catalogQuery.refetch()
              }}
            />
          </div>
        )}
      </ResourceBoundary>

      {collection.primaryKey ? (
        <RecordSheet
          key={`sheet:${collection.id}`}
          projectId={projectId}
          databaseId={databaseId}
          collection={collection}
          row={creating ? null : openRow ?? null}
          open={sheetOpen}
          returnRow={returnRow}
          onCreated={setAddedKey}
          onUpdated={(row) => setUpdated({ locationKey, row })}
          onOpenChange={(open) => {
            if (open) return
            if (creating) setCreating(false)
            // Direct links have no opener, and a resize can hide the opener in the other layout.
            if (!creating && openRow && results.current) {
              const target = href({ ...grid, row: openRow.key })
              for (const link of results.current.querySelectorAll<HTMLAnchorElement>('[data-row-link]')) {
                if (link.dataset.rowLink === target && link.getClientRects().length) {
                  returnRow.current = link
                  break
                }
              }
            }
            if (!creating || (addedKey && search.row)) go(grid, true, false)
          }}
          canEdit={writable}
        />
      ) : null}
    </section>
  )
}

/** 403 / 412 reasons in words; anything else is a load failure with retry. */
function Blocked({ error, url, contact, isAdmin, onRetry }: { error: unknown; url: string | undefined; contact: ReactNode; isAdmin: boolean; onRetry: () => void }) {
  if (isDataForbidden(error)) {
    return (
      <Notice tone="warning" title={dataText.forbiddenTitle} actions={
        <div className="flex flex-wrap gap-2">
          {contact}
          {isAdmin ? <LinkButton href={paths.adminPlatform}>{text.logs.platform}</LinkButton> : null}
          <LinkButton href={paths.help}>{text.logs.help}</LinkButton>
        </div>
      }>
        <span className="inline-flex items-center gap-2"><Lock aria-hidden className="size-4 shrink-0" />{dataText.forbiddenBody}</span>
      </Notice>
    )
  }
  const reason = dataPreconditionReason(error)
  const notice = (title: string, actions?: ReactNode) => <Notice title={title} actions={actions} />
  if (reason === 'database_suspended' || reason === 'database_waking') {
    const canOpen = reason === 'database_suspended' && url
    return notice(canOpen ? dataText.suspended : dataText.preparing, (
      <div className="flex flex-wrap gap-2">
        {canOpen ? <LinkButton external href={canOpen}>{copy.app.logs.open}</LinkButton> : null}
        <Button tone="secondary" onClick={onRetry}>{dataText.refresh}</Button>
      </div>
    ))
  }
  if (reason === 'database_data_unsupported') return notice(dataText.unsupported)
  if (reason === 'table_read_only') return notice(dataText.readOnly)
  if (reason === 'database_access_membership_unbound') return <MembershipUnboundNotice error={error} />
  return <LoadFailed error={error} onRetry={onRetry} />
}
