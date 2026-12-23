import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { InboxItem } from '@garden/core/types'
import { WorkspaceIdProvider } from '@garden/app-state/hooks'
import { InboxControlPlane } from './inbox-control-plane'

const mocks = vi.hoisted(() => ({
  listConnections: vi.fn(),
  edit: vi.fn(),
  search: vi.fn(),
  resolve: vi.fn(),
  getDecision: vi.fn(),
}))

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }))
vi.mock('@/lib/api', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  listConnections: mocks.listConnections,
  api: {
    editBrainProposal: mocks.edit,
    searchDecisionLinks: mocks.search,
    resolveBrainProposal: mocks.resolve,
    getDecisionProposal: mocks.getDecision,
    getActiveRun: vi.fn(async () => ({ run: null, events: [] })),
    getIssue: vi.fn(async () => null),
    listIssueWorkProducts: vi.fn(async () => []),
  },
}))

const ITEM: InboxItem = {
  id: 'item-1',
  workspace_id: 'ws-1',
  recipient_type: 'member',
  recipient_id: 'user-1',
  actor_type: 'agent',
  actor_id: 'agent-1',
  type: 'connector_needed',
  severity: 'action_required',
  issue_id: null,
  title: 'Connect Gmail',
  body: 'Garden needs Gmail to continue.',
  issue_status: null,
  read: false,
  archived: false,
  created_at: '2026-10-20T10:00:00.000Z',
  details: { connector_id: 'gmail', connector_label: 'Gmail' },
}

describe('InboxControlPlane connect', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.listConnections.mockResolvedValue({ integrations: [] })
  })

  it('re-enables Connect when the authorization popup is closed unfinished', async () => {
    const popup = { closed: false }
    vi.spyOn(window, 'open').mockReturnValue(popup as Window)
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <WorkspaceIdProvider wsId="ws-1">
          <InboxControlPlane item={ITEM} />
        </WorkspaceIdProvider>
      </QueryClientProvider>,
    )

    const connect = screen.getByRole('button', { name: 'Connect Gmail' })
    fireEvent.click(connect)
    expect(connect).toBeDisabled()
    expect(screen.getByText('Waiting for authorization...')).toBeTruthy()

    popup.closed = true

    await waitFor(() => expect(connect).not.toBeDisabled(), { timeout: 4000 })
    expect(screen.queryByText('Waiting for authorization...')).toBeNull()
  })
})

it('loads the decision review through the detail read', async () => {
  mocks.getDecision.mockResolvedValue({
    id: 'd',
    claim: 'Use blue',
    sourceMeetingItemId: 'meeting-1',
    sourceMeetingTitle: 'Launch review',
    visibility: 'Only you',
    supportingPassage: 'The team chose blue.',
    links: {
      decidedByItemId: null,
      decidedByLabel: null,
      aboutProjectItemId: null,
      aboutProjectLabel: null,
    },
    reviewVersion: 0,
    publishStatus: 'not_required',
    approvedBy: null,
    approvedAt: null,
  })
  const details = {
    proposal_type: 'decision',
    proposal_id: 'd',
  }
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkspaceIdProvider wsId="ws-1">
        <InboxControlPlane
          item={{
            ...ITEM,
            type: 'brain_proposal',
            title: 'Review a decision from a meeting',
            body: null,
            details,
          }}
        />
      </WorkspaceIdProvider>
    </QueryClientProvider>,
  )
  expect(await screen.findByText('Use blue')).toBeTruthy()
  expect(screen.getByText('Launch review')).toBeTruthy()
  expect(mocks.getDecision).toHaveBeenCalledWith('d', expect.any(AbortSignal))
})

it('reviews the saved decision and retries without offering another edit or rejection', async () => {
  vi.clearAllMocks()
  const client = new QueryClient()
  const details = {
    proposal_type: 'decision',
    proposal_id: 'd',
    publish_status: 'not_required',
  }
  const approvedAt = '2026-12-21T13:30:00.000Z'
  mocks.getDecision.mockResolvedValue({
    id: 'd',
    claim: 'Use blue',
    sourceMeetingItemId: 'meeting-1',
    sourceMeetingTitle: 'Launch review',
    visibility: 'Only you',
    supportingPassage: 'The team chose blue.',
    links: {
      decidedByItemId: null,
      decidedByLabel: null,
      aboutProjectItemId: null,
      aboutProjectLabel: null,
    },
    reviewVersion: 0,
    publishStatus: 'not_required',
    approvedBy: null,
    approvedAt: null,
  })
  const show = () => (
    <QueryClientProvider client={client}>
      <WorkspaceIdProvider wsId="ws-1">
        <InboxControlPlane
          item={{ ...ITEM, type: 'brain_proposal', details, body: null }}
        />
      </WorkspaceIdProvider>
    </QueryClientProvider>
  )
  const ui = render(show())
  expect(await screen.findByText('Launch review')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
  fireEvent.change(screen.getByRole('textbox', { name: 'Decision text' }), {
    target: { value: 'Use sky blue' },
  })
  mocks.edit.mockResolvedValueOnce({
    ok: true,
    proposal: { id: 'd', claim: 'Use sky blue', links: null, reviewVersion: 1 },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Save edit' }))
  expect(await screen.findByText('Use sky blue')).toBeTruthy()
  mocks.resolve.mockResolvedValue({
    ok: true,
    status: 'approved_pending_publish',
  })
  fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
  await waitFor(() =>
    expect(mocks.resolve).toHaveBeenCalledWith({
      id: 'd',
      action: 'approve',
      reviewVersion: 1,
    }),
  )
  client.setQueryData(
    ['inbox', 'ws-1', 'decision-proposal', 'user-1', 'item-1', 'd'],
    {
      id: 'd',
      claim: 'Use sky blue',
      sourceMeetingItemId: 'meeting-1',
      sourceMeetingTitle: 'Launch review',
      visibility: 'Only you',
      supportingPassage: 'The team chose blue.',
      links: {
        decidedByItemId: null,
        decidedByLabel: null,
        aboutProjectItemId: null,
        aboutProjectLabel: null,
      },
      reviewVersion: 1,
      publishStatus: 'pending',
      approvedBy: 'Ada Williams',
      approvedAt,
    },
  )
  ui.rerender(show())
  expect(screen.getByText('Saving decision…')).toBeTruthy()
  expect(screen.queryByRole('button')).toBeNull()
  client.setQueryData(
    ['inbox', 'ws-1', 'decision-proposal', 'user-1', 'item-1', 'd'],
    {
      id: 'd',
      claim: 'Use sky blue',
      sourceMeetingItemId: 'meeting-1',
      sourceMeetingTitle: 'Launch review',
      visibility: 'Only you',
      supportingPassage: 'The team chose blue.',
      links: {
        decidedByItemId: null,
        decidedByLabel: null,
        aboutProjectItemId: null,
        aboutProjectLabel: null,
      },
      reviewVersion: 1,
      publishStatus: 'failed',
      approvedBy: 'Ada Williams',
      approvedAt,
    },
  )
  ui.rerender(show())
  expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await waitFor(() => expect(mocks.resolve).toHaveBeenCalledTimes(2))
})

it('searches by name, replaces a person and clears a project without displaying raw IDs', async () => {
  vi.clearAllMocks()
  mocks.getDecision.mockResolvedValue({
    id: 'd',
    claim: 'Use green',
    sourceMeetingItemId: 'meeting-1',
    sourceMeetingTitle: 'Review',
    visibility: 'Everyone in the workspace',
    supportingPassage: 'A short passage.',
    links: {
      decidedByItemId: 'pid',
      decidedByLabel: 'Ada',
      aboutProjectItemId: 'project-id',
      aboutProjectLabel: 'Garden',
    },
    reviewVersion: 1,
    publishStatus: 'not_required',
    approvedBy: null,
    approvedAt: null,
  })
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkspaceIdProvider wsId="ws-1">
        <InboxControlPlane
          item={{
            ...ITEM,
            type: 'brain_proposal',
            body: null,
            details: { proposal_id: 'd', proposal_type: 'decision' },
          }}
        />
      </WorkspaceIdProvider>
    </QueryClientProvider>,
  )
  expect(await screen.findByText('Ada')).toBeTruthy()
  expect(screen.getByText('Garden')).toBeTruthy()
  expect(screen.getByText('A short passage.')).toBeTruthy()
  expect(screen.queryByText('project-id')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
  fireEvent.click(screen.getByRole('button', { name: 'Clear Project' }))
  mocks.search.mockResolvedValueOnce([{ id: 'p2', label: 'Tunde' }])
  fireEvent.click(screen.getByRole('button', { name: 'Decision-maker' }))
  fireEvent.change(await screen.findByPlaceholderText('Search people…'), {
    target: { value: 'Tun' },
  })
  fireEvent.click(await screen.findByText('Tunde'))
  expect(mocks.search).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'd', q: 'Tun', type: 'person' }),
  )
  const save = screen.getByRole('button', { name: 'Save edit' })
  fireEvent.change(screen.getByRole('textbox', { name: 'Decision text' }), {
    target: { value: ' ' },
  })
  expect(save).toBeDisabled()
  fireEvent.change(screen.getByRole('textbox', { name: 'Decision text' }), {
    target: { value: 'Use blue' },
  })
  const links = { decidedByItemId: 'p2', aboutProjectItemId: null }
  mocks.edit.mockResolvedValueOnce({
    proposal: {
      claim: 'Use blue',
      links,
      reviewVersion: 2,
      decidedByLabel: 'Tunde',
    },
  })
  fireEvent.click(save)
  expect(await screen.findByText('Use blue')).toBeTruthy()
  expect(mocks.edit).toHaveBeenCalledWith({
    id: 'd',
    claim: 'Use blue',
    reviewVersion: 1,
    links,
  })
  expect(screen.queryByText('Garden')).toBeNull()
  expect(screen.getByText('Tunde')).toBeTruthy()
})
