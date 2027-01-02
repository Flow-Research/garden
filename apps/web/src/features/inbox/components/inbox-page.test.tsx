import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { toast } from 'sonner'
import type { InboxItem } from '@garden/core/types'
import { WorkspaceIdProvider } from '@garden/app-state/hooks'
import { api, ApiError } from '@/lib/api'
import { inboxKeys, meetingApprovalOptions } from '@/lib/inbox/queries'
import { formatMeetingTime } from '../meeting-card'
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
    listMeetingApprovalSummaries: vi.fn(async () => []),
    listDecisionProposalSummaries: vi.fn(async () => []),
    getNeedsYouCounts: vi.fn(async () => {
      throw new Error('counts unavailable in tests unless mocked')
    }),
    listInbox: vi.fn(async () => []),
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
  queryClient.setQueryData(inboxKeys.list(WS_ID), items)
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
      .mockResolvedValueOnce([THREAD_A])
    nav.setSearch('tab=updates')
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

    fireEvent.click(screen.getByRole('tab', { name: 'Email' }))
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

describe('InboxPage view in the URL', () => {
  beforeEach(() => {
    vi.mocked(api.listGmail).mockResolvedValue({ items: [], nextCursor: null })
  })

  it('opens on the filter named in the URL', async () => {
    nav.setSearch('filter=sent')
    renderInbox()
    expect(await screen.findByText('No sent messages')).toBeInTheDocument()
    expect(api.listGmail).toHaveBeenCalledWith('sent')
  })

  it('writes the chosen tab and unread toggle to the URL', () => {
    nav.setSearch('')
    renderInbox()
    fireEvent.click(screen.getByRole('button', { name: 'Unread only' }))
    expect(new URLSearchParams(nav.search).get('filter')).toBe('unread')

    fireEvent.click(screen.getByRole('button', { name: 'Unread only' }))
    expect(new URLSearchParams(nav.search).has('filter')).toBe(false)

    fireEvent.click(screen.getByRole('tab', { name: 'Updates' }))
    expect(new URLSearchParams(nav.search).get('tab')).toBe('updates')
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
    title: 'Share meeting notes',
    body: null,
    details: {
      approval_id: 'review-id',
      meeting_at: '2026-12-10T09:00:00.000Z',
    },
  })
  const review = {
    stage: 'admin' as const,
    meetings: [
      {
        key: 'gcal:first',
        title: 'First meeting',
        occurredAt: '2026-12-10T09:00:00.000Z',
        people: { count: 6, names: ['Ada', 'Tobi', 'Zainab'] },
      },
      {
        key: 'gcal:second',
        title: 'Second meeting',
        occurredAt: null,
        people: null,
      },
    ],
    syncing: 0,
    label: 'Planning - Notes by Gemini',
    body: 'Notes for review',
    preview: {
      lead: {
        kind: 'summary' as const,
        takeaway: 'The team agreed the date.',
        topics: [{ title: 'Testing', body: 'Sign-up is tested first.' }],
      },
      decisions: [
        {
          kind: 'decided' as const,
          label: 'Aligned',
          items: [{ title: 'Launch date', text: 'Launch on 12 January.' }],
        },
        {
          kind: 'discussing' as const,
          label: 'Needs Further Discussion',
          items: [{ title: null, text: 'Pricing for the second plan' }],
        },
        {
          kind: 'other' as const,
          label: 'Parked for Q2',
          items: [{ title: null, text: 'Hiring plan' }],
        },
      ],
    },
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
      expect(
        screen.getByText('An owner or admin reviews your request first.'),
      ).toBeInTheDocument()
      expect(
        screen.queryByRole('button', { name: 'Share with workspace' }),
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
      const row = screen.getByRole('button', { name: /Share meeting notes/ })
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
          name: action === 'approve' ? 'Share with workspace' : 'Keep private',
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

  it('names the row after its meeting once the title loads', async () => {
    vi.mocked(api.listMeetingApprovalSummaries).mockResolvedValueOnce([
      {
        id: 'review-id',
        title: 'Ada / Tobi check-in',
        occurredAt: '2026-12-21T09:00:00.000Z',
        people: 2,
        moreMeetings: 0,
      },
    ])
    renderInbox([item])
    const row = await screen.findByRole('button', {
      name: /Share notes: Ada \/ Tobi check-in/,
    })
    expect(row).toHaveTextContent('2 people')
    expect(row).toHaveTextContent('Small meeting')
  })

  it('keeps a plain title and the date when the title cannot be read', async () => {
    renderInbox([item])
    const row = screen.getByRole('button', { name: /Share meeting notes/ })
    await waitFor(() =>
      expect(api.listMeetingApprovalSummaries).toHaveBeenCalled(),
    )
    expect(row).toHaveTextContent(formatMeetingTime('2026-12-10T09:00:00.000Z'))
    expect(row).not.toHaveTextContent(/people|Small meeting/)
  })

  it('opens on Gemini’s Summary and Decisions with the full notes closed', async () => {
    nav.setSearch(`item=${item.id}`)
    renderInbox([item])
    expect(await screen.findByText('The team agreed the date.')).toBeVisible()
    expect(screen.getByText('Testing')).toBeVisible()
    expect(screen.getByText('Sign-up is tested first.')).toBeVisible()
    const headings = screen
      .getAllByRole('heading', { level: 4 })
      .map((heading) => heading.textContent)
    expect(headings).toEqual(
      expect.arrayContaining([
        'Decided',
        'Still being discussed',
        'Parked for Q2',
      ]),
    )
    expect(headings.indexOf('Decided')).toBeLessThan(
      headings.indexOf('Still being discussed'),
    )
    expect(screen.queryByText('Aligned')).toBeNull()
    expect(screen.queryByText('Needs Further Discussion')).toBeNull()
    expect(screen.getByText('Launch date')).toBeVisible()
    expect(screen.getByText('Launch on 12 January.')).toBeVisible()
    expect(screen.getByText('Pricing for the second plan')).toBeVisible()
    expect(screen.getByText(/Ada, Tobi, Zainab and 3 others/)).toBeVisible()
    expect(
      screen.getByText(
        /^Only the people invited to every one of these meetings can see these notes now\. Sharing shows the full notes to everyone in the workspace\.$/,
      ),
    ).toBeVisible()
    expect(screen.getByText(review.body)).not.toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Read full notes' }))
    expect(screen.getByText(review.body)).toBeVisible()
    expect(
      screen.getByRole('button', { name: 'Hide full notes' }),
    ).toHaveAttribute('aria-expanded', 'true')
  })

  it('calls the opening lines "From the notes" when there is no Summary', async () => {
    vi.mocked(api.getMeetingApproval).mockResolvedValueOnce({
      ...review,
      meetings: review.meetings
        .slice(0, 1)
        .map((m) => ({ ...m, people: null })),
      preview: {
        lead: {
          kind: 'excerpt',
          paragraphs: ['Zainab walked through the screens.'],
        },
        decisions: [],
      },
    })
    nav.setSearch(`item=${item.id}`)
    renderInbox([item])
    expect(await screen.findByText('From the notes')).toBeInTheDocument()
    expect(screen.queryByText('Summary')).toBeNull()
    expect(screen.queryByText('Decisions')).toBeNull()
    expect(screen.queryByText('Decided')).toBeNull()
    expect(screen.getByText('Zainab walked through the screens.')).toBeVisible()
    expect(
      screen.getByText('Guest list incomplete', { exact: false }),
    ).toBeVisible()
    expect(
      screen.getByText(/^The people invited who use Garden can see/),
    ).toBeVisible()
  })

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
    fireEvent.click(
      screen.getByRole('button', { name: 'Share with workspace' }),
    )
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
    expect(
      screen.queryByRole('button', { name: 'Share with workspace' }),
    ).toBeNull()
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
    const approve = await screen.findByRole('button', {
      name: 'Share with workspace',
    })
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
    expect(
      screen.queryByRole('button', { name: 'Share with workspace' }),
    ).toBeNull()
    expect(api.resolveMeetingApproval).toHaveBeenCalledTimes(1)
  })

  it('reviews again after Reload when a decision found the request unavailable', async () => {
    vi.mocked(api.resolveMeetingApproval).mockRejectedValueOnce(stale)
    vi.mocked(api.listInbox).mockResolvedValue([item])
    onTestFinished(() => {
      vi.mocked(api.listInbox).mockImplementation(async () => [])
    })
    nav.setSearch(`item=${item.id}`)
    renderInbox([item])
    fireEvent.click(
      await screen.findByRole('button', { name: 'Share with workspace' }),
    )
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'no longer available',
    )
    fireEvent.click(screen.getByRole('button', { name: 'Reload Inbox' }))
    expect(
      await screen.findByRole('button', { name: 'Share with workspace' }),
    ).toBeEnabled()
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
    fireEvent.click(screen.getByRole('button', { name: /Share meeting notes/ }))
    await waitFor(() => expect(api.markInboxRead).toHaveBeenCalled())
    vi.mocked(api.listInbox).mockRejectedValueOnce(new Error('offline'))
    fireEvent.click(
      await screen.findByRole('button', { name: 'Share with workspace' }),
    )
    await waitFor(() => expect(screen.queryByText(review.body)).toBeNull())
    act(() => failRead(new Error('offline')))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Failed to mark as read'),
    )
    expect(
      queryClient
        .getQueryData<InboxItem[]>(inboxKeys.list(WS_ID))
        ?.some((entry) => entry.id === item.id),
    ).toBe(false)
    expect(
      screen.queryByRole('button', { name: /Share meeting notes/ }),
    ).toBeNull()
  })

  it('discards the review and refreshes the list when another reviewer wins', async () => {
    vi.mocked(api.resolveMeetingApproval).mockRejectedValueOnce(stale)
    nav.setSearch(`item=${item.id}`)
    renderInbox([item])
    fireEvent.click(
      await screen.findByRole('button', { name: 'Share with workspace' }),
    )
    await waitFor(() => expect(api.listInbox).toHaveBeenCalled())
    await waitFor(() => expect(screen.queryByText(review.body)).toBeNull())
  })
})

describe('Inbox sorted by what needs you', () => {
  const question = inboxItem({
    id: 'item-question',
    issue_id: 'issue-q',
    type: 'waiting_for_input',
    severity: 'action_required',
    title: 'Garden is waiting on you on Fix the form',
    read: true,
  })
  const decision = inboxItem({
    id: 'brain_proposal:proposal-1',
    issue_id: null,
    type: 'brain_proposal',
    severity: 'action_required',
    title: 'Review a decision from a meeting',
    body: null,
    read: false,
    details: { proposal_id: 'proposal-1', proposal_type: 'decision' },
  })
  const mention = inboxItem({
    id: 'item-mention',
    issue_id: 'issue-m',
    type: 'mentioned',
    severity: 'action_required',
    title: 'Tobi mentioned you in Fix the list',
  })

  beforeEach(() => {
    vi.clearAllMocks()
    nav.setSearch('')
  })

  it('opens on Needs you, grouped, with a count that includes read items', async () => {
    renderInbox([question, decision, mention])
    expect(screen.getByRole('tab', { name: /Needs you\s*2/ })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    expect(screen.getByText('Questions for you · 1')).toBeVisible()
    expect(screen.getByText('Decisions to check · 1')).toBeVisible()
    expect(screen.queryByText('Tobi mentioned you in Fix the list')).toBeNull()

    fireEvent.click(screen.getByRole('tab', { name: 'Updates' }))
    expect(
      await screen.findByText('Tobi mentioned you in Fix the list'),
    ).toBeVisible()
  })

  it('takes the count from the server when the list holds only a page', async () => {
    vi.mocked(api.getNeedsYouCounts).mockResolvedValue({
      total: 140,
      groups: {
        questions: 1,
        approvals: 0,
        decisions: 139,
        work: 0,
        notes: 0,
      },
    })
    renderInbox([question, decision])
    expect(
      await screen.findByRole('tab', { name: /Needs you\s*140/ }),
    ).toBeVisible()
    expect(screen.getByText('Decisions to check · 139')).toBeVisible()
    expect(screen.getByText('Showing the 1 newest of 139.')).toBeVisible()
  })

  const counts = (groups: Partial<Record<string, number>>) => {
    const all = {
      questions: 0,
      approvals: 0,
      decisions: 0,
      work: 0,
      notes: 0,
      ...groups,
    }
    return {
      total: Object.values(all).reduce((sum, n) => sum + n, 0),
      groups: all,
    }
  }

  it('shows waiting work the list did not load instead of an empty state', async () => {
    vi.mocked(api.getNeedsYouCounts).mockResolvedValue(counts({ questions: 1 }))
    renderInbox([mention])
    expect(await screen.findByText('Questions for you · 1')).toBeVisible()
    expect(
      screen.getByText('1 waiting, older than what the Inbox has loaded.'),
    ).toBeVisible()
    expect(screen.queryByText('Nothing needs you right now')).toBeNull()
  })

  it('does not call a fully loaded group truncated under Unread only', async () => {
    const readDecision = inboxItem({
      ...decision,
      id: 'brain_proposal:proposal-2',
      read: true,
      details: { proposal_id: 'proposal-2', proposal_type: 'decision' },
    })
    vi.mocked(api.getNeedsYouCounts).mockResolvedValue(counts({ decisions: 2 }))
    renderInbox([decision, readDecision])
    expect(await screen.findByText('Decisions to check · 2')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Unread only' }))
    expect(screen.getByText('Decisions to check · 2')).toBeVisible()
    expect(screen.queryByText(/Showing the/)).toBeNull()
  })

  it('does not show a half-loaded thread in two groups', async () => {
    // The server places this thread in Questions by an item the list did not
    // load; the list sees only its work review.
    const review = inboxItem({
      id: 'item-review',
      issue_id: 'issue-q',
      type: 'wp_review',
      severity: 'action_required',
      title: 'Review the plan',
    })
    vi.mocked(api.getNeedsYouCounts).mockResolvedValue(counts({ questions: 1 }))
    renderInbox([review])
    expect(await screen.findByText('Work to review · 1')).toBeVisible()
    expect(screen.queryByText(/Questions for you/)).toBeNull()
  })

  it('does not count read rows in the note under Unread only', async () => {
    const readDecision = inboxItem({
      ...decision,
      id: 'brain_proposal:proposal-3',
      read: true,
      details: { proposal_id: 'proposal-3', proposal_type: 'decision' },
    })
    vi.mocked(api.getNeedsYouCounts).mockResolvedValue(counts({ decisions: 5 }))
    renderInbox([decision, readDecision])
    expect(await screen.findByText('Decisions to check · 5')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Unread only' }))
    expect(
      screen.getByText(
        'More waiting items are older than what the Inbox has loaded.',
      ),
    ).toBeVisible()
    expect(screen.queryByText(/Showing the/)).toBeNull()
  })

  it('says nothing needs you when only updates are waiting', () => {
    renderInbox([mention])
    expect(screen.getByText('Nothing needs you right now')).toBeVisible()
  })

  it('shows a decision with plain wording until its text can be read', async () => {
    renderInbox([decision])
    expect(screen.getByText('Review a decision from a meeting')).toBeVisible()

    vi.mocked(api.listDecisionProposalSummaries).mockResolvedValue([
      {
        id: 'proposal-1',
        claim: 'Launch on 12 January',
        meetingTitle: 'Launch planning',
      },
    ])
    renderInbox([decision])
    expect(await screen.findByText('Launch on 12 January')).toBeVisible()
    expect(screen.getByText(/From Launch planning/)).toBeVisible()
  })

  it.each([
    ['item-question', 'Needs you'],
    ['item-mention', 'Updates'],
  ])('opens ?item=%s on the %s tab', (item, tab) => {
    nav.setSearch(new URLSearchParams({ item, tab: 'email' }).toString())
    renderInbox([question, mention])
    // The open item's sheet hides the list from the accessibility tree.
    expect(
      screen.getByRole('tab', { name: new RegExp(tab), hidden: true }),
    ).toHaveAttribute('aria-selected', 'true')
  })

  it('opens an email link on the Email tab', async () => {
    nav.setSearch('filter=sent')
    renderInbox([question])
    expect(screen.getByRole('tab', { name: 'Email' })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    expect(await screen.findByText('No sent messages')).toBeVisible()
  })

  it('searches across Needs you and Updates', () => {
    renderInbox([question, mention])
    fireEvent.change(screen.getByRole('textbox', { name: 'Search inbox' }), {
      target: { value: 'fix the' },
    })
    expect(
      screen.getByText('Garden is waiting on you on Fix the form'),
    ).toBeVisible()
    expect(screen.getByText('Tobi mentioned you in Fix the list')).toBeVisible()
  })

  it('offers Start Email and email wording only on the Email tab', async () => {
    // The empty right-hand pane exists only at desktop width.
    const matchMedia = vi.spyOn(window, 'matchMedia').mockImplementation(
      (query) =>
        ({
          matches: query === '(min-width: 1024px)',
          media: query,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        }) as Partial<MediaQueryList> as MediaQueryList,
    )
    renderInbox([question, mention])
    expect(screen.queryByRole('button', { name: '+ Start Email' })).toBeNull()
    expect(
      screen.getByText('Pick something from the list to see it here'),
    ).toBeVisible()

    fireEvent.click(screen.getByRole('tab', { name: 'Updates' }))
    expect(screen.queryByRole('button', { name: '+ Start Email' })).toBeNull()

    fireEvent.click(screen.getByRole('tab', { name: 'Email' }))
    expect(
      await screen.findByRole('button', { name: '+ Start Email' }),
    ).toBeVisible()
    expect(screen.getByText('Select an email to read it here')).toBeVisible()
    expect(
      screen.queryByText('Pick something from the list to see it here'),
    ).toBeNull()
    matchMedia.mockRestore()
  })

  it('shows only unread items with the toggle', () => {
    renderInbox([question, decision])
    fireEvent.click(screen.getByRole('button', { name: 'Unread only' }))
    expect(
      screen.queryByText('Garden is waiting on you on Fix the form'),
    ).toBeNull()
    expect(screen.getByText('Review a decision from a meeting')).toBeVisible()
  })
})
