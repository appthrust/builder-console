// A console-v1 session from its plan onward (APT-753, design "計画生成以降は
// Platform に残す"): the conversation stays the Console session's; the plan,
// the creation execution, the implementation and publishing are the Platform
// draft the session points to (`session.draftId`), driven by the same shared
// creation as the legacy engine (use-draft-creation), including its
// name-collision recovery (NameChoice). Nothing here sends a Platform
// conversation turn, asks for a plan by text, or infers the published name.
//
// 「この内容で作る」 is offered only for a current plan (`session.plan`, not stale);
// a stale plan asks for re-planning with the typed plan action; without a plan
// there is nothing to create from. Once the session is created, the typed
// publish name and audience are asked where the legacy flow ran its hidden
// preparation turn (design §12); 公開する waits until they are saved and applied.
// A published app is changed further with 「AIで直す」 (a created session takes
// no more spec turns), as is an app created from an earlier specification.
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { buildDraftOptions } from '../../api/queries/build'
import { buildSessionKeys } from '../../api/queries/build-sessions'
import { isSessionExpiredError, sessionExpiryStore } from '../../api/session-expiry'
import { buildCopy } from '../../model/build/copy'
import { planProposal } from '../../model/build/messages'
import { isBuildPending } from '../../model/build/progress'
import { planReadiness } from '../../model/build/replies'
import { parseSpec } from '../../model/build/spec'
import { deriveStage } from '../../model/build/stage'
import type { BuildFailure, BuildOutcome, BuildStage } from '../../model/build/types'
import type { BuildDraft, BuildExecutionStep } from '../../model/contracts/build'
import type { Group, Me } from '../../model/contracts/console'
import { setArtifactCollapsed } from '../../shell/store'
import { ActionError, Button, Disclosure, Notice } from '../../ui'
import { DatabaseChanges } from '../app/database-changes'
import { ArtifactPane } from './artifact-pane'
import { ConsolePublishSettings, publishReady } from './console-publish-settings'
import { readConsoleCreation, saveConsoleCreation } from './console-session-state'
import type { ConsoleBuildView } from './console-view'
import { AiTurn, FailureReference, PlanRejectionActions } from './conversation-pane'
import { text } from './copy'
import { stageImplementation } from './implement'
import { BuildOutcomeTurn } from './build-outcome'
import { BuildFailureNotice } from './build-failure-notice'
import { shareScopeLabel } from '../../model/access'
import { NameChoice } from './name-choice'
import { ProposalBody } from './proposal'
import { PublishStep } from './publish-step'
import { StageAction } from './session-header'
import { useCreatedAppView } from './use-created-app-view'
import type { ConsoleBuildActions } from './use-console-build-session'
import { draftFailure, useDraftCreation, useDraftCreationEffects, writeDraft, type CreationContext, type CreationTab } from './use-draft-creation'
import { useNameSuggestion } from './use-name-suggestion'
import { ImproveButton } from '../improve/entry'

/** What the plan and creation add to the console-v1 layout. */
export interface ConsoleStages {
  /** The rail's step: 決める while planning/planned, then the draft's own build/publish stage. */
  stage: BuildStage
  released: boolean
  /** The header's stage action once building started (公開する, progress); undefined keeps the plan action. */
  headerAction?: ReactNode
  /** What the implementation run means once building started (stage `outcome`): the header's state word and rail. */
  outcome?: BuildOutcome
  /** The plan's proposal under the conversation, with 「この内容で作る」 or the re-plan action, then the run's outcome. */
  conversationEnd?: ReactNode
  /** What is being built, once the creation started; undefined keeps the specification pane. */
  artifact?: ReactNode
  notices: ReactNode[]
  /** The composer is closed because building started. */
  closed: boolean
}

export function useConsoleDraftStages({ view, actions, draft: observed, me, groups, onOpenArtifact }: {
  view: ConsoleBuildView
  actions: ConsoleBuildActions
  draft: BuildDraft
  me: Me
  groups: Group[]
  onOpenArtifact(): void
}): ConsoleStages {
  const { projectId } = me
  const { session } = view
  const queryClient = useQueryClient()
  // A write's answer reaches the draft cache before React Query notifies the page (see useBuildSession).
  const draft = queryClient.getQueryData<BuildDraft>(buildDraftOptions(projectId, observed.id).queryKey) ?? observed
  const draftRef = useRef(draft)
  draftRef.current = draft
  const [tab, setTab] = useState<CreationTab>(() => readConsoleCreation(draft.id) ?? { groupId: session.groupId, prepareRequested: false, reusePlan: false })
  const tabRef = useRef(tab)
  const [failure, setFailure] = useState<{ failure: BuildFailure; context: CreationContext }>()
  const [busy, setBusy] = useState(false)
  const [now, setNow] = useState(Date.now)
  const [sharing, setSharing] = useState(false)
  // A re-check answered valid: said once, until the user approves or a failure takes its place.
  const [accepted, setAccepted] = useState(false)
  const lock = useRef(false)
  const observedFailures = useRef(new Set<string>())
  const readiness = planReadiness(session)
  const spec = useMemo(() => parseSpec(session.specification.markdown).spec, [session.specification.markdown])

  const creation = useDraftCreation({ projectId, draft, tab, hasPending: false, now })
  const { app, appProgress, generation, execution, implementation, implementing, published } = creation
  const running = [generation, execution].some(isBuildPending)
  const result = deriveStage({ draft, generation, execution, appProgress, implementation: stageImplementation(implementation.state), published, now })

  function patch(next: Partial<CreationTab>) {
    tabRef.current = { ...tabRef.current, ...next }
    setTab(tabRef.current)
    saveConsoleCreation(draft.id, tabRef.current)
  }
  function fail(error: unknown, context: CreationContext, at = new Date().toISOString(), failedStep?: BuildExecutionStep) {
    const preparationExecution = context === 'prepare' ? draftRef.current.creationExecutions.at(-1) : undefined
    const next = draftFailure(error, context, { draftId: draft.id, at, ...(preparationExecution ? { executionId: preparationExecution.id } : {}) }, failedStep)
    // An answer this console cannot read may have happened: read the draft back; only that re-read is offered.
    if (next.kind === 'unconfirmed') void queryClient.invalidateQueries({ queryKey: buildDraftOptions(projectId, draft.id).queryKey })
    setAccepted(false)
    setFailure({ failure: next, context })
  }
  async function perform(context: CreationContext, action: () => Promise<void>) {
    if (lock.current || sessionExpiryStore.state) return
    lock.current = true
    setBusy(true)
    try { await action() } catch (error) { if (!isSessionExpiredError(error)) fail(error, context) } finally { lock.current = false; setBusy(false) }
  }

  const effects = useDraftCreationEffects(creation, {
    projectId, groupId: session.groupId, draft, draftRef, tab, currentTab: () => tabRef.current, patch,
    receive: (next) => writeDraft(queryClient, projectId, draftRef, next), perform, fail, clearFailure: () => setFailure(undefined),
    busy, lock, failure: failure?.failure, running, unsupported: Boolean(result.unsupported) || view.unsupported,
    // Never from a plan that is missing or stale, and never while the conversation has a turn open.
    holdPreparation: readiness.kind !== 'current' || Boolean(session.activeTurnId), planOutgrown: readiness.kind !== 'current', observedFailures,
    displayName: draft.publishPreferences?.name ?? spec.name ?? draft.title, description: spec.oneLine ?? '',
    planAccepted: () => setAccepted(true),
  })

  useEffect(() => {
    // The implementation's 経過 (stage `outcome`) needs the clock too; nothing is sent on a tick by itself.
    if (!running && !tab.prepareRequested && !appProgress && !implementing) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [running, tab.prepareRequested, Boolean(appProgress), implementing])

  // The server moves the session to `created` once the draft has an execution: read the session again.
  useEffect(() => {
    if (execution) void queryClient.invalidateQueries({ queryKey: buildSessionKeys.session(session.id), exact: true })
  }, [execution?.id])

  const { appView, creationAccess, released, url, shareText } = useCreatedAppView({ projectId, draft, app, groups, initialReleaseId: tab.initialReleaseId, tasks: implementation.state.tasks })
  const appReadOnly = Boolean(appView?.unreadableStack || appView?.unreadableBuild)
  const started = Boolean(execution || draft.createdApplicationStackId || draft.createdApplicationId)
  const created = session.lifecycle.kind === 'known' && session.lifecycle.value === 'created'
  const proposal = planProposal(creation.proposalDraft, undefined, creation.destination)
  const preparing = tab.prepareRequested && !execution
  const canCreate = readiness.kind === 'current' && !started && !creation.defaultPending && !busy && !view.write && !session.activeTurnId && !view.unsupported
  // A stop at the repository destination (it moved, or is not set) made nothing. After a move the proposal shows the
  // current destination and its own 「この内容で作る」 is the approval (it clears the notice); with no destination the
  // proposal says only a Project administrator can set it, and nothing is approved. Only a destination on screen can be
  // approved (the approval binds its revision): while it is read, or after its read failed (read it again here), nothing is.
  const destinationStop = failure?.failure.kind === 'destination' && failure.failure.destination !== 'mismatch' && !execution ? failure.failure.destination : undefined
  // A plan Platform's validation rejected is never approved again. 「計画を作り直す」 asks for a new plan (typed
  // `request_plan`; the new plan clears the rejection by itself); where the cause may lie outside the plan, 「もう一度確かめる」
  // validates the same plan once more. While the plan is the rejected one, a creation failure (not an unreadable answer,
  // a name choice or a destination stop) carries these actions, so a failed check never offers the approval back
  // through a retry; with no failure shown they are on the proposal.
  const rejectionShown = failure !== undefined && creation.planRejected && !destinationStop && failure.failure.kind !== 'unconfirmed' && failure.failure.kind !== 'name-taken'
  const rejection = (size?: 'sm') => <PlanRejectionActions size={size}
    recheck={creation.planRecheck ? { disabled: !canCreate, onClick: effects.recheck } : undefined}
    replan={{ disabled: !view.canRequestPlan, onClick: () => { if (actions.requestPlan()) setFailure(undefined) } }} />
  const approve = <Button tone="primary" loading={preparing} disabled={!canCreate || preparing || typeof proposal?.newRepository === 'string'} onClick={() => { setAccepted(false); effects.prepare() }}>{buildCopy.primary.prepare}</Button>
  const proposalAction = started ? undefined
    : creation.planRejected ? (rejectionShown ? undefined : rejection())
      : readiness.kind === 'current' ? (proposal?.newRepository === 'failed' ? <><Button onClick={creation.retryDestination}>{buildCopy.proposal.destinationRetry}</Button>{approve}</> : approve)
      : readiness.kind === 'stale' ? <div className="space-y-2" data-testid="console-plan-stale">
        <p className="text-xs leading-relaxed text-busy-ink">{text.console.plan.stale}</p>
        <Button tone="primary" disabled={!view.canRequestPlan} onClick={() => actions.requestPlan()}>{text.console.plan.replan}</Button>
      </div> : undefined

  // The typed publish preferences are the server's once saved; the publish step starts from the draft they were written to.
  // Asked once the creation has finished (the legacy flow wrote them then too): the Platform draft takes them only then.
  // While the publish step is open it carries the same name and audience (started from these), so they are not shown twice.
  const askPublish = !appReadOnly && created && Boolean(draft.createdApplicationStackId) && !running && !published && !sharing
  const publishSaved = publishReady(view.publish)
  useEffect(() => {
    if (publishSaved) void queryClient.invalidateQueries({ queryKey: buildDraftOptions(projectId, draft.id).queryKey, exact: true })
  }, [publishSaved, view.publish?.desired.name, view.publish?.desired.shareScope])
  const primary = result.primary.action === 'publish' ? { ...result.primary, enabled: result.primary.enabled && publishSaved && !busy && !sharing && !appReadOnly } : { action: 'none' as const, label: '', enabled: false }

  // 「AIで直す」 needs the created stack and a finished first build (公開する is offered); a published app gets it in the header.
  const improveName = app?.displayName ?? draft.publishPreferences?.name ?? spec.name ?? draft.title
  const continuing = result.primary.action === 'continue'
  // The Platform decides the scoped route for the stack; maintaining the listing only adds the legacy route.
  const improvable = !!app && app.stackId === draft.createdApplicationStackId && !!app.stackId && ((result.primary.action === 'publish' && result.primary.enabled) || continuing || published)
  const improve = improvable ? <ImproveButton app={{ displayName: improveName }} stackId={draft.createdApplicationStackId!} projectId={projectId} legacy={app?.permissions.maintain} /> : undefined
  const earlierSpec = created && session.plan?.stale === true

  // A URL or repository name another app holds: the shared recovery renames and prepares again (legacy NameChoice).
  const suggestion = useNameSuggestion(draft, failure?.failure, groups.find((group) => group.id === session.groupId)?.path)
  const shown = failure?.failure.reasonCode === 'PublishURLConflict' ? { ...failure.failure, suggestedName: suggestion } : failure?.failure
  const preparationBlocked = failure?.context === 'prepare' && draft.creationPlanUnreadable
  const retry = preparationBlocked ? undefined : failure && shown?.kind === 'name-taken'
    // The checked suggestion arrives after the failure: start over with it offered instead of an open field.
    ? <NameChoice key={shown.suggestedName ?? ''} suggestion={shown.suggestedName} onUse={(name) => effects.rename(name, failure.failure, () => setFailure(undefined))} />
    : destinationStop === 'changed' ? undefined
      : rejectionShown ? rejection('sm')
      : failure && destinationStop
        // Retry once an administrator has set it: a fresh approval that reads the destination again, never a cleanup.
        ? <Button size="sm" onClick={() => { effects.resetBinding(); effects.prepare() }}>{text.conversation.retry}</Button>
        : failure && failure.failure.kind !== 'policy'
          ? <Button size="sm" onClick={() => {
            const { context, failure: reported } = failure
            setFailure(undefined)
            effects.resetBinding()
            if (reported.kind === 'unconfirmed') void queryClient.invalidateQueries({ queryKey: buildDraftOptions(projectId, draft.id).queryKey })
            else if (context !== 'plan') effects.retry(context)
          }}>{failure.failure.kind === 'unconfirmed' ? buildCopy.failure.confirm : text.conversation.retry}</Button> : undefined

  // What the run means, under the conversation: 公開する is offered there too once the app is built (APT-1124).
  const publishScope = publishSaved ? view.publish?.desired.shareScope : undefined
  // A running app's recorded build failure is read where 公開する is pressed and in the publish step (APT-1136).
  const behind = appView?.latestBuildFailed ? <BuildFailureNotice failure={undefined} projectId={projectId} stackId={draft.createdApplicationStackId} title={improveName} canEdit={false} behind={{ runUrl: creation.sourceRepository?.build?.runUrl }} /> : null
  // After an unreadable answer only the panel's re-read is offered (ImplementPanel), never another retry.
  const retryable = !appReadOnly && !implementation.state.failure
  const outcomeTurn = started && result.outcome ? <BuildOutcomeTurn outcome={result.outcome} notice={behind}
    audience={publishScope ? shareScopeLabel(publishScope, groups.find((group) => group.id === session.groupId)?.name) : undefined}
    // 公開する waits for the saved audience here: the line points at the settings card first.
    hint={publishSaved ? undefined : text.outcome.publishAfterSettings}
    publish={{ label: buildCopy.primary.publish, enabled: primary.enabled, onClick: () => { setSharing(true); onOpenArtifact() } }}
    retry={retryable ? { pending: Boolean(implementation.state.retryPending), onClick: implementation.retry } : undefined} /> : null
  const planEnd = draft.creationPlanUnreadable
    ? <><AiTurn><Notice tone="warning" title={buildCopy.unreadablePlan.title} actions={!started ? <PlanRejectionActions replan={{ disabled: !view.canRequestPlan || running, onClick: () => actions.requestPlan() }} /> : undefined}>{buildCopy.unreadablePlan.detail}</Notice></AiTurn>{askPublish ? <AiTurn><ConsolePublishSettings view={view} actions={actions} disabled={view.unsupported} /></AiTurn> : null}</>
    : (readiness.kind !== 'none' && proposal) || askPublish ? <>
      {readiness.kind !== 'none' && proposal ? <AiTurn><ProposalBody proposal={{ ...proposal, stale: false }} action={proposalAction} /></AiTurn> : null}
      {askPublish ? <AiTurn><ConsolePublishSettings view={view} actions={actions} disabled={view.unsupported} /></AiTurn> : null}
    </> : null

  return {
    stage: started ? result.stage : 'decide',
    released,
    ...(started ? { headerAction: continuing && improve ? improve : <StageAction stage={result.stage} primary={primary} progress={result.progress} onPrimary={() => { setSharing(true); onOpenArtifact() }} /> } : {}),
    ...(started && result.outcome ? { outcome: result.outcome } : {}),
    ...(planEnd || outcomeTurn ? { conversationEnd: <>{planEnd}{outcomeTurn}</> } : {}),
    ...(started ? {
      // The failure is one page notice with its retry; the pane does not repeat it (a failed preparation's card says the same).
      // A reply here never starts a change run of the stopped tasks (only useBuildSession sends those).
      artifact: <ArtifactPane draft={draft} spec={spec} proposal={proposal} stage={result.stage} progress={failure?.context === 'prepare' ? undefined : result.progress} implementation={implementation.state} changeByReply={false}
        url={url} shareText={shareText} previewDatabaseReset={implementation.previewDatabaseReset} onOpenPreview={onOpenArtifact} onRetry={implementation.retry} onSkipTask={implementation.skipTask} onConfirm={implementation.confirm}
        onCollapse={() => setArtifactCollapsed(true)}
        databaseChanges={<DatabaseChanges projectId={projectId} databaseId={!appReadOnly && app?.permissions.data ? appView?.stack?.databaseComponentId : undefined} />}
        shareStep={sharing && app && !appReadOnly ? <>{behind}<PublishStep app={app} publishId={appView?.platform?.publish?.id} publishPreferences={draft.publishPreferences} onPublished={() => { void effects.markPublished(); setSharing(false) }} onCancel={() => setSharing(false)} /></> : undefined} />,
    } : {}),
    notices: [
      earlierSpec ? <Notice key="earlier-spec" tone="warning" title={text.console.createdFromEarlier.title} actions={continuing ? undefined : improve}>
        {improvable ? text.console.createdFromEarlier.reason : text.console.createdFromEarlier.waiting}
      </Notice> : null,
      failure && shown ? <Notice key="creation-failure" tone={shown.kind === 'unconfirmed' || shown.kind === 'plan' || destinationStop ? 'warning' : 'error'} title={shown.title} actions={retry}>
        {shown.reason}
        {preparationBlocked ? <p className="mt-2">{buildCopy.unreadablePlan.detail}</p> : null}
        {shown.reference ? <FailureReference reference={shown.reference} /> : null}
        {/* Platform's own words stay folded, as under the legacy pane's 「詳しい人向け」. */}
        {shown.raw ? <div className="mt-3"><Disclosure title={text.artifact.advanced}><pre className="whitespace-pre-wrap break-words text-xs">{shown.raw}</pre></Disclosure></div> : null}
      </Notice> : null,
      accepted && !failure && !started && !creation.planRejected ? <Notice key="plan-accepted" tone="info" title={buildCopy.failure.plan.accepted.title}>{buildCopy.failure.plan.accepted.detail}</Notice> : null,
      creationAccess.error ? <ActionError key="creation-access" error={creationAccess.error} /> : null,
      effects.waitingForPublish || creationAccess.waitingForPublish ? <p key="waiting-publish" role="status" className="text-xs text-stone-500">{text.page.waitingForPublish}</p> : null,
    ].filter(Boolean),
    closed: started || Boolean(draft.creationPlanUnreadable),
  }
}
