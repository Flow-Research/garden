import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { toast } from 'sonner'
import type { InboxItem } from '@garden/core/types'
import { WorkspaceIdProvider } from '@garden/app-state/hooks'
import { api, ApiError } from '@/lib/api'
import type { InboxPage as InboxPageData } from '@/lib/api/inbox'
import {
  inboxKeys,
  meetingApprovalOptions,
  type InboxListData,
} from '@/lib/inbox/queries'
import { InboxPage } from './inbox-page'

// A small URL store standing in for the router: the page reads its search
// params and writes them back with replace/push, re-rendering on change.
const nav = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  const state = {
    search: '',
    setSearch(search: string) {
      state.search = search
      for (const listener of listeners) listener()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    navigate(path: string) {
      state.setSearch(path.split('?')[1] ?? '')
    },
  }
  return state
})
const mocks = vi.hoisted(() => ({
  createComment: vi.fn(),
}))

vi.mock('../../navigation', async () => {
  const { useSyncExternalStore } = await import('react')
  return {
    useNavigation: () => {
      const search = useSyncExternalStore(nav.subscribe, () => nav.search)
      return {
        searchParams: new URLSearchParams(search),
        replace: nav.navigate,
        push: nav.navigate,
        back: () => {},
      }
    },
    useNavigationActions: () => ({
      replace: nav.navigate,
      push: nav.navigate,
      back: () => {},
    }),
  }
})
vi.mock('@/features/navigation/use-surface-navigation', () => ({
  useSurfaceNavigation: () => ({ openIssue: vi.fn() }),
}))
vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}))
vi.mock('@/lib/workspace/hooks', () => ({
  useActorName: () => ({ getActorName: () => 'Ada' }),
}))
vi.mock('./inbox-control-plane', () => ({ InboxControlPlane: () => null }))
vi.mock('./inbox-item-preview', () => ({ InboxItemPreviewCard: () => null }))
vi.mock('@/lib/api', async () => ({
  ApiError: (await import('@/lib/api/errors')).ApiError,
  api: {
    getMeetingApproval: vi.fn(),
    resolveMeetingApproval: vi.fn(),
    listInbox: vi.fn(async () => ({ items: [], nextCursor: null })),
    listGmail: vi.fn(async () => ({ items: [], nextCursor: null })),
    createComment: mocks.createComment,
    markInboxRead: vi.fn(async () => undefined),
  },
}))

const WS_ID = 'ws-test'

function inboxItem(overrides: Partial<InboxItem>): InboxItem {
  return {
    id: 'item-a',
    workspace_id: WS_ID,
    recipient_type: 'member',
    recipient_id: 'user-1',
    actor_type: 'member',
    actor_id: 'user-2',
    type: 'new_comment',
    severity: 'info',
    issue_id: 'issue-a',
    title: 'Issue A',
    body: 'A comment',
    issue_status: 'todo',
    read: true,
    archived: false,
    created_at: '2026-10-20T10:00:00.000Z',
    details: null,
    ...overrides,
  }
}

const THREAD_A = inboxItem({})
const THREAD_B = inboxItem({
  id: 'item-b',
  issue_id: 'issue-b',
  title: 'Issue B',
  created_at: '2026-10-20T11:00:00.000Z',
})

function renderInbox(items = [THREAD_A, THREAD_B]) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  })
  queryClient.setQueryData(inboxKeys.list(WS_ID), {
    items,
    nextCursor: null,
  })
  const ui = () => (
    <QueryClientProvider client={queryClient}>
      <WorkspaceIdProvider wsId={WS_ID}>
        <InboxPage />
      </WorkspaceIdProvider>
    </QueryClientProvider>
  )
  const result = render(ui())
  return {
    queryClient,
    select(threadId: string) {
      nav.setSearch(new URLSearchParams({ item: threadId }).toString())
      result.rerender(ui())
    },
  }
}

function replyBox() {
  return screen.getByRole('textbox', { name: /reply/i })
}

describe('InboxPage reply box', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    nav.setSearch(new URLSearchParams({ item: 'issue:issue-a' }).toString())
  })

  it('starts empty when another thread is selected', () => {
    const inbox = renderInbox()
    const box = replyBox()
    box.textContent = 'Reply meant for issue A'
    fireEvent.input(box)

    inbox.select('issue:issue-b')

    expect(screen.getByText('Issue B', { selector: 'h1, h2, h3' })).toBeTruthy()
    expect(replyBox().textContent).toBe('')
  })
})

describe('InboxPage list states', () => {
  it('says the inbox failed to load, and loads it on retry', async () => {
    vi.mocked(api.listInbox)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ items: [THREAD_A], nextCursor: null })
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <WorkspaceIdProvider wsId={WS_ID}>
          <InboxPage />
        </WorkspaceIdProvider>
      </QueryClientProvider>,
    )

    expect(screen.getByText('Loading inbox...')).toBeInTheDocument()
    expect(
      await screen.findByText('Could not load your inbox.'),
    ).toBeInTheDocument()
    expect(screen.queryByText('No messages')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))

    expect((await screen.findAllByText('Issue A')).length).toBeGreaterThan(0)
  })
})

describe('InboxPage paging', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    nav.setSearch('')
    vi.mocked(api.listInbox).mockReset()
    vi.mocked(api.listInbox).mockResolvedValue({ items: [], nextCursor: null })
  })

  it('loads older cards from the next page cursor', async () => {
    const newest = inboxItem({
      id: 'item-new',
      issue_id: 'issue-new',
      title: 'Newest card',
      created_at: '2026-10-20T12:00:00.000Z',
    })
    const oldest = inboxItem({
      id: 'item-old',
      issue_id: 'issue-old',
      title: 'Oldest card',
      read: false,
      created_at: '2026-10-19T12:00:00.000Z',
    })
    vi.mocked(api.listInbox)
      .mockResolvedValueOnce({ items: [newest], nextCursor: 'next-page' })
      .mockResolvedValueOnce({ items: [oldest], nextCursor: null })
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    render(
      <QueryClientProvider client={queryClient}>
        <WorkspaceIdProvider wsId={WS_ID}>
          <InboxPage />
        </WorkspaceIdProvider>
      </QueryClientProvider>,
    )

    expect((await screen.findAllByText('Newest card')).length).toBeGreaterThan(
      0,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))

    expect((await screen.findAllByText('Oldest card')).length).toBeGreaterThan(
      0,
    )
    expect(api.listInbox).toHaveBeenLastCalledWith({
      workspace_id: WS_ID,
      cursor: 'next-page',
    })
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()

    vi.mocked(api.listInbox).mockResolvedValueOnce({
      items: [newest],
      nextCursor: 'next-page',
    })
    await queryClient.refetchQueries({ queryKey: inboxKeys.list(WS_ID) })
    expect(api.listInbox).toHaveBeenCalledTimes(3)
    expect(api.listInbox).toHaveBeenLastCalledWith({ workspace_id: WS_ID })

    vi.mocked(api.listInbox)
      .mockResolvedValueOnce({
        items: [newest],
        nextCursor: 'next-page',
      })
      .mockResolvedValueOnce({
        items: [{ ...oldest, read: true }],
        nextCursor: null,
      })
    const oldestCard = (await screen.findAllByText('Oldest card'))[0]
    if (!oldestCard) throw new Error('missing oldest card')
    fireEvent.click(oldestCard)
    await waitFor(() =>
      expect(api.markInboxRead).toHaveBeenCalledWith('item-old'),
    )
    await waitFor(() =>
      expect(
        queryClient
          .getQueryData<InboxListData>(inboxKeys.list(WS_ID))
          ?.items.find((item) => item.id === 'item-old')?.read,
      ).toBe(true),
    )
  })

  it('hides Load more when an empty page returns no cursor', async () => {
    const newest = inboxItem({
      id: 'item-new',
      issue_id: 'issue-new',
      title: 'Newest card',
      created_at: '2026-10-20T12:00:00.000Z',
    })
    vi.mocked(api.listInbox)
      .mockResolvedValueOnce({ items: [newest], nextCursor: 'next-page' })
      .mockResolvedValueOnce({ items: [], nextCursor: null })
    render(
      <QueryClientProvider
        client={
          new QueryClient({
            defaultOptions: { queries: { retry: false } },
          })
        }
      >
        <WorkspaceIdProvider wsId={WS_ID}>
          <InboxPage />
        </WorkspaceIdProvider>
      </QueryClientProvider>,
    )

    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }))

    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull(),
    )
  })

  it('keeps Load more in the filtered empty state', async () => {
    nav.setSearch('filter=unread')
    const read = inboxItem({
      id: 'read-item',
      issue_id: 'issue-read',
      title: 'Already read',
      read: true,
    })
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    })
    queryClient.setQueryData(inboxKeys.list(WS_ID), {
      items: [read],
      nextCursor: 'next-page',
      pageCount: 1,
    })
    vi.mocked(api.listInbox).mockResolvedValueOnce({
      items: [],
      nextCursor: null,
    })
    render(
      <QueryClientProvider client={queryClient}>
        <WorkspaceIdProvider wsId={WS_ID}>
          <InboxPage />
        </WorkspaceIdProvider>
      </QueryClientProvider>,
    )

    expect(await screen.findByText('Nothing matches')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))

    await waitFor(() =>
      expect(api.listInbox).toHaveBeenCalledWith({
        workspace_id: WS_ID,
        cursor: 'next-page',
      }),
    )
    nav.setSearch('')
  })
})

describe('InboxPage Gmail paging', () => {
  function email(id: string, subject: string) {
    return {
      id,
      threadId: null,
      subject,
      snippet: '',
      from: 'ada@example.com',
      to: 'grace@example.com',
      date: null,
    }
  }

  it('drops a page that arrives after switching to another view', async () => {
    nav.setSearch('')
    let resolveMore: (page: unknown) => void = () => {}
    vi.mocked(api.listGmail).mockImplementation(
      async (view: string, cursor?: string | null) => {
        if (cursor) {
          return new Promise((resolve) => {
            resolveMore = resolve
          }) as never
        }
        return view === 'drafts'
          ? { items: [email('d1', 'Draft one')], nextCursor: 'next' }
          : { items: [email('s1', 'Sent one')], nextCursor: null }
      },
    )
    renderInbox()

    fireEvent.click(screen.getByRole('button', { name: 'In draft' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }))
    fireEvent.click(screen.getByRole('button', { name: 'Sent' }))
    expect(await screen.findByText('Sent one')).toBeInTheDocument()

    await act(async () => {
      resolveMore({ items: [email('d2', 'Draft two')], nextCursor: null })
    })

    expect(screen.queryByText('Draft two')).toBeNull()
    expect(screen.getByText('Sent one')).toBeInTheDocument()
  })
})

describe('InboxPage filter in the URL', () => {
  beforeEach(() => {
    vi.mocked(api.listGmail).mockResolvedValue({ items: [], nextCursor: null })
  })

  it('opens on the filter named in the URL', async () => {
    nav.setSearch('filter=sent')
    renderInbox()
    expect(await screen.findByText('No sent messages')).toBeInTheDocument()
    expect(api.listGmail).toHaveBeenCalledWith('sent')
  })

  it('writes the chosen filter to the URL', () => {
    nav.setSearch('')
    renderInbox()
    fireEvent.click(screen.getByRole('button', { name: 'Unread' }))
    expect(new URLSearchParams(nav.search).get('filter')).toBe('unread')

    fireEvent.click(screen.getByRole('button', { name: 'All' }))
    expect(new URLSearchParams(nav.search).has('filter')).toBe(false)
  })
})

describe('InboxPage detail overlay', () => {
  it('closes on Escape and clears the open item', async () => {
    nav.setSearch('')
    const page = renderInbox()
    page.select(THREAD_A.id)

    const dialog = await screen.findByRole('dialog', {
      name: 'Notification detail',
    })
    fireEvent.keyDown(dialog, { key: 'Escape' })

    await waitFor(() =>
      expect(new URLSearchParams(nav.search).has('item')).toBe(false),
    )
  })
})

describe('Inbox meeting approvals', () => {
  const item = inboxItem({
    id: 'meeting_approval:review-id',
    issue_id: null,
    type: 'meeting_approval',
    severity: 'action_required',
    title: 'Meeting notes ready to share',
    body: null,
    details: { approval_id: 'review-id' },
  })
  const review = {
    stage: 'admin' as const,
    meetings: [
      {
        key: 'gcal:first',
        title: 'First meeting',
        occurredAt: '2026-12-10T09:00:00.000Z',
      },
      { key: 'gcal:second', title: 'Second meeting', occurredAt: null },
    ],
    syncing: 0,
    label: 'Planning - Notes by Gemini',
    body: 'Notes for review',
    modifiedTime: '2026-12-11T10:01:00.000Z',
  }
  const stale = new ApiError({
    status: 409,
    statusText: 'Conflict',
    message: 'Reload',
  })

  beforeEach(() => {
    vi.clearAllMocks()
    nav.setSearch('')
    vi.mocked(api.getMeetingApproval).mockResolvedValue(review)
  })

  it.each([
    ['Request workspace sharing', 'request', 'pending'],
    ['Keep private', 'keep_private', 'kept_private'],
  ] as const)(
    'offers attendees %s without admin actions',
    async (label, action, status) => {
      vi.mocked(api.getMeetingApproval).mockResolvedValueOnce({
        ...review,
        stage: 'attendee',
      })
      vi.mocked(api.resolveMeetingApproval).mockResolvedValueOnce({ status })
      nav.setSearch(`item=${item.id}`)
      renderInbox([item])
      const button = await screen.findByRole('button', { name: label })
      expect(
        screen.queryAllByRole('button', { name: /archive thread/i }),
      ).toHaveLength(0)
      expect(screen.getByText(/requesting sharing lets/i)).toBeInTheDocument()
      expect(
        screen.queryByRole('button', { name: /^(Approve|Reject)$/ }),
      ).toBeNull()
      fireEvent.click(button)
      await waitFor(() =>
        expect(api.resolveMeetingApproval).toHaveBeenCalledWith('review-id', {
          action,
          modifiedTime: review.modifiedTime,
          meetingKeys: ['gcal:first', 'gcal:second'],
        }),
      )
      await waitFor(() => expect(screen.queryByText(review.body)).toBeNull())
    },
  )

  it.each(['approve', 'reject'] as const)(
    'preloads only on intent and sends %s with the displayed version',
    async (action) => {
      vi.mocked(api.resolveMeetingApproval).mockResolvedValueOnce({
        status: action === 'approve' ? 'approved' : 'rejected',
      })
      const { queryClient } = renderInbox([item])
      expect(api.getMeetingApproval).not.toHaveBeenCalled()
      const row = screen.getByRole('button', { name: /Garden\s*Meeting notes/ })
      act(() => row.focus())
      expect(row).toHaveFocus()
      const key = meetingApprovalOptions(item, 'review-id').queryKey
      await waitFor(() => expect(queryClient.getQueryData(key)).toEqual(review))
      expect(screen.queryByText(review.body)).toBeNull()
      fireEvent.click(row)
      expect(await screen.findByText(review.body)).toBeInTheDocument()
      expect(screen.getByText(review.label)).toBeInTheDocument()
      expect(
        screen.queryAllByRole('button', { name: /archive thread/i }),
      ).toHaveLength(0)
      expect(screen.getByText('First meeting')).toBeInTheDocument()
      expect(screen.getByText('Second meeting')).toBeInTheDocument()
      expect(screen.getByText(/everyone in the workspace/)).toBeInTheDocument()
      expect(screen.queryByText(/still syncing/)).toBeNull()
      expect(api.getMeetingApproval).toHaveBeenCalledTimes(1)
      fireEvent.click(
        screen.getByRole('button', {
          name: action === 'approve' ? 'Approve' : 'Reject',
        }),
      )
      await waitFor(() =>
        expect(api.resolveMeetingApproval).toHaveBeenCalledWith('review-id', {
          action,
          modifiedTime: review.modifiedTime,
          meetingKeys: ['gcal:first', 'gcal:second'],
        }),
      )
      await waitFor(() => expect(screen.queryByText(review.body)).toBeNull())
      expect(queryClient.getQueryData(key)).toBeUndefined()
    },
  )

  it('decides only on the listed Meetings while others still sync', async () => {
    vi.mocked(api.getMeetingApproval).mockResolvedValue({
      ...review,
      meetings: review.meetings.slice(0, 1),
      syncing: 1,
    })
    vi.mocked(api.resolveMeetingApproval).mockResolvedValueOnce({
      status: 'approved',
    })
    nav.setSearch(`item=${item.id}`)
    renderInbox([item])
    expect(
      await screen.findByText(
        /1 more meeting with these notes is still syncing/,
      ),
    ).toBeInTheDocument()
    expect(screen.getByText(/shares this meeting/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() =>
      expect(api.resolveMeetingApproval).toHaveBeenCalledWith('review-id', {
        action: 'approve',
        modifiedTime: review.modifiedTime,
        meetingKeys: ['gcal:first'],
      }),
    )
  })

  it('refuses a stale review and never enables a decision', async () => {
    vi.mocked(api.getMeetingApproval).mockRejectedValueOnce(stale)
    nav.setSearch(`item=${item.id}`)
    renderInbox([item])
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'no longer available',
    )
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Reload Inbox' }))
    await waitFor(() => expect(api.listInbox).toHaveBeenCalled())
  })

  it('closes a deferred share even when the Inbox refresh fails', async () => {
    vi.mocked(api.resolveMeetingApproval).mockResolvedValueOnce({
      status: 'approved',
      deferred: true,
    })
    nav.setSearch(`item=${item.id}`)
    const { queryClient } = renderInbox([item])
    const approve = await screen.findByRole('button', { name: 'Approve' })
    vi.mocked(api.listInbox).mockRejectedValueOnce(new Error('offline'))
    fireEvent.click(approve)
    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith(
        expect.stringMatching(/retried/),
      ),
    )
    await waitFor(() => expect(screen.queryByText(review.body)).toBeNull())
    expect(
      queryClient.getQueryData(
        meetingApprovalOptions(item, 'review-id').queryKey,
      ),
    ).toBeUndefined()
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull()
    expect(api.resolveMeetingApproval).toHaveBeenCalledTimes(1)
  })

  it('reviews again after Reload when a decision found the request unavailable', async () => {
    vi.mocked(api.resolveMeetingApproval).mockRejectedValueOnce(stale)
    vi.mocked(api.listInbox).mockResolvedValue({
      items: [item],
      nextCursor: null,
    })
    onTestFinished(() => {
      vi.mocked(api.listInbox).mockImplementation(async () => ({
        items: [],
        nextCursor: null,
      }))
    })
    nav.setSearch(`item=${item.id}`)
    renderInbox([item])
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'no longer available',
    )
    fireEvent.click(screen.getByRole('button', { name: 'Reload Inbox' }))
    expect(await screen.findByRole('button', { name: 'Approve' })).toBeEnabled()
    expect(api.getMeetingApproval).toHaveBeenCalledTimes(2)
  })

  it('keeps a decided card closed when an earlier read update fails late', async () => {
    let failRead = (_error: Error) => {}
    vi.mocked(api.markInboxRead).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          failRead = reject
        }),
    )
    vi.mocked(api.resolveMeetingApproval).mockResolvedValueOnce({
      status: 'approved',
    })
    const { queryClient } = renderInbox([{ ...item, read: false }])
    fireEvent.click(
      screen.getByRole('button', { name: /Garden\s*Meeting notes/ }),
    )
    await waitFor(() => expect(api.markInboxRead).toHaveBeenCalled())
    vi.mocked(api.listInbox).mockRejectedValueOnce(new Error('offline'))
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(screen.queryByText(review.body)).toBeNull())
    act(() => failRead(new Error('offline')))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Failed to mark as read'),
    )
    expect(
      queryClient
        .getQueryData<InboxPageData>(inboxKeys.list(WS_ID))
        ?.items.some((entry) => entry.id === item.id),
    ).toBe(false)
    expect(
      screen.queryByRole('button', { name: /Garden\s*Meeting notes/ }),
    ).toBeNull()
  })

  it('discards the review and refreshes the list when another reviewer wins', async () => {
    vi.mocked(api.resolveMeetingApproval).mockRejectedValueOnce(stale)
    nav.setSearch(`item=${item.id}`)
    renderInbox([item])
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(api.listInbox).toHaveBeenCalled())
    await waitFor(() => expect(screen.queryByText(review.body)).toBeNull())
  })

  it('closes approval notes when a cursor-stable refresh drops access', async () => {
    const freshOrdinary = inboxItem({
      id: 'ordinary-new',
      issue_id: 'issue-new',
      title: 'Ordinary card',
    })
    const older = inboxItem({
      id: 'ordinary-old',
      issue_id: 'issue-old',
      title: 'Older card',
      read: false,
    })
    vi.mocked(api.listInbox)
      .mockResolvedValueOnce({
        items: [item, freshOrdinary],
        nextCursor: 'page-2',
      })
      .mockResolvedValueOnce({ items: [older], nextCursor: null })
      .mockResolvedValueOnce({
        items: [freshOrdinary],
        nextCursor: 'page-2',
      })
    nav.setSearch('')
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const ui = () => (
      <QueryClientProvider client={queryClient}>
        <WorkspaceIdProvider wsId={WS_ID}>
          <InboxPage />
        </WorkspaceIdProvider>
      </QueryClientProvider>
    )
    const result = render(ui())
    const approvalTitle = 'Meeting notes ready to share'

    expect(await screen.findByText('Ordinary card')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    expect(await screen.findByText('Older card')).toBeInTheDocument()
    nav.setSearch(`item=${item.id}`)
    result.rerender(ui())
    expect(await screen.findByText(review.body)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument()

    await queryClient.refetchQueries({ queryKey: inboxKeys.list(WS_ID) })

    await waitFor(() => expect(screen.queryByText(review.body)).toBeNull())
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull()
    expect(screen.queryByText(approvalTitle)).toBeNull()
    expect(api.listInbox).toHaveBeenCalledTimes(3)
    expect(api.listInbox).toHaveBeenLastCalledWith({ workspace_id: WS_ID })
    expect(screen.getAllByText('Older card').length).toBeGreaterThan(0)
  })
})
