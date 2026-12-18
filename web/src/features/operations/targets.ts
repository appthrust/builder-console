// Which Platform stacks the operations panel can be opened on, from the project read models the screen
// already holds (applications + stacks). Nothing here grants anything: the panel asks for its own hints.
import type { AppStack, PlatformApplication } from '../../model/contracts/app'

export interface OperationsTarget {
  stack: AppStack
  /** The stack's exact Application (never assumed equal to the stack id). */
  applicationId: string
  branchId: string
  label: string
}

/**
 * Stacks naming a readable Application, minus those listed elsewhere on the screen (`listed`, by stack id),
 * sorted by name. A name shared by several stacks carries the stack id so each option stays distinct.
 */
export function operationsTargets(
  input: { applications: readonly PlatformApplication[]; stacks: readonly AppStack[] },
  listed: ReadonlySet<string>,
): OperationsTarget[] {
  const applications = new Map(input.applications.map((app) => [app.id, app]))
  const seen = new Set<string>()
  const duplicate = new Set<string>()
  const rows = input.stacks.flatMap((stack) => {
    const applicationId = stack.applicationId
    if (!applicationId || listed.has(stack.id)) return []
    const application = applications.get(applicationId)
    if (!application || application.deleting || application.status.reason) return []
    const branchId = stack.branchId || application.defaultBranchId
    if (!branchId) return []
    if (seen.has(application.name)) duplicate.add(application.name)
    seen.add(application.name)
    return [{ stack, applicationId, branchId, name: application.name }]
  })
  return rows
    .map(({ name, ...row }) => ({ ...row, label: duplicate.has(name) ? `${name} · ${row.stack.id}` : name }))
    .sort((a, b) => a.label.localeCompare(b.label))
}
