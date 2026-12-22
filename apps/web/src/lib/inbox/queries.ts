import { queryOptions, type QueryClient } from '@tanstack/react-query'
import { Result } from 'better-result'
import type { InboxItem } from '@garden/core/types'
import { api, ApiError, type InboxPage } from '@/lib/api'
import { markInboxToastItemsSeen } from './toast-seen'

const INBOX_REFRESH_MS = 15_000
const OLDER_APPROVAL_REVALIDATE_MS = 60_000

/** The inbox cache keeps the first page plus any pages loaded with Load more. */
export type InboxListData = InboxPage & {
  pageCount?: number
  /** The cursor at the end of page one, to notice when the head has moved. */
  firstNextCursor?: string | null
  /** IDs returned by page one, so a refresh can replace that page's cards. */
  firstPageIds?: readonly string[]
  /** When older approval cards were last checked for stale review content. */
  olderCheckedAt?: number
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

function approvalIdOf(item: InboxItem): string | undefined {
  return item.type === 'meeting_approval'
    ? item.details?.approval_id
    : undefined
}

/** Older approval metadata is revalidated at most once per minute. */
async function findUnavailableApprovalItems(
  items: readonly InboxItem[],
  workspaceId: string,
  signal: AbortSignal | undefined,
): Promise<InboxItem[]> {
  const unavailable: InboxItem[] = []
  for (const item of items) {
    if (signal?.aborted) break
    const approvalId = approvalIdOf(item)
    if (!approvalId) continue
    const result = await Result.tryPromise({
      try: () =>
        api.getMeetingApproval(
          approvalId,
          signal ?? new AbortController().signal,
          workspaceId,
        ),
      catch: (error) => error,
    })
    if (result.isErr() && isMeetingApprovalUnavailable(result.error))
      unavailable.push(item)
  }
  return unavailable
}

type OlderPages = {
  items: InboxItem[]
  nextCursor: string | null
  pageCount: number
  /** Cards returned after page one, used to seed the seen-toast set. */
  exposed: InboxItem[]
}

/** Replays pages two through the loaded target from one stable first cursor. */
async function loadOlderPages(
  workspaceId: string,
  firstNextCursor: string | null,
  target: number,
): Promise<OlderPages> {
  let items: InboxItem[] = []
  let nextCursor = firstNextCursor
  let pageCount = 1
  const exposed: InboxItem[] = []
  while (pageCount < target && nextCursor !== null) {
    const page = await api.listInbox({
      workspace_id: workspaceId,
      cursor: nextCursor,
    })
    items = mergeInboxItems(items, page.items)
    exposed.push(...page.items)
    nextCursor = page.nextCursor
    pageCount += 1
  }
  return { items, nextCursor, pageCount, exposed }
}

function clearApprovalDetail(client: QueryClient, item: InboxItem) {
  const approvalId = approvalIdOf(item)
  if (!approvalId) return
  client.removeQueries({
    queryKey: meetingApprovalOptions(item, approvalId).queryKey,
  })
}

function removeMissingApprovalDetails(
  client: QueryClient,
  previousItems: readonly InboxItem[],
  nextItems: readonly InboxItem[],
) {
  const nextIds = new Set(nextItems.map((item) => item.id))
  for (const item of previousItems) {
    if (item.type !== 'meeting_approval' || nextIds.has(item.id)) continue
    clearApprovalDetail(client, item)
  }
}

/**
 * Refreshes the inbox cache. With one page loaded it reads just the first page.
 * After Load more, an unchanged head normally replaces page one and keeps the
 * cached older pages, checking older approval metadata at most once a minute.
 * A 404 or 409 from that check triggers one authoritative list read of the
 * older pages, so a pending approval with stale review content stays listed
 * while removed or decided approvals disappear. Invalidation and head changes
 * rebuild every loaded page from the fresh cursor, keeping boundary and
 * duplicate safeguards.
 */
async function loadInboxPages(
  client: QueryClient,
  wsId: string,
  signal?: AbortSignal,
): Promise<InboxListData> {
  const current = client.getQueryData<InboxListData>(inboxKeys.list(wsId))
  const target = Math.max(1, current?.pageCount ?? 1)
  const invalidated =
    client.getQueryState(inboxKeys.list(wsId))?.isInvalidated === true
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
    !invalidated &&
    current.firstNextCursor === firstNextCursor &&
    current.firstPageIds !== undefined
  ) {
    const previousFirstIds = new Set(current.firstPageIds)
    const freshFirstIds = new Set(freshFirstPageIds)
    let older = current.items.filter(
      (item) => !previousFirstIds.has(item.id) && !freshFirstIds.has(item.id),
    )
    let nextCursor = current.nextCursor
    let pageCount = target
    const now = Date.now()
    const shouldCheck =
      current.olderCheckedAt === undefined ||
      now - current.olderCheckedAt >= OLDER_APPROVAL_REVALIDATE_MS

    if (shouldCheck) {
      const unavailable = await findUnavailableApprovalItems(
        older,
        wsId,
        signal,
      )
      if (unavailable.length > 0) {
        const authoritative = await Result.tryPromise({
          try: () => loadOlderPages(wsId, firstNextCursor, target),
          catch: (error) => error,
        })
        if (authoritative.isOk()) {
          const presentIds = new Set(
            authoritative.value.items.map((item) => item.id),
          )
          for (const item of unavailable) {
            if (presentIds.has(item.id)) clearApprovalDetail(client, item)
          }
          older = mergeInboxItems([], authoritative.value.items)
          nextCursor = authoritative.value.nextCursor
          pageCount = authoritative.value.pageCount
        } else {
          // If the list cannot be read, keep the cards and clear any review
          // content that failed so the next check can settle them.
          for (const item of unavailable) clearApprovalDetail(client, item)
        }
      }
    }

    const items = mergeInboxItems(freshFirst, older)
    removeMissingApprovalDetails(client, current.items, items)
    return {
      items,
      nextCursor,
      pageCount,
      firstNextCursor,
      firstPageIds: freshFirstPageIds,
      olderCheckedAt: shouldCheck ? now : current.olderCheckedAt,
    }
  }

  const olderPages = await loadOlderPages(wsId, firstNextCursor, target)
  // The rebuilt older pages are history the user has not seen. Mark them
  // before publishing the cache so the toast subscriber only reacts to page
  // one, which stays eligible for a real new notification.
  markInboxToastItemsSeen(olderPages.exposed)
  const items = mergeInboxItems(freshFirst, olderPages.items)
  removeMissingApprovalDetails(client, current?.items ?? [], items)
  return {
    items,
    nextCursor: olderPages.nextCursor,
    pageCount: olderPages.pageCount,
    firstNextCursor,
    firstPageIds: freshFirstPageIds,
    olderCheckedAt: Date.now(),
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
