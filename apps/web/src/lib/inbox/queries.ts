import { queryOptions, type QueryClient } from '@tanstack/react-query'
import type { InboxItem } from '@garden/core/types'
import { api, type InboxPage } from '@/lib/api'

const INBOX_REFRESH_MS = 15_000

/** The inbox cache keeps the first page plus any pages loaded with Load more. */
export type InboxListData = InboxPage & { pageCount?: number }

export const inboxKeys = {
  all: (wsId: string) => ['inbox', wsId] as const,
  list: (wsId: string) => [...inboxKeys.all(wsId), 'list'] as const,
}

// Pure thread helpers live in ./threads so server code can use them without
// the client API transport.
export {
  deduplicateInboxItems,
  groupInboxItems,
  type InboxThread,
} from './threads'

/** Appends one page, keeping the first copy of each card. */
export function mergeInboxItems(
  current: readonly InboxItem[],
  next: readonly InboxItem[],
): InboxItem[] {
  const seen = new Set<string>()
  return [...current, ...next].filter((item) => {
    if (seen.has(item.id)) return false
    seen.add(item.id)
    return true
  })
}

/**
 * Reads as many pages as the cache already shows, following each fresh cursor
 * from the first page. A new card at the head of the log can otherwise leave
 * a gap between the refreshed first page and the older pages loaded after it.
 */
async function loadInboxPages(
  client: QueryClient,
  wsId: string,
): Promise<InboxListData> {
  const target = Math.max(
    1,
    client.getQueryData<InboxListData>(inboxKeys.list(wsId))?.pageCount ?? 1,
  )
  const first = await api.listInbox({ workspace_id: wsId })
  let items = mergeInboxItems([], first.items)
  let nextCursor = first.nextCursor
  let pageCount = 1
  while (pageCount < target && nextCursor !== null) {
    const page = await api.listInbox({
      workspace_id: wsId,
      cursor: nextCursor,
    })
    items = mergeInboxItems(items, page.items)
    nextCursor = page.nextCursor
    pageCount += 1
  }
  return { items, nextCursor, pageCount }
}

export function inboxListOptions(wsId: string) {
  return queryOptions({
    queryKey: inboxKeys.list(wsId),
    queryFn: ({ client }) => loadInboxPages(client, wsId),
    staleTime: 30_000,
    // Refreshing every loaded page every 15 seconds would be expensive, so
    // polling stops once Load more has extended the list. Mutations and
    // explicit invalidation still rebase every loaded page.
    refetchInterval: (query) =>
      (query.state.data?.pageCount ?? 1) > 1 ? false : INBOX_REFRESH_MS,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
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
