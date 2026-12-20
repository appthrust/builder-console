import { useLocation, useNavigate } from '@tanstack/react-router'
import { functionalUpdate, type SortingState, type Updater } from '@tanstack/react-table'
import { useShell } from '../../shell/use-shell'

type ListView = {
  apps?: SortingState
  releases?: SortingState
  direct?: SortingState
  inherited?: SortingState
  inheritedOpen?: boolean
  trialsOpen?: boolean
  help?: { view: 'maker' | 'user'; open: Partial<Record<string, boolean>> }
}

declare module '@tanstack/react-router' {
  interface HistoryState {
    listView?: ListView & { projectId: string; personId: string }
  }
}

// Replace only this visit's presentation state. Never carry member or app data.
export function useListHistory() {
  const { me } = useShell()
  const navigate = useNavigate()
  const saved = useLocation({ select: location => location.state.listView })
  const view = saved?.projectId === me.projectId && saved.personId === me.person.id ? saved : undefined
  const update = (patch: ListView) => {
    const listView = { ...view, projectId: me.projectId, personId: me.person.id, ...patch }
    void navigate({
      replace: true, resetScroll: false, search: true, hash: true, hashScrollIntoView: false,
      state: previous => ({ ...previous, listView }),
    })
  }
  return { view, update }
}

// TanStack memoizes the sorted row model by the sorting array's identity.
const UNSORTED: SortingState = []

export function useListSorting(key: 'apps' | 'direct' | 'inherited' | 'releases', initial: SortingState = UNSORTED) {
  const { view, update } = useListHistory()
  const sorting = view?.[key] ?? initial
  const onSortingChange = (change: Updater<SortingState>) => update({ [key]: functionalUpdate(change, sorting) })
  return { sorting, onSortingChange }
}
