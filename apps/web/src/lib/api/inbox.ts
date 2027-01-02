import type { InboxItem } from '@garden/core/types'
import type {
  MeetingApprovalDecision,
  MeetingApprovalReview,
  MeetingApprovalSummary,
} from '@/lib/server/validation/meeting-approval'
import type {
  DecisionProposalReview,
  DecisionProposalSummary,
} from '@/lib/server/validation/decision-proposal'
import type { NeedsYouCounts } from '@/lib/server/validation/inbox-needs-you'
import { getApiTransport } from './state'

export function listInbox(params?: {
  workspace_id?: string
}): Promise<InboxItem[]> {
  const search = new URLSearchParams()
  if (params?.workspace_id) search.set('workspace_id', params.workspace_id)
  const suffix = search.size ? `?${search}` : ''
  return getApiTransport().request(`/api/inbox${suffix}`)
}

export function markInboxRead(id: string): Promise<{ ok: true }> {
  return getApiTransport().request(
    `/api/inbox/${encodeURIComponent(id)}/read`,
    { method: 'POST' },
  )
}

export function archiveInbox(id: string): Promise<{ ok: true }> {
  return getApiTransport().request(
    `/api/inbox/${encodeURIComponent(id)}/archive`,
    { method: 'POST' },
  )
}

export function markAllInboxRead(): Promise<{ count: number }> {
  return getApiTransport().request('/api/inbox/mark-all-read', {
    method: 'POST',
  })
}

export function archiveAllInbox(): Promise<{ count: number }> {
  return getApiTransport().request('/api/inbox/archive-all', {
    method: 'POST',
  })
}

export function archiveAllReadInbox(): Promise<{ count: number }> {
  return getApiTransport().request('/api/inbox/archive-all-read', {
    method: 'POST',
  })
}

export function archiveCompletedInbox(): Promise<{ count: number }> {
  return getApiTransport().request('/api/inbox/archive-completed', {
    method: 'POST',
  })
}

/**
 * Resolves an inbox approval by stable request ID. Server dispatches Garden
 * agent proposals to the dedicated ledger and connector approvals to the
 * legacy permission ledger, so the existing client contract stays unchanged.
 */
export function resolveBrainProposal(args: {
  id: string
  action: 'approve' | 'reject'
  reviewVersion?: number
}): Promise<{
  ok: true
  status: string
}> {
  return getApiTransport().request(
    `/api/brain/proposals/${encodeURIComponent(args.id)}/resolve`,
    {
      method: 'POST',
      body: JSON.stringify({
        action: args.action,
        ...(args.reviewVersion === undefined
          ? {}
          : { reviewVersion: args.reviewVersion }),
      }),
    },
  )
}

/** Search the current reviewer's visible Brain links by name. */
export function searchDecisionLinks(args: {
  id: string
  type: 'person' | 'project'
  q: string
  signal: AbortSignal
}): Promise<{ id: string; label: string }[]> {
  const params = new URLSearchParams({ type: args.type, q: args.q })
  return getApiTransport().request(
    `/api/brain/proposals/${encodeURIComponent(args.id)}/edit?${params}`,
    { cache: 'no-store', signal: args.signal },
  )
}

export function editBrainProposal(args: {
  id: string
  claim: string
  reviewVersion: number
  links?: {
    decidedByItemId: string | null
    aboutProjectItemId: string | null
  }
}): Promise<{
  ok: true
  proposal: {
    id: string
    claim: string
    reviewVersion: number
    decidedByLabel?: string
    aboutProjectLabel?: string
    links: {
      decidedByItemId: string | null
      aboutProjectItemId: string | null
    } | null
  }
}> {
  return getApiTransport().request(
    `/api/brain/proposals/${encodeURIComponent(args.id)}/edit`,
    {
      method: 'PATCH',
      body: JSON.stringify({
        claim: args.claim,
        reviewVersion: args.reviewVersion,
        ...(args.links === undefined ? {} : { links: args.links }),
      }),
    },
  )
}

/** Loads private decision content after the server checks the live source. */
export function getDecisionProposal(
  id: string,
  signal: AbortSignal,
): Promise<DecisionProposalReview> {
  return getApiTransport().request(
    `/api/brain/proposals/${encodeURIComponent(id)}`,
    { cache: 'no-store', signal },
  )
}

export function resolvePermissionRequest(args: {
  id: string
  approved: boolean
}): Promise<{
  ok: true
  invalidations: string[]
}> {
  return getApiTransport().request(
    `/api/permission-requests/${encodeURIComponent(args.id)}/resolve`,
    {
      method: 'POST',
      body: JSON.stringify({ approved: args.approved }),
    },
  )
}

/** Titles for pending meeting sharing cards, read from the Brain per request. */
export function listMeetingApprovalSummaries(
  signal: AbortSignal,
): Promise<MeetingApprovalSummary[]> {
  return getApiTransport().request('/api/meetings/approvals/summaries', {
    cache: 'no-store',
    signal,
  })
}

/** Loads private review content separately from persisted Inbox metadata. */
export function getMeetingApproval(
  id: string,
  signal: AbortSignal,
): Promise<MeetingApprovalReview> {
  return getApiTransport().request(
    `/api/meetings/approvals/${encodeURIComponent(id)}`,
    { cache: 'no-store', signal },
  )
}

/**
 * Binds a reviewer’s decision to the Drive version they read. A `deferred`
 * approval is committed; Calendar sync retries sharing it.
 */
export function resolveMeetingApproval(
  id: string,
  decision: MeetingApprovalDecision,
): Promise<{
  status: 'pending' | 'kept_private' | 'approved' | 'rejected'
  deferred?: true
}> {
  return getApiTransport().request(
    `/api/meetings/approvals/${encodeURIComponent(id)}/resolve`,
    { method: 'POST', body: JSON.stringify(decision) },
  )
}

/** Decision text for Inbox rows, read with the review screen's checks. */
export function listDecisionProposalSummaries(
  signal: AbortSignal,
): Promise<DecisionProposalSummary[]> {
  return getApiTransport().request('/api/brain/proposals/summaries', {
    cache: 'no-store',
    signal,
  })
}

/** Needs you counts across the whole Inbox, not one page of it. */
export function getNeedsYouCounts(
  signal: AbortSignal,
): Promise<NeedsYouCounts> {
  return getApiTransport().request('/api/inbox/needs-you', {
    cache: 'no-store',
    signal,
  })
}
