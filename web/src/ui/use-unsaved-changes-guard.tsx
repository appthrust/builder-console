import { useBlocker } from '@tanstack/react-router'
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode, type RefObject } from 'react'
import { copy } from '../copy'
import { ConfirmDialog } from './overlay'

/** A tab or disclosure may need to reveal the editor before the dialog restores focus. */
export const RevealOnStay = createContext<(() => void) | undefined>(undefined)
type Guard = { message: string; returnFocusRef?: RefObject<HTMLElement | null>; reveal?: () => void }
type RegisterGuard = (guard: Guard) => () => void
const GuardContext = createContext<RegisterGuard | null>(null)

// Preview is a raw URL parameter, not part of every route's typed search.
function isUserPreview(search: object) {
  return 'as' in search && search.as === 'user'
}

/** One blocker per page tree: multiple dirty settings sections produce one prompt, not one each. */
export function UnsavedChangesProvider({ children }: { children: ReactNode }) {
  const [messages, setMessages] = useState<Map<symbol, Guard>>(() => new Map())
  const active = messages.values().next().value
  const register = useCallback<RegisterGuard>((guard) => {
    const id = Symbol()
    setMessages((current) => new Map(current).set(id, guard))
    return () => setMessages((current) => {
      const next = new Map(current)
      next.delete(id)
      return next
    })
  }, [])
  const blocker = useBlocker({
    // On /mine the selected stack and tool identify the form, not just the path.
    shouldBlockFn: ({ current, next, action }) => messages.size > 0 && (current.pathname !== next.pathname ||
      // Browser history can replace a sheet without invoking its close dialog.
      // The sheet's own confirmed close uses REPLACE and must not prompt twice.
      ((action === 'BACK' || action === 'FORWARD' || action === 'GO') &&
        (current.routeId === '/$' || current.routeId === '/mine') &&
        (next.routeId === '/$' || next.routeId === '/mine') &&
        (current.search.table !== next.search.table || current.search.row !== next.search.row)) ||
      // Entering or leaving the user preview replaces the form at the same path.
      isUserPreview(current.search) !== isUserPreview(next.search) ||
      (current.routeId === '/mine' && next.routeId === '/mine' &&
        (current.search.stack !== next.search.stack || current.search.tool !== next.search.tool))),
    withResolver: true,
    // TanStack owns the native beforeunload listener; browsers supply their own prompt wording.
    enableBeforeUnload: messages.size > 0,
    disabled: messages.size === 0,
  })
  return (
    <GuardContext.Provider value={register}>
      {children}
      <ConfirmDialog
        open={blocker.status === 'blocked'}
        onOpenChange={(open) => {
          if (open) return
          active?.reveal?.()
          blocker.reset?.()
        }}
        title={copy.unsavedChanges.title}
        body={blocker.status === 'blocked' && messages.size > 1 ? (
          <ul className="list-disc space-y-2 pl-5">
            {Array.from(new Set(Array.from(messages.values(), (guard) => guard.message)), (message) => (
              <li key={message}>{message}</li>
            ))}
          </ul>
        ) : active?.message}
        returnFocusRef={active?.returnFocusRef}
        confirmLabel={copy.unsavedChanges.leave}
        cancelLabel={copy.unsavedChanges.stay}
        onConfirm={() => blocker.proceed?.()}
      />
    </GuardContext.Provider>
  )
}

/** Register unsaved work until the form saves or unmounts. Same-page search/hash changes remain usable. */
export function useUnsavedChangesGuard(dirty: boolean, message: string, returnFocusRef?: Guard['returnFocusRef']): void {
  const register = useContext(GuardContext)
  const reveal = useContext(RevealOnStay)
  if (!register) throw new Error('useUnsavedChangesGuard requires UnsavedChangesProvider')
  useEffect(() => {
    if (dirty) return register({ message, returnFocusRef, reveal })
  }, [dirty, message, register, returnFocusRef, reveal])
}
