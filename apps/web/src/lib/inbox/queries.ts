import { queryOptions, type QueryClient } from '@tanstack/react-query'
import type { InboxItem } from '@garden/core/types'
import { api, type InboxPage } from '@/lib/api'

const INBOX_REFRESH_MS = 15_000

/** The inbox cache keeps the first page plus any pages loaded with Load more. */
export type InboxListData = InboxPage & {
  pageCount?: number
  /** The cursor at the end of page one, to notice when the head has moved. */
  firstNextCursor?: string | null
}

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
 * Refreshes the inbox cache. With one page loaded it reads just the first page.
 * After Load more, an unchanged head keeps the cached older pages and merges
 * the fresh first page into them; a head change (a new card or a card leaving
 * the first page) rebuilds every loaded page from the fresh cursor, so no card
 * falls between the page boundaries.
 */
async function loadInboxPages(
  client: QueryClient,
  wsId: string,
): Promise<InboxListData> {
  const current = client.getQueryData<InboxListData>(inboxKeys.list(wsId))
  const target = Math.max(1, current?.pageCount ?? 1)
  const first = await api.listInbox({ workspace_id: wsId })
  if (!current || target === 1) {
    return {
      items: mergeInboxItems([], first.items),
      nextCursor: first.nextCursor,
      pageCount: 1,
      firstNextCursor: first.nextCursor,
    }
  }
  if (current.firstNextCursor === first.nextCursor) {
    return {
      ...current,
      items: mergeInboxItems(first.items, current.items),
      pageCount: target,
      firstNextCursor: first.nextCursor,
    }
  }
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
  return {
    items,
    nextCursor,
    pageCount,
    firstNextCursor: first.nextCursor,
  }
}

export function inboxListOptions(wsId: string) {
  return queryOptions({
    queryKey: inboxKeys.list(wsId),
    queryFn: ({ client }) => loadInboxPages(client, wsId),
    staleTime: 30_000,
    refetchInterval: INBOX_REFRESH_MS,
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
