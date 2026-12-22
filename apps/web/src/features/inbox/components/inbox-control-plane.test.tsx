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
}))

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }))
vi.mock('@/lib/api', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  listConnections: mocks.listConnections,
  api: {
    editBrainProposal: mocks.edit,
    searchDecisionLinks: mocks.search,
    resolveBrainProposal: mocks.resolve,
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

it('reviews the saved decision and retries without offering another edit or rejection', async () => {
  const client = new QueryClient()
  const details = {
    proposal_type: 'decision',
    proposal_id: 'd',
    review_version: '0',
    source_meeting_title: 'Launch review',
    visibility: 'Only you',
  }
  const approvedAt = '2026-12-21T13:30:00.000Z'
  const show = (status: string, version = '0') => (
    <QueryClientProvider client={client}>
      <WorkspaceIdProvider wsId="ws-1">
        <InboxControlPlane
          item={{
            ...ITEM,
            type: 'brain_proposal',
            body: 'Use blue',
            details: {
              ...details,
              publish_status: status,
              ...(status === 'not_required'
                ? {}
                : { approved_by: 'Ada Williams', approved_at: approvedAt }),
              review_version: version,
            },
          }}
        />
      </WorkspaceIdProvider>
    </QueryClientProvider>
  )
  const ui = render(show('not_required'))
  expect(screen.queryByText('Approved')).toBeNull()
  expect(screen.getByText('Launch review')).toBeTruthy()
  expect(screen.getByText('Only you')).toBeTruthy()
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
  const checkApproval = () => {
    expect(screen.getByText('Approved')).toBeTruthy()
    expect(screen.getByText('by Ada Williams')).toBeTruthy()
    expect(
      screen.getByText(
        new Date(approvedAt).toLocaleString(undefined, {
          dateStyle: 'medium',
          timeStyle: 'short',
        }),
      ),
    ).toHaveAttribute('datetime', approvedAt)
  }
  ui.rerender(show('pending', '1'))
  checkApproval()
  expect(screen.getByText('Saving decision…')).toBeTruthy()
  expect(screen.queryByRole('button')).toBeNull()
  ui.rerender(show('failed', '1'))
  checkApproval()
  expect(screen.queryAllByRole('button')).toHaveLength(1)
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await waitFor(() => expect(mocks.resolve).toHaveBeenCalledTimes(2))
})

it('searches by name, replaces a person and clears a project without displaying raw IDs', async () => {
  vi.clearAllMocks()
  const details = {
    proposal_id: 'd',
    proposal_type: 'decision',
    review_version: '1',
    decided_by_item_id: 'pid',
    decided_by_label: 'Ada',
    about_project_item_id: 'project-id',
    about_project_label: 'Garden',
    supporting_passage: 'A short passage',
  }
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkspaceIdProvider wsId="ws-1">
        <InboxControlPlane
          item={{ ...ITEM, type: 'brain_proposal', body: 'Use green', details }}
        />
      </WorkspaceIdProvider>
    </QueryClientProvider>,
  )
  expect(screen.getByText('Ada')).toBeTruthy()
  expect(screen.getByText('Garden')).toBeTruthy()
  expect(screen.getByText('A short passage')).toBeTruthy()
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
