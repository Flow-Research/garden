import type { InboxItem } from '@garden/core/types'
import type {
  MeetingApprovalDecision,
  MeetingApprovalReview,
} from '@/lib/server/validation/meeting-approval'
import { getApiTransport } from './state'

export interface InboxPage {
  readonly items: InboxItem[]
  readonly nextCursor: string | null
}

export function listInbox(params?: {
  workspace_id?: string
  cursor?: string
}): Promise<InboxPage> {
  const search = new URLSearchParams()
  if (params?.workspace_id) search.set('workspace_id', params.workspace_id)
  if (params?.cursor) search.set('cursor', params.cursor)
  const suffix = search.size ? `?${search}` : ''
  // A refresh can outlive a workspace switch. Pinning the header keeps every
  // page of the query in the workspace named in its URL and cache key.
  const init = params?.workspace_id
    ? { headers: { 'X-Workspace-ID': params.workspace_id } }
    : undefined
  return getApiTransport().request(`/api/inbox${suffix}`, init)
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
  return getApiTransport().request('/api/inbox/archive-all', { method: 'POST' })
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
}): Promise<{
  ok: true
  status: string
}> {
  return getApiTransport().request(
    `/api/brain/proposals/${encodeURIComponent(args.id)}/resolve`,
    {
      method: 'POST',
      body: JSON.stringify({ action: args.action }),
    },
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

/** Loads private review content separately from persisted Inbox metadata. */
export function getMeetingApproval(
  id: string,
  signal: AbortSignal,
  workspaceId?: string,
): Promise<MeetingApprovalReview> {
  return getApiTransport().request(
    `/api/meetings/approvals/${encodeURIComponent(id)}`,
    {
      cache: 'no-store',
      signal,
      ...(workspaceId ? { headers: { 'X-Workspace-ID': workspaceId } } : {}),
    },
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
