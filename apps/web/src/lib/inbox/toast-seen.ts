import type { InboxItem } from '@garden/core/types'

const seenInboxToastIds = new Set<string>()

export function selectInboxToastItems(
  seen: ReadonlySet<string>,
  items: InboxItem[],
): InboxItem[] {
  return items.filter(
    (item) =>
      !item.read &&
      !item.archived &&
      item.severity === 'action_required' &&
      !seen.has(item.id),
  )
}

export function markInboxToastItemsSeen(items: readonly InboxItem[]) {
  for (const item of items) seenInboxToastIds.add(item.id)
}

export function isInboxToastItemSeen(id: string): boolean {
  return seenInboxToastIds.has(id)
}

/** The shared seen set used by the toast subscriber. */
export const inboxToastSeenIds: ReadonlySet<string> = seenInboxToastIds
