// A scoped AI creation's first URL (build page, after the first implementation is done): the person who made the app
// may ask Platform for one sign-in URL on the Project's standard domain. Offered only for the app this draft created,
// while it has no publish at all and Platform's authority answer for that app allows it; Platform decides again on the
// request. 202 is acceptance only: the URL is called working once the publish inventory shows it served, its running
// access check passed and the Authenticated policy applied, at exactly `https://<applicationId>.<standard domain>/`.
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ExternalLink } from 'lucide-react'
import type { ReactNode } from 'react'
import { mayHaveApplied } from '../../api/application-iam'
import * as api from '../../api/build'
import { useApplicationOperations } from '../../api/queries/application-operations'
import { useProjectDomains } from '../../api/queries/catalog'
import { keys } from '../../api/queries/shared'
import type { AppView } from '../../model/app'
import { firstUrlState, firstUrlTarget, projectStandardDomain, type FirstUrlTarget } from '../../model/build/first-url'
import type { BuildDraft } from '../../model/contracts/build'
import { ActionError, Button, CopyButton, Notice } from '../../ui'
import { UnconfirmedNotice, useWriteConfirmation } from '../app/notices'
import type { AppViews } from '../app/use-app-views'
import { aiText } from './ai-access'

/**
 * `ready`: the URL is proven working (the page then stops calling the app unpublished); `node`: what to show under
 * the build outcome. Stale or failed reads never offer the action or call the URL working.
 */
export function useFirstUrl({ projectId, draft, lookup, appView, built }: {
  projectId: string
  draft: BuildDraft
  lookup: AppViews
  appView?: AppView
  /** The first implementation is done and no run is active. */
  built: boolean
}): { ready: boolean; node: ReactNode } {
  const queryClient = useQueryClient()
  const readable = built && !lookup.loading && !lookup.failed && !lookup.stale && !appView?.unreadableStack && !appView?.unreadableBuild
  const target = readable ? firstUrlTarget(draft, appView?.platform, lookup.input.stacks) : undefined
  const hints = useApplicationOperations(projectId, target?.applicationId)
  const domains = useProjectDomains(projectId, Boolean(target))
  const domain = domains.data && !domains.isError ? projectStandardDomain(projectId, domains.data.data) : undefined
  const state = target ? firstUrlState(target, lookup.input.publishes, lookup.input.stacks.find((stack) => stack.id === target.stackId), domain) : undefined
  const reread = () => Promise.all([
    queryClient.refetchQueries({ queryKey: keys.publishes(projectId), exact: true }),
    queryClient.refetchQueries({ queryKey: keys.stacks(projectId), exact: true }),
    hints.refetch(),
  ])
  const prepare = useMutation({
    mutationFn: ({ target, domain }: { target: FirstUrlTarget; domain: string }) => api.prepareFirstUrl(projectId, draft.id, target, domain),
    // Accepted or refused, the next decision is made on fresh reads (a refusal may mean the grant was withdrawn).
    onSettled: () => reread(),
  })
  // No answer, a server failure or an unreadable 2xx: the request may have been applied.
  const unconfirmed = prepare.isError && mayHaveApplied(prepare.error)
  const confirmation = useWriteConfirmation([], () => prepare.reset(), reread)
  if (!target || !state) return { ready: false, node: null }
  const words = aiText.firstUrl
  if (state.kind === 'ready') return { ready: true, node: <Notice tone="success" actions={<>
    <a href={state.url} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-8 items-center gap-1 text-sm font-medium text-accent-strong underline underline-offset-2">
      {words.open}<ExternalLink aria-hidden className="size-3.5" />
    </a>
    <CopyButton value={state.url} label={words.copy} iconOnly />
  </>}>
    <span data-testid="first-url" data-state="ready">{words.ready}</span>
    <span className="mt-1 block break-all text-xs">{state.url}</span>
  </Notice> }
  const show = (node: ReactNode) => ({ ready: false, node })
  if (state.kind === 'failed') return show(<Notice tone="warning"><span data-testid="first-url" data-state="failed">{words.failed}</span></Notice>)
  if (state.kind === 'preparing') return show(<Notice><span data-testid="first-url" data-state="preparing">{words.preparing}</span></Notice>)
  // Accepted here, before the inventory shows it (the stack snapshot alone may already).
  if (prepare.isSuccess) return show(<Notice><span data-testid="first-url" data-state="accepted">{words.accepted}</span></Notice>)
  if (state.kind !== 'none') return show(null)
  // Read back first; only then is the same request (same key) offered again.
  if (unconfirmed) return show(<div data-testid="first-url" data-state="unconfirmed"><UnconfirmedNotice confirming={confirmation.confirming} onConfirm={() => void confirmation.confirm()} /></div>)
  const failure = prepare.isError ? <ActionError error={prepare.error} /> : null
  if (hints.operations?.prepareFirstUrl !== true || !domain) return show(failure)
  return show(<div className="space-y-2">
    <Notice actions={<Button tone="primary" size="sm" loading={prepare.isPending} disabled={prepare.isPending} onClick={() => prepare.mutate({ target, domain })}>{words.action}</Button>}>
      <span data-testid="first-url" data-state="offer">{words.offer}</span>
    </Notice>
    {failure}
  </div>)
}
