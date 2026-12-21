import type { QueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { deduplicateInboxItems, inboxKeys } from '@/lib/inbox/queries'
import {
  inboxToastSeenIds,
  markInboxToastItemsSeen,
  selectInboxToastItems,
} from '@/lib/inbox/toast-seen'
import type { InboxPage } from '@/lib/api/inbox'

export { markInboxToastItemsSeen, selectInboxToastItems }

let inboxToastPrimed = false

export function subscribeInboxToasts(args: {
  queryClient: QueryClient
  workspaceId: string
  onOpen: () => void
}): () => void {
  const { queryClient, workspaceId, onOpen } = args
  return queryClient.getQueryCache().subscribe((event) => {
    if (event.query.queryKey[0] !== 'inbox') return
    const page = queryClient.getQueryData<InboxPage>(
      inboxKeys.list(workspaceId),
    )
    if (!page) return
    const unread = deduplicateInboxItems(page.items).filter(
      (item) => !item.read,
    )
    if (!inboxToastPrimed) {
      inboxToastPrimed = true
      markInboxToastItemsSeen(unread)
      return
    }
    const fresh = selectInboxToastItems(inboxToastSeenIds, unread)
    markInboxToastItemsSeen(unread)
    for (const item of fresh) {
      toast(item.title, {
        id: item.id,
        description: item.body ?? undefined,
        action: { label: 'Open inbox', onClick: onOpen },
      })
    }
  })
}
