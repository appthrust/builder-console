import type { UseQueryResult } from '@tanstack/react-query'
import { isPlatformNotFound } from '../../api/platform-error'
import { gainedUseRoles } from '../../model/application-adoption'
import type { UseRoleBindings } from '../../model/contracts/adoption'
import { Notice } from '../../ui'
import { text } from './copy'

/**
 * H4: the use-plane roles an assignee gains through an Application's role bindings that name
 * "whoever can manage the Project". A missing access model (404) means none; any other failure
 * is said, never taken as none. Renders nothing while the read is pending or nothing is gained.
 */
export function UseRolesNotice({ read, compact = false }: { read: UseQueryResult<UseRoleBindings>; compact?: boolean }) {
  const gained = read.data ? gainedUseRoles(read.data) : []
  if (gained.length > 0) {
    const roles = gained.map((role) => text.withNote(text.useRoles.labels[role] ?? role, role))
    return (
      <div data-testid="adoption-use-roles">
        {compact ? (
          <p className="text-xs text-busy-ink">{`${text.useRoles.title}: ${roles.join(text.separator)}`}</p>
        ) : (
          <Notice tone="warning" title={text.useRoles.title}>
            <ul className="list-disc pl-4">{roles.map((role) => <li key={role}>{role}</li>)}</ul>
            <p className="mt-1 text-xs">{text.useRoles.body}</p>
          </Notice>
        )}
      </div>
    )
  }
  if (read.isError && !isPlatformNotFound(read.error)) {
    return (
      <div data-testid="adoption-use-roles">
        {compact
          ? <p className="text-xs text-busy-ink">{`${text.useRoles.unreadable}。${text.useRoles.unreadableBody}`}</p>
          : <Notice tone="warning" title={text.useRoles.unreadable}>{text.useRoles.unreadableBody}</Notice>}
      </div>
    )
  }
  return null
}
