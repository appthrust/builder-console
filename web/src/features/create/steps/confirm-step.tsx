// Step 3 確認して作る: one sentence of what will be made, the answers, where
// the repository and its image go, and the 詳しい人向け pieces (ひな形
// choice, the image reference).
import { useEffect, type ReactNode } from 'react'
import { copy } from '../../../copy'
import { Button, Disclosure, focusHeading, Notice } from '../../../ui'
import { text } from '../copy'
import type { CreateValues } from '../form'
import { SummaryList } from './summary-list'

/** 作ったコードから: the image path from Platform's validation of the adoption, while it is read. */
export type AdoptionImage = { kind: 'checking' } | { kind: 'known'; path: string } | { kind: 'unknown' }

/**
 * The repository an earlier attempt made for this source (`created`, reused where it is), or that a readback found and
 * the user chose (`found`, reused the same way, never deleted from here), or sent a create for whose outcome is unknown
 * (`pending`, resent exactly there; `held` once that resend was refused or a readback hit awaits the user's choice:
 * nothing is sent and the wizard's notice says why); `checking` / `unknown` = progress saved without where it is,
 * being read back / not showable.
 */
export type KeptSourceState = 'created' | 'found' | 'pending' | 'held' | 'checking' | 'unknown'

export function ConfirmStep({
  values,
  details,
  url,
  groupName,
  shareText,
  templateName,
  sourceProblem,
  onChooseTemplate,
  newRepository,
  kept,
  onStartOver,
  startingOver,
  destinationBlocked,
  leftInPlace,
  adoptionImage,
}: {
  values: Pick<CreateValues, 'entry' | 'repository' | 'imageRef'>
  details: Pick<CreateValues, 'displayName' | 'description' | 'tags'>
  /** `https://<urlName>.<domain>`. */
  url: string | undefined
  /** The owner group's name; undefined = 自分だけ (no group). */
  groupName: string | undefined
  shareText: string
  templateName: string | undefined
  sourceProblem: string | undefined
  onChooseTemplate: () => void
  /** ひな形: where the repository is made and its image pushed: the resolved destination shown before 作る, or the earlier attempt's (`kept`). */
  newRepository?: { repository: string; image?: string }
  kept?: KeptSourceState
  /** `kept: 'unknown'`: leave the earlier repository unused and create a new one at the current destination. */
  onStartOver?: () => void
  startingOver?: boolean
  /** ひな形: no destination is resolved, so nothing is created. */
  destinationBlocked?: boolean
  /** An earlier repository the next attempt will not use and that is never deleted from here (`keptElsewhere`): where it is, when known. */
  leftInPlace?: { where?: string }
  adoptionImage?: AdoptionImage
}) {
  useEffect(() => {
    if (!sourceProblem) return
    focusHeading('create-template-problem')
    document.getElementById('create-template-problem')?.scrollIntoView({ block: 'nearest' })
  }, [sourceProblem])
  const mono = (value: string) => <span className="font-mono break-all">{value}</span>
  const adoptionImageValue = adoptionImage?.kind === 'known' ? mono(adoptionImage.path)
    : adoptionImage?.kind === 'checking' ? <span className="text-stone-500">{text.destination.imageChecking}</span>
      : <span className="text-stone-500">{text.destination.imageUnknown}</span>
  const rows: Array<[string, ReactNode]> = [
    ...(values.entry === 'template' && templateName ? [[copy.create.confirm.labels.template, templateName] as [string, ReactNode]] : []),
    ...(values.entry === 'template' && newRepository
      ? [
          [kept === 'created' ? text.destination.created : kept === 'found' ? text.destination.found : kept === 'pending' || kept === 'held' ? text.destination.pending : text.destination.repository, mono(newRepository.repository)],
          [text.destination.image, newRepository.image ? mono(newRepository.image) : <span className="text-stone-500">{text.destination.imageUnknown}</span>],
        ] as Array<[string, ReactNode]>
      : []),
    ...(values.entry === 'existing' && values.repository
      ? [[copy.create.confirm.labels.repository, mono(values.repository.fullName)], [text.destination.image, adoptionImageValue]] as Array<[string, ReactNode]>
      : []),
    [copy.create.details.name, details.displayName],
    [copy.create.confirm.labels.description, details.description || '—'],
    [copy.create.confirm.labels.tags, details.tags.length > 0 ? details.tags.join(text.tagSeparator) : '—'],
    [copy.create.details.group, groupName ?? text.personal.groupName],
    [copy.app.settings.share, shareText],
    [copy.create.confirm.url, <span className="font-mono">{url ?? '—'}</span>],
  ]
  return (
    <div className="space-y-5">
      {sourceProblem ? (
        <div id="create-template-problem" tabIndex={-1} className="focus:outline-none">
          <Notice tone="error" actions={<Button size="sm" onClick={onChooseTemplate}>{text.chooseTemplate}</Button>}>
            {sourceProblem}
          </Notice>
        </div>
      ) : null}
      {values.entry === 'template' && destinationBlocked ? (
        <div data-testid="create-destination-blocked"><Notice tone="warning">{text.destination.blocked}</Notice></div>
      ) : null}
      <p className="text-base leading-relaxed break-words text-stone-900" data-testid="confirm-summary">
        {groupName === undefined ? text.personal.summary(details.displayName, shareText) : copy.create.confirm.summary(details.displayName, groupName, shareText)}
      </p>
      <SummaryList rows={rows} />
      {leftInPlace && values.entry !== 'image' ? (
        <div data-testid="create-left-in-place"><Notice>{text.destination.leftInPlace(leftInPlace.where)}</Notice></div>
      ) : null}
      {kept && kept !== 'held' && values.entry !== 'image' ? (
        <div data-testid="create-kept-source">
          {kept === 'created' ? <Notice>{text.destination.createdNote}</Notice>
            : kept === 'found' ? <Notice>{text.destination.foundNote}</Notice>
              : kept === 'pending' ? <Notice tone="warning">{text.destination.pendingNote}</Notice>
                : kept === 'checking' ? <p role="status" className="text-sm text-stone-500">{text.destination.retainedChecking}</p>
                  : (
                    <Notice tone="warning" actions={onStartOver ? <Button size="sm" loading={startingOver} onClick={onStartOver}>{text.destination.startOver}</Button> : undefined}>
                      {text.destination.retainedUnknown}
                    </Notice>
                  )}
        </div>
      ) : null}
      {values.entry === 'image' ? (
        <Disclosure title={copy.create.advanced.toggle}>
          <p className="font-mono text-sm break-all text-stone-800">{values.imageRef.trim()}</p>
        </Disclosure>
      ) : null}
    </div>
  )
}
