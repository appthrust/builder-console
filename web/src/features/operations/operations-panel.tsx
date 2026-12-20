// The work a person may do on one exact Platform stack without maintaining its Console app: AI improvement,
// the branch's 設定値, the データ of its database and handing over its development and operations admin, each
// shown only on the Platform's own answer for this target. Nothing here changes who may see or use the app;
// every operation is checked again by the Platform.
import { useQuery } from '@tanstack/react-query'
import { platformStatus } from '../../api/application-iam'
import { useApplicationOperations } from '../../api/queries/application-operations'
import { capabilitiesOptions } from '../../api/queries/build'
import { useMe } from '../../api/queries/console'
import { copy } from '../../copy'
import type { AppStack } from '../../model/contracts/app'
import type { BusinessApp } from '../../model/contracts/console'
import { paths, type AppDataSearch, type AppTab } from '../../routes/paths'
import { LinkButton, LoadFailed, Loading, Notice, Section } from '../../ui'
import { DataTab, type DataContext } from '../app/data/data-tab'
import { OwnerContact } from '../app/owner-contact'
import { EnvSection } from '../app/settings/env-section'
import { handoffText } from '../app/settings/manager-handoff-copy'
import { handoffTarget, ManagerHandoffMismatch, ManagerHandoffSection, useManagerHandoffStarted } from '../app/settings/manager-handoff-section'
import { canImprove } from '../build/ai-access'
import { ImproveButton } from '../improve/entry'
import { operationsText } from './copy'

export interface OperationsPanelProps {
  projectId: string
  /** The exact read-model row; a stack without its Application offers nothing. */
  stack: AppStack
  /** The branch the stack serves (`stack.branchId`, else its Application's default branch). */
  branchId: string
  displayName: string
  /** The app's URL, offered when its database is suspended. */
  url?: string
  /** Where the データ links go; keep it stable across renders. */
  dataHref: (search: AppDataSearch) => string
  /** The Console app, when the caller can see it: only its owners are offered as a contact on a refusal. */
  app?: BusinessApp
  /** Only mount a data reader or editor after the person opens that operation. */
  active?: AppTab
}

/** A new target starts over: nothing read for the previous one is shown for this one. */
export function OperationsPanel(props: OperationsPanelProps) {
  return <Operations key={`${props.projectId}\n${props.stack.id}\n${props.stack.applicationId ?? ''}\n${props.branchId}`} {...props} />
}

const DENIED = new Set([401, 403, 404])

function Operations({ projectId, stack, branchId, displayName, url, dataHref, app, active }: OperationsPanelProps) {
  const isAdmin = useMe().data.isConsoleAdmin
  const applicationId = stack.applicationId
  const hints = useApplicationOperations(projectId, applicationId)
  const { operations } = hints
  // A listed app already has the improvement entry in its header.
  const capabilities = useQuery({ ...capabilitiesOptions(projectId, stack.id), enabled: !app && Boolean(applicationId) })
  const ai = !app && capabilities.isSuccess && capabilities.isFetchedAfterMount && canImprove(capabilities.data, false)
  const scope = applicationId && stack.webComponentId ? { projectId, applicationId, branchId, componentId: stack.webComponentId } : undefined
  const databaseId = stack.databaseComponentId
  // A handover sent from here keeps its section open to say what happened, after the caller's own access is gone.
  const handoffStarted = useManagerHandoffStarted(projectId, applicationId)

  if (!applicationId) return null
  const env = operations?.editEnvironment && scope ? scope : undefined
  const readData = Boolean(operations?.readData && databaseId)
  // The handover is offered on the Platform's hint, or, when the hint cannot be read (no Project-wide reads), as an
  // explicit check of the Application's scoped admin list: on a stack chosen for work, or on a listed app's settings
  // URL. A listed app whose stack names another Application than the one it is bound to offers none.
  const handoff = handoffTarget(app?.applicationId, applicationId)
  const hinted = operations?.manage === true || handoffStarted
  const unexplained = !operations && !hints.checking && (!app || active === 'settings')
  const manage = handoff?.kind === 'application' && (hinted || unexplained) ? handoff.application : undefined
  const mismatch = handoff?.kind === 'mismatch' && active === 'settings'
  const data: DataContext = { databaseId, href: dataHref, url, contact: app ? <OwnerContact app={app} /> : undefined }
  // A refusal of the hints is "nothing assigned"; any other failure can be retried.
  const failed = hints.error && !DENIED.has(platformStatus(hints.error) ?? 0)
  const checking = hints.checking || (!app && !capabilities.isFetchedAfterMount)
  if (app && !env && !readData && !manage && !mismatch) return null
  const href = (tool: 'settings' | 'data') => app ? paths.app(app.path, tool) : paths.mine({ stack: stack.id, tool })

  return (
    <section aria-label={operationsText.label(displayName)} className="space-y-6" data-testid="operations-panel">
      {ai || env || readData || manage ? (
        <div className="flex flex-wrap items-center gap-2">
          {ai ? <ImproveButton app={{ displayName }} stackId={stack.id} projectId={projectId} /> : null}
          {env ? <LinkButton href={href('settings')} aria-current={active === 'settings' ? 'page' : undefined}>{copy.app.settings.env}</LinkButton> : null}
          {manage ? (
            <LinkButton href={`${href('settings')}#managers`} aria-current={active === 'settings' && !env ? 'page' : undefined} data-testid="operations-managers">
              {handoffText.operationsLink}
            </LinkButton>
          ) : null}
          {readData ? <LinkButton href={href('data')} aria-current={active === 'data' ? 'page' : undefined}>{copy.app.tabs.data}</LinkButton> : null}
        </div>
      ) : null}
      {failed ? <LoadFailed error={hints.error} onRetry={() => void hints.refetch()} /> : null}
      {ai || env || readData || manage || failed ? null : checking ? <Loading /> : <Notice title={operationsText.none}>{operationsText.noneBody}</Notice>}
      {env && active === 'settings' ? <EnvSection scope={env} canEdit /> : null}
      {manage && active === 'settings' ? <ManagerHandoffSection projectId={projectId} application={manage} /> : null}
      {mismatch ? <ManagerHandoffMismatch /> : null}
      {readData && active === 'data' ? (
        <Section title={copy.app.tabs.data}>
          <DataTab projectId={projectId} context={data} canEdit={operations?.writeData ?? false} isAdmin={isAdmin} />
        </Section>
      ) : null}
    </section>
  )
}
