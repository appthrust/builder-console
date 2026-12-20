import { useForm, useStore } from '@tanstack/react-form'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { buildGroupTree, flattenGroupTree, isUnknownPerson, managementGroupName, type BusinessApp, type Person } from '../../../model/contracts/console'
import { consoleKeys, useGroups, useMe } from '../../../api/queries/console'
import { copy } from '../../../copy'
import { movePerson } from '../../../model/access'
import { applicationIamMode } from '../../../model/application-iam'
import { audienceCopy } from '../../../copy/audience'
import { knownShare } from '../../../model/share'
import { ActionError, Avatar, Button, Field, GroupSelect, Notice, useUnsavedChangesGuard } from '../../../ui'
import { text } from '../copy'
import { ensurePerson, useUpdateApp } from '../mutations'
import { handoffText } from './manager-handoff-copy'
import { PersonSearch, personPickKey, SaveRow, SettingsCard } from './parts'
import { UnconfirmedNotice, useWriteConfirmation } from '../notices'

/**
 * 所属グループ and 担当者 (directory search to add). The department goes only to a group the caller belongs to (the
 * current one stays listed so it shows); it never changes who manages the app (`managementGroupId`, shown here) or
 * who can open it. Moving changes the page URL unless the app was born without one (`-/personal/<id>`). The owners are
 * the listing's and its sharing's; they never decide the Platform's development and operations admin (`managersShown`:
 * that section is on the page to point to).
 */
export function PlacementSection({ app, canEdit, managersShown }: { app: BusinessApp; canEdit: boolean; managersShown: boolean }) {
  const groups = useGroups().data
  const me = useMe().data
  const choices = useMemo(() => {
    const effective = new Set(me.effectiveGroupIds)
    return flattenGroupTree(buildGroupTree(groups.filter((group) => effective.has(group.id) || group.id === app.group?.id)))
  }, [groups, me.effectiveGroupIds, app.group?.id])
  const managing = managementGroupName(app, groups)
  // The path before the move, to say whether the page URL changed with it.
  const [movedFrom, setMovedFrom] = useState<string>()
  const queryClient = useQueryClient()
  const move = useUpdateApp(app)
  const owners = useUpdateApp(app)
  // Owner changes rewrite the share (a viewer who becomes an owner leaves it): only a known share can be written,
  // and never for an app whose users the Platform governs (the console server refuses that write).
  const platformGoverned = applicationIamMode(app) !== 'legacy'
  const share = platformGoverned ? undefined : knownShare(app.share)
  const setOwner = (id: string, role: 'editor' | 'remove') => {
    if (share) owners.mutate(movePerson({ owners: app.owners, share }, id, role))
  }
  const add = useMutation({
    mutationFn: ensurePerson,
    onSuccess: (person) => setOwner(person.id, 'editor'),
  })
  // A change whose answer could not be read may have happened: read the app back before offering more.
  const confirmation = useWriteConfirmation([move.error, owners.error], () => { move.reset(); owners.reset() }, () => queryClient.refetchQueries({ queryKey: consoleKeys.app(app.id), exact: true }))
  const ownersBusy = owners.isPending || add.isPending || confirmation.unconfirmed || !share
  const reachable = app.owners.filter((owner): owner is Person => !isUnknownPerson(owner))

  const form = useForm({
    // '' = no department yet: nothing to save until a group is chosen (a department is never removed here).
    defaultValues: { groupId: app.group?.id ?? '' },
    onSubmit: ({ value, formApi }) => {
      if (!value.groupId || formApi.state.isDefaultValue) return
      setMovedFrom(app.path)
      move.mutate({ groupId: value.groupId }, { onSuccess: (updated) => formApi.reset({ groupId: updated.group?.id ?? '' }) })
    },
  })
  const dirty = useStore(form.store, (state) => !state.isDefaultValue)
  useUnsavedChangesGuard(canEdit && dirty && !move.isPending, text.settings.unsaved(text.settings.placement))

  return (
    <SettingsCard id="owners" title={text.settings.placement} lead={text.settings.placementLead}>
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault()
          void form.handleSubmit()
        }}
        className="space-y-3"
      >
        <form.Field name="groupId">
          {(field) => (
            <Field id="settings-group" label={copy.app.settings.group} hint={canEdit ? text.settings.groupMembersOnly : undefined}>
              <GroupSelect
                id="settings-group"
                groups={choices}
                value={field.state.value || undefined}
                onChange={(groupId) => field.handleChange(groupId)}
                disabled={!canEdit}
                placeholder={copy.app.noGroup}
                className="sm:max-w-sm"
              />
            </Field>
          )}
        </form.Field>
        {managing ? (
          <p className="text-sm text-stone-600" data-testid="managing-group">
            <span className="block font-medium text-stone-800">{text.settings.managedBy}</span>
            {text.settings.managedByValue(managing)}
          </p>
        ) : null}
        <form.Subscribe selector={(state) => Boolean(state.values.groupId)}>
          {(chosen) => <SaveRow pending={move.isPending} disabled={!canEdit || !dirty || !chosen || confirmation.unconfirmed} saved={false} label={app.group ? text.settings.moveSave : text.settings.assignSave} />}
        </form.Subscribe>
        {move.isSuccess ? <Notice tone="success">{move.data.path === movedFrom ? text.settings.movedKeptUrl : text.settings.moved}</Notice> : null}
        {confirmation.unconfirmed ? <UnconfirmedNotice onConfirm={() => void confirmation.confirm()} confirming={confirmation.confirming} /> : move.isError ? <ActionError error={move.error} /> : null}
      </form>

      <div className="mt-6 border-t border-stone-100 pt-5">
        <h3 className="text-sm font-medium text-stone-800">{copy.app.settings.owners}</h3>
        <p className="mt-0.5 text-xs text-stone-500">{copy.app.settings.ownersHint}</p>
        <p className="mt-1 text-xs text-stone-500" data-testid="owners-listing-only">
          {handoffText.listingNote}
          {managersShown ? <> <a href="#managers" className="text-accent-strong hover:underline focus-visible:outline-2 focus-visible:outline-accent">{handoffText.listingLink}</a></> : null}
        </p>
        <ul className="mt-3 divide-y divide-stone-100 rounded-md border border-stone-200" data-testid="owners">
          {app.owners.map((owner) => {
            const name = isUnknownPerson(owner) ? copy.common.unknownPerson : owner.displayName
            return (
            <li key={owner.id} className="flex items-center gap-3 px-3 py-2.5">
              {isUnknownPerson(owner) ? null : <Avatar person={owner} size="sm" />}
              <span className="min-w-0 flex-1">
                <span className={isUnknownPerson(owner) ? 'block truncate text-sm text-stone-500' : 'block truncate text-sm text-stone-900'}>{name}</span>
                {isUnknownPerson(owner) ? null : <span className="block truncate text-xs text-stone-500">{owner.email}</span>}
              </span>
              {canEdit && app.owners.length > 1 ? (
                <Button
                  size="sm"
                  tone="ghost"
                  icon={<X />}
                  disabled={ownersBusy}
                  onClick={() => setOwner(owner.id, 'remove')}
                  aria-label={copy.app.settings.ownerRemove(name)}
                >
                  {copy.app.settings.ownerRemoveShort}
                </Button>
              ) : null}
            </li>
            )
          })}
        </ul>
        {canEdit && !share ? <Notice tone="warning">{platformGoverned ? audienceCopy.ownersManaged : text.unsupported.share}</Notice> : null}
        {canEdit && app.owners.length === 1 ? <p className="mt-2 text-xs text-stone-500">{text.settings.ownerLast}</p> : null}
        {canEdit ? (
          <div className="mt-4 sm:max-w-md">
            <PersonSearch
              id="settings-owner-search"
              label={copy.app.settings.ownerAdd}
              actionLabel={text.settings.ownerAddShort}
              takenEmails={reachable.map((owner) => owner.email.toLowerCase())}
              takenLabel={text.settings.ownerAlready}
              pending={ownersBusy ? add.variables ? personPickKey(add.variables) : '' : undefined}
              onPick={(pick) => add.mutate(pick)}
              disabled={confirmation.unconfirmed || !share}
            />
          </div>
        ) : null}
        {!confirmation.unconfirmed && (add.isError || owners.isError) ? (
          <div className="mt-3">
            <ActionError error={add.error ?? owners.error} />
          </div>
        ) : null}
      </div>
    </SettingsCard>
  )
}
