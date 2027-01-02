import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import type { InboxItem } from '@garden/core/types'

const listInbox = vi.hoisted(() => vi.fn())

vi.mock('@/lib/api', () => ({
  api: { listInbox },
}))

import {
  deduplicateInboxItems,
  groupInboxItems,
  inboxKeys,
  inboxListOptions,
  refreshInboxAndCount,
} from './queries'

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

describe('inbox queries', () => {
  it('loads inbox items for the requested workspace', async () => {
    const items = [inboxItem({ id: 'api-item' })]
    listInbox.mockResolvedValue(items)

    const options = inboxListOptions('workspace-1')
    const result = await options.queryFn!({
      client: new QueryClient(),
      queryKey: options.queryKey,
      signal: new AbortController().signal,
      meta: undefined,
    })

    expect(result).toBe(items)
    expect(listInbox).toHaveBeenCalledWith({ workspace_id: 'workspace-1' })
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

describe('refreshInboxAndCount', () => {
  it('reads the count only after the list read has finished', async () => {
    const qc = new QueryClient()
    const events: string[] = []
    let finishList: (() => void) | undefined
    let listReads = 0
    const list = new QueryObserver(qc, {
      queryKey: inboxKeys.list('ws'),
      queryFn: () => {
        if (listReads++ === 0) return Promise.resolve([])
        events.push('list started')
        return new Promise<InboxItem[]>((resolve) => {
          finishList = () => {
            events.push('list finished')
            resolve([])
          }
        })
      },
    })
    let countReads = 0
    const count = new QueryObserver(qc, {
      queryKey: inboxKeys.needsYou('ws'),
      queryFn: async () => {
        if (countReads++ > 0) events.push('count read')
        return countReads
      },
    })
    const stopList = list.subscribe(() => undefined)
    const stopCount = count.subscribe(() => undefined)
    await vi.waitFor(() => {
      expect(listReads).toBe(1)
      expect(countReads).toBe(1)
      expect(list.getCurrentResult().isFetching).toBe(false)
    })

    const refresh = refreshInboxAndCount(qc, 'ws')
    await vi.waitFor(() => expect(events).toEqual(['list started']))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(events).toEqual(['list started'])
    finishList?.()
    await refresh
    expect(events).toEqual(['list started', 'list finished', 'count read'])
    stopList()
    stopCount()
  })
})
