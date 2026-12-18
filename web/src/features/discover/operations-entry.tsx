// 自分のアプリ → 「ほかのアプリで作業する」: one Platform stack from the project read models the page already
// holds, chosen by name, opens the operations panel for exactly that stack. Apps listed above are left out (their
// page has the same work); nothing is asked about any stack until it is chosen.
import { useQuery } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { useCallback } from 'react'
import { applicationsQuery, stacksQuery } from '../../api/queries/app'
import { paths, type AppDataSearch, type MineSearch } from '../../routes/paths'
import { Button, Section, Select } from '../../ui'
import { OperationsPanel } from '../operations/operations-panel'
import { operationsTargets } from '../operations/targets'
import { text } from './copy'

export function OperationsEntry({ projectId, listed, selected, tool }: {
  tool: MineSearch['tool']
  projectId: string
  /** Stack ids of the apps listed on the page. */
  listed: ReadonlySet<string>
  /** `?stack` of the page. */
  selected: string | undefined
}) {
  const navigate = useNavigate()
  // The page's own read models (the list's status reads them too); a read that failed offers nothing.
  const applications = useQuery(applicationsQuery(projectId))
  const stacks = useQuery(stacksQuery(projectId))
  const targets = applications.isSuccess && stacks.isSuccess
    ? operationsTargets({ applications: applications.data, stacks: stacks.data.data }, listed)
    : []
  const target = targets.find((item) => item.stack.id === selected)
  const stackId = target?.stack.id
  const dataHref = useCallback((search: AppDataSearch) => paths.mine({ stack: stackId, ...search }), [stackId])
  if (targets.length === 0) return null

  return (
    <Section
      title={text.mine.operations.title}
      lead={text.mine.operations.lead}
      actions={target ? <Button size="sm" tone="ghost" onClick={() => void navigate({ href: paths.mine() })}>{text.mine.operations.clear}</Button> : undefined}
    >
      <div className="space-y-6">
        <Select
          aria-label={text.mine.operations.select}
          placeholder={text.mine.operations.placeholder}
          value={stackId}
          onChange={(stack) => void navigate({ href: paths.mine({ stack }) })}
          options={targets.map((item) => ({ value: item.stack.id, label: item.label }))}
          className="sm:w-80"
        />
        {target ? (
          <OperationsPanel projectId={projectId} stack={target.stack} branchId={target.branchId} displayName={target.label} dataHref={dataHref} active={tool} />
        ) : null}
      </div>
    </Section>
  )
}
