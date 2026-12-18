import { isOneOf } from '../../model/contracts/build'
import type { OpenValue } from '../../api/boundary'
import type { Proposal, ProposalPhase, ViewedRevisions } from '../../model/contracts/proposal'

/** Closed for good. A phase this console does not know is not closed. */
export function proposalTerminal(phase: OpenValue<ProposalPhase>): boolean {
  return isOneOf(phase, 'Applied', 'Rejected', 'Withdrawn', 'Expired')
}

/** Waiting for the owners or for the apply. A phase this console does not know is not known to be waiting. */
export function proposalWaiting(phase: OpenValue<ProposalPhase>): boolean {
  return isOneOf(phase, 'Proposed', 'Accepted', 'Applying')
}

/**
 * Whether Platform starts an improvement run (and takes a turn) under this proposal: while it is being drafted, was
 * sent back for changes, or could not be applied (ApplyFailed: a run re-submits it for review). Not when it awaits
 * review or apply, is closed, or is in a phase this console does not know.
 */
export function improvementAdmitted(phase: OpenValue<ProposalPhase> | undefined): boolean {
  return isOneOf(phase, 'Drafting', 'ChangesRequested', 'ApplyFailed')
}

/**
 * What the caller may do as a reviewer:
 * - `review`: decide (Accept, RequestChanges, Reject);
 * - `unsupported`: the caller reviews this proposal, but its phase, a decision
 *   or a revision is something this console does not know, so it cannot say
 *   what a decision would approve: the actions are shown disabled;
 * - `none`: not a reviewer, or the proposal is not awaiting review.
 * Authority is the principal subject: a reviewer is never matched by name.
 */
export type ReviewGate = 'review' | 'unsupported' | 'none'

export function reviewGate(proposal: Proposal, subject: string): ReviewGate {
  if (proposal.scopedAI) {
    // Reviewers are candidates only. The current decision is Platform's, never an inferred role or a self-review.
    if (proposal.proposer === subject || proposal.canDecide !== true || proposal.holdReason) return 'none'
  } else if (!proposal.reviewers.includes(subject)) return 'none'
  if (proposal.phase.kind === 'unknown') return 'unsupported'
  if (proposal.phase.value !== 'Proposed') return 'none'
  const unknownRevision = [proposal.base, proposal.head, proposal.headRevision].some((revision) => revision?.kind === 'unsupported')
  const unknownDecision = proposal.decisions.some((decision) => decision.decision.kind === 'unknown')
  return unknownRevision || unknownDecision ? 'unsupported' : 'review'
}

/** Only a pair supplied by the diff itself can identify what the reviewer actually read. */
export function viewedRevisions(proposal: Proposal, diff: ViewedRevisions | undefined): Required<ViewedRevisions> | undefined {
  if (!proposal.scopedAI || !diff?.viewedHeadSHA || !diff.viewedBaseSHA) return undefined
  if (proposal.headRevision?.kind !== 'supported' || proposal.base.kind !== 'supported') return undefined
  if (proposal.headRevision.value.gitCommit.sha !== diff.viewedHeadSHA || proposal.base.value.gitCommit.sha !== diff.viewedBaseSHA) return undefined
  return { viewedHeadSHA: diff.viewedHeadSHA, viewedBaseSHA: diff.viewedBaseSHA }
}

export function requestedChanges(proposal: Proposal): string | undefined {
  return isOneOf(proposal.phase, 'ChangesRequested')
    ? [...proposal.decisions].reverse().find((decision) => isOneOf(decision.decision, 'RequestChanges'))?.comment
    : undefined
}
