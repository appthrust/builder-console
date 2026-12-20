// The three private-plan operations side by side: each one's own status, why it is unavailable, and who acts next.
// A permission the caller lacks reads differently from a missing region model or a pending connection approval.
import { CircleCheck, CircleSlash, LoaderCircle } from 'lucide-react'
import { planActor, type PlanAction, type PlanReadiness } from '../../../model/build/private-plan'
import { planText } from './copy'

export function blockerText(action: PlanAction, readiness: PlanReadiness): string | undefined {
  const state = readiness[action]
  if (state.ok) return undefined
  const reasons: Record<string, string> = planText.blockers[action]
  return reasons[state.blocker] ?? planText.blockers[action].unknown
}

export function PlanReadinessList({ readiness, checking, actions = ['save', 'consult', 'implement'], id }: {
  readiness: PlanReadiness
  /** The status is still being read: shown as checking, never as available. */
  checking: boolean
  actions?: readonly PlanAction[]
  id?: string
}) {
  return (
    <section id={id} aria-labelledby={id ? `${id}-title` : undefined} className="rounded-lg border border-stone-200 p-4">
      <h3 id={id ? `${id}-title` : undefined} className="text-sm font-semibold text-stone-900">{planText.readiness.title}</h3>
      <ul className="mt-3 space-y-3">
        {actions.map((action) => {
          const state = readiness[action]
          const reason = blockerText(action, readiness)
          return (
            <li key={action} data-testid={`plan-readiness-${action}`} data-ready={state.ok ? 'true' : 'false'} className="flex items-start gap-2.5 text-sm">
              {checking ? <LoaderCircle aria-hidden className="mt-0.5 size-4 shrink-0 animate-spin text-stone-400" />
                : state.ok ? <CircleCheck aria-hidden className="mt-0.5 size-4 shrink-0 text-emerald-700" />
                : <CircleSlash aria-hidden className="mt-0.5 size-4 shrink-0 text-amber-700" />}
              <span className="min-w-0">
                <span className="font-medium text-stone-900">{planText.actions[action]}</span>
                <span className="text-stone-500">{' — '}</span>
                {checking ? <span className="text-stone-600">{planText.readiness.checking}</span>
                  : state.ok ? <span className="text-stone-600">{planText.readiness.available}</span>
                  : <>
                    <span className="text-stone-800">{reason}</span>
                    <span className="block text-xs text-stone-600">{planText.readiness.next(planText.actors[planActor(state.blocker)])}</span>
                  </>}
              </span>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
