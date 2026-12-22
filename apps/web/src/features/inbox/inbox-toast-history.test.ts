import { QueryClient } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import type { InboxItem } from '@garden/core/types'
import { inboxKeys } from '@/lib/inbox/queries'

const toastSpy = vi.hoisted(() => vi.fn())

vi.mock('sonner', () => ({ toast: toastSpy }))

import { markInboxToastItemsSeen, subscribeInboxToasts } from './inbox-toast'

function inboxItem(overrides: Partial<InboxItem>): InboxItem {
  return {
    id: 'inbox-item',
    workspace_id: 'workspace-history',
    recipient_type: 'member',
    recipient_id: 'member-1',
    actor_type: 'agent',
    actor_id: 'agent-1',
    type: 'meeting_approval',
    severity: 'action_required',
    issue_id: null,
    title: 'Approval',
    body: null,
    issue_status: null,
    read: false,
    archived: false,
    created_at: '2026-09-17T10:00:00.000Z',
    details: null,
    ...overrides,
  }
}

describe('inbox toast history', () => {
  it('marks loaded older cards as seen and still toasts a later arrival', () => {
    toastSpy.mockClear()
    const queryClient = new QueryClient()
    const key = inboxKeys.list('workspace-history')
    const unsubscribe = subscribeInboxToasts({
      queryClient,
      workspaceId: 'workspace-history',
      onOpen: () => {},
    })
    const first = inboxItem({ id: 'approval-1' })
    queryClient.setQueryData(key, { items: [first], nextCursor: 'page-2' })
    expect(toastSpy).not.toHaveBeenCalled()

    const older = [
      inboxItem({ id: 'approval-2' }),
      inboxItem({ id: 'approval-3' }),
      inboxItem({ id: 'approval-4' }),
      inboxItem({ id: 'approval-5' }),
      inboxItem({ id: 'approval-6' }),
    ]
    markInboxToastItemsSeen(older)
    queryClient.setQueryData(key, {
      items: [first, ...older],
      nextCursor: null,
    })
    expect(toastSpy).not.toHaveBeenCalled()

    queryClient.setQueryData(key, {
      items: [
        inboxItem({ id: 'approval-new', title: 'New approval' }),
        first,
        ...older,
      ],
      nextCursor: null,
    })
    expect(toastSpy).toHaveBeenCalledTimes(1)
    expect(toastSpy.mock.calls[0]?.[0]).toBe('New approval')
    unsubscribe()
  })
})
