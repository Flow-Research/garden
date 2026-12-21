import { QueryClient } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { InboxItem } from '@garden/core/types'
import { useAuthStore } from '@garden/app-state/auth'
import { configureApi } from '@/lib/api/state'
import { inboxKeys, inboxListOptions } from './queries'

vi.mock('@/lib/auth/client', () => ({
  authClient: { organization: { setActive: vi.fn() } },
}))

function inboxItem(overrides: Partial<InboxItem>): InboxItem {
  return {
    id: 'inbox-item',
    workspace_id: 'workspace-a',
    recipient_type: 'member',
    recipient_id: 'member-1',
    actor_type: 'agent',
    actor_id: 'agent-1',
    type: 'new_comment',
    severity: 'attention',
    issue_id: 'issue-1',
    title: 'Notification',
    body: 'Message',
    issue_status: 'in_progress',
    read: false,
    archived: false,
    created_at: '2026-09-17T10:00:00.000Z',
    details: null,
    ...overrides,
  }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

afterEach(() => {
  vi.restoreAllMocks()
  useAuthStore.setState({ user: null })
})

describe('inbox refresh workspace pinning', () => {
  it('does not cache workspace B cards under workspace A when a refresh crosses a switch', async () => {
    const transport = configureApi('https://garden.test')
    transport.setWorkspaceId('workspace-a')
    const started = deferred<void>()
    const firstResponse = deferred<Response>()
    let calls = 0
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        calls += 1
        const url = new URL(String(input))
        expect(url.pathname).toBe('/api/inbox')
        expect(url.searchParams.get('workspace_id')).toBe('workspace-a')
        if (calls === 1) {
          started.resolve()
          return firstResponse.promise
        }
        const headerWorkspace = new Headers(init?.headers).get('X-Workspace-ID')
        return headerWorkspace === 'workspace-a'
          ? Response.json({
              items: [inboxItem({ id: 'a-older' })],
              nextCursor: null,
            })
          : Response.json({
              items: [
                inboxItem({
                  id: 'b-leak',
                  workspace_id: 'workspace-b',
                }),
              ],
              nextCursor: null,
            })
      })
    const client = new QueryClient()
    client.setQueryData(inboxKeys.list('workspace-a'), {
      items: [inboxItem({ id: 'a-first' })],
      nextCursor: 'page-2',
      pageCount: 2,
      firstNextCursor: 'page-1',
      firstPageIds: ['a-first'],
    })

    const options = inboxListOptions('workspace-a')
    const pending = options.queryFn!({
      client,
      queryKey: options.queryKey,
      signal: new AbortController().signal,
      meta: undefined,
    })
    await started.promise
    transport.setWorkspaceId('workspace-b')
    firstResponse.resolve(
      Response.json({
        items: [inboxItem({ id: 'a-first' })],
        nextCursor: 'page-2b',
      }),
    )

    const result = await pending

    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(result.items.map((item) => item.id)).toEqual(['a-first', 'a-older'])
  })
})
