// Row writes of the データ tab. The transport (api/client.ts) gives every
// write its own Idempotency-Key. Each success writes the returned row into the
// cached pages of its 表 (grid and Sheet show it at once) and then refetches
// them, since a write can move rows between pages, searches and sort orders.
// A write answered 2xx with an answer this console cannot read may have
// happened: nothing is cached, nothing is resent, and every write of the 表
// stays off until 「最新の状態を確認する」 has read its rows back (the latch
// outlives the Sheet, so closing and reopening it does not offer a resend).
// A write refused for who is asking (signed out, 403, the database hidden,
// membership unbound) fences the 表 at once: its cached pages are dropped and
// read again, and only what that read grants is shown; a 401/403/membership
// refusal also keeps every write of the database off while the tab stays open.
import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useLayoutEffect, useRef, useState } from 'react'
import {
  createDatabaseRow,
  deleteDatabaseRow,
  isRowWriteAccessLost,
  isRowWriteRefused,
  reauthorizeRows,
  updateDatabaseRow,
  writeRowToCache,
  type DatabaseRowTarget,
} from '../../../api/queries/data'
import { keys } from '../../../api/queries/shared'
import type { DatabaseRowsPage } from '../../../model/contracts/data'
import { rowKey, type Collection, type DataRow } from '../../../model/data-catalog'
import { isUnconfirmedWrite } from '../notices'

export interface UpdateRowInput {
  key: string
  /** Changed columns only (`diff`). */
  values: Record<string, unknown>
  /** Optimistic lock (`expectedFor`). */
  expected: Record<string, unknown>
}

/**
 * A console-only value per database or 表 (never fetched, never server data); with `gcTime` 0 it lasts
 * only while the データ tab shows it.
 */
const useFlag = (queryKey: readonly unknown[], gcTime = Infinity) =>
  useQuery({ queryKey, queryFn: skipToken, initialData: false, staleTime: Infinity, gcTime }).data === true

const unconfirmedKey = (target: DatabaseRowTarget) => ['database-row-write-unconfirmed', target.projectId, target.databaseId, target.schema, target.table] as const
const refusedKey = (projectId: string, databaseId: string) => ['database-row-write-refused', projectId, databaseId] as const
const fenceKey = (target: DatabaseRowTarget) => ['database-rows-fence', target.projectId, target.databaseId, target.schema, target.table] as const

/**
 * The Platform refused a row write of this database to the caller (401, 403, membership unbound):
 * 行を追加, 編集 and 削除 stay off while the データ tab stays open, whatever the earlier hint said;
 * a later visit asks the Platform again.
 */
export function useRowWritesRefused(projectId: string, databaseId: string): boolean {
  return useFlag(refusedKey(projectId, databaseId), 0)
}

/** Resetting a query can still leave a previous page as placeholder data. */
export function useRowsFence(projectId: string, databaseId: string, collection: Collection) {
  const queryClient = useQueryClient()
  const key = fenceKey({ projectId, databaseId, schema: collection.schema, table: collection.name })
  const pending = useFlag(key, 0)
  return { pending, lift: () => queryClient.setQueryData(key, false) }
}

/**
 * The 表's unconfirmed-write latch: `unconfirmed` while a row write of it may
 * have happened unseen; `confirm` reads the 表's pages back and lifts the
 * latch only when that read succeeded (resolving true). Never resends.
 */
export function useRowWriteConfirmation(projectId: string, databaseId: string, collection: Collection) {
  const queryClient = useQueryClient()
  const target: DatabaseRowTarget = { projectId, databaseId, schema: collection.schema, table: collection.name }
  const unconfirmed = useFlag(unconfirmedKey(target))
  const [confirming, setConfirming] = useState(false)
  const confirm = async (): Promise<boolean> => {
    setConfirming(true)
    try {
      await queryClient.refetchQueries({ queryKey: keys.databaseRows(projectId, databaseId, collection.schema, collection.name) }, { throwOnError: true })
      queryClient.setQueryData(unconfirmedKey(target), false)
      return true
    } catch {
      return false
    } finally {
      setConfirming(false)
    }
  }
  return { unconfirmed, confirming, confirm }
}

/**
 * Create / update / delete one row of `collection`; each resolves to the row
 * the database returned, verified at the boundary to be the row addressed (an
 * answer without it is unconfirmed: nothing is patched, dropped or reported saved).
 */
export function useDatabaseRowMutations(projectId: string, databaseId: string, collection: Collection, onDeleted: () => void, onUpdated: (key: string) => void) {
  const closeDeletedRow = useRef<(() => void) | undefined>(undefined)
  useLayoutEffect(() => {
    closeDeletedRow.current = onDeleted
    return () => { closeDeletedRow.current = undefined }
  }, [onDeleted])
  const queryClient = useQueryClient()
  const target: DatabaseRowTarget = { projectId, databaseId, schema: collection.schema, table: collection.name }
  const prefix = keys.databaseRows(projectId, databaseId, collection.schema, collection.name)
  // 412 `row_editing_unavailable` (editor broker not rolled out): remembered per database, never fetched.
  const unavailableKey = ['database-row-editing-unavailable', projectId, databaseId] as const
  const editingUnavailable = useFlag(unavailableKey)
  const confirmation = useRowWriteConfirmation(projectId, databaseId, collection)
  /** Rows are addressed by the 表's single key column; a 表 without one has no row writes (nothing is sent). */
  const keyColumn = (): string => {
    if (!collection.primaryKey) throw new Error('a 表 without a single key column has no row writes')
    return collection.primaryKey
  }
  const writesRefused = useRowWritesRefused(projectId, databaseId)
  const onError = (error: unknown) => {
    if (isUnconfirmedWrite(error)) {
      queryClient.setQueryData(unconfirmedKey(target), true)
      return
    }
    // Refused for who is asking: nothing read before shows again until a new read grants it.
    if (!isRowWriteAccessLost(error)) return
    if (isRowWriteRefused(error)) queryClient.setQueryData(refusedKey(projectId, databaseId), true)
    reauthorizeRows(queryClient, target)
    queryClient.setQueryData(fenceKey(target), true)
  }

  const create = useMutation({
    mutationFn: (values: Record<string, unknown>): Promise<DataRow> => createDatabaseRow(target, keyColumn(), values),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: prefix }),
    onError,
  })

  const update = useMutation({
    mutationFn: ({ key, values, expected }: UpdateRowInput): Promise<DataRow> => updateDatabaseRow(target, keyColumn(), key, values, expected),
    onSuccess: async (row) => {
      await writeRowToCache(queryClient, target, collection, row.key, row.values)
      await queryClient.invalidateQueries({ queryKey: prefix })
      // The refreshed page may no longer include the row or its sheet.
      onUpdated(row.key)
    },
    onError,
  })

  const remove = useMutation({
    mutationFn: (key: string): Promise<DataRow> => deleteDatabaseRow(target, keyColumn(), key),
    onSuccess: async (row) => {
      // Removing the cached row unmounts the sheet before a per-call success
      // callback runs. Close the originating sheet first, never a later one.
      closeDeletedRow.current?.()
      await writeRowToCache(queryClient, target, collection, row.key, undefined)
      return queryClient.invalidateQueries({ queryKey: prefix })
    },
    onError,
  })

  /** Row `key` as the cached pages now hold it (undefined when no loaded page has it). */
  const cachedRow = (key: string): DataRow | undefined => {
    for (const [, page] of queryClient.getQueriesData<DatabaseRowsPage>({ queryKey: prefix })) {
      const values = page?.rows.find((candidate) => rowKey(collection, candidate) === key)
      if (values) return { key, values }
    }
    return undefined
  }

  /**
   * 「最新の内容を読み込む」 after a conflict: refetch the 表's pages and return
   * row `key` as they now hold it. Read from the cache, not props: the refetch
   * resolves before observers re-render. A read that failed rejects, so the
   * last good rows are never offered as the latest.
   */
  const reload = async (key: string): Promise<DataRow | undefined> => {
    await queryClient.invalidateQueries({ queryKey: prefix }, { throwOnError: true })
    return cachedRow(key)
  }

  /** 「最新の状態を確認する」: the 表 is read back, then this Sheet's failed writes are cleared. */
  const confirm = async (): Promise<boolean> => {
    if (!(await confirmation.confirm())) return false
    create.reset()
    update.reset()
    remove.reset()
    return true
  }

  return {
    create,
    update,
    remove,
    reload,
    cachedRow,
    /** Row editing is not enabled for this database yet: the Sheet hides 編集 and 削除. */
    editingUnavailable,
    markEditingUnavailable: () => queryClient.setQueryData(unavailableKey, true),
    /** The Platform refused a write of this database to the caller: no write is offered again on this visit. */
    writesRefused,
    /** A write of this 表 may have happened unseen: every write stays off until `confirm`. */
    unconfirmed: confirmation.unconfirmed,
    confirming: confirmation.confirming,
    confirm,
  }
}
