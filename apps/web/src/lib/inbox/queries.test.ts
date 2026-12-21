import { QueryClient } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { InboxItem } from '@garden/core/types'
import { ApiError } from '@/lib/api/errors'

const listInbox = vi.hoisted(() => vi.fn())
const getMeetingApproval = vi.hoisted(() => vi.fn())

vi.mock('@/lib/api', async () => {
  const { ApiError } = await import('@/lib/api/errors')
  return {
    ApiError,
    api: { listInbox, getMeetingApproval },
  }
})

import {
  deduplicateInboxItems,
  groupInboxItems,
  inboxKeys,
  inboxListOptions,
  meetingApprovalOptions,
  mergeInboxItems,
} from './queries'
import { isInboxToastItemSeen } from './toast-seen'

function inboxItem(overrides: Partial<InboxItem>): InboxItem {
  return {
    id: 'inbox-item',
    workspace_id: 'workspace-1',
    recipient_type: 'member',
    recipient_id: 'member-1',
    actor_type: 'agent',
    actor_id: 'agent-1',
    type: 'new_comment',
    severity: 'attention',
    issue_id: 'issue-1',
    title: 'API notification',
    body: 'Message from the API',
    issue_status: 'in_progress',
    read: false,
    archived: false,
    created_at: '2026-09-17T10:00:00.000Z',
    details: null,
    ...overrides,
  }
}

function meetingReview(body: string) {
  return {
    stage: 'admin' as const,
    meetings: [],
    syncing: 0,
    label: 'Notes',
    body,
    modifiedTime: '2026-12-21T00:00:00.000Z',
  }
}

describe('inbox queries', () => {
  beforeEach(() => {
    listInbox.mockReset()
    getMeetingApproval.mockReset()
  })

  it('loads inbox items for the requested workspace', async () => {
    const page = {
      items: [inboxItem({ id: 'api-item' })],
      nextCursor: null,
    }
    listInbox.mockResolvedValue(page)

    const options = inboxListOptions('workspace-1')
    const result = await options.queryFn!({
      client: new QueryClient(),
      queryKey: options.queryKey,
      signal: new AbortController().signal,
      meta: undefined,
    })

    expect(result).toEqual({
      items: page.items,
      nextCursor: null,
      pageCount: 1,
      firstNextCursor: null,
      firstPageIds: ['api-item'],
    })
    expect(listInbox).toHaveBeenCalledWith({ workspace_id: 'workspace-1' })
  })

  it('reloads every loaded page from the fresh first-page cursor', async () => {
    const client = new QueryClient()
    client.setQueryData(inboxKeys.list('workspace-1'), {
      items: [inboxItem({ id: 'old-first' })],
      nextCursor: 'fresh-cursor',
      pageCount: 2,
    })
    const first = inboxItem({ id: 'new-first' })
    const second = inboxItem({ id: 'new-second' })
    listInbox
      .mockResolvedValueOnce({ items: [first], nextCursor: 'cursor-2b' })
      .mockResolvedValueOnce({ items: [second], nextCursor: null })

    const options = inboxListOptions('workspace-1')
    const result = await options.queryFn!({
      client,
      queryKey: options.queryKey,
      signal: new AbortController().signal,
      meta: undefined,
    })

    expect(listInbox.mock.calls).toEqual([
      [{ workspace_id: 'workspace-1' }],
      [{ workspace_id: 'workspace-1', cursor: 'cursor-2b' }],
    ])
    expect(result).toEqual({
      items: [first, second],
      nextCursor: null,
      pageCount: 2,
      firstNextCursor: 'cursor-2b',
      firstPageIds: ['new-first'],
      olderCheckedAt: expect.any(Number),
    })
  })

  it('merges the fresh first page without refetching older pages when the head is unchanged', async () => {
    const client = new QueryClient()
    const fresh = inboxItem({ id: 'first', title: 'Fresh copy' })
    const older = inboxItem({ id: 'older' })
    client.setQueryData(inboxKeys.list('workspace-1'), {
      items: [inboxItem({ id: 'first', title: 'Stale copy' }), older],
      nextCursor: null,
      pageCount: 2,
      firstNextCursor: 'cursor-2',
      firstPageIds: ['first'],
    })
    listInbox.mockResolvedValueOnce({ items: [fresh], nextCursor: 'cursor-2' })

    const options = inboxListOptions('workspace-1')
    const result = await options.queryFn!({
      client,
      queryKey: options.queryKey,
      signal: new AbortController().signal,
      meta: undefined,
    })

    expect(listInbox).toHaveBeenCalledTimes(1)
    expect(result).toEqual({
      items: [fresh, older],
      nextCursor: null,
      pageCount: 2,
      firstNextCursor: 'cursor-2',
      firstPageIds: ['first'],
      olderCheckedAt: expect.any(Number),
    })
  })

  it('replaces refreshed page one cards instead of adding removed ones back', async () => {
    const client = new QueryClient()
    const fresh = inboxItem({ id: 'first' })
    const removed = inboxItem({ id: 'removed' })
    const older = inboxItem({ id: 'older' })
    client.setQueryData(inboxKeys.list('workspace-1'), {
      items: [inboxItem({ id: 'first' }), removed, older],
      nextCursor: null,
      pageCount: 2,
      firstNextCursor: 'cursor-2',
      firstPageIds: ['first', 'removed'],
    })
    listInbox.mockResolvedValueOnce({ items: [fresh], nextCursor: 'cursor-2' })

    const options = inboxListOptions('workspace-1')
    const result = await options.queryFn!({
      client,
      queryKey: options.queryKey,
      signal: new AbortController().signal,
      meta: undefined,
    })

    expect(listInbox).toHaveBeenCalledTimes(1)
    expect(result.items.map((item: InboxItem) => item.id)).toEqual([
      'first',
      'older',
    ])
  })

  it('drops older approvals absent from the authoritative older pages', async () => {
    const client = new QueryClient()
    const fresh = inboxItem({ id: 'first' })
    const older = inboxItem({ id: 'older' })
    const revoked = inboxItem({
      id: 'meeting_approval:revoked',
      type: 'meeting_approval',
      issue_id: null,
      details: { approval_id: 'revoked-id' },
    })
    const kept = inboxItem({
      id: 'meeting_approval:kept',
      type: 'meeting_approval',
      issue_id: null,
      details: { approval_id: 'kept-id' },
    })
    const revokedKey = meetingApprovalOptions(revoked, 'revoked-id').queryKey
    client.setQueryData(inboxKeys.list('workspace-1'), {
      items: [inboxItem({ id: 'first' }), older, revoked, kept],
      nextCursor: null,
      pageCount: 2,
      firstNextCursor: 'cursor-2',
      firstPageIds: ['first'],
      olderCheckedAt: 0,
    })
    client.setQueryData(revokedKey, meetingReview('Private notes'))
    listInbox
      .mockResolvedValueOnce({ items: [fresh], nextCursor: 'cursor-2' })
      .mockResolvedValueOnce({ items: [older, kept], nextCursor: null })
    getMeetingApproval
      .mockRejectedValueOnce(
        new ApiError({
          message: 'Missing',
          status: 404,
          statusText: 'Not Found',
        }),
      )
      .mockResolvedValueOnce({ body: 'Still available' })

    const options = inboxListOptions('workspace-1')
    const result = await options.queryFn!({
      client,
      queryKey: options.queryKey,
      signal: new AbortController().signal,
      meta: undefined,
    })

    expect(getMeetingApproval.mock.calls).toEqual([
      ['revoked-id', expect.anything(), 'workspace-1'],
      ['kept-id', expect.anything(), 'workspace-1'],
    ])
    expect(listInbox.mock.calls).toEqual([
      [{ workspace_id: 'workspace-1' }],
      [{ workspace_id: 'workspace-1', cursor: 'cursor-2' }],
    ])
    expect(result.items.map((item: InboxItem) => item.id)).toEqual([
      'first',
      'older',
      'meeting_approval:kept',
    ])
    expect(client.getQueryData(revokedKey)).toBeUndefined()
  })

  it('keeps a pending approval with a 409 stale review and clears its cached content', async () => {
    const client = new QueryClient()
    const fresh = inboxItem({ id: 'first' })
    const stale = inboxItem({
      id: 'meeting_approval:stale',
      type: 'meeting_approval',
      issue_id: null,
      details: { approval_id: 'stale-id' },
    })
    const detailKey = meetingApprovalOptions(stale, 'stale-id').queryKey
    client.setQueryData(inboxKeys.list('workspace-1'), {
      items: [inboxItem({ id: 'first' }), stale],
      nextCursor: null,
      pageCount: 2,
      firstNextCursor: 'cursor-2',
      firstPageIds: ['first'],
      olderCheckedAt: 0,
    })
    client.setQueryData(detailKey, meetingReview('Old review content'))
    listInbox
      .mockResolvedValueOnce({ items: [fresh], nextCursor: 'cursor-2' })
      .mockResolvedValueOnce({ items: [stale], nextCursor: null })
    getMeetingApproval.mockRejectedValueOnce(
      new ApiError({
        message: 'This request changed. Reload your Inbox.',
        status: 409,
        statusText: 'Conflict',
      }),
    )

    const options = inboxListOptions('workspace-1')
    const result = await options.queryFn!({
      client,
      queryKey: options.queryKey,
      signal: new AbortController().signal,
      meta: undefined,
    })

    expect(result.items.map((item: InboxItem) => item.id)).toEqual([
      'first',
      'meeting_approval:stale',
    ])
    expect(client.getQueryData(detailKey)).toBeUndefined()
  })

  it('throttles routine older approval revalidation', async () => {
    const client = new QueryClient()
    const fresh = inboxItem({ id: 'first' })
    const approval = inboxItem({
      id: 'meeting_approval:kept',
      type: 'meeting_approval',
      issue_id: null,
      details: { approval_id: 'kept-id' },
    })
    client.setQueryData(inboxKeys.list('workspace-1'), {
      items: [inboxItem({ id: 'first' }), approval],
      nextCursor: null,
      pageCount: 2,
      firstNextCursor: 'cursor-2',
      firstPageIds: ['first'],
      olderCheckedAt: Date.now(),
    })
    listInbox.mockResolvedValueOnce({ items: [fresh], nextCursor: 'cursor-2' })

    const options = inboxListOptions('workspace-1')
    const result = await options.queryFn!({
      client,
      queryKey: options.queryKey,
      signal: new AbortController().signal,
      meta: undefined,
    })

    expect(getMeetingApproval).not.toHaveBeenCalled()
    expect(result.items.map((item: InboxItem) => item.id)).toEqual([
      'first',
      'meeting_approval:kept',
    ])
  })

  it('reconciles older card read state when the list is invalidated', async () => {
    const client = new QueryClient()
    const fresh = inboxItem({ id: 'first' })
    const olderRead = inboxItem({ id: 'older', read: true })
    client.setQueryData(inboxKeys.list('workspace-1'), {
      items: [inboxItem({ id: 'first' }), inboxItem({ id: 'older' })],
      nextCursor: null,
      pageCount: 2,
      firstNextCursor: 'cursor-2',
      firstPageIds: ['first'],
      olderCheckedAt: Date.now(),
    })
    client.invalidateQueries({
      queryKey: inboxKeys.list('workspace-1'),
      refetchType: 'none',
    })
    listInbox
      .mockResolvedValueOnce({ items: [fresh], nextCursor: 'cursor-2' })
      .mockResolvedValueOnce({ items: [olderRead], nextCursor: null })

    const options = inboxListOptions('workspace-1')
    const result = await options.queryFn!({
      client,
      queryKey: options.queryKey,
      signal: new AbortController().signal,
      meta: undefined,
    })

    expect(listInbox).toHaveBeenCalledTimes(2)
    expect(result.items.find((item) => item.id === 'older')?.read).toBe(true)
    expect(getMeetingApproval).not.toHaveBeenCalled()
  })

  it('marks older pages exposed by a rebuilt refresh as seen for toasts', async () => {
    const client = new QueryClient()
    const history = inboxItem({
      id: 'history-rebuild',
      severity: 'action_required',
    })
    const fresh = inboxItem({
      id: 'new-first',
      severity: 'action_required',
    })
    client.setQueryData(inboxKeys.list('workspace-1'), {
      items: [inboxItem({ id: 'old-first' })],
      nextCursor: 'cursor-2b',
      pageCount: 2,
      firstNextCursor: 'cursor-2',
      firstPageIds: ['old-first'],
    })
    listInbox
      .mockResolvedValueOnce({ items: [fresh], nextCursor: 'cursor-2b' })
      .mockResolvedValueOnce({ items: [history], nextCursor: null })

    const options = inboxListOptions('workspace-1')
    const result = await options.queryFn!({
      client,
      queryKey: options.queryKey,
      signal: new AbortController().signal,
      meta: undefined,
    })

    expect(result.items.map((item: InboxItem) => item.id)).toEqual([
      'new-first',
      'history-rebuild',
    ])
    expect(isInboxToastItemSeen('history-rebuild')).toBe(true)
    expect(isInboxToastItemSeen('new-first')).toBe(false)
  })

  it('merges pages without duplicate cards', () => {
    const first = inboxItem({ id: 'first' })
    const second = inboxItem({ id: 'second' })

    expect(mergeInboxItems([first], [first, second])).toEqual([first, second])
  })

  it('keeps the newest API item for each issue and removes archived items', () => {
    const newest = inboxItem({
      id: 'newest-api-item',
      created_at: '2026-09-17T11:00:00.000Z',
    })
    const older = inboxItem({
      id: 'older-api-item',
      created_at: '2026-09-17T09:00:00.000Z',
    })
    const archived = inboxItem({
      id: 'archived-api-item',
      issue_id: 'issue-2',
      archived: true,
    })

    expect(deduplicateInboxItems([older, archived, newest])).toEqual([newest])
  })

  it('retains every active event in an issue thread ordered newest first', () => {
    const comment = inboxItem({
      id: 'comment',
      type: 'new_comment',
      created_at: '2026-09-17T15:25:42.740Z',
    })
    const review = inboxItem({
      id: 'review',
      type: 'wp_review',
      created_at: '2026-09-17T15:25:48.066Z',
      read: true,
    })

    expect(groupInboxItems([comment, review])).toEqual([
      expect.objectContaining({
        id: 'issue:issue-1',
        issueId: 'issue-1',
        items: [review, comment],
        latest: review,
        read: false,
        summary: { ...review, read: false },
      }),
    ])
  })

  it('keeps notifications without an issue in separate threads', () => {
    const first = inboxItem({ id: 'first', issue_id: null })
    const second = inboxItem({ id: 'second', issue_id: null })

    expect(groupInboxItems([first, second]).map((thread) => thread.id)).toEqual(
      ['item:first', 'item:second'],
    )
  })
})
