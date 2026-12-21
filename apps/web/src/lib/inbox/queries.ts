import { queryOptions, type QueryClient } from '@tanstack/react-query'
import { Result } from 'better-result'
import type { InboxItem } from '@garden/core/types'
import { api, ApiError, type InboxPage } from '@/lib/api'

const INBOX_REFRESH_MS = 15_000

/** The inbox cache keeps the first page plus any pages loaded with Load more. */
export type InboxListData = InboxPage & {
  pageCount?: number
  /** The cursor at the end of page one, to notice when the head has moved. */
  firstNextCursor?: string | null
  /** IDs returned by page one, so a refresh can replace that page's cards. */
  firstPageIds?: readonly string[]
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

/** Whether a review read says the notes are gone or moved on. */
export function isMeetingApprovalUnavailable(error: unknown): boolean {
  return (
    error instanceof ApiError && (error.status === 404 || error.status === 409)
  )
}

function pageIds(items: readonly InboxItem[]): string[] {
  return items.map((item) => item.id)
}

async function revalidateOlderInboxItems(
  items: readonly InboxItem[],
  workspaceId: string,
  signal: AbortSignal | undefined,
): Promise<InboxItem[]> {
  const checked = await Promise.all(
    items.map(async (item) => {
      const approvalId =
        item.type === 'meeting_approval' ? item.details?.approval_id : undefined
      if (!approvalId) return item
      const result = await Result.tryPromise({
        try: () =>
          api.getMeetingApproval(
            approvalId,
            signal ?? new AbortController().signal,
            workspaceId,
          ),
        catch: (error) => error,
      })
      return result.isErr() && isMeetingApprovalUnavailable(result.error)
        ? null
        : item
    }),
  )
  return checked.filter((item): item is InboxItem => item !== null)
}

function removeMissingApprovalDetails(
  client: QueryClient,
  previousItems: readonly InboxItem[],
  nextItems: readonly InboxItem[],
) {
  const nextIds = new Set(nextItems.map((item) => item.id))
  for (const item of previousItems) {
    if (item.type !== 'meeting_approval' || nextIds.has(item.id)) continue
    const approvalId = item.details?.approval_id
    if (!approvalId) continue
    client.removeQueries({
      queryKey: meetingApprovalOptions(item, approvalId).queryKey,
    })
  }
}

/**
 * Refreshes the inbox cache. With one page loaded it reads just the first page.
 * After Load more, an unchanged head replaces page one, merges the cached older
 * pages, and revalidates approvals on those older pages. A head change rebuilds
 * every loaded page from the fresh cursor, so no card falls between boundaries.
 */
async function loadInboxPages(
  client: QueryClient,
  wsId: string,
  signal?: AbortSignal,
): Promise<InboxListData> {
  const current = client.getQueryData<InboxListData>(inboxKeys.list(wsId))
  const target = Math.max(1, current?.pageCount ?? 1)
  const first = await api.listInbox({ workspace_id: wsId })
  const freshFirst = mergeInboxItems([], first.items)
  const firstNextCursor = first.nextCursor
  const freshFirstPageIds = pageIds(freshFirst)

  if (!current || target === 1) {
    return {
      items: freshFirst,
      nextCursor: firstNextCursor,
      pageCount: 1,
      firstNextCursor,
      firstPageIds: freshFirstPageIds,
    }
  }

  if (
    current.firstNextCursor === firstNextCursor &&
    current.firstPageIds !== undefined
  ) {
    const previousFirstIds = new Set(current.firstPageIds)
    const freshFirstIds = new Set(freshFirstPageIds)
    const olderItems = current.items.filter(
      (item) => !previousFirstIds.has(item.id) && !freshFirstIds.has(item.id),
    )
    const older = await revalidateOlderInboxItems(olderItems, wsId, signal)
    const items = mergeInboxItems(freshFirst, older)
    removeMissingApprovalDetails(client, current.items, items)
    return {
      items,
      nextCursor: current.nextCursor,
      pageCount: target,
      firstNextCursor,
      firstPageIds: freshFirstPageIds,
    }
  }

  let items = freshFirst
  let nextCursor = firstNextCursor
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
  removeMissingApprovalDetails(client, current.items, items)
  return {
    items,
    nextCursor,
    pageCount,
    firstNextCursor,
    firstPageIds: freshFirstPageIds,
  }
}

export function inboxListOptions(wsId: string) {
  return queryOptions({
    queryKey: inboxKeys.list(wsId),
    queryFn: ({ client, signal }) => loadInboxPages(client, wsId, signal),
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
    queryFn: ({ signal }) =>
      api.getMeetingApproval(approvalId, signal, item.workspace_id),
    staleTime: INBOX_REFRESH_MS,
    gcTime: INBOX_REFRESH_MS,
    retry: false,
  })
}
