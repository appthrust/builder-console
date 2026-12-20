// 作ったコードから: pick one of the repositories the GitHub 連携 can see.
import { Lock, Search } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { useGitHubRepositories } from '../../../api/queries/catalog'
import { copy } from '../../../copy'
import type { PickedRepository } from '../../../model/create'
import { Button, Field, LoadFailed, Skeleton, TextInput } from '../../../ui'

const SEARCH_DEBOUNCE_MS = 300
const PICKER_ROWS = 8

/** A link identifies one repository, never a partial match or an arbitrary URL to send to search. */
function repositorySearch(term: string) {
  const text = term.trim()
  if (!/^[a-z][a-z0-9+.-]*:|^[/][/]/i.test(text)) return { query: text, exact: false }
  const match = /^https:[/][/]github[.]com[/]([a-z0-9-]+)[/]([a-z0-9._-]+)[/]?(?:[?#].*)?$/i.exec(text)
  const name = match?.[2]?.replace(/[.]git$/i, '')
  if (!match || !name || name === '.' || name === '..') return undefined
  return { query: `${match[1]}/${name}`, exact: true }
}

export function RepositoryPicker({
  projectId,
  connectionId,
  selected,
  initialFilter,
  onFilterChange,
  limit = PICKER_ROWS,
  onLimitChange,
  onSelect,
  error,
}: {
  projectId: string
  connectionId: string | undefined
  selected: PickedRepository | undefined
  initialFilter: string | undefined
  onFilterChange: (filter: string | undefined) => void
  limit: number | undefined
  onLimitChange: (limit: number | undefined) => void
  onSelect: (repository: PickedRepository | undefined) => void
  error?: string
}) {
  const [term, setTerm] = useState(initialFilter ?? '')
  const search = repositorySearch(term)
  const target = search?.query
  const [query, setQuery] = useState(target)
  useEffect(() => {
    const timer = setTimeout(() => setQuery(target), SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [target])
  const repositories = useGitHubRepositories(projectId, selected || !search || query === undefined ? undefined : connectionId, query ?? '')
  // A previous result can outlive both the debounce and the request for the new term.
  const pending = search && (target !== query || repositories.isPlaceholderData || repositories.isPending)
  const matches = !search || pending || repositories.isError ? [] : repositories.data?.data ?? []
  const allRows = search?.exact ? matches.filter(row => row.fullName.toLowerCase() === search.query.toLowerCase()) : matches
  const rows = allRows.length > limit ? allRows.slice(0, limit) : allRows
  const firstAdded = useRef<HTMLButtonElement>(null)
  const revealNext = useRef(false)
  useLayoutEffect(() => {
    if (!revealNext.current) return
    revealNext.current = false
    firstAdded.current?.focus()
    firstAdded.current?.scrollIntoView({ block: 'nearest' })
  }, [limit])
  const listId = useId()
  const changeButton = useRef<HTMLButtonElement>(null)
  const previous = useRef(selected)
  useLayoutEffect(() => {
    if (!previous.current && selected) changeButton.current?.scrollIntoView({ block: 'nearest' })
    previous.current = selected
  }, [selected])

  return (
    <div className="max-w-xl">
      <Field id="create-repository" label={copy.create.existing.repository} hint={copy.create.existing.repositoryHint} error={error}>
        {selected ? (
          <div
            className="flex flex-wrap items-center gap-3 rounded-md border border-accent bg-accent-soft px-3 py-2"
            data-testid="picked-repository"
          >
            <span className="sr-only">{copy.create.existing.selected}: </span>
            <span className="min-w-0 font-mono text-sm break-all text-stone-900">{selected.fullName}</span>
            <Button
              ref={changeButton}
              tone="ghost"
              size="sm"
              className="ml-auto scroll-mt-20"
              onFocus={(event) => event.currentTarget.scrollIntoView({ block: 'nearest' })}
              onClick={() => onSelect(undefined)}
            >
              {copy.create.existing.change}
            </Button>
          </div>
        ) : (
          <div className="relative">
            <Search aria-hidden className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-stone-400" />
            <TextInput
              id="create-repository"
              type="search"
              value={term}
              onChange={(event) => {
                const value = event.target.value
                setTerm(value)
                if (limit !== PICKER_ROWS) onLimitChange(undefined)
                // Keep exact-link matching on return without storing the original URL or its parameters.
                const filter = repositorySearch(value)
                onFilterChange(filter?.exact ? `https://github.com/${filter.query}`
                  : filter && /^[a-z0-9._/-]+$/i.test(filter.query) ? filter.query : undefined)
              }}
              onKeyDown={(event) => {
                // Enter picks the only match instead of moving on without a repository.
                if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return
                event.preventDefault()
                if (rows.length === 1) onSelect({ fullName: rows[0]!.fullName, defaultBranch: rows[0]!.defaultBranch })
              }}
              placeholder={copy.create.existing.search}
              aria-controls={listId}
              invalid={Boolean(error)}
              autoComplete="off"
              spellCheck={false}
              autoFocus
              className="scroll-mt-20 pl-9"
              onFocus={(event) => event.currentTarget.scrollIntoView({ block: 'nearest' })}
            />
          </div>
        )}
      </Field>
      {!selected ? (
        <>
          <div className="mt-2" aria-live="polite">
            {pending || (repositories.isFetching && rows.length === 0) ? (
              <div className="space-y-1.5" aria-label={copy.create.existing.loading}>
                <Skeleton className="h-9" />
                <Skeleton className="h-9" />
                <Skeleton className="h-9" />
              </div>
            ) : repositories.isError ? (
              <LoadFailed onRetry={() => void repositories.refetch()} error={repositories.error} />
            ) : rows.length === 0 ? (
              <p className="text-sm text-stone-500">{copy.create.existing.empty}</p>
            ) : null}
          </div>
          {rows.length > 0 ? (
            <ul
              id={listId}
              className="divide-y divide-stone-100 overflow-hidden rounded-md border border-stone-200 bg-white"
              data-testid="repository-options"
            >
              {rows.map((repository, index) => (
                <li key={repository.fullName}>
                  <button
                    ref={index === limit - PICKER_ROWS ? firstAdded : undefined}
                    type="button"
                    onClick={() => onSelect({ fullName: repository.fullName, defaultBranch: repository.defaultBranch })}
                    className="flex w-full scroll-mt-20 items-center gap-2 px-3 py-2.5 text-left hover:bg-stone-50 focus-visible:bg-stone-50 focus-visible:outline-offset-[-2px]"
                  >
                    <span className="min-w-0 flex-1 break-all font-mono text-sm text-stone-900">{repository.fullName}</span>
                    {repository.private ? (
                      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-stone-100 px-2 py-0.5 text-xs text-stone-600">
                        <Lock aria-hidden className="size-3" />
                        {copy.create.existing.private}
                      </span>
                    ) : null}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          {allRows.length > limit ? (
            <Button
              className="mt-2"
              size="sm"
              aria-controls={listId}
              onClick={() => {
                revealNext.current = true
                onLimitChange(limit + PICKER_ROWS)
              }}
            >
              {copy.create.existing.more(Math.min(PICKER_ROWS, allRows.length - limit))}
            </Button>
          ) : null}
        </>
      ) : null}
    </div>
  )
}
