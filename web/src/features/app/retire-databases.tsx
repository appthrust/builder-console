// Each database a retirement keeps or stops at, as Platform describes it: shown only, never sent back.
import { Fragment, useId } from 'react'
import { StatusPill } from '../../ui'
import { retireText } from './retire-copy'
import { databaseProof, databaseReason, estimatedCents, retentionPeriod, type RetirementDatabase } from './retirement'

export function DatabaseCustody({ databases, testId }: { databases: readonly RetirementDatabase[]; testId: string }) {
  const id = useId()
  return (
    <section aria-labelledby={id} data-testid={testId}>
      <h3 id={id} className="text-sm font-medium text-stone-900">{retireText.databases.title}</h3>
      <ul className="mt-1.5 space-y-2">
        {databases.map((db) => <DatabaseEntry key={db.componentId} db={db} />)}
      </ul>
    </section>
  )
}

function DatabaseEntry({ db }: { db: RetirementDatabase }) {
  const id = useId()
  const words = retireText.databases
  const proof = databaseProof(db)
  const cents = estimatedCents(db)
  const rows: Array<[label: string, value: string]> = [
    [words.labels.protection, words.protection[db.protection]],
    [words.labels.custodian, words.custodian[db.custodian]],
    [words.labels.retention, db.retentionSeconds === undefined ? words.unknownRetention : retentionPeriod(db.retentionSeconds)],
    // No restore has been proven here: an approved snapshot has a procedure, any other claim is said as unverified.
    [words.labels.restore, db.restore === 'unavailable' ? words.restore.unavailable : proof === 'snapshot' ? words.restore.planned : words.restore.unconfirmed],
    [words.labels.cost, db.costEstimate !== 'estimated' ? words.cost[db.costEstimate] : cents === undefined ? words.cost.missing : words.cost.estimated(cents)],
    [words.labels.reason, words.reason[databaseReason(db)]],
  ]
  return (
    <li aria-labelledby={id} className="rounded-lg border border-stone-200 px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span id={id} className="min-w-0 break-words font-medium text-stone-900">{words.name(db.componentId)}</span>
        <StatusPill status={proof === 'unproven' ? 'failed' : 'unknown'} label={proof === 'kept' ? words.kept : proof === 'snapshot' ? words.snapshot : words.blocked} />
      </div>
      <dl className="mt-1.5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-sm">
        {rows.map(([label, value]) => (
          <Fragment key={label}>
            <dt className="text-stone-500">{label}</dt>
            <dd className="break-words text-stone-800">{value}</dd>
          </Fragment>
        ))}
      </dl>
    </li>
  )
}
