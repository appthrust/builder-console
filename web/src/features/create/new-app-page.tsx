// The template / existing-work / image wizard. AI creation has its own build session.
import { useStore } from '@tanstack/react-form'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate, useSearch } from '@tanstack/react-router'
import { useCreateStore, useSelector } from '@tanstack/react-store'
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { buildGroupTree, flattenGroupTree, type BusinessApp } from '../../model/contracts/console'
import type { ShareChoice } from '../../model/contracts/catalog'
import { createApi } from '../../api/create'
import { lifecycleApi } from '../../api/lifecycle'
import { useAdoptionValidation, useCreateCatalog, useCreateConnections, useCreationTools, useRepositoryDestination, useSourceRepositories } from '../../api/queries/catalog'
import { copy } from '../../copy'
import { aiPolicyExplanation } from '../../copy/ai-policy'
import {
  appUrl,
  buildExistingSourceRepositoryRequest,
  destinationImage,
  destinationRepository,
  isValidAppName,
  isValidImageReference,
  missingPrerequisites,
  pickCreateEnvironment,
  resolveCreateCatalog,
  publishDomainPending,
  templateUsableFor,
  type CreateEntry,
} from '../../model/create'
import { shareSentence } from '../../model/share'
import { paths } from '../../routes/paths'
import { useShell } from '../../shell/use-shell'
import { Button, Card, CardBody, focusHeading, LinkButton, LoadFailed, Notice, PageHeader, Stepper, useDocumentTitle, useUnsavedChangesGuard } from '../../ui'
import { checkNameAvailability, suggestFreeUrlName, type AvailabilityRequest, type NameAvailability } from './availability'
import { text } from './copy'
import { commitTagDraft, effectiveShareGroupIds, intentOverflow, ownerChoiceAllowed, repositoryDisplayName, shareGroupsError, stepFields, syncUrlName, useCreateForm, type CreateValues } from './form'
import { CandidateNotice, CreatingPanel, DraftUnknownNotice, FailureNotice, FieldFailureNotice, LaunchCancelledNotice, LifecycleNotice, StaleCatalogNotice, StorageNotice, UnconfirmedCreateNotice, UnsettledCreateNotice } from './run-status'
import { cancelLaunch, choosableDrafts, chooseDraft, finishCancelled, LAUNCH_PAUSE_MS, launchOf, readLaunch, submitLaunch } from './launch'
import { beginBuild, resolveBuildGroup } from '../build/entry'
import { capabilitiesOptions } from '../../api/queries/build'
import { aiText } from '../build/ai-access'
import { text as buildText } from '../build/copy'
import { newSessionEngine } from '../build/new-session-engine'
import { BuildStartFailure } from '../build/start-failure'
import { liveReadiness } from '../../model/build/private-plan'
import { planText } from '../build/private-plan/copy'
import { savePrivatePlan } from '../build/private-plan/save'
import { forgetOtherSubjects, planWriteOutcome } from '../build/private-plan/storage'
import { isSessionExpiredError } from '../../api/session-expiry'
import { consoleConfigQuery } from '../../api/queries/console'
import { clearCreateSession, createSteps, readCreateSession, readGroupSession, restoreCreateDraft, saveCreateSession, type Step } from './persistence'
import { businessTemplateById, joinBusinessTemplates, type BusinessTemplate } from './templates'
import { ConfirmStep, type AdoptionImage, type KeptSourceState } from './steps/confirm-step'
import { DetailsStep, type TakenUrlName } from './steps/details-step'
import { ShareStep } from './steps/share-step'
import { StartStep, type EntryBlocks } from './steps/start-step'
import {
  abandonUnsettled,
  acceptCandidate,
  confirmCreate,
  CreateFailed,
  keptElsewhere,
  keptSource,
  reconsiderCandidate,
  rejectCandidate,
  rejectedCandidate,
  sourceOrigin,
  submitCreate,
  usesLifecycle,
  type CreatePath,
  type CreateProgress,
  type SourceBinding,
  type SubmitPhase,
} from './submit'

/** The pause between continuations while Platform prepares a launch. */
function pauseLaunch(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, LAUNCH_PAUSE_MS)
  return promise
}
/**
 * What this wizard's attempt made, for the name check. A launch's are its operation's (named by its id, never found
 * by name): its stack, and its repository, made for the name it was planned with.
 */
function ownResources(progress: CreateProgress): Pick<CreateProgress, 'draft' | 'stackId' | 'sourceRepositoryOrigin'> {
  const launch = launchOf(progress)
  if (!launch?.operationId) return progress
  return {
    draft: progress.draft,
    stackId: progress.stackId ?? launch.stackId,
    sourceRepositoryOrigin: progress.sourceRepositoryOrigin ?? (launch.sourceRepositoryId ? { appName: launch.appName, kind: 'template' } : undefined),
  }
}

/**
 * A cancel confirmed by Platform removes the draft the wizard was resumed from, so the wizard reopens without it; the
 * reopened wizard still says the creation was cancelled.
 */
let cancelledBeforeReopen = false

interface RunState {
  step: Step
  /** Set while an attempt runs. */
  phase?: SubmitPhase
  failure?: CreateFailed
  /** What earlier attempts made; a retry resumes from it. */
  resume: CreateProgress
  /** Step 1: a check of the URL name is running (blur or 次へ). */
  checkingName?: boolean
  /** Only this visit can carry the completed details check into sharing and confirmation. */
  checkedNameKey?: string
  /** Step 1: 次へ waits for validation and that check. */
  advancing?: boolean
  /** The URL name found taken, with a free variant once known. */
  nameTaken?: TakenUrlName
}

type CreateSearch = { group?: string; resume?: string; template?: string; intent?: string; step?: (typeof createSteps)[number] }


export function NewAppPage({ defaultGroupPath }: { defaultGroupPath?: string }) {
  const search: CreateSearch = useSearch({ from: '/new' })
  const draft = useQuery({
    // The wizard's own read of the draft it resumes (not the app page's cache).
    queryKey: ['create', 'resume', search.resume],
    queryFn: () => createApi.app(search.resume!),
    enabled: Boolean(search.resume),
  })
  if (search.resume && draft.isPending) return <Notice>{text.loadingDraft}</Notice>
  if (search.resume && draft.isError) return <LoadFailed onRetry={() => void draft.refetch()} error={draft.error} />
  return <CreateWizard key={JSON.stringify([search.resume, search.template, search.intent, defaultGroupPath])} defaultGroupPath={defaultGroupPath} search={search} draft={search.resume ? draft.data : undefined} />
}

function CreateWizard({ defaultGroupPath, search, draft }: { defaultGroupPath?: string; search: CreateSearch; draft?: BusinessApp }) {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const { me, groups: groupRows, currentGroup } = useShell()
  const projectId = me.projectId
  const ai = useQuery({ ...capabilitiesOptions(projectId), enabled: me.canCreateApps })
  const scopedCreation = ai.isSuccess && ai.data.canCreate && !ai.data.canProposeLegacy
  const aiAccess = ai.isError ? aiText.checkFailed : !ai.isSuccess ? copy.common.loading
    : ai.data.canCreate || ai.data.canProposeLegacy ? undefined
    : ai.data.creationBlocker === 'permission' ? aiText.cannotCreate
    : aiText[ai.data.creationBlocker ?? 'unavailable']
  const { templates, definitions } = useCreateCatalog(projectId)
  const connections = useCreateConnections(projectId)
  const tools = useCreationTools(projectId)
  const destinationRead = useRepositoryDestination(projectId)

  const flatGroups = useMemo(() => flattenGroupTree(buildGroupTree(groupRows)), [groupRows])
  // A new app goes only into a group the caller belongs to (directly or through an ancestor). The choices keep the
  // directory tree's order and nesting, indented from the caller's membership roots.
  const memberGroups = useMemo(() => {
    const effective = new Set(me.effectiveGroupIds)
    return flattenGroupTree(buildGroupTree(groupRows.filter((group) => effective.has(group.id))))
  }, [groupRows, me.effectiveGroupIds])
  const memberGroupIds = useMemo(() => new Set(memberGroups.map((group) => group.id)), [memberGroups])
  const isMemberGroup = (groupId: string) => memberGroupIds.has(groupId)
  const ownerContext = { requireDepartment: me.requireDepartment, memberGroupIds }
  const requestedGroupId = groupRows.find((group) => group.path === defaultGroupPath)?.id
  const aiGroupId = requestedGroupId && isMemberGroup(requestedGroupId)
    ? requestedGroupId
    : resolveBuildGroup(me, groupRows, currentGroup)
  const defaultGroupId = aiGroupId ?? memberGroups[0]?.id ?? ''
  // Without a membership, a Project that requires a group allows nothing from any entry: the same guidance as the AI
  // build page, before anything is sent. Where a group is optional only a ひな形 goes on, as 自分だけ (`ownerChoiceAllowed`).
  const noMembership = memberGroups.length === 0
  const groupBlock = noMembership && me.requireDepartment ? buildText.page.noGroup.body : undefined
  const personalOnly = noMembership && !me.requireDepartment ? text.personal.templateOnly : undefined
  const [wizardGroup] = useState(() => search.resume ? null : requestedGroupId)
  const [saved] = useState(() => {
    const stored = wizardGroup ? readGroupSession(wizardGroup) : readCreateSession(search.resume)
    const restored = draft ? restoreCreateDraft(draft, stored) : stored
    if (!restored || ownerChoiceAllowed(restored.values.groupId, restored.values.entry, ownerContext)) return restored
    // An app this attempt already made stays where it is (in its group, or in none): going on never moves it
    // (`keptGroup` below holds the attempt when that group is no longer the caller's). Only a form with nothing made
    // yet takes the default membership.
    const made = restored.progress.draft
    return { ...restored, values: { ...restored.values, groupId: made ? made.group?.id ?? '' : defaultGroupId } }
  })
  const form = useCreateForm(defaultGroupId, saved?.values)
  // Follow membership updates until the user picks a group.
  useEffect(() => {
    if (!saved && !form.getFieldMeta('groupId')?.isDirty) form.setFieldValue('groupId', defaultGroupId, { dontUpdateMeta: true })
  }, [form, defaultGroupId, saved])
  const values: CreateValues = useStore(form.store, (state) => state.values)
  // 自分だけ starts private with no audience (also a restored answer): sharing it is a later choice in its settings.
  useEffect(() => {
    if (!values.groupId && values.scope !== 'private') form.setFieldValue('scope', 'private')
  }, [form, values.groupId, values.scope])

  const initialStep = createSteps.indexOf(search.step ?? saved?.step ?? 'start') as Step
  const run = useCreateStore<RunState>({ step: initialStep, resume: saved?.progress ?? {} })
  const { step, phase, failure, checkingName, checkedNameKey, advancing, nameTaken, resume } = useSelector(run)
  // An app this attempt already made, in a group the caller no longer belongs to: the creation is not continued here,
  // and never moved to another group as part of it (moving an app is its settings' own action).
  const keptGroup = resume.draft?.group && !isMemberGroup(resume.draft.group.id) ? resume.draft.group : undefined
  const entryBlock = groupBlock ?? (keptGroup ? text.keptGroup.body(keptGroup.name) : undefined)
  // 自分だけ: a ひな形 where the Project allows it, never for an app this attempt already made in a group (a group is
  // never taken away here). A named group is always one the caller belongs to, also from a `?group=` deep link.
  const personalAllowed = ownerChoiceAllowed('', values.entry, ownerContext) && !resume.draft?.group
  const ownerAllowed = values.groupId ? isMemberGroup(values.groupId) : personalAllowed
  const [startingBuild, setStartingBuild] = useState(false)
  // The lifecycle launch kept for this attempt (or recorded on its draft): read on open, cancelled on request.
  const launch = launchOf(resume)
  const [launchRead, setLaunchRead] = useState<'reading' | 'failed'>()
  const [cancellingLaunch, setCancellingLaunch] = useState(false)
  const [launchCancelled, setLaunchCancelled] = useState(() => cancelledBeforeReopen)
  useEffect(() => { cancelledBeforeReopen = false }, [])
  const [buildError, setBuildError] = useState<{ error: unknown; intent: string; groupId: string; template?: BusinessTemplate }>()
  const [completed, setCompleted] = useState(false)
  const completedRef = useRef(false)
  const [savingPlan, setSavingPlan] = useState(false)
  const [planFailure, setPlanFailure] = useState<{ tone: 'warning' | 'error'; text: string }>()
  const [showDetailsErrors, setShowDetailsErrors] = useState(false)
  /** Saves the wizard (false: the browser could not store it); a lifecycle launch sends nothing unless it is saved. */
  const persist = (): boolean => {
    if (completedRef.current) return true
    const current = run.state
    const fields = form.state.values
    const invalidDetails = (['displayName', 'repository', 'urlName'] as const).filter(key => {
      const invalid = key === 'displayName' ? !fields.displayName.trim()
        : key === 'repository' ? fields.entry === 'existing' && !fields.repository : !isValidAppName(fields.urlName)
      return invalid && (showDetailsErrors || saved?.invalidDetails?.includes(key) || form.getFieldMeta(key)?.errors.length)
    })
    return saveCreateSession({
      invalidDetails: invalidDetails.length ? invalidDetails : undefined,
      version: 1, values: form.state.values, step: createSteps[current.step],
      seed: { template: search.template, intent: search.intent },
      progress: current.resume, phase: current.phase,
      failure: current.failure ? { message: current.failure.message } : undefined,
    }, undefined, wizardGroup)
  }
  const patch = (next: Partial<RunState>) => {
    run.setState((current) => ({ ...current, ...next }))
    persist()
    if (next.step !== undefined) void navigate({ to: '/new', search: { ...search, step: createSteps[next.step] } })
  }
  useEffect(() => {
    const next = createSteps.indexOf(search.step ?? saved?.step ?? 'start') as Step
    run.setState((current) => ({ ...current, step: next, advancing: false }))
    // A field failure already holds focus on its own notice.
    if (!run.state.failure?.field) focusHeading('create-step-title')
  }, [search.step, saved, run])
  useEffect(() => { persist() }, [values, step])
  // A launch reopened here (a reload, another device): its state is read, never advanced; going on is the user's choice.
  useEffect(() => {
    const opened = launchOf(run.state.resume)
    if (!opened?.operationId) return
    setLaunchRead('reading')
    readLaunch(projectId, run.state.resume, lifecycleApi)
      .then((read) => {
        // An attempt the user started meanwhile owns the progress.
        if (run.state.phase) return
        patch({ resume: read })
        setLaunchRead(undefined)
      })
      .catch(() => setLaunchRead('failed'))
  }, [])
  useEffect(() => {
    if (!search.step) void navigate({ to: '/new', search: { ...search, step: createSteps[initialStep] }, replace: true })
  }, [])
  useDocumentTitle(text.pageTitle(Math.min(step + 1, 4)))
  useUnsavedChangesGuard(step > 0 && !completed, text.unsavedChanges)

  const formRef = useRef<HTMLFormElement>(null)
  // The running Step 1 name check (checkName).
  const nameCheck = useRef<{ key: string; controller: AbortController; result: Promise<NameAvailability | undefined> }>(undefined)
  useEffect(() => {
    // Cancel only the local name lookup; server-side creation keeps its own progress.
    return () => {
      nameCheck.current?.controller.abort()
    }
  }, [])

  const ownerGroup = groupRows.find((group) => group.id === values.groupId)
  const extraPersonIds = draft?.share.extraPersonIds ?? saved?.progress.draft?.share.extraPersonIds ?? []
  // 自分だけ is created private with no audience, whatever an earlier answer on this form said.
  const share: ShareChoice = values.groupId
    ? { scope: values.scope, groupIds: values.scope === 'group' ? effectiveShareGroupIds(values) : [], extraPersonIds }
    : { scope: 'private', groupIds: [], extraPersonIds: resume.draft ? extraPersonIds : [] }
  const groupError = share.scope === 'group' ? shareGroupsError(values) : undefined
  const shareText = groupError ?? shareSentence(share, groupRows, ownerGroup ? { id: ownerGroup.id, path: ownerGroup.path, name: ownerGroup.name } : undefined)

  const templateRows = templates.data?.data ?? []
  const definitionRows = definitions.data?.data ?? []
  const selectedTemplate = templateRows.find((template) => template.id === values.templateId)
  const environment = connections.data
    ? pickCreateEnvironment(connections.data.sources, connections.data.registries, connections.data.domains)
    : {}
  // Where a new repository goes is Platform's resolution; the one shown is the one a create binds.
  const destination = destinationRead.data
  const resolvedDestination = destination?.kind === 'resolved' ? destination : undefined
  // Blocked and unknown states read the same: only a Project administrator can set the destination.
  const destinationNotice = destination && !resolvedDestination ? text.destination.blocked : undefined
  const domain = environment.domain
  const templateCatalog = resolveCreateCatalog(templateRows, definitionRows, 'github-template', values.entry === 'template' ? values.templateId : undefined)
  const defaultCatalog = resolveCreateCatalog(templateRows, definitionRows, 'github-template')
  const imageCatalog = resolveCreateCatalog(templateRows, definitionRows, 'sample-image')
  // Admins can set up what is missing themselves; everyone else asks an admin.
  const domainPending = publishDomainPending(connections.data?.domains ?? [])
  const missingSetupFor = (entry: CreateEntry) =>
    missingPrerequisites(environment, entry).filter((item) => item !== 'domain' || !domainPending)
  const missingFor = (entry: CreateEntry) => {
    const missing = missingSetupFor(entry)
    if (missing.length === 0) return domainPending ? text.domainPending : undefined
    return me.isConsoleAdmin
      ? text.missingAdmin(missing.map((item) => copy.create.prerequisite[item]).join(text.prerequisiteSeparator))
      : copy.create.missing(missing)
  }
  const imageMissing = missingFor('image')
  const blocked: EntryBlocks = {
    existing: entryBlock ?? personalOnly ?? missingFor('existing') ?? (defaultCatalog ? undefined : copy.create.start.existingUnavailable),
    template: entryBlock ?? missingFor('template') ?? destinationNotice ?? (defaultCatalog ? undefined : copy.create.start.templateUnavailable),
    ai: aiPolicyExplanation(tools.data?.codexUnavailableReason, tools.data?.codexPolicy) ?? (!aiGroupId ? buildText.page.noGroup.body : entryBlock ?? (scopedCreation ? undefined : missingFor('ai')) ?? destinationNotice ?? aiAccess ?? (tools.data?.codexAvailable ? undefined : copy.create.start.aiUnavailable)),
    image: entryBlock ?? personalOnly ?? (imageMissing
      ? `${copy.create.advanced.unavailable}${imageMissing}`
      : imageCatalog
        ? undefined
        : copy.create.advanced.unavailable),
  }
  const setupLink =
    me.isConsoleAdmin && (['existing', 'template', 'ai', 'image'] as const).some((entry) => missingSetupFor(entry).length > 0)
  const catalogLoading = connections.isPending || templates.isPending || definitions.isPending || tools.isPending || destinationRead.isPending
  // The catalog is the evidence that creating is allowed. A first read that failed is this panel's failure; a
  // re-read that failed keeps what was shown, says so, and holds every create entry until a read succeeds. Going on
  // from an earlier attempt's source is held only by the reads it needs (`continueQueries`), never the destination's.
  const catalogQueries = [templates, definitions, connections, destinationRead]
  const catalogFailed = catalogQueries.some((query) => query.data === undefined && query.isError)
  const catalogStale = !catalogFailed && catalogQueries.some((query) => query.data !== undefined && query.isError)
  const catalogReadAt = Math.min(...catalogQueries.map((query) => query.dataUpdatedAt))
  const retryCatalog = () => {
    void templates.refetch()
    void definitions.refetch()
    void connections.refetch()
    void destinationRead.refetch()
  }
  const canCreate = me.canCreateApps
  const publicScopeBlocked = share.scope === 'public' && !me.isConsoleAdmin
  const templateProblem = values.entry !== 'template' || catalogLoading || catalogFailed
    ? undefined
    : !selectedTemplate || !templateUsableFor(selectedTemplate, 'github-template')
      ? copy.create.start.templateUnavailable
      : undefined
  const entryReady = (entry: CreateEntry | undefined) =>
    entry !== undefined && canCreate && !catalogLoading && !catalogFailed && !catalogStale && !blocked[entry] && (entry !== 'template' || (Boolean(templateCatalog) && !templateProblem))

  const catalog = values.entry === 'image' ? imageCatalog : templateCatalog
  const url = domain && isValidAppName(values.urlName) ? appUrl(values.urlName, domain) : undefined
  // An earlier attempt's repository for the source on screen is shown where it is (made, or sent with an outcome not
  // known yet), never at the destination resolved now: the next attempt reuses it, or resends exactly that create.
  const shownOrigin = catalog && values.entry === 'template' ? sourceOrigin(values.urlName, { kind: 'template' }, catalog)
    : catalog && values.entry === 'existing' && values.repository ? sourceOrigin(values.urlName, { kind: 'existing', repository: values.repository }, catalog) : undefined
  const kept = keptSource(resume, shownOrigin)
  // Progress saved before where the repository is was kept names only its id: Platform's record of it says where it is.
  const keptRead = useSourceRepositories(projectId, kept?.state === 'created' && !kept.binding)
  const keptRecord = kept?.state === 'created' && !kept.binding ? keptRead.data?.data.find((repository) => repository.id === kept.id) : undefined
  const keptWhere = keptRecord?.repositoryUrl ?? keptRecord?.existing?.repository
  const keptBinding: SourceBinding | undefined = kept?.binding ?? (keptRecord && keptWhere ? { repository: keptWhere, image: keptRecord.image.imagePath } : undefined)
  // Once a stack exists (or may), the source is only shown; otherwise one that cannot be shown holds the create.
  const stackStarted = Boolean(resume.stackId || resume.attempts?.stack)
  // An unsettled (refused resend) create is not resent, nor is one whose readback hit awaits the user's choice: their
  // notice below explains it, the step shows where it went.
  const keptState: KeptSourceState | undefined = !kept ? undefined
    : keptBinding ? (kept.state === 'pending' ? (resume.unsettled === 'source' || resume.candidate?.step === 'source' ? 'held' : 'pending') : kept.provenance === 'found' ? 'found' : 'created')
      : stackStarted ? undefined
        : keptRead.isPending ? 'checking' : 'unknown'
  // The next 作る goes on from what an earlier attempt made or sent for the source on screen (its repository, its stack,
  // or the create to resend exactly): it needs neither today's destination nor the adopting connection. The stack
  // request names only the repository id, the template and definition, and the domain (`buildCreateStackRequest`).
  // Only a new ひな形 or 作ったコードから source needs them.
  // A launch already sent goes on from its own request or operation (Platform keeps the plan).
  const continuing = ((values.entry === 'template' || values.entry === 'existing') && (kept !== undefined || stackStarted)) || Boolean(launch?.key || launch?.operationId)
  // Links and browser history can skip the steps whose mounted fields normally validate these values.
  // A continuation uses the already submitted source, not a fresh repository selection.
  const invalidImage = values.entry === 'image' && !isValidImageReference(values.imageRef)
  const correction = step > 0 && (!values.entry || invalidImage) ? 'start'
    : step > 1 && !continuing && (!values.displayName.trim() || !isValidAppName(values.urlName) || (values.entry === 'existing' && !values.repository)) ? 'details'
      : step === 3 && groupError ? 'share' : undefined
  useEffect(() => {
    if (correction && search.step !== correction) {
      setShowDetailsErrors(correction === 'details')
      void navigate({ to: '/new', search: { ...search, step: correction }, replace: true })
    }
  }, [correction, search, navigate])
  const continueQueries = [templates, definitions, connections]
  const continueReady = canCreate && continueQueries.every((query) => query.data !== undefined && !query.isError) &&
    (values.entry !== 'template' || (Boolean(templateCatalog) && selectedTemplate !== undefined && templateUsableFor(selectedTemplate, 'github-template')))
  // A kept repository the next attempt will not use and that is never deleted from here: the user is told it stays.
  const left = keptElsewhere(resume, shownOrigin)
  const leftInPlace = left && values.entry !== 'image' ? { where: left.binding?.repository } : undefined
  const newRepository = values.entry !== 'template' ? undefined
    : kept ? (keptBinding ? { repository: keptBinding.repository, image: keptBinding.image } : undefined)
      : resolvedDestination && isValidAppName(values.urlName)
        ? { repository: destinationRepository(resolvedDestination, values.urlName), image: destinationImage(resolvedDestination, values.urlName) }
        : undefined
  // 作ったコードから: the image path is Platform's (its validation answer), read once the confirmation is shown; an
  // adopted (or pending) repository says it itself.
  const adoptionRequest = step === 3 && values.entry === 'existing' && values.repository && environment.adoption && !kept
    ? buildExistingSourceRepositoryRequest(values.repository, environment.adoption)
    : undefined
  const adoptionValidation = useAdoptionValidation(projectId, adoptionRequest)
  const adoptionImage: AdoptionImage = keptBinding?.image ? { kind: 'known', path: keptBinding.image }
    : adoptionValidation.data?.valid && adoptionValidation.data.imagePath
      ? { kind: 'known', path: adoptionValidation.data.imagePath }
      : adoptionValidation.isFetching || (adoptionRequest && adoptionValidation.isPending) ? { kind: 'checking' } : { kind: 'unknown' }

  const applySourceDefaults = (entry: CreateValues['entry'], templateId?: string) => {
    if (draft) return
    const current = form.state.values
    const defaultsFor = (source: CreateValues['entry'], id?: string) => {
      const template = source === 'template' ? businessTemplateById(id) : undefined
      return {
        displayName: source === 'existing' ? repositoryDisplayName(current.repository) : template?.name ?? '',
        description: template?.lead ?? '',
      }
    }
    const previous = current.entry === 'template' && current.templateDefaults
      ? current.templateDefaults : defaultsFor(current.entry, current.templateId)
    const next = defaultsFor(entry, templateId)
    if (current.displayName === previous.displayName) form.setFieldValue('displayName', next.displayName)
    if (current.description === previous.description) form.setFieldValue('description', next.description)
    form.setFieldValue('templateDefaults', entry === 'template' ? next : undefined)
  }

  const chooseTemplate = (id: string) => {
    const selected = templateRows.find((item) => item.id === id)
    if (!selected || !templateUsableFor(selected, 'github-template')) return
    if (buildError && buildError.template?.id !== id) setBuildError(undefined)
    const current = form.state.values
    if (current.entry === 'template' && current.templateId === id) {
      // Reselecting after a language change refreshes only the defaults originally shown.
      const previous = current.templateDefaults
      const template = businessTemplateById(id)
      if (!previous || !template || draft || resume.draft || continuing ||
        (previous.displayName === template.name && previous.description === template.lead)) return
    }
    applySourceDefaults('template', id)
    form.setFieldValue('templateId', id)
    form.setFieldValue('entry', 'template')
    syncUrlName(form)
  }
  const initialized = useRef(false)
  useEffect(() => {
    if (catalogLoading || catalogFailed || initialized.current) return
    initialized.current = true
    if (search.intent !== undefined && search.intent !== saved?.seed?.intent) form.setFieldValue('intent', search.intent)
    if (search.template && search.template !== saved?.seed?.template) {
      const selected = templateRows.find((item) => item.id === search.template)
      if (selected && templateUsableFor(selected, 'github-template')) {
        chooseTemplate(search.template)
      } else {
        // Preserve unavailable deep links: confirmation must explain the selected
        // template's problem, never silently substitute another business app.
        onEntryChange('template')
        form.setFieldValue('templateId', search.template)
      }
    } else if (!form.state.values.entry) {
      const first = joinBusinessTemplates(templateRows).find((item) => templateUsableFor(item, 'github-template'))
      if (first) chooseTemplate(first.id)
    }
  }, [catalogLoading, catalogFailed, templateRows])
  useEffect(() => {
    if (run.state.failure?.field) patch({ failure: undefined })
  }, [values.entry, values.templateId, values.repository?.fullName, values.urlName])

  useEffect(() => {
    if (!failure) return
    const field = failure.field !== undefined
    const id = field ? 'create-field-error' : 'create-failure'
    const frame = requestAnimationFrame(() => {
      focusHeading(id)
      // The field notice sits at the top of the step: bring it below the sticky header (scroll-mt).
      document.getElementById(id)?.scrollIntoView({ block: field ? 'start' : 'nearest' })
    })
    return () => cancelAnimationFrame(frame)
  }, [failure, step])


  /**
   * True when every field of the step passes its schema; otherwise the errors
   * show under the fields and the first invalid control takes the focus.
   */
  const validate = async (fields: Array<keyof CreateValues>) => {
    await Promise.all(fields.map((field) => form.validateField(field, 'submit')))
    const valid = fields.every((field) => (form.getFieldMeta(field)?.errors.length ?? 0) === 0)
    if (!valid) requestAnimationFrame(() => {
      const target = formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')
      target?.focus()
      target?.scrollIntoView({ block: 'center' })
    })
    return valid
  }

  useEffect(() => {
    if (step !== 1 || !showDetailsErrors) return
    const frame = requestAnimationFrame(() => {
      const target = formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')
      target?.focus()
      target?.scrollIntoView({ block: 'center' })
    })
    return () => cancelAnimationFrame(frame)
  }, [step, showDetailsErrors])

  const onEntryChange = (entry: CreateValues['entry']) => {
    setBuildError(undefined)
    if (entry === form.state.values.entry) return
    applySourceDefaults(entry)
    form.setFieldValue('entry', entry)
    syncUrlName(form)
  }

  const chooseImage = async () => {
    if (!entryReady('image')) return
    // An explicit image choice supersedes the default template even when the reference needs fixing.
    onEntryChange('image')
    if (await validate(['imageRef'])) patch({ step: 1 })
  }

  /** The fix for a taken name first (the one-click suggestion), else the URL name input. */
  const focusTakenName = () =>
    requestAnimationFrame(() =>
      (formRef.current?.querySelector<HTMLElement>('#create-url-suggestion') ?? formRef.current?.querySelector<HTMLElement>('#create-url'))?.focus()
    )

  const availabilityRequest = (urlName: string): AvailabilityRequest => {
    const current = form.state.values
    return {
      projectId,
      // 自分だけ: the app's address is its reserved `-/personal/<id>`, so no group path can be taken.
      groupPath: current.groupId ? groupRows.find((group) => group.id === current.groupId)?.path ?? '' : undefined,
      urlName,
      entry: current.entry,
      catalog: current.entry === 'template' ? templateCatalog : undefined,
      destination: current.entry === 'template' ? resolvedDestination : undefined,
      own: ownResources(run.state.resume),
    }
  }

  const nameCheckKey = (urlName: string) => {
    const { groupId, entry, templateId } = form.state.values
    return `${groupId}/${entry}/${templateId}/${urlName}`
  }

  /**
   * Who already uses `urlName` (Step 1, on blur and on 次へ). One check at a
   * time: the same question joins the running check, a different one makes it
   * stale. Resolves undefined when stale (newer check, changed name, left Step 1).
   */
  const checkName = (urlName: string): Promise<NameAvailability | undefined> => {
    const key = nameCheckKey(urlName)
    const running = nameCheck.current
    if (running?.key === key) return running.result
    running?.controller.abort()
    const controller = new AbortController()
    patch({ checkingName: true })
    const result = checkNameAvailability(availabilityRequest(urlName), { api: createApi, signal: controller.signal })
      .then((answer) => {
        if (controller.signal.aborted || nameCheckKey(form.state.values.urlName) !== key) return undefined
        // A name the create itself reported taken stays taken, whatever the check says.
        const reported = run.state.nameTaken?.reported === true && run.state.nameTaken.urlName === urlName
        if (!reported) patch({ nameTaken: answer.taken ? { urlName, key, suggestion: answer.suggestion } : undefined })
        return answer
      })
      .finally(() => {
        if (nameCheck.current?.controller !== controller) return
        nameCheck.current = undefined
        patch({ checkingName: false })
      })
    nameCheck.current = { key, controller, result }
    return result
  }

  const cancelNameCheck = () => {
    nameCheck.current?.controller.abort()
    nameCheck.current = undefined
    patch({ checkingName: false })
  }

  // A restored link has no in-memory check. Never probe an already submitted creation.
  const currentNameKey = nameCheckKey(values.urlName)
  const needsNameCheck = step >= 2 && !correction && !continuing && !resume.draft && !resume.unconfirmed &&
    !resume.unsettled && !resume.candidate && !resume.draftUnknown && checkedNameKey !== currentNameKey
  const canCheckName = needsNameCheck && ownerAllowed && entryReady(values.entry)
  useEffect(() => {
    if (!canCheckName) return
    let active = true
    void checkName(values.urlName).then(answer => {
      if (!active || !answer || run.state.step < 2) return
      if (answer.taken) {
        void navigate({ to: '/new', search: { ...search, step: 'details' }, replace: true })
      } else {
        patch({ checkedNameKey: currentNameKey })
      }
    })
    return () => { active = false }
  }, [canCheckName, currentNameKey, step])

  const next = async () => {
    // Leaving the step that owns a rejected field re-confirms its value.
    if (run.state.failure?.field?.step === step) patch({ failure: undefined })
    if (step === 0) {
      if (entryReady(values.entry)) patch({ step: 1 })
      return
    }
    if (step !== 1) {
      if (!(await validate(stepFields(step, values.entry)))) return
      if (step < 3) patch({ step: (step + 1) as Step })
      return
    }
    // Step 1 also asks whether the URL name is free; 次へ stays pending meanwhile.
    if (run.state.advancing) return
    patch({ advancing: true })
    try {
      if (!(await validate(stepFields(step, values.entry)))) return
      const urlName = form.state.values.urlName
      const known = run.state.nameTaken
      const answer = known?.reported && known.urlName === urlName ? undefined : await checkName(urlName)
      if (run.state.step !== 1) return
      if (!answer || answer.taken) {
        // A reported or taken name shows its fix; a stale check just waits for the next 次へ.
        if (run.state.nameTaken?.urlName === urlName) focusTakenName()
        return
      }
      commitTagDraft(form)
      patch({ step: 2, checkedNameKey: nameCheckKey(urlName) })
    } finally {
      patch({ advancing: false })
    }
  }

  const back = () => {
    if (step === 1) cancelNameCheck()
    patch({ failure: undefined, advancing: false, step: (step > 0 ? step - 1 : 0) as Step })
  }

  const details = {
    projectId,
    displayName: values.displayName.trim(),
    description: values.description.trim(),
    tags: values.tags,
    groupId: values.groupId,
    urlName: values.urlName,
    share,
  }

  /** Runs one create attempt; a failure keeps what was made for the retry. */
  const attempt = async (perform: () => Promise<void>) => {
    patch({ failure: undefined })
    try {
      await perform()
    } catch (error) {
      const failed = error instanceof CreateFailed ? error : new CreateFailed(error, run.state.resume, false)
      if (failed.nameTaken && !failed.forbidden) {
        // The name is the user's to change: back to it, with the Step 1 check's inline error.
        const urlName = form.state.values.urlName
        patch({ resume: failed.progress, step: 1, nameTaken: { urlName, reported: true } })
        focusTakenName()
        void suggestFreeUrlName(availabilityRequest(urlName), { api: createApi }).then((suggestion) => {
          const current = run.state.nameTaken
          if (!suggestion || !current?.reported || current.urlName !== urlName) return
          patch({ nameTaken: { ...current, suggestion } })
          focusTakenName()
        })
      } else if (failed.field && !failed.forbidden) {
        if (failed.field.path.startsWith('destination.')) form.setFieldValue('urlNameEdited', true)
        patch({ resume: failed.progress, failure: failed, step: failed.field.step })
      } else {
        // Any destination answer (moved, mismatched, no longer resolvable) re-reads it and shows the current one;
        // nothing is sent again until the user confirms what is now shown.
        if (failed.destination) void destinationRead.refetch()
        patch({ resume: failed.progress, failure: failed })
      }
    } finally {
      patch({ phase: undefined })
    }
  }

  const finish = async (app: { id: string; path: string }) => {
    completedRef.current = true
    setCompleted(true)
    clearCreateSession(app.id, undefined, wizardGroup)
    await queryClient.invalidateQueries()
    await navigate({ href: paths.app(app.path) })
  }

  const startBuild = async (intent: string, template?: BusinessTemplate) => {
    if (startingBuild || !aiGroupId || !entryReady('ai') || intentOverflow(intent) > 0 || !intent.trim()) return
    setStartingBuild(true)
    setBuildError(undefined)
    try {
      // Read per start: administrators can switch the NEW-APP conversation at any time (基盤の設定), without a reload here.
      const config = await queryClient.fetchQuery({ ...consoleConfigQuery, staleTime: 0 })
      const session = await beginBuild(projectId, intent, { groupId: aiGroupId, ownerSubject: me.person.subject, newSessionEngine: newSessionEngine(config) })
      completedRef.current = true
      setCompleted(true)
      await navigate({ href: paths.build(session.id) })
    } catch (error) {
      setBuildError({ error, intent, groupId: aiGroupId, template })
    } finally {
      setStartingBuild(false)
    }
  }
  // Another person signed in to this tab never meets the previous one's kept private-plan words or keys.
  useEffect(() => { forgetOtherSubjects(projectId, me.person.subject) }, [projectId, me.person.subject])
  // 下書きとして保存: the words only, as a private plan; nothing is sent to AI. No department is needed: the current one
  // is recorded when the caller has one, else none (never another chosen for them). The plan's page opens next and
  // starts nothing by itself.
  const savePlan = async () => {
    const intent = values.intent
    if (savingPlan || startingBuild || !liveReadiness(ai).save.ok || intentOverflow(intent) > 0 || !intent.trim()) return
    setSavingPlan(true)
    setPlanFailure(undefined)
    try {
      const plan = await savePrivatePlan(projectId, intent, { subject: me.person.subject, ...(aiGroupId ? { groupId: aiGroupId } : {}) })
      completedRef.current = true
      setCompleted(true)
      await navigate({ href: paths.build(plan.id) })
    } catch (error) {
      if (isSessionExpiredError(error)) return
      const outcome = planWriteOutcome(error)
      setPlanFailure(outcome === 'unconfirmed' ? { tone: 'warning', text: planText.create.unconfirmed }
        : { tone: 'error', text: outcome === 'refused' ? planText.create.refused : planText.create.failed })
      if (outcome === 'refused') void ai.refetch()
    } finally {
      setSavingPlan(false)
    }
  }
  // Disabling the start button or removing the previous retry drops focus to the body.
  // A user who moved elsewhere while waiting keeps both focus and scroll position.
  useEffect(() => {
    if (!buildError) return
    if (buildError.groupId !== aiGroupId) {
      setBuildError(undefined)
      return
    }
    if (document.activeElement !== document.body) return
    const failure = document.getElementById('build-start-failure')
    failure?.querySelector('button')?.focus({ preventScroll: true })
    failure?.scrollIntoView({ block: 'nearest' })
  }, [buildError, aiGroupId])
  const autoStarted = useRef(false)
  useEffect(() => {
    if (!search.intent?.trim() || autoStarted.current || !entryReady('ai')) return
    autoStarted.current = true
    void startBuild(search.intent)
  }, [search.intent, catalogLoading, catalogFailed, tools.data, canCreate, aiGroupId, blocked.ai])

  /** A launch's progress, saved before each of its writes; false when this browser cannot store it. */
  const saveLaunch = (resume: CreateProgress) => {
    run.setState((current) => ({ ...current, resume }))
    return persist()
  }

  /** Leaves a launch Platform says is cancelled: nothing of it is kept, and the next 作る starts anew. */
  const leaveCancelled = (next: CreateProgress) => {
    const draftId = run.state.resume.draft?.id
    clearCreateSession(draftId, undefined, wizardGroup)
    patch({ resume: next, failure: undefined })
    if (search.resume) {
      cancelledBeforeReopen = true
      void navigate({ to: '/new', search: { ...search, resume: undefined }, replace: true })
    } else {
      setLaunchCancelled(true)
    }
  }

  /** 「作成を取り消す」 / 「取り消しを続ける」: `/cancel` until Platform answers cancelled; only then is anything cleared. */
  const cancelCreate = async () => {
    if (cancellingLaunch || run.state.phase) return
    setCancellingLaunch(true)
    patch({ failure: undefined })
    try {
      const next = await cancelLaunch(projectId, run.state.resume, {
        api: createApi,
        lifecycle: lifecycleApi,
        onPhase: (next) => patch({ phase: next }),
        onProgress: (resume) => patch({ resume }),
        save: saveLaunch,
        pause: pauseLaunch,
      })
      leaveCancelled(next)
    } catch (error) {
      const failed = error instanceof CreateFailed ? error : new CreateFailed(error, run.state.resume, false)
      patch({ resume: failed.progress, failure: failed })
    } finally {
      setCancellingLaunch(false)
      patch({ phase: undefined })
    }
  }
  /** 「最初から作り直す」 after a cancel elsewhere: the cancelled launch's draft goes (best effort). */
  const restartCancelled = async () => leaveCancelled(await finishCancelled(run.state.resume, createApi))
  // A launch's draft create without a readable answer: the user's own drafts, for them to choose from (never by name).
  const ownDrafts = useQuery({
    queryKey: ['create', 'own-drafts'],
    queryFn: () => createApi.myApps(),
    enabled: resume.draftUnknown === true,
    staleTime: 0,
  })

  const createPath = (): CreatePath | undefined =>
    values.entry === 'template'
      ? { kind: 'template' }
      : values.entry === 'existing' && values.repository
        ? { kind: 'existing', repository: values.repository }
        : values.entry === 'image'
          ? { kind: 'image', imageRef: values.imageRef.trim() }
          : undefined

  // An unconfirmed step blocks every create until the readback below has run, also after a reload.
  const unconfirmed = run.state.resume.unconfirmed !== undefined
  // A refused resend blocks every create until the user chooses a readback's hit, or gives it up after a readback did not
  // find it (or found only what the user said is not theirs).
  const unsettledAttempt = resume.unsettled === 'source' ? resume.attempts?.source : undefined
  const unsettledWhere = resume.unsettled === 'stack' ? text.unsettled.app(resume.attempts?.stack?.appName ?? values.urlName)
    : unsettledAttempt?.binding ? text.unsettled.repository(unsettledAttempt.binding.repository, unsettledAttempt.binding.image) : text.unsettled.previous

  const submitApp = () => {
    const path = createPath()
    if (!path || !catalog || keptGroup || !ownerAllowed || !domain || templateProblem || run.state.phase || run.state.resume.unconfirmed || cancellingLaunch) return
    setLaunchCancelled(false)
    setLaunchRead(undefined)
    void attempt(async () => {
      const request = { ...details, path }
      const progress = {
        catalog,
        domain,
        destination: resolvedDestination,
        onPhase: (next: SubmitPhase) => patch({ phase: next }),
        onProgress: (resume: CreateProgress) => patch({ resume }),
      }
      // A 自分だけ ひな形 starts (and any started launch goes on) through Platform's application lifecycle, never the
      // older path, whatever its answers.
      const app = usesLifecycle(request, run.state.resume)
        ? await submitLaunch(request, run.state.resume, { ...progress, api: createApi, lifecycle: lifecycleApi, pause: pauseLaunch, save: saveLaunch })
        : await submitCreate(request, run.state.resume, { ...progress, api: createApi, adoption: environment.adoption })
      await finish(app)
    })
  }

  const [confirming, setConfirming] = useState(false)
  const [stillUnknown, setStillUnknown] = useState(false)
  /** 「最新の状態を確認する」: read back what the unconfirmed step may have made; never resends it. */
  const confirmLatest = async () => {
    const path = createPath()
    if (confirming || !path || !catalog) return
    setConfirming(true)
    setStillUnknown(false)
    try {
      const confirmed = await confirmCreate({ ...details, path }, run.state.resume, { api: createApi, catalog })
      patch({ resume: confirmed.progress, failure: undefined })
      if (confirmed.app) await finish(confirmed.app)
    } catch {
      setStillUnknown(true)
    } finally {
      setConfirming(false)
    }
  }

  /** 「前回の操作をあきらめて作り直す」: only offered after a readback did not find it; never automatic (`abandonUnsettled`). */
  const giveUpUnsettled = () => {
    setStillUnknown(false)
    patch({ resume: abandonUnsettled(run.state.resume), failure: undefined })
  }
  /** The user's choice on a readback's hit: use it (kept as found) or not theirs (the earlier attempt stays held). Sends nothing. */
  const judgeCandidate = (mine: boolean) => {
    setStillUnknown(false)
    patch({ resume: (mine ? acceptCandidate : rejectCandidate)(run.state.resume), failure: undefined })
  }
  /** 「見つかったものをもう一度見る」: the hit rejected for the held attempt is offered again, with both choices. Sends nothing. */
  const reconsider = () => {
    setStillUnknown(false)
    patch({ resume: reconsiderCandidate(run.state.resume), failure: undefined })
  }
  const [startingOver, setStartingOver] = useState(false)
  /**
   * 「最初から作り直す」: where the earlier repository is cannot be shown, so it is left unused and the next 作る makes a new
   * one at the destination shown. Only one this console's own keyed create answered is removed (best effort, as for a
   * renamed attempt); any other stays where it is (the notice says so).
   */
  const startOver = async () => {
    const current = run.state.resume
    if (startingOver || !current.sourceRepositoryId) return
    setStartingOver(true)
    try {
      if (current.sourceRepositoryProvenance === 'created') await createApi.deleteSourceRepository(projectId, current.sourceRepositoryId).catch(() => undefined)
      patch({ resume: { ...current, sourceRepositoryId: undefined, sourceRepositoryOrigin: undefined, sourceRepositoryBinding: undefined, sourceRepositoryProvenance: undefined }, failure: undefined })
    } finally {
      setStartingOver(false)
    }
  }

  const busy = phase !== undefined || startingBuild || savingPlan || cancellingLaunch
  // A launch goes on only by the primary button (a held request is resent exactly, never replaced); one being cancelled
  // or one cancelled elsewhere does not go on.
  const launchStopped = launch !== undefined && (launch.cancelRequested === true || launch.continuation?.action === 'cancel' ||
    launch.stage === 'cancelling' || launch.stage === 'cancelled')
  const launchPath = values.entry === 'template' && usesLifecycle({ path: { kind: 'template' } }, resume)
  // A moved destination is a new confirmation of what is shown now, not a retry of the refused one. An unsettled create,
  // or a readback hit awaiting the user's choice, offers no retry at all (its notice holds the actions).
  const retrying = failure !== undefined && !failure.forbidden && failure.destination !== 'changed' && !resume.unsettled && !resume.candidate
  // After a destination answer the shown destination is re-read; nothing is sent until the new one is on screen.
  const destinationRereading = failure?.destination !== undefined && destinationRead.isFetching
  const keptHold = keptState === 'checking' || keptState === 'unknown'
  const blockedSubmit = !canCreate || publicScopeBlocked || keptGroup !== undefined || !ownerAllowed || busy || failure?.forbidden === true || unconfirmed || resume.unsettled !== undefined || resume.candidate !== undefined || destinationRereading || keptHold ||
    correction !== undefined || needsNameCheck || launchStopped || launchRead === 'reading' || resume.draftUnknown === true
  // The confirm step's own fixed notice when no destination is resolved; a blocked answer at submit says the same and is not repeated.
  // Going on from an earlier attempt does not need the destination resolved now.
  const destinationBlockedShown = step === 3 && values.entry === 'template' && destination !== undefined && !resolvedDestination && !continuing
  const primary =
    step === 0
      ? { label: copy.create.next, disabled: invalidImage || !entryReady(values.entry) }
      : step < 3
        ? { label: copy.create.next, disabled: step === 2 && (publicScopeBlocked || needsNameCheck) }
        : { label: search.resume || launch ? copy.create.confirm.resume : retrying ? copy.create.confirm.retry : copy.create.confirm.submit, disabled: !(continuing ? continueReady : !invalidImage && entryReady(values.entry)) || !catalog || !domain || blockedSubmit }

  const onSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (primary.disabled || busy) return
    if (step < 3) void next()
    else submitApp()
  }

  // A failed re-read holds a create that needs it: going on from an earlier attempt does not need the destination.
  const staleCatalog = (continuing ? continueQueries.some((query) => query.data !== undefined && query.isError) : catalogStale)
    ? <StaleCatalogNotice readAt={catalogReadAt} retrying={catalogQueries.some((query) => query.isFetching)} onRetry={retryCatalog} />
    : null
  const stepLabels = copy.create.steps
  const detailsTitle = values.entry === 'existing' ? copy.create.existing.title : copy.create.details.title
  const stepTitle = [copy.create.start.title, detailsTitle, copy.create.share.title, copy.create.confirm.title][step]

  return (
    <div className="mx-auto max-w-3xl">
      <PageHeader title={copy.create.title} lead={copy.create.stepLabel(step + 1, stepLabels.length)} />
      <div className="mt-6">
        <Stepper step={step} labels={stepLabels} />
      </div>
      {groupBlock ? (
        <div className="mt-6" data-testid="create-no-group">
          <Notice tone="warning" title={buildText.page.noGroup.title} actions={<LinkButton href={paths.directory} size="sm">{buildText.page.noGroup.directory}</LinkButton>}>{groupBlock}</Notice>
        </div>
      ) : keptGroup ? (
        <div className="mt-6" data-testid="create-kept-group">
          <Notice tone="warning" title={text.keptGroup.title} actions={<LinkButton href={paths.directory} size="sm">{buildText.page.noGroup.directory}</LinkButton>}>{text.keptGroup.body(keptGroup.name)}</Notice>
        </div>
      ) : null}
      {!canCreate ? (
        <div className="mt-6">
          <Notice tone="error">{copy.create.forbidden}</Notice>
        </div>
      ) : null}

      <Card className="mt-6">
        <CardBody className="px-5 py-6 sm:px-8 sm:py-8">
          <form
            ref={formRef}
            onSubmit={onSubmit}
            noValidate
            aria-labelledby="create-step-title"
            className="[&_:is(input,button,textarea)]:scroll-mt-20"
            onFocus={({ currentTarget, target }) => {
              if (currentTarget.contains(target) && target.matches(':is(input,button,textarea):focus-visible')) {
                target.scrollIntoView({ block: 'nearest' })
              }
            }}
          >
            <h2 id="create-step-title" tabIndex={-1} className="mb-6 text-lg font-semibold text-stone-900 focus:outline-none">
              {stepTitle}
            </h2>

            {failure?.field && failure.field.step === step ? (
              <div id="create-field-error" tabIndex={-1} className="mb-6 scroll-mt-36 focus:outline-none">
                <FieldFailureNotice failure={failure} onFix={() => {
                  const field = failure.field!
                  if (field.path.startsWith('existing.')) form.setFieldValue('repository', undefined)
                  if (field.path.startsWith('destination.')) form.setFieldValue('urlNameEdited', true)
                  patch({ step: field.step })
                  requestAnimationFrame(() => {
                    const id = field.step === 0 ? 'create-step-title' : field.path.startsWith('existing.') ? 'create-repository' : 'create-url'
                    document.getElementById(id)?.focus()
                  })
                }} />
              </div>
            ) : null}

            {canCheckName ? <p role="status" className="mb-3 text-sm text-stone-500">{copy.create.details.urlNameChecking}</p> : null}
            {step === 0 ? (
              <StartStep
                form={form}
                disabled={!canCreate || startingBuild}
                loading={catalogLoading}
                catalogFailed={catalogFailed}
                onRetryCatalog={retryCatalog}
                stale={staleCatalog}
                blocked={blocked}
                destinationNotice={entryBlock ? undefined : destinationNotice}
                groupNotice={entryBlock}
                excelBlocked={noMembership}
                setupLink={setupLink}
                catalog={templateRows}
                codexAvailable={tools.data?.codexAvailable === true}
                codexUnavailableReason={tools.data?.codexUnavailableReason}
                codexPolicy={tools.data?.codexPolicy}
                aiGroupName={memberGroups.find(group => group.id === aiGroupId)?.name}
                onIntentChange={() => { setBuildError(undefined); setPlanFailure(undefined) }}
                onBuild={() => void startBuild(values.intent)}
                onCustomize={(template) => void startBuild(template.seed, template)}
                startingBuild={startingBuild}
                privatePlan={canCreate ? {
                  readiness: liveReadiness(ai),
                  checking: ai.isPending,
                  saving: savingPlan,
                  failure: planFailure,
                  onSave: () => void savePlan(),
                } : undefined}
                onTemplate={chooseTemplate}
                onExisting={() => { onEntryChange('existing'); patch({ step: 1 }) }}
                onUseImage={() => void chooseImage()}
              />
            ) : step === 1 ? (
              <DetailsStep
                form={form}
                showErrors={showDetailsErrors}
                invalidDetails={saved?.invalidDetails}
                projectId={projectId}
                sourceConnectionId={environment.adoption?.id}
                groups={memberGroups}
                personalAllowed={personalAllowed}
                domain={domain}
                nameTaken={nameTaken?.reported || nameTaken?.key === nameCheckKey(values.urlName) ? nameTaken : undefined}
                checkingName={checkingName === true}
                onUrlNameSettled={() => {
                  const urlName = form.state.values.urlName
                  if (isValidAppName(urlName)) void checkName(urlName)
                }}
              />
            ) : step === 2 ? (
              <ShareStep form={form} groups={flatGroups} isConsoleAdmin={me.isConsoleAdmin} shareText={shareText} personal={!values.groupId} />
            ) : step === 3 ? (
              <div className="space-y-6">
                {staleCatalog}
                <ConfirmStep
                  values={values}
                  details={details}
                  url={url}
                  groupName={values.groupId ? ownerGroup?.name ?? '' : undefined}
                  shareText={shareText}
                  templateName={templateCatalog ? businessTemplateById(templateCatalog.template.id)?.name ?? templateCatalog.template.displayName : undefined}
                  sourceProblem={templateProblem}
                  onChooseTemplate={() => patch({ step: 0 })}
                  newRepository={newRepository}
                  kept={keptState}
                  onStartOver={keptState === 'unknown' ? () => void startOver() : undefined}
                  startingOver={startingOver}
                  destinationBlocked={destinationBlockedShown}
                  leftInPlace={leftInPlace}
                  adoptionImage={adoptionImage}
                />
                {phase !== undefined && values.entry ? (
                  <CreatingPanel entry={values.entry} phase={phase} launch={launchPath} />
                ) : null}
              </div>
            ) : (
              <Notice tone="error">{copy.common.loadFailed}</Notice>
            )}

            {unconfirmed ? (
              <div id="create-failure" tabIndex={-1} className="mt-6 focus:outline-none">
                <UnconfirmedCreateNotice confirming={confirming} stillUnknown={stillUnknown} disabled={!catalog || !createPath()} onConfirm={() => void confirmLatest()} />
              </div>
            ) : resume.candidate ? (
              <div id="create-failure" tabIndex={-1} className="mt-6 focus:outline-none" data-testid="create-candidate">
                <CandidateNotice candidate={resume.candidate} onUse={() => judgeCandidate(true)} onNotMine={() => judgeCandidate(false)} />
              </div>
            ) : resume.unsettled ? (
              <div id="create-failure" tabIndex={-1} className="mt-6 focus:outline-none">
                <UnsettledCreateNotice where={unsettledWhere} searched={resume.unsettledSearched === true} confirming={confirming} stillUnknown={stillUnknown}
                  disabled={!catalog || !createPath()} onConfirm={() => void confirmLatest()} onGiveUp={giveUpUnsettled}
                  {...(rejectedCandidate(resume) ? { onReconsider: reconsider } : {})} />
              </div>
            ) : failure?.lifecycle === 'storage' && !busy ? (
              <div id="create-failure" tabIndex={-1} className="mt-6 space-y-3 focus:outline-none">
                <StorageNotice />
                {/* A launch under way keeps its own actions (e.g. 「取り消しを続ける」) to retry once storage is back. */}
                {launch ? (
                  <LifecycleNotice launch={launch} waiting={false} reading={launchRead === 'reading'} readFailed={launchRead === 'failed'}
                    cancelling={cancellingLaunch} onCancel={() => void cancelCreate()} onRestart={() => void restartCancelled()} />
                ) : null}
              </div>
            ) : resume.draftUnknown && !busy ? (
              <div id="create-failure" tabIndex={-1} className="mt-6 focus:outline-none">
                <DraftUnknownNotice drafts={choosableDrafts(ownDrafts.data ?? [])} loading={ownDrafts.isFetching} failed={ownDrafts.isError}
                  onReload={() => void ownDrafts.refetch()} onChoose={(chosen) => patch({ resume: chooseDraft(run.state.resume, chosen), failure: undefined })} />
              </div>
            ) : launch && !busy ? (
              <div id="create-failure" tabIndex={-1} className="mt-6 focus:outline-none">
                <LifecycleNotice launch={launch} failure={failure} waiting={failure?.lifecycle === 'waiting'} reading={launchRead === 'reading'}
                  readFailed={launchRead === 'failed'} cancelling={cancellingLaunch} onCancel={() => void cancelCreate()}
                  onRestart={() => void restartCancelled()} />
              </div>
            ) : failure && !failure.field && !failure.lifecycle && !(failure.destination === 'blocked' && destinationBlockedShown) ? (
              <div id="create-failure" tabIndex={-1} className="mt-6 focus:outline-none">
                <FailureNotice failure={failure} />
              </div>
            ) : launchCancelled && !busy ? (
              <div className="mt-6">
                <LaunchCancelledNotice />
              </div>
            ) : null}

            {canCreate && step >= 2 && publicScopeBlocked ? (
              <Notice tone="warning">{copy.create.share.publicRestricted}</Notice>
            ) : null}
            <div className="mt-8 flex flex-col-reverse gap-3 border-t border-stone-100 pt-5 sm:flex-row sm:items-center">
              {step > 0 ? (
                <Button type="button" tone="secondary" onClick={back} disabled={busy}>
                  {copy.create.back}
                </Button>
              ) : null}
              <div className="flex flex-col-reverse gap-3 sm:ml-auto sm:flex-row sm:items-center">
                <Button type="submit" tone="primary" loading={busy || advancing === true} disabled={primary.disabled}>
                  {primary.label}
                </Button>
              </div>
            </div>
          </form>
        </CardBody>
      </Card>
      {step === 0 && buildError && buildError.groupId === aiGroupId ? (
        <div id="build-start-failure" className="mt-4 scroll-mt-20">
          {buildError.template ? (
            <p className="mb-2 text-sm font-medium">{text.retryTemplate(buildError.template.name)}</p>
          ) : null}
          <BuildStartFailure error={buildError.error} busy={startingBuild} onRetry={() => void startBuild(buildError.intent, buildError.template)} />
        </div>
      ) : null}
    </div>
  )
}
