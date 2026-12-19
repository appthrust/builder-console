// The first URL of a new app made by a scoped AI creation: which app it may be prepared for, and what Platform's read
// models say about it afterwards. Pure; the action itself is features/build/first-url.tsx.
import type { ConsoleApp } from '../app'
import type { AppPublish, AppStack } from '../contracts/app'
import { isOneOf, type BuildDraft } from '../contracts/build'
import type { PublishDomain } from '../contracts/catalog'

/** The branch whose web component the first URL serves. */
export const FIRST_URL_BRANCH = 'production'

/** The created app exactly as Platform reports it: the draft's application, bound to the draft's stack. */
export interface FirstUrlTarget {
  applicationId: string
  stackId: string
  componentId: string
}

/**
 * Only the app this scoped creation made, never one inferred from a name or a Console record: the draft's
 * application and stack, as the stack list and the application view both report them, on the production branch with
 * a web component. A held, improvement or not yet created draft has no target.
 */
export function firstUrlTarget(draft: BuildDraft, platform: ConsoleApp | undefined, stacks: readonly AppStack[]): FirstUrlTarget | undefined {
  const applicationId = draft.createdApplicationId
  const stackId = draft.createdApplicationStackId
  if (!draft.scopedAI || draft.holdReason || draft.kind === 'improvement' || !applicationId || !stackId) return undefined
  const stack = stacks.find((item) => item.id === stackId)
  if (!stack || stack.applicationId !== applicationId || stack.branchId !== FIRST_URL_BRANCH || !stack.webComponentId) return undefined
  if (platform?.id !== applicationId || platform.stackId !== stackId || platform.branchId !== FIRST_URL_BRANCH || platform.webComponentId !== stack.webComponentId) return undefined
  return { applicationId, stackId, componentId: stack.webComponentId }
}

/**
 * - `none`: the application has no publish at all; the first URL may be prepared.
 * - `preparing`: the target's publish exists and is not yet proven to serve with sign-in.
 * - `ready`: the publish inventory says it is served (`serving`), its running access check passed, the Authenticated
 *   policy is applied, and its URL is exactly `https://<applicationId>.<standard domain>/`.
 * - `failed`: Platform reports the publish failed.
 * - `other`: the application is published some other way; nothing is said or offered about it here.
 */
export type FirstUrlState =
  | { kind: 'none' }
  | { kind: 'preparing' }
  | { kind: 'ready'; url: string }
  | { kind: 'failed' }
  | { kind: 'other' }

/**
 * What the project's publish inventory says about the target's URL. The stack's own publish snapshot only counts as
 * an existing publish (no offer); it never proves serving. Without the standard domain nothing is called ready.
 */
export function firstUrlState(target: FirstUrlTarget, publishes: readonly AppPublish[], stack: AppStack | undefined, domain: string | undefined): FirstUrlState {
  const inventory = publishes.filter((publish) => publish.applicationId === target.applicationId)
  const snapshot = stack?.publish?.applicationId === target.applicationId ? stack.publish : undefined
  if (!inventory.length && !snapshot) return { kind: 'none' }
  const own = inventory.find((publish) => publish.branchId === FIRST_URL_BRANCH && publish.componentId === target.componentId)
  // Another publish of the app, or one only the stack snapshot shows: nothing is offered or claimed.
  if (!own || inventory.some((publish) => publish.id !== own.id)) return { kind: 'other' }
  if (isOneOf(own.phase, 'failed')) return { kind: 'failed' }
  // A publish whose observed policy is known and is not sign-in was not made here: it is not described as this URL.
  if (own.access?.mode && !isOneOf(own.access.mode, 'Authenticated')) return { kind: 'other' }
  const url = domain ? `https://${target.applicationId}.${domain}/` : undefined
  const verified = own.serving === true && isOneOf(own.runningAccessCheck?.state, 'passed')
    && isOneOf(own.access?.mode, 'Authenticated') && !own.access?.pending
  return verified && url && isStandardRoot(own.publicUrl, url) ? { kind: 'ready', url } : { kind: 'preparing' }
}

/**
 * The reported URL is the expected origin's root: exactly `expected`, or the same without its trailing `/` (Platform
 * derives it from the publish status, which may omit it). Any other host, port, path, query, fragment or userinfo is not.
 */
function isStandardRoot(reported: string | undefined, expected: string): boolean {
  return reported === expected || reported === expected.slice(0, -1)
}

/**
 * The Project's own standard domain (`<projectId>.<base>`), only while Platform says it can publish. Configured
 * publish-ready seeds share its source and flags, so a candidate is never picked by position: hostnames Platform issued
 * below the Project base (`projectHostname` rows) name its id as `parentDomainId`, and that evidence decides. Without
 * it exactly one candidate must remain; conflicting parents, several candidates or none answer nothing. The identity is
 * settled among every matching seed first, ready or not: a pending Project base never yields to another ready seed.
 */
export function projectStandardDomain(projectId: string, domains: readonly PublishDomain[]): string | undefined {
  const candidates = domains.filter((domain) => isOneOf(domain.source, 'seed') && domain.name.startsWith(`${projectId}.`))
  const parents = new Set(domains.flatMap((domain) => isOneOf(domain.source, 'projectHostname') && domain.parentDomainId ? [domain.parentDomainId] : []))
  if (parents.size > 1) return undefined
  const [parent] = parents
  const chosen = parent === undefined ? candidates : candidates.filter((domain) => domain.id === parent)
  const base = chosen.length === 1 ? chosen[0]! : undefined
  return base?.usableForPublish && base.publishDnsManaged ? base.name : undefined
}
