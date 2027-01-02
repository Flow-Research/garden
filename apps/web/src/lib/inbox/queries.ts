import type { QueryClient } from '@tanstack/react-query'
import { queryOptions } from '@tanstack/react-query'
import type { InboxItem } from '@garden/core/types'
import { api } from '@/lib/api'

const INBOX_REFRESH_MS = 15_000

export const inboxKeys = {
  all: (wsId: string) => ['inbox', wsId] as const,
  list: (wsId: string) => [...inboxKeys.all(wsId), 'list'] as const,
  needsYou: (wsId: string) => [...inboxKeys.all(wsId), 'needs-you'] as const,
  decisionSummaries: (wsId: string) =>
    [...inboxKeys.all(wsId), 'decision-proposal-summaries'] as const,
}

/**
 * Refetches the Inbox list, then the Needs you count. Call it after anything
 * answers or removes an item. Reading the list archives items that were
 * answered elsewhere, so the count waits for that read to finish.
 */
export async function refreshInboxAndCount(
  qc: QueryClient,
  wsId: string,
): Promise<void> {
  await qc.invalidateQueries({
    queryKey: inboxKeys.list(wsId),
    exact: true,
    refetchType: 'all',
  })
  await qc.invalidateQueries({
    queryKey: inboxKeys.needsYou(wsId),
    exact: true,
  })
}

// Pure thread helpers live in ./threads so server code can use them without
// the client API transport.
export {
  deduplicateInboxItems,
  groupInboxItems,
  type InboxThread,
} from './threads'

/**
 * The Needs you number for the tab, sidebar badge and Home. It counts the
 * whole Inbox, so it can be higher than the rows the list has loaded.
 */
export function needsYouCountsOptions(wsId: string) {
  return queryOptions({
    queryKey: inboxKeys.needsYou(wsId),
    queryFn: ({ signal }) => api.getNeedsYouCounts(signal),
    staleTime: INBOX_REFRESH_MS,
    refetchInterval: INBOX_REFRESH_MS,
    refetchOnWindowFocus: false,
  })
}

export function inboxListOptions(wsId: string) {
  return queryOptions({
    queryKey: inboxKeys.list(wsId),
    queryFn: () => api.listInbox({ workspace_id: wsId }),
    staleTime: 30_000,
    refetchInterval: INBOX_REFRESH_MS,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
  })
}

/**
 * Meeting card titles live only in the Brain. They refresh with the list, and
 * a failed read leaves the cards on their generic titles.
 */
export function meetingApprovalSummariesOptions(
  wsId: string,
  enabled: boolean,
) {
  return queryOptions({
    queryKey: [...inboxKeys.all(wsId), 'meeting-approval-summaries'],
    queryFn: ({ signal }) => api.listMeetingApprovalSummaries(signal),
    enabled,
    staleTime: INBOX_REFRESH_MS,
    refetchInterval: INBOX_REFRESH_MS,
    refetchOnWindowFocus: false,
    retry: false,
  })
}

/**
 * Decision text lives only in the Brain. It refreshes with the list, and a
 * failed read leaves the rows on their plain wording.
 */
export function decisionProposalSummariesOptions(
  wsId: string,
  enabled: boolean,
) {
  return queryOptions({
    queryKey: inboxKeys.decisionSummaries(wsId),
    queryFn: ({ signal }) => api.listDecisionProposalSummaries(signal),
    enabled,
    staleTime: INBOX_REFRESH_MS,
    refetchInterval: INBOX_REFRESH_MS,
    refetchOnWindowFocus: false,
    retry: false,
  })
}

/** Reuse one reviewer’s preloaded copy only within the Inbox refresh window. */
export function meetingApprovalOptions(item: InboxItem, approvalId: string) {
  return queryOptions({
    queryKey: [
      ...inboxKeys.all(item.workspace_id),
      'meeting-approval',
      item.recipient_id,
      item.id,
      approvalId,
    ],
    queryFn: ({ signal }) => api.getMeetingApproval(approvalId, signal),
    staleTime: INBOX_REFRESH_MS,
    gcTime: INBOX_REFRESH_MS,
    retry: false,
  })
}

/** Reuse private decision details only for this reviewer and Inbox item. */
export function decisionProposalOptions(item: InboxItem, proposalId: string) {
  return queryOptions({
    queryKey: [
      ...inboxKeys.all(item.workspace_id),
      'decision-proposal',
      item.recipient_id,
      item.id,
      proposalId,
    ],
    queryFn: ({ signal }) => api.getDecisionProposal(proposalId, signal),
    // The publisher settles an approval in the background; an open card
    // follows it until it is published or failed.
    refetchInterval: (query) =>
      query.state.data?.publishStatus === 'pending' ? INBOX_REFRESH_MS : false,
    staleTime: INBOX_REFRESH_MS,
    gcTime: INBOX_REFRESH_MS,
    retry: false,
  })
}
